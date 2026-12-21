import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeProject } from "../../src/app/analyze.js";
import { validateProject } from "../../src/app/validate.js";
import type { CircuitIR, ComponentIR, ComponentPinIR, NetIR, SimSpec } from "../../src/core/index.js";
import { parseEprj3Project } from "../../src/parser/index.js";
import { compileToNetlist } from "../../src/spice/compile.js";
import { loadModelAsset, resolveBuiltInModel, resolveModelPinOrder } from "../../src/spice/models.js";
import { findVariable } from "../../src/spice/netlist.js";
import { preflightValidate } from "../../src/spice/validate.js";
import { WasmSpiceSolver } from "../../src/spice/wasm-solver.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const BENCH_DIR = join(REPO_ROOT, "examples", "04-stranger-bench");

const solver = new WasmSpiceSolver({ defaultTimeoutMs: 20_000 });

after(async () => {
  await solver.dispose();
});

function makePin(pinNumber: string, pinName: string, netName?: string): ComponentPinIR {
  return {
    pinNumber,
    pinName,
    x: 0,
    y: 0,
    connection: netName ? "connected" : "floating",
    ...(netName !== undefined ? { netName } : {}),
  };
}

function makeComp(partial: Partial<ComponentIR> & Pick<ComponentIR, "ref" | "kind" | "pins">): ComponentIR {
  return {
    uniqueId: partial.uniqueId ?? `uid_${partial.ref}`,
    primitiveId: partial.primitiveId ?? `prim_${partial.ref}`,
    ref: partial.ref,
    sheetId: "P1",
    sheetName: "P1",
    kind: partial.kind,
    name: partial.name ?? partial.valueRaw ?? partial.ref,
    valueRaw: partial.valueRaw ?? "",
    attributes: partial.attributes ?? {},
    transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
    pins: partial.pins,
    source: { file: "sch/Schematic1/P1.esch2", line: 10 },
    ...(partial.deviceName !== undefined ? { deviceName: partial.deviceName } : {}),
    ...(partial.parsedValue !== undefined ? { parsedValue: partial.parsedValue } : {}),
  };
}

function makeIR(components: readonly ComponentIR[]): CircuitIR {
  const netMap = new Map<string, { name: string; pins: Array<{ ref: string; uniqueId: string; pinNumber: string; pinName: string }> }>();
  for (const c of components) {
    for (const p of c.pins) {
      if (p.connection !== "connected" || !p.netName) continue;
      const k = p.netName.toUpperCase();
      let entry = netMap.get(k);
      if (!entry) {
        entry = { name: p.netName, pins: [] };
        netMap.set(k, entry);
      }
      entry.pins.push({ ref: c.ref, uniqueId: c.uniqueId, pinNumber: p.pinNumber, pinName: p.pinName });
    }
  }
  const nets: NetIR[] = [...netMap.values()].map((e) => ({
    name: e.name,
    normalizedName: e.name.toUpperCase(),
    isGround: e.name.toUpperCase() === "GND" || e.name.toUpperCase() === "0",
    isPower: e.name.toUpperCase() === "VCC" || e.name.toUpperCase() === "VIN",
    pins: e.pins,
    labels: [e.name],
    wireSegments: Math.max(1, e.pins.length),
  }));
  return {
    schemaVersion: 1,
    project: {
      name: "calibration",
      manifestPath: "calibration.eprj3",
      rootDir: ".",
      schematicNames: ["Schematic1"],
      sheets: [{ id: "P1", name: "P1", schematicName: "Schematic1", file: "sch/Schematic1/P1.esch2", pageIndex: 1 }],
    },
    components,
    nets,
    unconnectedPins: [],
    diagnostics: [],
  };
}

async function runOpNode(netlist: string, nodeVar: string): Promise<number> {
  const res = await solver.run(netlist);
  assert.equal(res.dataType, "real");
  const v = findVariable(res, nodeVar)?.values[0];
  assert.ok(v !== undefined && Number.isFinite(v), `Missing ${nodeVar} in ${res.variableNames.join(", ")}`);
  return v;
}

