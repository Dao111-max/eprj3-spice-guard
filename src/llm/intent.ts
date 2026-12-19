import type {
  AnalysisSpec, BoundarySearchSpec, CircuitIR, ComponentIR, LimitSpec, SimSpec, SourceSpec,
} from "../core/index.js";
import { resolveBuiltInModel, resolveModelPinOrder } from "../spice/models.js";
import {
  Constraints, measurementTime, readBounds, readRange, readSampleCount, readSupply, readVariations, type Range,
} from "./quantities.js";

type Missing = { parameter: string; suggestion: string };
interface Intent {
  readonly spec?: SimSpec;
  readonly missingParameters: readonly Missing[];
  readonly assumptions: readonly string[];
}

interface Stage {
  kind: "timer" | "filter" | "reference" | "rc" | "divider";
  input: string;
  output: string;
  fixRefs: string[];
  varyRefs: string[];
  loadRef?: string;
  battery?: boolean;
  filterInput?: string;
  supply?: number;
}

function bridges(component: ComponentIR, a: string, b: string): boolean {
  const nets = component.pins.map(pin => pin.netName);
  return nets.includes(a) && nets.includes(b);
}

function passiveStage(ir: CircuitIR, ground: string): Stage | undefined {
  const input = ir.nets.find(n => /^V?IN$/i.test(n.name))?.name;
  const output = ir.nets.find(n => /^V?OUT$/i.test(n.name))?.name;
  if (!input || !output || ir.components.some(c => c.kind === "ic" || c.kind === "source")) return;
  const upper = ir.components.find(c => c.kind === "resistor" && bridges(c, input, output));
  const lower = ir.components.filter(c => bridges(c, output, ground));
  if (!upper || lower.length !== 1) return;
  const shunt = lower[0]!;
  const common = { input, output, fixRefs: [upper.ref], varyRefs: [upper.ref, shunt.ref] };
  if (shunt.kind === "capacitor") return { ...common, kind: "rc" };
  if (shunt.kind === "resistor") return { ...common, kind: "divider", loadRef: shunt.ref };
}

function modelNets(ir: CircuitIR, id: string) {
  const matches = ir.components.filter(c => c.kind === "ic" && resolveBuiltInModel(c)?.id === id);
  if (matches.length !== 1) return;
  const part = matches[0]!;
  const model = resolveBuiltInModel(part)!;
  const order = resolveModelPinOrder(part, model);
  if (!order.ok) return;
  return new Map(model.pins.map((pin, i) => [pin.canonicalName, order.orderedPins[i]?.netName]));
}

function timerStage(ir: CircuitIR, ground: string): Stage | undefined {
  const pins = modelNets(ir, "NE555");
  const output = pins?.get("OUT");
  const supply = pins?.get("VCC");
  if (!output || !supply || pins?.get("GND") !== ground) return;
  const sw = ir.components.find(c => c.ref === "SW1");
  const charger = ir.components.find(c => c.ref === "U1");
  const pinNet = (number: string) => sw?.pins.find(p => p.pinNumber === number)?.netName;
  // Only the battery-powered example has this verified charger/switch configuration.
  if (supply === "VDD_SW" && /TP4056/i.test(charger?.valueRaw ?? "") &&
      sw?.kind === "switch" && pinNet("1") === supply && pinNet("2") === "VBAT") {
    return {
      kind: "timer", input: "VBAT", output, fixRefs: ["R6"], battery: true, supply: 3.7,
      varyRefs: ["C5", "R6", "C4", "R7", "R8"],
    };
  }
  const timing = pins?.get("THRES");
  if (!timing || pins?.get("TRIG") !== timing || ir.components.some(c => c.kind === "source")) return;
  const branch = ir.components.filter(c => /^(resistor|capacitor)$/.test(c.kind) && c.pins.some(p => p.netName === timing));
  const fixRefs = branch.filter(c => c.kind === "resistor").map(c => c.ref);
  return { kind: "timer", input: supply, output, fixRefs, varyRefs: branch.map(c => c.ref) };
}

