import {
  createDiagnostic,
  hasErrorDiagnostics,
  isMlccDielectric,
  resolveGroundSpec,
  type CircuitIR,
  type ComponentPinIR,
  type Diagnostic,
  type MissingModelTemplate,
  type MlccDielectric,
  type ProvenanceSource,
  type SimSpec,
  type SourceSpec,
  type SwitchSpec,
} from "../core/index.js";
import {
  DEFAULT_NOMINAL_TEMP_C,
  evaluateMlccTempFactor,
  resolveCapacitorDielectric,
  resolveResistorTc1Ppm,
} from "./models.js";
import { normalizeNetlist, validateNetlist } from "./netlist.js";
import {
  preflightValidate,
  type PreflightValidationResult,
  type ResolvedComponentPlan,
} from "./validate.js";

const ABSOLUTE_ZERO_C = -273.15;
const DEFAULT_SWITCH_ON_OHM = 0.05;
const DEFAULT_SWITCH_OFF_OHM = 1e9;
const ZERO_OHM_JUMPER_OHM = 1e-3;

export interface CompileOptions {
  readonly temperatureC?: number;
  readonly nominalTempC?: number;
  readonly title?: string;
  readonly preflightResult?: PreflightValidationResult;
  readonly componentValueOverrides?: Readonly<Record<string, number>>;
  readonly componentTc1Overrides?: Readonly<Record<string, number>>;
  readonly componentDielectricOverrides?: Readonly<Record<string, MlccDielectric>>;
  readonly supplyScale?: number;
}

export interface CompiledNodeMap {
  readonly netToSpice: Readonly<Record<string, string>>;
  readonly spiceToNet: Readonly<Record<string, string>>;
  /** Lowercase schematic ref to the saved device current (positive into the first SPICE node). */
  readonly currentByRef?: Readonly<Record<string, string>>;
}

export interface CompiledElementMapping {
  readonly spiceElement: string;
  readonly ref: string;
  readonly uniqueId: string;
  readonly sheetName: string;
  readonly file: string;
  readonly line?: number;
  readonly modelId?: string;
  readonly nominalValue?: number;
  readonly effectiveValue?: number;
  readonly tc1Ppm?: number;
  readonly tc1Source?: ProvenanceSource;
  readonly dielectric?: MlccDielectric;
  readonly dielectricSource?: ProvenanceSource;
  readonly mlccTempFactor?: number;
}

export interface CompileResult {
  readonly ok: boolean;
  readonly netlist?: string;
  readonly temperatureC: number;
  readonly nominalTempC: number;
  readonly nodeMap: CompiledNodeMap;
  readonly elementMap: Readonly<Record<string, CompiledElementMapping>>;
  readonly diagnostics: readonly Diagnostic[];
  readonly missingModelTemplates: readonly MissingModelTemplate[];
}

/**
 * Formats a finite number into a clean, high-precision SPICE numeric literal.
 */