test("New built-in models: alias resolution, pin-order remapping, and real WASM physical calibration (NMOS, PMOS, ZENER, LDO_3PIN)", async () => {
  // 1) Alias resolution & guards
  for (const part of ["2N7002", "AO3400", "SI2302", "BSS138"]) {
    const m = resolveBuiltInModel(makeComp({ ref: "Q1", kind: "transistor", deviceName: part, pins: [makePin("1", "G", "G"), makePin("2", "S", "GND"), makePin("3", "D", "D")] }));
    assert.equal(m?.id, "NMOS", `Expected NMOS for ${part}`);
  }
  for (const part of ["AO3401", "SI2301", "BSS84"]) {
    const m = resolveBuiltInModel(makeComp({ ref: "Q1", kind: "transistor", deviceName: part, pins: [makePin("1", "G", "G"), makePin("2", "S", "VCC"), makePin("3", "D", "D")] }));
    assert.equal(m?.id, "PMOS", `Expected PMOS for ${part}`);
  }
  for (const part of ["BZT52C5V1", "1N4733", "ZENER_5V1", "MMSZ5231", "BZX84C5V1"]) {
    const m = resolveBuiltInModel(makeComp({ ref: "ZD1", kind: "diode", deviceName: part, pins: [makePin("1", "K", "K"), makePin("2", "A", "GND")] }));
    assert.equal(m?.id, "ZENER", `Expected ZENER before generic D for ${part}`);
  }
  for (const part of ["AMS1117-3.3", "AMS1117_3.3", "AMS1117-3V3", "AMS1117", "XC6206P332", "ME6211C33", "LDO_3V3", "LDO_3PIN"]) {
    const m = resolveBuiltInModel(makeComp({ ref: "U1", kind: "ic", deviceName: part, pins: [makePin("1", "GND", "GND"), makePin("2", "OUT", "VOUT"), makePin("3", "IN", "VIN")] }));
    assert.equal(m?.id, "LDO_3PIN", `Expected LDO_3PIN for ${part}`);
  }
  // Guard: non-3.3V AMS1117 variant must NOT silently resolve to 3.3V LDO
  const ldo5vModel = resolveBuiltInModel(makeComp({ ref: "U1", kind: "ic", deviceName: "AMS1117-5.0", pins: [makePin("1", "GND", "GND"), makePin("2", "OUT", "VOUT"), makePin("3", "IN", "VIN")] }));
  assert.equal(ldo5vModel, undefined, "AMS1117-5.0 must remain unmodeled instead of silently resolving to 3.3V LDO");

  // SOT-223 pinout (1:GND, 2:OUT, 3:IN) remaps cleanly to SPICE (IN, GND, OUT)
  const ldoComp = makeComp({ ref: "U1", kind: "ic", deviceName: "AMS1117-3.3", pins: [makePin("1", "GND", "GND"), makePin("2", "OUT", "VOUT"), makePin("3", "IN", "VIN")] });
  const ldoDesc = resolveBuiltInModel(ldoComp)!;
  const ldoPins = resolveModelPinOrder(ldoComp, ldoDesc);
  assert.equal(ldoPins.ok, true);
  assert.deepEqual(ldoPins.orderedPins.map((p) => p.pinName), ["IN", "GND", "OUT"]);

  // requirePowerPins guard on LDO_3PIN
  const floatingLdoIr = makeIR([makeComp({ ref: "U1", kind: "ic", deviceName: "AMS1117-3.3", pins: [makePin("1", "GND", "GND"), makePin("2", "OUT", "VOUT"), makePin("3", "IN", undefined)] })]);
  const preFloat = preflightValidate(floatingLdoIr);
  assert.equal(preFloat.ok, false);
  assert.ok(preFloat.diagnostics.some((d) => d.code === "MISSING_POWER_CONNECTION" && d.ref === "U1"));

  await solver.init();
  const nmosDef = loadModelAsset("sg-nmos-generic.subckt");
  const pmosDef = loadModelAsset("sg-pmos-generic.subckt");
  const zenerDef = loadModelAsset("sg-zener-5v1.subckt");
  const ldoDef = loadModelAsset("sg-ldo-3v3.subckt");

  // 2) NMOS physical calibration: Vgs < Vth OFF vs Vgs = 5V ON low Vds drop
  const nmosVdOff = await runOpNode(["NMOS OFF", ".options tnom=25", ".temp 25", nmosDef, "Vdd vdd 0 DC 5", "Vg g 0 DC 0.5", "Rload vdd d 100", "X1 d g 0 SG_NMOS_GENERIC", ".op", ".end"].join("\n"), "v(d)");
  const nmosVdOn = await runOpNode(["NMOS ON", ".options tnom=25", ".temp 25", nmosDef, "Vdd vdd 0 DC 5", "Vg g 0 DC 5", "Rload vdd d 100", "X1 d g 0 SG_NMOS_GENERIC", ".op", ".end"].join("\n"), "v(d)");
  assert.ok(nmosVdOff > 4.95, `Expected NMOS OFF Vd ~ 5V, got ${nmosVdOff}`);
  assert.ok(nmosVdOn < 0.05 && nmosVdOn > 0, `Expected NMOS ON low Vds drop < 50mV, got ${nmosVdOn}`);

  // 3) PMOS physical calibration: Vsg < |Vth| OFF vs Vsg = 5V ON
  const pmosVdOff = await runOpNode(["PMOS OFF", ".options tnom=25", ".temp 25", pmosDef, "Vdd vdd 0 DC 5", "Vg g 0 DC 4.5", "Rload d 0 100", "X1 d g vdd SG_PMOS_GENERIC", ".op", ".end"].join("\n"), "v(d)");
  const pmosVdOn = await runOpNode(["PMOS ON", ".options tnom=25", ".temp 25", pmosDef, "Vdd vdd 0 DC 5", "Vg g 0 DC 0", "Rload d 0 100", "X1 d g vdd SG_PMOS_GENERIC", ".op", ".end"].join("\n"), "v(d)");
  assert.ok(pmosVdOff < 0.05, `Expected PMOS OFF Vd ~ 0V, got ${pmosVdOff}`);
  assert.ok(pmosVdOn > 4.95, `Expected PMOS ON high-side Vd > 4.95V, got ${pmosVdOn}`);

  // 4) ZENER physical calibration: forward ~0.7V, reverse clamp ~5.1V @ 25C, real thermal drift 25C -> 85C
  const zenFwd = await runOpNode(["Zener FWD", ".options tnom=25", ".temp 25", zenerDef, "Vin vin 0 DC 5", "Rlim vin a 430", "X1 a 0 SG_ZENER_5V1", ".op", ".end"].join("\n"), "v(a)");
  const zenRev25 = await runOpNode(["Zener REV 25C", ".options tnom=25", ".temp 25", zenerDef, "Vin vin 0 DC 12", "Rlim vin k 1k", "X1 0 k SG_ZENER_5V1", ".op", ".end"].join("\n"), "v(k)");
  const zenRev85 = await runOpNode(["Zener REV 85C", ".options tnom=25", ".temp 85", zenerDef, "Vin vin 0 DC 12", "Rlim vin k 1k", "X1 0 k SG_ZENER_5V1", ".op", ".end"].join("\n"), "v(k)");
  assert.ok(zenFwd >= 0.6 && zenFwd <= 0.85, `Expected Zener forward Vf ~ 0.7V, got ${zenFwd}`);
  assert.ok(zenRev25 >= 5.0 && zenRev25 <= 5.2, `Expected Zener reverse clamp ~ 5.1V @ 25C, got ${zenRev25}`);
  assert.ok(zenRev85 - zenRev25 >= 0.04 && zenRev85 - zenRev25 <= 0.16, `Expected realistic Zener +tempco drift 25C->85C, got ${((zenRev85 - zenRev25) * 1e3).toFixed(1)} mV`);

  // 5) LDO_3PIN physical calibration: regulated ~3.3V @ Vin=5V & real dropout sag @ Vin=3.6V
  const ldo5v = await runOpNode(["LDO 5V", ".options tnom=25", ".temp 25", ldoDef, "Vin vin 0 DC 5", "X1 vin 0 vout SG_LDO_3V3", "Rload vout 0 100", ".op", ".end"].join("\n"), "v(vout)");
  const ldo3v6 = await runOpNode(["LDO 3.6V dropout", ".options tnom=25", ".temp 25", ldoDef, "Vin vin 0 DC 3.6", "X1 vin 0 vout SG_LDO_3V3", "Rload vout 0 100", ".op", ".end"].join("\n"), "v(vout)");
  assert.ok(Math.abs(ldo5v - 3.3) <= 0.03, `Expected LDO ~3.30V @ Vin=5V, got ${ldo5v}`);
  assert.ok(ldo3v6 >= 2.3 && ldo3v6 <= 2.8, `Expected LDO real dropout sag @ Vin=3.6V (< 3.3+Vdo), got ${ldo3v6}`);
});