function identifyStage(ir: CircuitIR, ground: string, text: string): Stage | undefined {
  const timer = timerStage(ir, ground);
  if (timer) return timer;
  const reference = modelNets(ir, "TL431");
  const filter = modelNets(ir, "OPAMP_5PIN");
  const filterOut = filter?.get("OUT");
  const referenceOut = reference?.get("K");
  if (!reference && !filter) return passiveStage(ir, ground);
  const input = filter?.get("VCC") ?? ir.nets.find(n => /^(VCC|VIN|VDD)$/i.test(n.name))?.name;
  if (!input || ir.components.some(c => c.kind === "source")) return;
  if (filter && (filter.get("VEE") !== ground || filter.get("IN-") !== filterOut)) return;
  const filterInput = filter && ir.nets.find(n => /^(VIN_FLT|VIN|IN)$/i.test(n.name))?.name;
  if (filter && !filterInput) return;
  const supply = input === "VCC" && filterInput === "VIN_FLT" && referenceOut === "VOUT_REF" ? 9 : undefined;
  const resistors = ir.components.filter(c => c.kind === "resistor");
  if (referenceOut && reference?.get("A") === ground && /(?:TL|AZ|KA|LM)\s*431|基准|稳压|负载|reference|load[ -]?step|VOUT_REF/i.test(text)) {
    const feedback = reference.get("REF");
    if (!feedback || !resistors.some(r => bridges(r, input, referenceOut))) return;
    const loadRef = resistors.find(r => bridges(r, ground, referenceOut))?.ref;
    const fixRefs = resistors.filter(r => bridges(r, feedback, referenceOut)).map(r => r.ref);
    const branch = ir.components.filter(c => c.pins.some(p => p.netName === feedback || p.netName === referenceOut));
    return { kind: "reference", input, output: referenceOut, supply, filterInput, loadRef, fixRefs, varyRefs: branch.map(c => c.ref) };
  }
  const plus = filter?.get("IN+");
  if (filterOut && plus && filterInput && /滤波|截止|sallen|filter|cut[ -]?off|VOUT_FLT|\bac\b|交流/i.test(text)) {
    const branch = ir.components.filter(c => c.pins.some(p => p.netName && [plus, filterInput, filterOut].includes(p.netName)));
    const fixRefs = branch.filter(c => c.kind === "resistor").map(c => c.ref);
    if (fixRefs.length !== 2 || branch.filter(c => c.kind === "capacitor").length !== 2) return;
    return { kind: "filter", input, output: filterOut, supply, filterInput, fixRefs, varyRefs: branch.map(c => c.ref) };
  }
}

function analysisFor(stage: Stage, text: string, voltage: number): AnalysisSpec {
  if (stage.kind === "filter" || (stage.kind === "rc" && /截止|cut[ -]?off|\bac\b|交流|Hz/i.test(text))) {
    return { kind: "ac", sweep: "dec", points: 80, startHz: 1, stopHz: 100000 };
  }
  if (stage.kind === "timer") return { kind: "tran", stepS: 0.01, stopS: 20, uic: true };
  if (stage.kind === "reference") return { kind: "tran", stepS: 0.00002, stopS: 0.003 };
  if (stage.kind === "divider" && !/瞬态|tran|阶跃|step/i.test(text)) {
    return { kind: "dc", source: "V1", start: voltage, stop: voltage, step: 1 };
  }
  return { kind: "tran", stepS: 0.00001, stopS: 0.005, uic: true };
}