export function formatSpiceNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot format non-finite SPICE number: ${String(value)}`);
  }
  if (value === 0) {
    return "0";
  }
  const abs = Math.abs(value);
  if (Number.isInteger(value) && abs < 1e9) {
    return String(value);
  }
  if (abs >= 1e-4 && abs < 1e7) {
    const fixed = Number(value.toPrecision(10)).toString();
    return fixed;
  }
  return value
    .toExponential(9)
    .replace(/(\.\d*?[1-9])0+(e[+-]?\d+)$/i, "$1$2")
    .replace(/\.0+(e[+-]?\d+)$/i, "$1")
    .replace(/e\+/i, "e");
}

function sanitizeCommentText(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").trim();
}

function sanitizeSpiceNodeBase(netName: string): string {
  const cleaned = netName
    .trim()
    .replace(/\+/g, "P")
    .replace(/-/g, "N")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned || cleaned === "0") {
    return "n_net";
  }
  if (/^[0-9]/.test(cleaned)) {
    return `n_${cleaned}`;
  }
  return cleaned;
}

function sanitizeSpiceElementName(
  prefix: "R" | "C" | "L" | "D" | "Q" | "V" | "I" | "X",
  rawRef: string,
  usedNames: Set<string>
): string {
  const cleaned = rawRef
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const base =
    cleaned && cleaned[0]?.toUpperCase() === prefix
      ? cleaned
      : `${prefix}_${cleaned || "EL"}`;

  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${base}_${suffix++}`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function buildNodeMap(
  ir: CircuitIR,
  spec: SimSpec,
  resolvedGroundNets: readonly string[]
): {
  readonly nodeMap: CompiledNodeMap;
  readonly resolveNet: (netName: string) => string;
} {
  const groundSpec = resolveGroundSpec(spec.ground);
  const groundLower = new Set<string>(
    [groundSpec.net, ...groundSpec.aliases, ...resolvedGroundNets].map((n) =>
      n.trim().toLowerCase()
    )
  );

  const netToSpice: Record<string, string> = {};
  const spiceToNet: Record<string, string> = { "0": groundSpec.net };
  const lowerLookup = new Map<string, string>();
  const usedSpiceLower = new Set<string>(["0"]);

  for (const g of [groundSpec.net, ...groundSpec.aliases, ...resolvedGroundNets]) {
    const clean = g.trim();
    if (!clean) continue;
    netToSpice[clean] = "0";
    lowerLookup.set(clean.toLowerCase(), "0");
  }

  for (const net of ir.nets) {
    const netLower = net.name.trim().toLowerCase();
    const normLower = net.normalizedName.trim().toLowerCase();
    const isGround =
      groundLower.has(netLower) ||
      groundLower.has(normLower) ||
      net.labels.some((lbl) => groundLower.has(lbl.trim().toLowerCase()));

    if (isGround) {
      netToSpice[net.name] = "0";
      lowerLookup.set(netLower, "0");
      lowerLookup.set(normLower, "0");
      for (const lbl of net.labels) {
        lowerLookup.set(lbl.trim().toLowerCase(), "0");
      }
      continue;
    }

    const base = sanitizeSpiceNodeBase(net.name);
    let spiceNode = base;
    let suffix = 2;
    while (usedSpiceLower.has(spiceNode.toLowerCase())) {
      spiceNode = `${base}_${suffix++}`;
    }
    usedSpiceLower.add(spiceNode.toLowerCase());

    netToSpice[net.name] = spiceNode;
    spiceToNet[spiceNode] = net.name;
    lowerLookup.set(netLower, spiceNode);
    lowerLookup.set(normLower, spiceNode);
    for (const lbl of net.labels) {
      const lblLower = lbl.trim().toLowerCase();
      if (!lowerLookup.has(lblLower)) {
        lowerLookup.set(lblLower, spiceNode);
      }
    }
  }

  const resolveNet = (netName: string): string => {
    const key = netName.trim().toLowerCase();
    if (key === "0") {
      return "0";
    }
    const existing = lowerLookup.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const base = sanitizeSpiceNodeBase(netName);
    let spiceNode = base;
    let suffix = 2;
    while (usedSpiceLower.has(spiceNode.toLowerCase())) {
      spiceNode = `${base}_${suffix++}`;
    }
    usedSpiceLower.add(spiceNode.toLowerCase());
    netToSpice[netName] = spiceNode;
    spiceToNet[spiceNode] = netName;
    lowerLookup.set(key, spiceNode);
    return spiceNode;
  };

  return {
    nodeMap: { netToSpice, spiceToNet },
    resolveNet,
  };
}

function resolvePinNode(
  pin: ComponentPinIR,
  ref: string,
  resolveNet: (netName: string) => string
): string {
  if (pin.connection === "connected" && pin.netName?.trim()) {
    return resolveNet(pin.netName);
  }
  const cleanRef = sanitizeSpiceNodeBase(ref);
  const cleanPin = pin.pinNumber.trim().replace(/[^A-Za-z0-9_]+/g, "_") || "x";
  return `nc_${cleanRef}_p${cleanPin}`;
}