test("Stranger Project 1 (01-multisheet-ldo-opamp): 2-sheet topology merge, rotated+mirrored pins, LDO dropout boundary & 2x op-amp gain", async () => {
  const projectPath = join(BENCH_DIR, "01-multisheet-ldo-opamp", "project", "multisheet-ldo-opamp.eprj3");
  const specPath = join(BENCH_DIR, "01-multisheet-ldo-opamp", "spec", "sim-spec.json");

  const parsed = await parseEprj3Project(projectPath);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
  const ir = parsed.circuitIr!;
  assert.equal(ir.project.sheets.length, 2, "Expected 2 schematic sheets (P1 + P2)");
  assert.equal(ir.unconnectedPins.length, 0);

  // Verify cross-sheet VDD_3V3 net merges U1 (P1) and U2 (P2)
  const vddNet = ir.nets.find((n) => n.name === "VDD_3V3");
  assert.ok(vddNet, "Missing cross-sheet VDD_3V3 net");
  assert.ok(vddNet.pins.some((p) => p.ref === "U1"), "VDD_3V3 must include U1 on P1");
  assert.ok(vddNet.pins.some((p) => p.ref === "U2"), "VDD_3V3 must include U2 on P2");

  // Verify rotated + mirrored C2 (rot=90, isMirror=true) matches JLCEDA Pro 4.1.128 (pin 1=GND, pin 2=VDD_3V3)
  const c2 = ir.components.find((c) => c.ref === "C2")!;
  assert.equal(c2.transform.rotationDeg, 90);
  assert.equal(c2.transform.mirrorX, true);
  assert.equal(c2.pins.find((p) => p.pinNumber === "1")?.netName, "GND");
  assert.equal(c2.pins.find((p) => p.pinNumber === "2")?.netName, "VDD_3V3");

  const val = await validateProject(projectPath, { specPath });
  assert.equal(val.ok, true, JSON.stringify(val.diagnostics));
  assert.equal(val.exitCode, 0);
  assert.equal(val.solverCalls, 0);

  const res = await analyzeProject(projectPath, { specPath, mcSamples: 20, concurrency: 2 });
  assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
  assert.equal(res.exitCode, 0);
  assert.equal(res.nominal?.status, "pass");
  const vddVal = res.nominal?.limits.find((l) => l.limitId === "ldo-vout-3v3")?.measuredValue ?? 0;
  const ampVal = res.nominal?.limits.find((l) => l.limitId === "amp-vout-2x")?.measuredValue ?? 0;
  assert.ok(Math.abs(vddVal - 3.3) <= 0.03, `Expected VDD_3V3 ~ 3.3V, got ${vddVal}`);
  assert.ok(Math.abs(ampVal - 2.2) <= 0.05, `Expected VOUT_AMP ~ 2.2V, got ${ampVal}`);
  assert.equal(res.corners?.yield.allPassed, true);
  assert.equal(res.monteCarlo?.yield.allPassed, true);

  // Verify LDO dropout under-voltage boundary found near Vin ~ 4.2-4.3V (supplyScale ~ 0.84-0.86)
  const bnd = res.boundarySearches?.find((b) => b.id === "ldo-dropout-vin-min");
  assert.equal(bnd?.status, "found", JSON.stringify(bnd));
  const iv = bnd?.intervals[0];
  assert.ok(iv && iv.converged);
  assert.ok(iv.lowerBound >= 0.78 && iv.upperBound <= 0.90, `Expected LDO dropout supplyScale in [0.78, 0.90], got [${iv.lowerBound}, ${iv.upperBound}]`);
});