function makeLimits(stage: Stage, constraints: Constraints, analysis: AnalysisSpec): LimitSpec[] {
  const { remaining: text, consume } = constraints;
  const probe = `v(${stage.output})`;
  if (analysis.kind === "ac") {
    const target = text.split(/截止(?:频率)?|cut[ -]?off(?: frequency)?/i)[1];
    const bounds = readBounds(target ?? "", "frequency", consume) ??
      (/扫频|扫描|sweep/i.test(text) ? undefined : readBounds(text, "frequency", consume));
    return bounds ? [{ probe, metric: "cutoff-hz", ...bounds, unit: "Hz" }] : [];
  }
  if (stage.kind === "timer") {
    const periodic = /周期|period/i.test(text);
    if (!periodic && !/频率|frequen|hz|赫兹/i.test(text)) return [];
    const metric = periodic ? "period" : "frequency";
    const target = text.split(/周期|period|频率|frequency/i)[1];
    const bounds = readBounds(target ?? "", metric, consume) ?? readBounds(text, metric, consume);
    if (!bounds) return [];
    return [{ probe, metric, ...bounds, unit: metric === "period" ? "s" : "Hz", windowStartS: 4, windowEndS: 20 }];
  }
  // An input or supply sweep is not an output acceptance window.
  const target = text.split(/输出|output|vout(?:_\w+)?|\bv\([^)]*\)/i).at(-1)!;
  const output = target.split(/供电|电源|电池|输入|VBAT|VCC|VDD|VIN\b|supply|battery|input/i)[0]!;
  const bounds = readBounds(output, "voltage", consume);
  if (!bounds) return [];
  if (stage.kind !== "reference") {
    const atS = analysis.kind === "tran" ? measurementTime(text, consume) ?? analysis.stopS : undefined;
    return [{ probe, metric: "value", ...bounds, unit: "V", atS }];
  }
  const window = { probe, unit: "V", windowStartS: 0.0002, windowEndS: 0.0028 };
  if (/均值|平均|average|mean|\bavg\b/i.test(text)) return [{ ...window, metric: "avg", ...bounds }];
  const limits: LimitSpec[] = [];
  if (bounds.min !== undefined) limits.push({ ...window, metric: "min", min: bounds.min });
  if (bounds.max !== undefined) limits.push({ ...window, metric: "max", max: bounds.max });
  return limits;
}

function loadStep(stage: Stage, constraints: Constraints, ground: string, assumptions: string[]): SourceSpec | undefined {
  const prefix = /(?:负载(?:电流)?阶跃|load[ -]?(?:current )?step)\s*(?:电流|current)?\s*[:=为]?\s*/i;
  const pulse = readRange(constraints.remaining, "current", constraints.consume, prefix.source)
    ?? (!prefix.test(constraints.remaining) && stage.supply && { min: 0, max: 0.004 });
  if (!pulse) return;
  const { min, max } = pulse;
  assumptions.push(`示例负载阶跃 ${min} → ${max} A，脉冲起点 0.8 ms，宽度 1 ms。`);
  return {
    name: "I_LOAD_STEP", kind: "current", posNet: stage.output, negNet: ground,
    waveform: {
      kind: "pulse", initial: min, pulsed: max, delayS: 0.0008, riseS: 0.00002,
      fallS: 0.00002, widthS: 0.001, periodS: 0.004,
    },
  };
}