function formatSourceWaveform(source: SourceSpec, supplyScale: number): string {
  const scale = source.kind === "voltage" ? supplyScale : 1;
  const wf = source.waveform;
  const parts: string[] = [];

  switch (wf.kind) {
    case "dc":
      parts.push(`DC ${formatSpiceNumber(wf.value * scale)}`);
      break;
    case "pulse": {
      const v1 = formatSpiceNumber(wf.initial * scale);
      const v2 = formatSpiceNumber(wf.pulsed * scale);
      const td = formatSpiceNumber(wf.delayS ?? 0);
      const tr = formatSpiceNumber(wf.riseS ?? 1e-9);
      const tf = formatSpiceNumber(wf.fallS ?? 1e-9);
      const pw = formatSpiceNumber(wf.widthS);
      const per = formatSpiceNumber(wf.periodS);
      parts.push(`PULSE(${v1} ${v2} ${td} ${tr} ${tf} ${pw} ${per})`);
      break;
    }
    case "sin": {
      const vo = formatSpiceNumber(wf.offset * scale);
      const va = formatSpiceNumber(wf.amplitude * scale);
      const freq = formatSpiceNumber(wf.freqHz);
      const td = formatSpiceNumber(wf.delayS ?? 0);
      const theta = formatSpiceNumber(wf.dampingPerS ?? 0);
      const phase = formatSpiceNumber(wf.phaseDeg ?? 0);
      parts.push(`SIN(${vo} ${va} ${freq} ${td} ${theta} ${phase})`);
      break;
    }
    case "pwl": {
      const coords = wf.points
        .map((pt) => `${formatSpiceNumber(pt.timeS)} ${formatSpiceNumber(pt.value * scale)}`)
        .join(" ");
      parts.push(`PWL(${coords})`);
      break;
    }
    case "ac": {
      const dcOff = formatSpiceNumber((wf.dcOffset ?? 0) * scale);
      const mag = formatSpiceNumber(wf.magnitude);
      const phase = formatSpiceNumber(wf.phaseDeg ?? 0);
      parts.push(`DC ${dcOff} AC ${mag} ${phase}`);
      break;
    }
  }

  if (wf.kind !== "ac" && source.acMag !== undefined) {
    const mag = formatSpiceNumber(source.acMag);
    const phase =
      source.acPhaseDeg !== undefined ? ` ${formatSpiceNumber(source.acPhaseDeg)}` : "";
    parts.push(`AC ${mag}${phase}`);
  }

  return parts.join(" ");
}

function formatAnalysisCard(
  spec: SimSpec,
  sourceNameLookup: ReadonlyMap<string, string>
): string {
  const analysis = spec.analysis;
  switch (analysis.kind) {
    case "tran": {
      const tokens = [
        ".tran",
        formatSpiceNumber(analysis.stepS),
        formatSpiceNumber(analysis.stopS),
      ];
      if (analysis.startS !== undefined) {
        tokens.push(formatSpiceNumber(analysis.startS));
      }
      if (analysis.uic) {
        tokens.push("uic");
      }
      return tokens.join(" ");
    }
    case "ac":
      return `.ac ${analysis.sweep} ${analysis.points} ${formatSpiceNumber(
        analysis.startHz
      )} ${formatSpiceNumber(analysis.stopHz)}`;
    case "dc": {
      const resolvedSrc =
        sourceNameLookup.get(analysis.source.trim().toLowerCase()) ?? analysis.source.trim();
      return `.dc ${resolvedSrc} ${formatSpiceNumber(analysis.start)} ${formatSpiceNumber(
        analysis.stop
      )} ${formatSpiceNumber(analysis.step)}`;
    }
    case "op":
      return ".op";
  }
}