test("Stranger Project 2 (02-mosfet-zener-mixed-gnd): NMOS switching, Zener 5.1V clamp, and non-folding split AGND/DGND", async () => {
  const projectPath = join(BENCH_DIR, "02-mosfet-zener-mixed-gnd", "project", "mosfet-zener-mixed-gnd.eprj3");
  const specPath = join(BENCH_DIR, "02-mosfet-zener-mixed-gnd", "spec", "sim-spec.json");

  const parsed = await parseEprj3Project(projectPath);
  assert.equal(parsed.ok, true);
  const ir = parsed.circuitIr!;
  assert.ok(ir.nets.some((n) => n.name === "DGND"), "DGND net missing");
  assert.ok(ir.nets.some((n) => n.name === "AGND"), "AGND net missing");

  // Verify AGND is NEVER implicitly folded into SPICE node 0 even when R_TIE is opened (isolated)!
  const isolatedSpec: SimSpec = {
    schemaVersion: 1,
    ground: "DGND",
    analysis: { kind: "op" },
    sources: [{ name: "V_BUS", kind: "voltage", posNet: "V_BUS", negNet: "DGND", waveform: { kind: "dc", value: 12 } }],
    substitutions: [{ ref: "R_TIE", kind: "open", reason: "Isolate AGND from DGND" }],
    limits: [{ id: "check-agnd", probe: "v(AGND)", minV: -20, maxV: 20 }],
  };
  const isoCompiled = compileToNetlist(ir, isolatedSpec);
  assert.equal(isoCompiled.ok, true, JSON.stringify(isoCompiled.diagnostics));
  assert.equal(isoCompiled.nodeMap.netToSpice["DGND"], "0");
  assert.notEqual(isoCompiled.nodeMap.netToSpice["AGND"], "0", "Isolated AGND must NEVER be folded to SPICE node 0");

  // Full E2E transient analysis with R_TIE star jumper
  const res = await analyzeProject(projectPath, { specPath, mcSamples: 20, concurrency: 2 });
  assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
  assert.equal(res.exitCode, 0);
  const lim = (id: string) => res.nominal?.limits.find((l) => l.limitId === id)?.measuredValue ?? Number.NaN;
  assert.ok(lim("nmos-off-drain") > 11.8, `Expected NMOS OFF V_DRAIN ~ 12V, got ${lim("nmos-off-drain")}`);
  assert.ok(lim("nmos-on-drain") < 0.05, `Expected NMOS ON V_DRAIN < 50mV, got ${lim("nmos-on-drain")}`);
  assert.ok(lim("zener-clamp-5v1") >= 5.0 && lim("zener-clamp-5v1") <= 5.2, `Expected Zener clamp ~5.1V, got ${lim("zener-clamp-5v1")}`);
  assert.ok(Math.abs(lim("agnd-tie-drop")) < 0.001, `Expected AGND star tie drop < 1mV, got ${lim("agnd-tie-drop")}`);
});