function excitation(stage: Stage, constraints: Constraints, ground: string, assumptions: string[], missing: Missing[]) {
  const { kind, input } = stage;
  const text = constraints.remaining;
  const passive = kind === "rc" || kind === "divider";
  const { voltage, scales, valid, explicit } = readSupply(text, passive ? 5 : stage.supply, constraints.consume);
  if (voltage === undefined || voltage <= 0 || valid === false) {
    missing.push({ parameter: "sources", suggestion: "请指定正供电电压，范围需递增且包含标称值。" });
    return;
  }
  const analysis = analysisFor(stage, text, voltage);
  // .dc sweeps override the source value, and passive AC has no supply.
  if ((analysis.kind === "dc" && scales) || (passive && analysis.kind === "ac" && explicit)) {
    missing.push({ parameter: "sources", suggestion: "当前激励无法实现该供电要求，请改用瞬态分析或手写规格。" });
    return;
  }
  if (!(passive && analysis.kind === "ac")) assumptions.push(`按示例配置 ${analysis.kind} 分析，${input} 激励 ${voltage} V。`);
  const name = stage.battery ? "V_BAT" : passive ? "V1" : "V_CC";
  const sources: SourceSpec[] = [{ name, posNet: input, negNet: ground, kind: "voltage", waveform: { kind: "dc", value: voltage } }];
  if (stage.battery) {
    assumptions.push("电池放电模式，充电芯片 U1 断开，SW1 的 1、2 脚闭合。");
    return {
      analysis, sources, scales, substitutions: [
        { ref: "U1", kind: "open" }, { ref: "SW1", kind: "short", pinMap: { "1": "1", "2": "2" } },
      ] as const,
    };
  }
  if (passive) {
    if (analysis.kind === "ac") {
      assumptions.push("交流小信号幅值为 1 V，直流偏置为 0 V。");
      sources[0] = { ...sources[0]!, waveform: { kind: "ac", magnitude: 1 } };
    } else if (analysis.kind === "tran") {
      const waveform = { kind: "pulse", initial: 0, pulsed: voltage, riseS: 1e-6, fallS: 1e-6, widthS: 0.01, periodS: 0.02 } as const;
      sources[0] = { ...sources[0]!, waveform };
    }
    return { analysis, sources, scales };
  }
  if (stage.filterInput) {
    assumptions.push("滤波器输入偏置取电源电压的一半，交流分析使用 1 V 小信号。");
    sources.push({
      name: "V_IN_FLT", kind: "voltage", posNet: stage.filterInput, negNet: ground,
      waveform: kind === "filter" ? { kind: "ac", magnitude: 1, dcOffset: voltage / 2 } : { kind: "dc", value: voltage / 2 },
    });
  }
  if (kind === "reference") {
    const pulse = loadStep(stage, constraints, ground, assumptions);
    if (!pulse) {
      missing.push({ parameter: "sources.current", suggestion: "请明确负载阶跃电流，例如 0~4 mA。" });
      return;
    }
    sources.push(pulse);
  }
  return { analysis, sources, scales };
}

interface Sweeps {
  temp?: Range;
  load?: Range;
  scales?: Range;
  ref?: string;
}

function boundaryRanges(text: string, { temp, load, scales, ref }: Sweeps, missing: Missing[]) {
  const searches: BoundarySearchSpec[] = [];
  if (!/边界|临界|二分|boundar|critical|bisect/i.test(text)) return searches;
  const loadTarget = /负载边界|临界负载|负载临界|load (?:boundar|threshold)|critical load|R_LOAD/i.test(text);
  const tempTarget = /温度边界|临界温度|高温边界|热边界|(?:temperature|thermal) boundar|critical temp/i.test(text);
  const supply = /(?:供电|电源|电池|输入|supply|battery|input|VCC|VDD|VBAT|VIN|supplyScale)(?:\s*(?:电压|voltage))?/i;
  const supplyTarget = new RegExp(`${supply.source}\\s*(?:边界|临界|boundar)|(?:临界|critical)\\s*${supply.source}`, "i").test(text);
  const infer = !loadTarget && !tempTarget && !supplyTarget;
  if (infer && [temp, load, scales].filter(Boolean).length !== 1) {
    missing.push({ parameter: "boundarySearch", suggestion: "请明确搜索目标和范围，可选供电、温度或负载电阻。" });
    return searches;
  }
  if (loadTarget || (infer && load)) {
    if (load && ref) searches.push({ parameter: { kind: "component", ref }, ...load });
    else missing.push({ parameter: "boundarySearch.load", suggestion: "指定负载电阻及阻值搜索区间，例如 200~1000 Ω。" });
  }
  if (tempTarget || (infer && temp)) {
    if (temp) searches.push({ parameter: { kind: "temperature" }, ...temp });
    else missing.push({ parameter: "boundarySearch.temperature", suggestion: "请注明温度搜索区间，例如 -20~85 ℃。" });
  }
  if (supplyTarget || (infer && scales)) {
    if (scales) searches.push({ parameter: { kind: "supplyScale" }, ...scales });
    else missing.push({ parameter: "boundarySearch.supplyScale", suggestion: "请注明供电搜索区间，例如供电 6.5~9.72 V。" });
  }
  return searches;
}