function requestedDeviceCurrents(
  spec: SimSpec,
  elementMap: Readonly<Record<string, CompiledElementMapping>>
): Record<string, string> {
  const currents: Record<string, string> = Object.create(null);
  if (spec.analysis.kind !== "tran") return currents;
  const refs = new Set<string>();
  for (const limit of spec.limits) {
    const match = /^i\(\s*([^,\s)]+)\s*\)$/i.exec(limit.probe.trim());
    if (match?.[1]) refs.add(match[1].toLowerCase());
  }
  if (!refs.size) return currents;
  for (const { ref, spiceElement } of Object.values(elementMap)) {
    const key = ref.trim().toLowerCase();
    if (!refs.has(key)) continue;
    // Only the compiler's sanitized element name may be emitted into a .save card.
    const prefix = spiceElement[0]?.toUpperCase();
    if (prefix === "R" || prefix === "D") {
      currents[key] = `@${spiceElement}[${prefix === "R" ? "i" : "id"}]`;
    }
  }
  return currents;
}

function makeBaseElementMapping(
  spiceElement: string,
  plan: ResolvedComponentPlan
): {
  spiceElement: string;
  ref: string;
  uniqueId: string;
  sheetName: string;
  file: string;
  line?: number;
  modelId?: string;
  nominalValue?: number;
  effectiveValue?: number;
  tc1Ppm?: number;
  tc1Source?: ProvenanceSource;
  dielectric?: MlccDielectric;
  dielectricSource?: ProvenanceSource;
  mlccTempFactor?: number;
} {
  const mapping: {
    spiceElement: string;
    ref: string;
    uniqueId: string;
    sheetName: string;
    file: string;
    line?: number;
    modelId?: string;
    nominalValue?: number;
    effectiveValue?: number;
    tc1Ppm?: number;
    tc1Source?: ProvenanceSource;
    dielectric?: MlccDielectric;
    dielectricSource?: ProvenanceSource;
    mlccTempFactor?: number;
  } = {
    spiceElement,
    ref: plan.component.ref,
    uniqueId: plan.component.uniqueId,
    sheetName: plan.component.sheetName,
    file: plan.component.source.file,
  };
  if (plan.component.source.line !== undefined) {
    mapping.line = plan.component.source.line;
  }
  if (plan.descriptor?.id !== undefined) {
    mapping.modelId = plan.descriptor.id;
  } else if (plan.subcktName !== undefined) {
    mapping.modelId = plan.subcktName;
  }
  return mapping;
}

/**
 * Compiles a validated `CircuitIR` + `SimSpec` into a standard ngspice `.cir` netlist
 * with real resistor `tc1` and MLCC dielectric temperature-drift expansion, bidirectional
 * node/element provenance maps, and defense-in-depth `validateNetlist` verification.
 */