test("Stranger Project 3 (03-dual-opamp-8pin): 8-pin LM358 .ac response, joint worst-case search, and Pareto multi-objective fix", async () => {
  const projectPath = join(BENCH_DIR, "03-dual-opamp-8pin", "project", "dual-opamp-8pin.eprj3");
  const specPath = join(BENCH_DIR, "03-dual-opamp-8pin", "spec", "sim-spec.json");

  const res = await analyzeProject(projectPath, { specPath, mcSamples: 20, concurrency: 2 });
  assert.equal(res.exitCode, 1, `Expected exitCode 1 (hot-corner X7R cutoff fail), got ${res.exitCode}: ${JSON.stringify(res.diagnostics)}`);
  assert.equal(res.nominal?.status, "pass");
  const gainDb = res.nominal?.limits.find((l) => l.limitId === "dual-passband-gain")?.measuredValue ?? 0;
  assert.ok(Math.abs(gainDb - 6.02) <= 0.15, `Expected Stage 2 +6.02 dB gain, got ${gainDb}`);
  assert.ok((res.corners?.yield.failed ?? 0) > 0, "Expected hot-corner X7R failure");

  const jwc = res.jointAnalysis?.worstCaseSearch;
  assert.ok(jwc, "Missing joint worst-case search result");
  assert.equal(jwc.status, "converged", JSON.stringify(jwc));
  assert.equal(jwc.worstCase.status, "fail");
  assert.ok((jwc.worstCase.measuredValue ?? 0) > 1200, `Expected joint worst-case cutoff > 1200 Hz, got ${jwc.worstCase.measuredValue}`);

  const pareto = res.fixProposal?.pareto;
  assert.ok(pareto, "Missing Pareto optimization result");
  assert.ok(pareto.feasibleCount >= 1 && pareto.frontier.length >= 1, `Expected >= 1 feasible Pareto solution, got ${JSON.stringify(pareto)}`);
  assert.ok(pareto.frontier.some((s) => s.passesAll), "Expected Pareto frontier solution passing all corners");
});