function sampling(ir: CircuitIR, stage: Stage, text: string, constraints: Constraints, scales: Range | undefined,
                  missing: Missing[], assumptions: string[]) {
  const temp = readRange(constraints.remaining, "temperature", constraints.consume);
  const prefix = /(?:R_LOAD|负载(?:电阻|阻值)?|load(?: resistance)?)\s*(?:范围|边界|临界|range|boundary)?\s*[:=为]?\s*/i;
  const load = readRange(constraints.remaining, "load", constraints.consume, prefix.source);
  if (load && !stage.loadRef) missing.push({ parameter: "loadRef", suggestion: "请在工程中明确连接输出端的负载电阻。" });
  const temperatureC = temp && temp.min < 25 && temp.max > 25 ? [temp.min, 25, temp.max] : temp && [temp.min, temp.max];
  const boundarySearch = boundaryRanges(text, { temp, load, scales, ref: stage.loadRef }, missing);
  const samples = readSampleCount(text);
  const devices = stage.varyRefs.map(ref => ir.components.find(c => c.ref === ref)).filter((c): c is ComponentIR => !!c);
  const { vary, unknown } = readVariations(constraints.remaining, devices, constraints.consume);
  if (unknown) missing.push({ parameter: "tolerances", suggestion: "请核对容差位号，确保属于当前分析支路。" });
  if (samples === undefined && /蒙特卡[洛罗]|monte[ -]?carlo|\bmc\b/i.test(text)) {
    missing.push({ parameter: "monteCarlo.samples", suggestion: "请指定蒙特卡洛正整数样本数。" });
  }
  if (samples !== undefined && !vary.length) {
    missing.push({ parameter: "monteCarlo.vary", suggestion: "请标注参与采样的器件容差，例如 R1 ±1%。" });
  }
  if (samples !== undefined) assumptions.push("蒙特卡洛采用均匀分布和固定种子 20261219，未指定的容差读取自原理图。");
  const componentExtrema = vary.flatMap(({ ref, source, relativeHalfWidth: width }) => {
    const nominal = devices.find(c => c.ref === ref)?.parsedValue?.value;
    if (source !== "spec" || !nominal || (load && ref === stage.loadRef)) return [];
    return [{ ref, values: [nominal * (1 - width), nominal * (1 + width)] }];
  });
  const corners = {
    ...(scales && { supplyScale: [...new Set([scales.min, 1, scales.max])] }),
    ...(temperatureC && { temperatureC }),
    ...(load && { loadRef: stage.loadRef, loadOhm: [load.min, load.max] }),
    ...(componentExtrema.length && { componentExtrema }),
  };
  return {
    ...(Object.keys(corners).length && { corners }),
    ...(boundarySearch.length && { boundarySearch }),
    ...(vary.length && { tolerances: vary }),
    ...(samples !== undefined && { monteCarlo: { samples, seed: 20261219, vary } }),
  };
}