export function compileToNetlist(
  ir: CircuitIR,
  spec: SimSpec,
  options: CompileOptions = {}
): CompileResult {
  const nominalTempC =
    options.nominalTempC ?? spec.temperatureDrift?.nominalTempC ?? DEFAULT_NOMINAL_TEMP_C;
  const temperatureC = options.temperatureC ?? DEFAULT_NOMINAL_TEMP_C;
  const supplyScale = options.supplyScale ?? 1;

  const emptyFailure = (
    diagnostics: readonly Diagnostic[],
    missingModelTemplates: readonly MissingModelTemplate[]
  ): CompileResult => ({
    ok: false,
    temperatureC,
    nominalTempC,
    nodeMap: { netToSpice: {}, spiceToNet: {} },
    elementMap: {},
    diagnostics,
    missingModelTemplates,
  });

  // Never compile a CircuitIR that already carries parse/manifest error diagnostics.
  if (hasErrorDiagnostics(ir.diagnostics)) {
    return emptyFailure([...ir.diagnostics], []);
  }

  // Validate compile-time physical parameters
  const optionDiags: Diagnostic[] = [];
  if (!Number.isFinite(temperatureC) || temperatureC <= ABSOLUTE_ZERO_C) {
    optionDiags.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "compile",
        message: `Compile temperatureC (${String(temperatureC)}) must be finite and > -273.15°C.`,
      })
    );
  }
  if (!Number.isFinite(nominalTempC) || nominalTempC <= ABSOLUTE_ZERO_C) {
    optionDiags.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "compile",
        message: `Compile nominalTempC (${String(nominalTempC)}) must be finite and > -273.15°C.`,
      })
    );
  }
  if (!Number.isFinite(supplyScale) || supplyScale <= 0) {
    optionDiags.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "compile",
        message: `Compile supplyScale (${String(supplyScale)}) must be finite and > 0.`,
      })
    );
  }
  if (optionDiags.length > 0) {
    return emptyFailure(optionDiags, []);
  }

  const preflight = options.preflightResult ?? preflightValidate(ir, spec);
  if (!preflight.ok || hasErrorDiagnostics(preflight.diagnostics)) {
    return emptyFailure(preflight.diagnostics, preflight.missingModelTemplates);
  }

  const diagnostics: Diagnostic[] = [...preflight.diagnostics];
  const { nodeMap, resolveNet } = buildNodeMap(ir, spec, preflight.resolvedGroundNets);
  const elementMap: Record<string, CompiledElementMapping> = {};
  const usedElementNames = new Set<string>();
  const definitions = new Map<string, string>();
  const sourceNameLookup = new Map<string, string>();

  const switchByRef = new Map<string, SwitchSpec>();
  for (const sw of spec.switches ?? []) {
    switchByRef.set(sw.ref.trim().toLowerCase(), sw);
  }

  const overrideByRef = new Map<string, number>();
  if (options.componentValueOverrides) {
    for (const [ref, val] of Object.entries(options.componentValueOverrides)) {
      if (Number.isFinite(val)) {
        overrideByRef.set(ref.trim().toLowerCase(), val);
      }
    }
  }

  const tc1OverrideByRef = new Map<string, number>();
  if (options.componentTc1Overrides) {
    for (const [ref, val] of Object.entries(options.componentTc1Overrides)) {
      if (Number.isFinite(val)) {
        tc1OverrideByRef.set(ref.trim().toLowerCase(), val);
      }
    }
  }

  const dielectricOverrideByRef = new Map<string, MlccDielectric>();
  if (options.componentDielectricOverrides) {
    for (const [ref, val] of Object.entries(options.componentDielectricOverrides)) {
      if (isMlccDielectric(val)) {
        dielectricOverrideByRef.set(ref.trim().toLowerCase(), val);
      }
    }
  }

  const rawTitle = (options.title ?? `SpiceGuard Compiled Circuit: ${ir.project.name}`)
    .replace(/[\r\n]+/g, " ")
    .trim();
  const titleLine = rawTitle.length > 0 ? rawTitle : "SpiceGuard Compiled Circuit";

  const elementLines: string[] = [];

  for (const plan of preflight.resolvedComponents) {
    const comp = plan.component;
    const refLower = comp.ref.trim().toLowerCase();
    const overrideValue = overrideByRef.get(refLower);

    if (plan.mode === "open-substitution") {
      const reason = plan.substitution?.reason
        ? ` (${sanitizeCommentText(plan.substitution.reason)})`
        : "";
      elementLines.push(`* ${sanitizeCommentText(comp.ref)}: substituted as OPEN${reason}`);
      continue;
    }

    if (plan.mode === "short-substitution") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const elName = sanitizeSpiceElementName("R", `R_SHORT_${comp.ref}`, usedElementNames);
      elementLines.push(
        `* ${sanitizeCommentText(comp.ref)}: substituted as SHORT (${ZERO_OHM_JUMPER_OHM} Ohm)`
      );
      elementLines.push(`${elName} ${n1} ${n2} ${formatSpiceNumber(ZERO_OHM_JUMPER_OHM)}`);
      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = ZERO_OHM_JUMPER_OHM;
      mapping.effectiveValue = ZERO_OHM_JUMPER_OHM;
      elementMap[elName] = mapping;
      continue;
    }

    if (plan.mode === "resistor-substitution") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const rNominal = overrideValue ?? plan.numericValue ?? 1000;
      const tc1Override = tc1OverrideByRef.get(refLower);
      const tc1 =
        tc1Override !== undefined
          ? ({ value: tc1Override, source: "spec" } as const)
          : resolveResistorTc1Ppm(comp, spec);
      const tc1PerC = tc1.value * 1e-6;
      const elName = sanitizeSpiceElementName("R", comp.ref, usedElementNames);
      elementLines.push(
        `* ${sanitizeCommentText(comp.ref)} (substituted resistor): R=${formatSpiceNumber(rNominal)} Ohm, tc1=${tc1.value} ppm/C [source=${tc1.source}]`
      );
      elementLines.push(
        `${elName} ${n1} ${n2} ${formatSpiceNumber(rNominal)} tc1=${formatSpiceNumber(tc1PerC)}`
      );
      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = rNominal;
      mapping.effectiveValue = rNominal * (1 + tc1PerC * (temperatureC - nominalTempC));
      mapping.tc1Ppm = tc1.value;
      mapping.tc1Source = tc1.source;
      elementMap[elName] = mapping;
      continue;
    }

    if (plan.mode === "source-substitution") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const val = (overrideValue ?? plan.numericValue ?? 0) * supplyScale;
      const elName = sanitizeSpiceElementName("V", comp.ref, usedElementNames);
      sourceNameLookup.set(refLower, elName);
      elementLines.push(`* ${sanitizeCommentText(comp.ref)}: substituted as voltage source`);
      elementLines.push(`${elName} ${n1} ${n2} DC ${formatSpiceNumber(val)}`);
      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = val;
      mapping.effectiveValue = val;
      elementMap[elName] = mapping;
      continue;
    }

    if (plan.mode === "subckt-substitution") {
      const subName = sanitizeCommentText(
        plan.subcktName ?? plan.substitution?.modelName ?? "SUBCKT"
      );
      const nodes = plan.orderedPins.map((p) => resolvePinNode(p, comp.ref, resolveNet));
      const elName = sanitizeSpiceElementName("X", comp.ref, usedElementNames);
      elementLines.push(`* ${sanitizeCommentText(comp.ref)}: subckt substitution (${subName})`);
      elementLines.push(`${elName} ${nodes.join(" ")} ${subName}`);
      if (plan.subcktDefinition) {
        definitions.set(subName.toLowerCase(), plan.subcktDefinition.trim());
      }
      elementMap[elName] = makeBaseElementMapping(elName, plan);
      continue;
    }

    // Built-in model emission
    const desc = plan.descriptor;
    if (!desc) continue;

    if (desc.id === "R") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const rawNominal = overrideValue ?? plan.numericValue ?? 1000;
      const rNominal = rawNominal === 0 ? ZERO_OHM_JUMPER_OHM : rawNominal;
      const tc1Override = tc1OverrideByRef.get(refLower);
      const tc1 =
        tc1Override !== undefined
          ? ({ value: tc1Override, source: "spec" } as const)
          : resolveResistorTc1Ppm(comp, spec);
      const tc1PerC = tc1.value * 1e-6;
      const elName = sanitizeSpiceElementName("R", comp.ref, usedElementNames);

      elementLines.push(
        `* ${sanitizeCommentText(comp.ref)} (${sanitizeCommentText(
          comp.valueRaw || formatSpiceNumber(rNominal)
        )}): R=${formatSpiceNumber(rNominal)} Ohm, tc1=${tc1.value} ppm/C [source=${tc1.source}]${
          rawNominal === 0 ? " (0R jumper -> 1mOhm)" : ""
        }`
      );
      elementLines.push(
        `${elName} ${n1} ${n2} ${formatSpiceNumber(rNominal)} tc1=${formatSpiceNumber(tc1PerC)}`
      );

      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = rNominal;
      mapping.effectiveValue = rNominal * (1 + tc1PerC * (temperatureC - nominalTempC));
      mapping.tc1Ppm = tc1.value;
      mapping.tc1Source = tc1.source;
      elementMap[elName] = mapping;
      continue;
    }

    if (desc.id === "C") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const cNominal = overrideValue ?? plan.numericValue ?? 1e-6;
      const dielectricOverride = dielectricOverrideByRef.get(refLower);
      const dielectricProv =
        dielectricOverride !== undefined
          ? ({ value: dielectricOverride, source: "spec" } as const)
          : resolveCapacitorDielectric(comp, spec);
      const tempFactor = dielectricProv
        ? evaluateMlccTempFactor(dielectricProv.value, temperatureC)
        : 1.0;
      const cEffective = cNominal * tempFactor;
      const elName = sanitizeSpiceElementName("C", comp.ref, usedElementNames);
      const label = sanitizeCommentText(comp.valueRaw || formatSpiceNumber(cNominal));

      if (dielectricProv) {
        elementLines.push(
          `* ${sanitizeCommentText(comp.ref)} (${label}): nominal=${formatSpiceNumber(
            cNominal
          )} F, dielectric=${dielectricProv.value} [source=${dielectricProv.source}], tempFactor(${temperatureC}C)=${tempFactor.toFixed(
            6
          )}, effective=${formatSpiceNumber(cEffective)} F`
        );
      } else {
        elementLines.push(
          `* ${sanitizeCommentText(comp.ref)} (${label}): nominal=${formatSpiceNumber(
            cNominal
          )} F (no MLCC dielectric specified; ideal tempFactor=1)`
        );
      }
      elementLines.push(`${elName} ${n1} ${n2} ${formatSpiceNumber(cEffective)}`);

      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = cNominal;
      mapping.effectiveValue = cEffective;
      mapping.mlccTempFactor = tempFactor;
      if (dielectricProv) {
        mapping.dielectric = dielectricProv.value;
        mapping.dielectricSource = dielectricProv.source;
      }
      elementMap[elName] = mapping;
      continue;
    }

    if (desc.id === "L") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const lVal = overrideValue ?? plan.numericValue ?? 1e-6;
      const elName = sanitizeSpiceElementName("L", comp.ref, usedElementNames);
      elementLines.push(`${elName} ${n1} ${n2} ${formatSpiceNumber(lVal)}`);
      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = lVal;
      mapping.effectiveValue = lVal;
      elementMap[elName] = mapping;
      continue;
    }

    if (desc.id === "SW") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const swSpec = switchByRef.get(refLower);
      const state = swSpec?.state ?? "open";
      const rVal =
        state === "closed"
          ? (swSpec?.onResistanceOhm ?? DEFAULT_SWITCH_ON_OHM)
          : (swSpec?.offResistanceOhm ?? DEFAULT_SWITCH_OFF_OHM);
      const elName = sanitizeSpiceElementName("R", `R_SW_${comp.ref}`, usedElementNames);
      elementLines.push(
        `* ${comp.ref}: switch state=${state}, R=${formatSpiceNumber(rVal)} Ohm`
      );
      elementLines.push(`${elName} ${n1} ${n2} ${formatSpiceNumber(rVal)}`);
      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = rVal;
      mapping.effectiveValue = rVal;
      elementMap[elName] = mapping;
      continue;
    }

    if (desc.id === "V" || desc.id === "I") {
      const [p1, p2] = plan.orderedPins;
      if (!p1 || !p2) continue;
      const n1 = resolvePinNode(p1, comp.ref, resolveNet);
      const n2 = resolvePinNode(p2, comp.ref, resolveNet);
      const baseVal = overrideValue ?? plan.numericValue ?? 0;
      const effectiveVal = desc.id === "V" ? baseVal * supplyScale : baseVal;
      const elName = sanitizeSpiceElementName(desc.id, comp.ref, usedElementNames);
      sourceNameLookup.set(refLower, elName);
      elementLines.push(`${elName} ${n1} ${n2} DC ${formatSpiceNumber(effectiveVal)}`);
      const mapping = makeBaseElementMapping(elName, plan);
      mapping.nominalValue = baseVal;
      mapping.effectiveValue = effectiveVal;
      elementMap[elName] = mapping;
      continue;
    }

    if (desc.spicePrefix === "D" || desc.spicePrefix === "Q" || desc.spicePrefix === "X") {
      const modelName = desc.spiceModelName ?? desc.id;
      const nodes = plan.orderedPins.map((p) => resolvePinNode(p, comp.ref, resolveNet));
      const elName = sanitizeSpiceElementName(desc.spicePrefix, comp.ref, usedElementNames);
      elementLines.push(`${elName} ${nodes.join(" ")} ${modelName}`);
      if (desc.spiceDefinition) {
        definitions.set(modelName.toLowerCase(), desc.spiceDefinition.trim());
      }
      elementMap[elName] = makeBaseElementMapping(elName, plan);
    }
  }

  // Emit SimSpec excitation sources
  const sourceLines: string[] = [];
  for (const src of spec.sources ?? []) {
    const prefix = src.kind === "voltage" ? "V" : "I";
    const elName = sanitizeSpiceElementName(prefix, src.name, usedElementNames);
    sourceNameLookup.set(src.name.trim().toLowerCase(), elName);
    const posNode = resolveNet(src.posNet);
    const negNode = resolveNet(src.negNet);
    const waveformStr = formatSourceWaveform(src, supplyScale);
    sourceLines.push(`${elName} ${posNode} ${negNode} ${waveformStr}`);
    elementMap[elName] = {
      spiceElement: elName,
      ref: src.name,
      uniqueId: `spec:source:${src.name}`,
      sheetName: "(SimSpec)",
      file: "(SimSpec)",
      modelId: src.kind === "voltage" ? "V" : "I",
    };
  }

  const lines: string[] = [
    titleLine,
    `* Generated by SpiceGuard compiler | tnom=${nominalTempC}C | temp=${temperatureC}C`,
    `.options tnom=${formatSpiceNumber(nominalTempC)}`,
    `.temp ${formatSpiceNumber(temperatureC)}`,
  ];

  if (definitions.size > 0) {
    lines.push("* --- Model and Subcircuit Definitions ---");
    for (const def of definitions.values()) {
      lines.push(def);
    }
  }

  if (sourceLines.length > 0) {
    lines.push("* --- SimSpec Excitation Sources ---");
    lines.push(...sourceLines);
  }

  if (elementLines.length > 0) {
    lines.push("* --- Schematic Circuit Elements ---");
    lines.push(...elementLines);
  }

  lines.push("* --- Analysis ---");
  const currentByRef = requestedDeviceCurrents(spec, elementMap);
  const currents = Object.values(currentByRef);
  if (currents.length) lines.push(`.save all ${currents.join(" ")}`);
  lines.push(formatAnalysisCard(spec, sourceNameLookup));
  lines.push(".end");

  const normalizedNetlist = normalizeNetlist(lines.join("\n"));

  // Final defense-in-depth security & structural validation via netlist.ts
  const netlistCheck = validateNetlist(normalizedNetlist, {
    allowControl: false,
    allowExternalDirectives: false,
  });

  if (!netlistCheck.valid) {
    for (const issue of netlistCheck.issues) {
      const code =
        /external|allowExternalDirectives|allowControl|\.control|\.include|\.lib/i.test(issue)
          ? "UNSAFE_SPICE_DIRECTIVE"
          : /ground node '0'/i.test(issue)
            ? "MISSING_GROUND"
            : "INVALID_NETLIST";
      diagnostics.push(
        createDiagnostic({
          code,
          severity: "error",
          stage: "compile",
          message: `Compiled netlist failed final safety/structural check: ${issue}`,
        })
      );
    }
    return emptyFailure(diagnostics, preflight.missingModelTemplates);
  }

  return {
    ok: true,
    netlist: netlistCheck.normalizedNetlist,
    temperatureC,
    nominalTempC,
    nodeMap: currents.length ? { ...nodeMap, currentByRef } : nodeMap,
    elementMap,
    diagnostics,
    missingModelTemplates: preflight.missingModelTemplates,
  };
}