test("Stranger Project 4 (04-unmodeled-mcu-reject): 100% honest rejection with exitCode 2, 0 solver calls, and STM32 .subckt template", async () => {
  const projectPath = join(BENCH_DIR, "04-unmodeled-mcu-reject", "project", "unmodeled-mcu-reject.eprj3");
  const specPath = join(BENCH_DIR, "04-unmodeled-mcu-reject", "spec", "sim-spec.json");

  const val = await validateProject(projectPath, { specPath });
  assert.equal(val.ok, false);
  assert.equal(val.exitCode, 2);
  assert.equal(val.solverCalls, 0);
  assert.ok(val.diagnostics.some((d) => d.code === "UNMODELED_COMPONENT" && d.ref === "U2"));
  assert.equal(val.missingModelTemplates.length, 1);
  const tpl = val.missingModelTemplates[0]!;
  assert.equal(tpl.ref, "U2");
  assert.equal(tpl.deviceName, "STM32F103C8T6");
  assert.equal(tpl.pins.length, 8);
  assert.match(tpl.template, /\.subckt\s+STM32F103C8T6/i);
  assert.match(tpl.template, /Pin 1 \[VDD\] -> net VDD_3V3/);
  assert.match(tpl.template, /Pin 5 \[PA0_ADC\] -> net ADC_IN/);

  const ana = await analyzeProject(projectPath, { specPath });
  assert.equal(ana.ok, false);
  assert.equal(ana.status, "invalid");
  assert.equal(ana.exitCode, 2);
  assert.equal(ana.solverCalls, 0);
  assert.equal(ana.missingModelTemplates.length, 1);
});