function checkConstraints(constraints: Constraints, limits: readonly LimitSpec[], corners: SimSpec["corners"], missing: Missing[]) {
  const text = constraints.remaining;
  const checks: [string, boolean][] = [
    ["temperatureC", !corners?.temperatureC && /温度|temperature|\btemp\b/i.test(text)],
    ["supplyScale", !corners?.supplyScale && /供电|电池|电源|VBAT|VCC|VDD|supply|battery/i.test(text)],
    ["loadOhm", !corners?.loadOhm && /负载|load\b/i.test(text)],
    ["current", /电流|current\b|\bi\(/i.test(text)],
    ["period", !limits.some(l => l.metric === "period") && /周期|period\b/i.test(text)],
    ["frequency", !limits.some(l => l.metric === "frequency" || l.metric === "cutoff-hz") && /频率|frequency\b/i.test(text)],
    ["voltage", !limits.some(l => l.unit === "V") && /输出电压|output voltage/i.test(text)],
    ["unhandledConstraints", constraints.hasUnmappedNumbers() || /纹波|峰峰值|占空比|ripple|peak[ -]to[ -]peak|duty cycle/i.test(text)],
  ];
  for (const [parameter, unmapped] of checks) {
    if (unmapped) missing.push({ parameter, suggestion: "存在无法映射的约束，请核对目标、范围与单位，或手动补充 SimSpec。" });
  }
}

/** Pure offline draft. The shared validator decides whether the draft may be returned. */
export function buildIntent(ir: CircuitIR, prompt: string): Intent {
  const text = prompt.normalize("NFKC").replace(/\s+/g, " ").replace(/−/g, "-").replace(/\+\s*\/?\s*-/g, "±");
  const missingParameters: Missing[] = [];
  const assumptions: string[] = [];
  const ground = ir.nets.find(n => n.isGround || /^(GND|0)$/i.test(n.name))?.name;
  if (!ground) missingParameters.push({ parameter: "ground", suggestion: "请连接并标注参考地 GND。" });
  const stage = ground && identifyStage(ir, ground, text);
  const target = text.match(/\bv\(\s*([^()\s]+)\s*\)/i)?.[1] ?? text.match(/(?:探针|probe)\s*[:=]?\s*([A-Z_][\w-]*)/i)?.[1];
  if (!stage || !ir.nets.some(n => n.name === stage.output) || (target && target.toLowerCase() !== stage.output.toLowerCase())) {
    missingParameters.push({ parameter: "probe", suggestion: "请确认目标电路和输出网络，并用 v(网络名) 标注探针。" });
  }
  if (!ground || !stage) return { missingParameters, assumptions };
  const constraints = new Constraints(text);
  const excitationPlan = excitation(stage, constraints, ground, assumptions, missingParameters);
  if (!excitationPlan) return { missingParameters, assumptions };
  const { scales, ...setup } = excitationPlan;
  if ((/\bac\b|交流/i.test(text) && setup.analysis.kind !== "ac") ||
      (/\btran(?:sient)?\b|瞬态/i.test(text) && setup.analysis.kind !== "tran")) {
    missingParameters.push({ parameter: "analysis", suggestion: "请核对分析类型，截止频率用交流，周期和负载阶跃用瞬态。" });
  }
  const limits = makeLimits(stage, constraints, setup.analysis);
  if (!limits.length) {
    missingParameters.push({ parameter: "limits", suggestion: "请给出周期、频率、截止频率或输出电压的验收范围及单位。" });
  }
  const sweeps = sampling(ir, stage, text, constraints, scales, missingParameters, assumptions);
  checkConstraints(constraints, limits, sweeps.corners, missingParameters);
  const series = text.match(/E(?:24|96)\b/i)?.[0]?.toUpperCase() as "E24" | "E96" | undefined;
  const refs = text.match(/(?:修复|修改|调整|fix|change|tune)\s*([RC](?:\d+|_[\w]+))\b/i)?.[1];
  const allowedRefs = refs ? [refs.toUpperCase()] : stage.fixRefs;
  if (series && !allowedRefs.length) missingParameters.push({ parameter: "fix.allowedRefs", suggestion: "请明确可调整的阻容位号。" });
  if (series && !refs) assumptions.push(`按示例限定 ${series} 修复候选位号 ${allowedRefs.join("、")}。`);
  if (missingParameters.length) return { missingParameters, assumptions };
  return {
    missingParameters, assumptions,
    spec: { schemaVersion: 1, ground, ...setup, ...sweeps, limits, ...(series && { fix: { series, allowedRefs } }) },
  };
}
