import assert from "node:assert/strict";
import test, { after } from "node:test";
import type {
  CircuitIR,
  ComponentIR,
  ComponentPinIR,
  NetIR,
  SimSpec,
} from "../../src/core/index.js";
import { compileToNetlist } from "../../src/spice/compile.js";
import {
  DEFAULT_RESISTOR_TC1_PPM,
  evaluateMlccTempFactor,
  generateSubcktTemplate,
  resolveResistorTc1Ppm,
} from "../../src/spice/models.js";
import { findVariable, validateNetlist } from "../../src/spice/netlist.js";
import type { SpiceSimulationResult, SpiceSolver } from "../../src/spice/types.js";
import { preflightValidate } from "../../src/spice/validate.js";
import { WasmSpiceSolver } from "../../src/spice/wasm-solver.js";

const realSolver = new WasmSpiceSolver({ defaultTimeoutMs: 15_000 });

after(async () => {
  await realSolver.dispose();
});

interface SpySolver extends SpiceSolver {
  getCalls(): number;
}

function createSpySolver(): SpySolver {
  let calls = 0;
  return {
    getCalls: () => calls,
    async init(): Promise<void> {
      calls += 1;
    },
    async run(): Promise<SpiceSimulationResult> {
      calls += 1;
      throw new Error("SpySolver.run should never be invoked on rejected circuits.");
    },
    isReady: () => false,
    getInitInfo: () => "spy",
    async dispose(): Promise<void> {
      // no-op
    },
  };
}

async function compileAndRunGuarded(
  ir: CircuitIR,
  spec: SimSpec,
  solver: SpiceSolver,
  temperatureC = 25
) {
  const compiled = compileToNetlist(ir, spec, { temperatureC });
  if (!compiled.ok || !compiled.netlist) {
    return { compiled, simResult: undefined };
  }
  const simResult = await solver.run(compiled.netlist);
  return { compiled, simResult };
}

function makePin(
  pinNumber: string,
  pinName: string,
  netName?: string,
  options?: {
    connection?: ComponentPinIR["connection"];
    spiceOrder?: number;
  }
): ComponentPinIR {
  const connection: ComponentPinIR["connection"] =
    options?.connection ?? (netName ? "connected" : "floating");
  return {
    pinNumber,
    pinName,
    x: 0,
    y: 0,
    connection,
    ...(netName !== undefined ? { netName } : {}),
    ...(options?.spiceOrder !== undefined ? { spiceOrder: options.spiceOrder } : {}),
  };
}

function makeComponent(
  partial: Partial<ComponentIR> & Pick<ComponentIR, "ref" | "kind" | "pins">
): ComponentIR {
  return {
    uniqueId: partial.uniqueId ?? `uid_${partial.ref}`,
    primitiveId: partial.primitiveId ?? `prim_${partial.ref}`,
    ref: partial.ref,
    sheetId: partial.sheetId ?? "P1",
    sheetName: partial.sheetName ?? "Schematic1/P1",
    kind: partial.kind,
    name: partial.name ?? partial.valueRaw ?? partial.ref,
    valueRaw: partial.valueRaw ?? "",
    attributes: partial.attributes ?? {},
    transform: partial.transform ?? {
      x: 0,
      y: 0,
      rotationDeg: 0,
      mirrorX: false,
      mirrorY: false,
    },
    pins: partial.pins,
    source: partial.source ?? { file: "sch/Schematic1/P1.esch2", line: 10 },
    ...(partial.parsedValue !== undefined ? { parsedValue: partial.parsedValue } : {}),
    ...(partial.deviceName !== undefined ? { deviceName: partial.deviceName } : {}),
    ...(partial.modelName !== undefined ? { modelName: partial.modelName } : {}),
    ...(partial.footprint !== undefined ? { footprint: partial.footprint } : {}),
    ...(partial.tolerance !== undefined ? { tolerance: partial.tolerance } : {}),
    ...(partial.tempcoPpm !== undefined ? { tempcoPpm: partial.tempcoPpm } : {}),
    ...(partial.dielectric !== undefined ? { dielectric: partial.dielectric } : {}),
  };
}

function makeCircuitIR(components: readonly ComponentIR[], projectName = "u03-fixture"): CircuitIR {
  const netMap = new Map<
    string,
    {
      name: string;
      pins: Array<{ ref: string; uniqueId: string; pinNumber: string; pinName: string }>;
    }
  >();

  for (const comp of components) {
    for (const pin of comp.pins) {
      if (pin.connection !== "connected" || !pin.netName) continue;
      const key = pin.netName.trim().toLowerCase();
      let entry = netMap.get(key);
      if (!entry) {
        entry = { name: pin.netName, pins: [] };
        netMap.set(key, entry);
      }
      entry.pins.push({
        ref: comp.ref,
        uniqueId: comp.uniqueId,
        pinNumber: pin.pinNumber,
        pinName: pin.pinName,
      });
    }
  }

  const nets: NetIR[] = [...netMap.values()].map((entry) => {
    const upper = entry.name.toUpperCase();
    return {
      name: entry.name,
      normalizedName: upper,
      isGround: upper === "GND" || upper === "0" || upper === "AGND" || upper === "DGND",
      isPower: upper === "VCC" || upper === "VDD" || upper === "VIN" || upper === "+5V",
      pins: entry.pins,
      labels: [entry.name],
      wireSegments: Math.max(1, entry.pins.length),
    };
  });

  return {
    schemaVersion: 1,
    project: {
      name: projectName,
      manifestPath: `${projectName}.eprj3`,
      rootDir: ".",
      schematicNames: ["Schematic1"],
      sheets: [
        {
          id: "P1",
          name: "Schematic1/P1",
          schematicName: "Schematic1",
          file: "sch/Schematic1/P1.esch2",
          pageIndex: 1,
        },
      ],
    },
    components,
    nets,
    unconnectedPins: [],
    diagnostics: [],
  };
}

function makeBaseDividerCircuit(): CircuitIR {
  return makeCircuitIR([
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "1kΩ",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1kΩ" },
      pins: [makePin("1", "1", "VIN"), makePin("2", "2", "VOUT")],
    }),
    makeComponent({
      ref: "R2",
      kind: "resistor",
      valueRaw: "1kΩ",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1kΩ" },
      pins: [makePin("1", "1", "VOUT"), makePin("2", "2", "GND")],
    }),
  ]);
}

function makeBaseOpSpec(): SimSpec {
  return {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      {
        name: "V1",
        kind: "voltage",
        posNet: "VIN",
        negNet: "GND",
        waveform: { kind: "dc", value: 5 },
      },
    ],
    limits: [{ probe: "v(VOUT)", minV: 2.0, maxV: 3.0 }],
  };
}

test("U03: rejects model pin-order mismatch (NE555, BJT spiceOrder, and custom subckt) with 0 solver calls", async () => {
  const spy = createSpySolver();

  // 1) NE555 with Pin 1 named VCC and Pin 8 named GND (swapped package pins)
  const swapped555Ir = makeCircuitIR([
    makeComponent({
      ref: "U1",
      kind: "ic",
      name: "NE555",
      deviceName: "NE555DR",
      pins: [
        makePin("1", "VCC", "VCC"),
        makePin("2", "TRIG", "NODE_T"),
        makePin("3", "OUT", "OUT"),
        makePin("4", "RESET", "VCC"),
        makePin("5", "CONT", "CTRL"),
        makePin("6", "THRES", "NODE_T"),
        makePin("7", "DISCH", "DIS"),
        makePin("8", "GND", "GND"),
      ],
    }),
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "10k",
      parsedValue: { value: 10_000, unit: "ohm", syntax: "eda", raw: "10k" },
      pins: [makePin("1", "1", "VCC"), makePin("2", "2", "DIS")],
    }),
  ]);
  const spec555: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VCC", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    limits: [{ probe: "v(OUT)", minV: 0, maxV: 5 }],
  };

  const res555 = await compileAndRunGuarded(swapped555Ir, spec555, spy);
  assert.equal(res555.compiled.ok, false);
  assert.equal(res555.compiled.netlist, undefined);
  assert.ok(
    res555.compiled.diagnostics.some((d) => d.code === "MODEL_PIN_MISMATCH" && d.ref === "U1"),
    `Expected MODEL_PIN_MISMATCH on U1, got ${JSON.stringify(res555.compiled.diagnostics)}`
  );

  // 2) NPN BJT with wrong explicit spiceOrder (1=E instead of C)
  const badBjtIr = makeCircuitIR([
    makeComponent({
      ref: "Q1",
      kind: "transistor",
      name: "2N3904",
      deviceName: "2N3904",
      pins: [
        makePin("1", "E", "GND", { spiceOrder: 1 }),
        makePin("2", "B", "VIN", { spiceOrder: 2 }),
        makePin("3", "C", "VOUT", { spiceOrder: 3 }),
      ],
    }),
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "1k",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1k" },
      pins: [makePin("1", "1", "VCC"), makePin("2", "2", "VOUT")],
    }),
  ]);
  const specBjt: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VCC", negNet: "GND", waveform: { kind: "dc", value: 5 } },
      { name: "V2", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 0.7 } },
    ],
    limits: [{ probe: "v(VOUT)", minV: 0, maxV: 5 }],
  };

  const resBjt = await compileAndRunGuarded(badBjtIr, specBjt, spy);
  assert.equal(resBjt.compiled.ok, false);
  assert.ok(resBjt.compiled.diagnostics.some((d) => d.code === "MODEL_PIN_MISMATCH" && d.ref === "Q1"));

  // 3) Custom .subckt substitution with swapped positional pins and no pinMap
  const customBufIr = makeCircuitIR([
    makeComponent({
      ref: "U2",
      kind: "ic",
      name: "MY_BUF",
      pins: [
        makePin("1", "OUT", "VOUT"),
        makePin("2", "IN", "VIN"),
        makePin("3", "GND", "GND"),
      ],
    }),
  ]);
  const specBadSubckt: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 2.5 } },
    ],
    substitutions: [
      {
        ref: "U2",
        kind: "subckt",
        modelName: "MY_BUF",
        subcktDefinition: ".subckt MY_BUF IN OUT GND\nE1 OUT GND IN GND 1\n.ends MY_BUF",
      },
    ],
    limits: [{ probe: "v(VOUT)", minV: 2, maxV: 3 }],
  };

  const resSubckt = await compileAndRunGuarded(customBufIr, specBadSubckt, spy);
  assert.equal(resSubckt.compiled.ok, false);
  assert.ok(
    resSubckt.compiled.diagnostics.some((d) => d.code === "MODEL_PIN_MISMATCH" && d.ref === "U2")
  );
  assert.equal(spy.getCalls(), 0, "Solver must never be called when pin order mismatches");
});

test("U03: rejects unmodeled IC with .subckt template containing real pins/nets (0 solver calls) while skipping explicit fiducial", async () => {
  const spy = createSpySolver();
  const ir = makeCircuitIR([
    makeComponent({
      ref: "U1",
      kind: "ic",
      name: "CUSTOM_PMIC_X99",
      deviceName: "CUSTOM_PMIC_X99",
      source: { file: "sch/Schematic1/P1.esch2", line: 42 },
      pins: [
        makePin("1", "VIN", "VIN"),
        makePin("2", "GND", "GND"),
        makePin("3", "VOUT", "VOUT"),
        makePin("4", "EN", "EN_CTRL"),
      ],
    }),
    makeComponent({
      ref: "FID1",
      kind: "unknown",
      name: "Fiducial_1mm",
      deviceName: "FIDUCIAL",
      pins: [],
    }),
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "10k",
      parsedValue: { value: 10_000, unit: "ohm", syntax: "eda", raw: "10k" },
      pins: [makePin("1", "1", "VIN"), makePin("2", "2", "EN_CTRL")],
    }),
  ]);

  const spec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    limits: [{ probe: "v(VOUT)", minV: 3.0, maxV: 3.6 }],
  };

  const { compiled } = await compileAndRunGuarded(ir, spec, spy);
  assert.equal(compiled.ok, false);
  assert.equal(compiled.netlist, undefined);
  assert.equal(spy.getCalls(), 0);

  const unmodeledDiags = compiled.diagnostics.filter((d) => d.code === "UNMODELED_COMPONENT");
  assert.equal(unmodeledDiags.length, 1, "Only U1 should trigger UNMODELED_COMPONENT, not FID1");
  assert.equal(unmodeledDiags[0]?.ref, "U1");
  assert.deepEqual(unmodeledDiags[0]?.location, { file: "sch/Schematic1/P1.esch2", line: 42 });

  assert.equal(compiled.missingModelTemplates.length, 1);
  const tpl = compiled.missingModelTemplates[0]!;
  assert.equal(tpl.ref, "U1");
  assert.equal(tpl.deviceName, "CUSTOM_PMIC_X99");
  assert.equal(tpl.pins.length, 4);
  assert.match(tpl.template, /\.subckt CUSTOM_PMIC_X99 VIN GND VOUT EN/);
  assert.match(tpl.template, /Pin 1 \[VIN\] -> net VIN/);
  assert.match(tpl.template, /Pin 2 \[GND\] -> net GND/);
  assert.match(tpl.template, /Pin 3 \[VOUT\] -> net VOUT/);
  assert.match(tpl.template, /Pin 4 \[EN\] -> net EN_CTRL/);
  assert.match(tpl.template, /sch\/Schematic1\/P1\.esch2:42/);

  // Direct template helper check
  const directTpl = generateSubcktTemplate(ir.components[0]!);
  assert.equal(directTpl.template, tpl.template);
});

test("U03: rejects missing ground listing all isolated nets with 0 solver calls", async () => {
  const spy = createSpySolver();
  const floatingCircuit = makeCircuitIR([
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "1k",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1k" },
      pins: [makePin("1", "1", "VIN"), makePin("2", "2", "VOUT")],
    }),
    makeComponent({
      ref: "R2",
      kind: "resistor",
      valueRaw: "1k",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1k" },
      pins: [makePin("1", "1", "VOUT"), makePin("2", "2", "RTN")],
    }),
  ]);

  const spec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    limits: [{ probe: "v(VOUT)", minV: 2.0, maxV: 3.0 }],
  };

  const { compiled } = await compileAndRunGuarded(floatingCircuit, spec, spy);
  assert.equal(compiled.ok, false);
  assert.equal(compiled.netlist, undefined);
  assert.equal(spy.getCalls(), 0);

  const gndDiag = compiled.diagnostics.find((d) => d.code === "MISSING_GROUND");
  assert.ok(gndDiag, `Expected MISSING_GROUND, got ${JSON.stringify(compiled.diagnostics)}`);
  assert.deepEqual(gndDiag.details?.isolatedNets, ["VIN", "VOUT", "RTN"]);
  assert.match(gndDiag.message, /VIN/);
  assert.match(gndDiag.message, /VOUT/);
  assert.match(gndDiag.message, /RTN/);
});

test("U03: rejects missing power connection on active IC while honoring explicit-nc on non-power pins (0 solver calls)", async () => {
  const spy = createSpySolver();

  // Active 5-pin LM358 opamp with floating VCC power pin
  const missingPowerIr = makeCircuitIR([
    makeComponent({
      ref: "U1",
      kind: "ic",
      name: "LM358",
      deviceName: "LM358",
      pins: [
        makePin("1", "IN+", "VIN"),
        makePin("2", "IN-", "VOUT"),
        makePin("3", "VCC", undefined, { connection: "floating" }),
        makePin("4", "VEE", "GND"),
        makePin("5", "OUT", "VOUT"),
      ],
    }),
  ]);
  const opampSpec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 1.5 } },
    ],
    limits: [{ probe: "v(VOUT)", minV: 1.4, maxV: 1.6 }],
  };

  const resNoPower = await compileAndRunGuarded(missingPowerIr, opampSpec, spy);
  assert.equal(resNoPower.compiled.ok, false);
  assert.equal(spy.getCalls(), 0);
  assert.ok(
    resNoPower.compiled.diagnostics.some(
      (d) => d.code === "MISSING_POWER_CONNECTION" && d.ref === "U1"
    ),
    `Expected MISSING_POWER_CONNECTION, got ${JSON.stringify(resNoPower.compiled.diagnostics)}`
  );

  // Active NE555 with pin 5 (CONT) explicitly marked NC -> MUST NOT be flagged as FLOATING_NODE
  const explicitNcIr = makeCircuitIR([
    makeComponent({
      ref: "U1",
      kind: "ic",
      name: "NE555",
      deviceName: "NE555",
      pins: [
        makePin("1", "GND", "GND"),
        makePin("2", "TRIG", "NODE_T"),
        makePin("3", "OUT", "OUT"),
        makePin("4", "RESET", "VCC"),
        makePin("5", "CONT", undefined, { connection: "explicit-nc" }),
        makePin("6", "THRES", "NODE_T"),
        makePin("7", "DISCH", "DIS"),
        makePin("8", "VCC", "VCC"),
      ],
    }),
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "10k",
      parsedValue: { value: 10_000, unit: "ohm", syntax: "eda", raw: "10k" },
      pins: [makePin("1", "1", "VCC"), makePin("2", "2", "DIS")],
    }),
    makeComponent({
      ref: "R2",
      kind: "resistor",
      valueRaw: "10k",
      parsedValue: { value: 10_000, unit: "ohm", syntax: "eda", raw: "10k" },
      pins: [makePin("1", "1", "DIS"), makePin("2", "2", "NODE_T")],
    }),
    makeComponent({
      ref: "C1",
      kind: "capacitor",
      valueRaw: "1uF",
      parsedValue: { value: 1e-6, unit: "F", syntax: "eda", raw: "1uF" },
      pins: [makePin("1", "1", "NODE_T"), makePin("2", "2", "GND")],
    }),
  ]);
  const specNc: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VCC", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    limits: [{ probe: "v(OUT)", minV: 0, maxV: 5 }],
  };

  const preflightNc = preflightValidate(explicitNcIr, specNc);
  assert.equal(preflightNc.ok, true, `Unexpected diagnostics: ${JSON.stringify(preflightNc.diagnostics)}`);
  assert.equal(
    preflightNc.diagnostics.some((d) => d.code === "FLOATING_NODE"),
    false,
    "Explicit NC pin must NOT be flagged as FLOATING_NODE"
  );

  // Floating required signal pin -> MUST be flagged as FLOATING_NODE with 0 solver calls
  const floatingSignalIr = makeCircuitIR([
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "1k",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1k" },
      pins: [makePin("1", "1", "VIN"), makePin("2", "2", "GND")],
    }),
    makeComponent({
      ref: "R2",
      kind: "resistor",
      valueRaw: "1k",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1k" },
      pins: [makePin("1", "1", "VIN"), makePin("2", "2", undefined, { connection: "floating" })],
    }),
  ]);
  const resFloat = await compileAndRunGuarded(floatingSignalIr, {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    limits: [{ probe: "v(VIN)", minV: 4.5, maxV: 5.5 }],
  }, spy);
  assert.equal(resFloat.compiled.ok, false);
  assert.ok(resFloat.compiled.diagnostics.some((d) => d.code === "FLOATING_NODE" && d.ref === "R2"));
  assert.equal(spy.getCalls(), 0);
});

test("U03: rejects illegal SPICE directives (.include, .lib, .control, .shell) in substitutions with 0 solver calls", async () => {
  const spy = createSpySolver();
  const ir = makeCircuitIR([
    makeComponent({
      ref: "U1",
      kind: "ic",
      name: "CUSTOM_BUF",
      pins: [
        makePin("1", "IN", "VIN"),
        makePin("2", "OUT", "VOUT"),
        makePin("3", "GND", "GND"),
      ],
    }),
  ]);

  const forbiddenSnippets = [
    ".include /etc/passwd",
    ".inc models/secret.lib",
    ".lib vendor.lib TT",
    ".control\nrun\n.endc",
    ".shell echo injected",
  ];

  for (const snippet of forbiddenSnippets) {
    const spec: SimSpec = {
      schemaVersion: 1,
      ground: "GND",
      analysis: { kind: "op" },
      sources: [
        { name: "V1", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 2.5 } },
      ],
      substitutions: [
        {
          ref: "U1",
          kind: "subckt",
          modelName: "CUSTOM_BUF",
          subcktDefinition: `.subckt CUSTOM_BUF IN OUT GND\n${snippet}\nE1 OUT GND IN GND 1\n.ends CUSTOM_BUF`,
        },
      ],
      limits: [{ probe: "v(VOUT)", minV: 2, maxV: 3 }],
    };

    const { compiled } = await compileAndRunGuarded(ir, spec, spy);
    assert.equal(compiled.ok, false, `Expected rejection for "${snippet}"`);
    assert.equal(compiled.netlist, undefined);
    assert.ok(
      compiled.diagnostics.some((d) => d.code === "UNSAFE_SPICE_DIRECTIVE"),
      `Expected UNSAFE_SPICE_DIRECTIVE for "${snippet}", got ${JSON.stringify(compiled.diagnostics)}`
    );
  }

  assert.equal(spy.getCalls(), 0);
});

test("U03: rejects invalid analysis time/frequency windows and unknown spec references with 0 solver calls", async () => {
  const spy = createSpySolver();
  const ir = makeBaseDividerCircuit();

  const badWindowAnalyses: SimSpec["analysis"][] = [
    { kind: "tran", stepS: 0, stopS: 0.005 },
    { kind: "tran", stepS: -1e-5, stopS: 0.005 },
    { kind: "tran", stepS: 0.005, stopS: 0.005 },
    { kind: "tran", stepS: 0.01, stopS: 0.005 },
    { kind: "tran", stepS: 1e-5, stopS: 0 },
    { kind: "tran", stepS: 1e-5, stopS: -0.001 },
    { kind: "ac", sweep: "dec", points: 10, startHz: 10_000, stopHz: 100 },
  ];

  for (const analysis of badWindowAnalyses) {
    const spec: SimSpec = {
      ...makeBaseOpSpec(),
      analysis,
    };
    const { compiled } = await compileAndRunGuarded(ir, spec, spy);
    assert.equal(compiled.ok, false, `Expected failure for analysis ${JSON.stringify(analysis)}`);
    assert.equal(compiled.netlist, undefined);
    assert.ok(
      compiled.diagnostics.some((d) => d.code === "INVALID_ANALYSIS_WINDOW"),
      `Expected INVALID_ANALYSIS_WINDOW for ${JSON.stringify(analysis)}, got ${JSON.stringify(compiled.diagnostics)}`
    );
  }

  // Unknown component & unknown net references
  const badRefSpec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "NON_EXISTENT_NET", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    switches: [{ ref: "SW_MISSING", state: "closed" }],
    limits: [{ probe: "v(VOUT)", minV: 1, maxV: 4 }],
  };
  const resBadRef = await compileAndRunGuarded(ir, badRefSpec, spy);
  assert.equal(resBadRef.compiled.ok, false);
  assert.ok(
    resBadRef.compiled.diagnostics.filter((d) => d.code === "UNKNOWN_SPEC_REFERENCE").length >= 2
  );
  assert.equal(spy.getCalls(), 0);
});

test("U03: resolves resistor tc1 priority and verifies real 25C vs 85C voltage drift in WasmSpiceSolver", async () => {
  // Priority check: schematic > spec component override > spec default > thick-film default (100 ppm/C)
  const rSchematic = makeComponent({
    ref: "R1",
    kind: "resistor",
    valueRaw: "1kΩ",
    parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1kΩ" },
    tempcoPpm: { value: 2000, source: "schematic" },
    pins: [makePin("1", "1", "VIN"), makePin("2", "2", "VOUT")],
  });
  const rSpecOverride = makeComponent({
    ref: "R2",
    kind: "resistor",
    valueRaw: "1kΩ",
    parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1kΩ" },
    pins: [makePin("1", "1", "VOUT"), makePin("2", "2", "GND")],
  });
  const rDefaultOnly = makeComponent({
    ref: "R3",
    kind: "resistor",
    valueRaw: "10kΩ",
    parsedValue: { value: 10_000, unit: "ohm", syntax: "eda", raw: "10kΩ" },
    pins: [makePin("1", "1", "VOUT"), makePin("2", "2", "GND")],
  });

  const specWithDrift: SimSpec = {
    ...makeBaseOpSpec(),
    temperatureDrift: {
      nominalTempC: 25,
      defaultResistorTc1Ppm: 250,
      components: [
        { ref: "R1", tc1Ppm: 50, source: "spec" },
        { ref: "R2", tc1Ppm: 0, source: "spec" },
      ],
    },
  };

  // Schematic attribute on R1 (2000 ppm/C) takes priority over spec component override (50 ppm/C)
  assert.deepEqual(resolveResistorTc1Ppm(rSchematic, specWithDrift), {
    value: 2000,
    source: "schematic",
  });
  // Spec per-component override on R2 (0 ppm/C) takes priority over spec default (250 ppm/C)
  assert.deepEqual(resolveResistorTc1Ppm(rSpecOverride, specWithDrift), {
    value: 0,
    source: "spec",
  });
  // Spec default on R3 (250 ppm/C)
  assert.deepEqual(resolveResistorTc1Ppm(rDefaultOnly, specWithDrift), {
    value: 250,
    source: "spec",
  });
  // Thick-film fallback when neither schematic nor spec specifies tc1
  assert.deepEqual(resolveResistorTc1Ppm(rDefaultOnly, makeBaseOpSpec()), {
    value: DEFAULT_RESISTOR_TC1_PPM,
    source: "default-class",
  });

  // Compile & simulate real voltage divider with R1 tc1=2000 ppm/C and R2 tc1=0 ppm/C at 25C vs 85C
  const dividerIr = makeCircuitIR([rSchematic, rSpecOverride]);
  const compiled25 = compileToNetlist(dividerIr, specWithDrift, { temperatureC: 25 });
  const compiled85 = compileToNetlist(dividerIr, specWithDrift, { temperatureC: 85 });

  assert.equal(compiled25.ok, true, JSON.stringify(compiled25.diagnostics));
  assert.equal(compiled85.ok, true, JSON.stringify(compiled85.diagnostics));
  assert.ok(compiled25.netlist && compiled85.netlist);
  assert.equal(validateNetlist(compiled25.netlist).valid, true);
  assert.equal(validateNetlist(compiled85.netlist).valid, true);

  assert.match(compiled25.netlist, /\.options tnom=25/i);
  assert.match(compiled25.netlist, /\.temp 25/i);
  assert.match(compiled85.netlist, /\.temp 85/i);
  assert.match(compiled85.netlist, /R1\s+VIN\s+VOUT\s+1000\s+tc1=0\.002/i);
  assert.equal(compiled85.nodeMap.netToSpice["GND"], "0");
  assert.equal(compiled85.elementMap["R1"]?.tc1Ppm, 2000);
  assert.equal(compiled85.elementMap["R1"]?.tc1Source, "schematic");

  const sim25 = await realSolver.run(compiled25.netlist);
  const sim85 = await realSolver.run(compiled85.netlist);
  assert.equal(sim25.dataType, "real");
  assert.equal(sim85.dataType, "real");

  const v25 = findVariable(sim25, "v(vout)")?.values[0];
  const v85 = findVariable(sim85, "v(vout)")?.values[0];
  assert.ok(v25 !== undefined && v85 !== undefined);

  // Analytical: at 25C -> 5 * 1000 / (1000 + 1000) = 2.500000 V
  // at 85C -> R1 = 1000 * (1 + 0.002 * 60) = 1120 Ohm -> 5 * 1000 / 2120 = 2.358491 V
  const expected25 = 2.5;
  const expected85 = (5 * 1000) / (1000 * (1 + 0.002 * 60) + 1000);
  assert.ok(Math.abs(v25 - expected25) <= 1e-3, `Expected v(25C)=${expected25}, got ${v25}`);
  assert.ok(Math.abs(v85 - expected85) <= 1e-3, `Expected v(85C)=${expected85}, got ${v85}`);
  assert.ok(
    v25 - v85 > 0.13,
    `Expected real thermal voltage drop (>0.13V) between 25C and 85C, got v25=${v25}, v85=${v85}`
  );
});

test("U03: expands MLCC C0G/X7R/X5R/Y5V temperature derating and shifts real WASM transient response", async () => {
  // Numerical MLCC curve assertions at -20C, 25C, 85C
  assert.equal(evaluateMlccTempFactor("C0G", 25), 1.0);
  assert.equal(evaluateMlccTempFactor("NP0", 25), 1.0);
  assert.ok(Math.abs(evaluateMlccTempFactor("C0G", -20) - 1.0) < 0.005);
  assert.ok(Math.abs(evaluateMlccTempFactor("C0G", 85) - 1.0) < 0.005);

  assert.equal(evaluateMlccTempFactor("X7R", 25), 1.0);
  assert.ok(Math.abs(evaluateMlccTempFactor("X7R", -20) - 0.95) < 1e-9);
  assert.ok(Math.abs(evaluateMlccTempFactor("X7R", 85) - 0.92) < 1e-9);

  assert.equal(evaluateMlccTempFactor("X5R", 25), 1.0);
  assert.ok(evaluateMlccTempFactor("X5R", 85) < evaluateMlccTempFactor("X7R", 85));
  assert.ok(Math.abs(evaluateMlccTempFactor("X5R", 85) - 0.85) < 1e-9);

  assert.ok(evaluateMlccTempFactor("Y5V", 85) < 0.5);

  // RC low-pass transient circuit with X7R 1uF capacitor
  const rcIr = makeCircuitIR([
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "1kΩ",
      parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1kΩ" },
      tempcoPpm: { value: 0, source: "schematic" },
      pins: [makePin("1", "1", "VIN"), makePin("2", "2", "VOUT")],
    }),
    makeComponent({
      ref: "C1",
      kind: "capacitor",
      valueRaw: "1uF",
      parsedValue: { value: 1e-6, unit: "F", syntax: "eda", raw: "1uF" },
      dielectric: { value: "X7R", source: "schematic" },
      pins: [makePin("1", "1", "VOUT"), makePin("2", "2", "GND")],
    }),
  ]);

  const rcSpec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "tran", stepS: 1e-5, stopS: 0.003, uic: true },
    sources: [
      {
        name: "V1",
        kind: "voltage",
        posNet: "VIN",
        negNet: "GND",
        waveform: {
          kind: "pulse",
          initial: 0,
          pulsed: 5,
          delayS: 0,
          riseS: 1e-6,
          fallS: 1e-6,
          widthS: 0.01,
          periodS: 0.02,
        },
      },
    ],
    limits: [{ probe: "v(VOUT)", atS: 0.001, minV: 3.0, maxV: 3.5 }],
  };

  const cNeg20 = compileToNetlist(rcIr, rcSpec, { temperatureC: -20 });
  const c25 = compileToNetlist(rcIr, rcSpec, { temperatureC: 25 });
  const c85 = compileToNetlist(rcIr, rcSpec, { temperatureC: 85 });

  assert.equal(cNeg20.ok, true);
  assert.equal(c25.ok, true);
  assert.equal(c85.ok, true);
  assert.ok(cNeg20.netlist && c25.netlist && c85.netlist);
  assert.equal(validateNetlist(cNeg20.netlist).valid, true);
  assert.equal(validateNetlist(c25.netlist).valid, true);
  assert.equal(validateNetlist(c85.netlist).valid, true);

  assert.ok(Math.abs((cNeg20.elementMap["C1"]?.effectiveValue ?? 0) - 0.95e-6) < 1e-12);
  assert.ok(Math.abs((c25.elementMap["C1"]?.effectiveValue ?? 0) - 1.0e-6) < 1e-12);
  assert.ok(Math.abs((c85.elementMap["C1"]?.effectiveValue ?? 0) - 0.92e-6) < 1e-12);

  // Run real WASM ngspice transient at 25C vs 85C: smaller C at 85C charges faster at t=1ms
  const sim25 = await realSolver.run(c25.netlist);
  const sim85 = await realSolver.run(c85.netlist);
  assert.equal(sim25.dataType, "real");
  assert.equal(sim85.dataType, "real");

  const sampleAt1ms = (res: Extract<SpiceSimulationResult, { dataType: "real" }>): number => {
    const time = findVariable(res, "time")!.values;
    const vout = findVariable(res, "v(vout)")!.values;
    for (let i = 0; i < time.length - 1; i++) {
      const t0 = time[i]!;
      const t1 = time[i + 1]!;
      if (t0 <= 0.001 && 0.001 <= t1) {
        const frac = (0.001 - t0) / (t1 - t0);
        return vout[i]! + frac * (vout[i + 1]! - vout[i]!);
      }
    }
    throw new Error("1ms sample not found");
  };

  const v1ms25 = sampleAt1ms(sim25);
  const v1ms85 = sampleAt1ms(sim85);
  const expected25 = 5 * (1 - Math.exp(-0.001 / (1000 * 1.0e-6)));
  const expected85 = 5 * (1 - Math.exp(-0.001 / (1000 * 0.92e-6)));

  assert.ok(Math.abs(v1ms25 - expected25) <= 0.02, `25C expected ${expected25}, got ${v1ms25}`);
  assert.ok(Math.abs(v1ms85 - expected85) <= 0.02, `85C expected ${expected85}, got ${v1ms85}`);
  assert.ok(
    v1ms85 > v1ms25 + 0.1,
    `Expected X7R derating at 85C to raise 1ms step voltage (>0.1V), got v25=${v1ms25}, v85=${v1ms85}`
  );
});

test("U03: compiles switches and safe subcircuit substitutions with pinMap and simulates cleanly", async () => {
  const ir = makeCircuitIR([
    makeComponent({
      ref: "SW1",
      kind: "switch",
      name: "SW_SPST",
      pins: [makePin("1", "1", "VIN"), makePin("2", "2", "SW_OUT")],
    }),
    makeComponent({
      ref: "U1",
      kind: "ic",
      name: "UNITY_BUF",
      pins: [
        makePin("1", "GND", "GND"),
        makePin("2", "IN", "SW_OUT"),
        makePin("3", "OUT", "VOUT"),
      ],
    }),
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: "10k",
      parsedValue: { value: 10_000, unit: "ohm", syntax: "eda", raw: "10k" },
      pins: [makePin("1", "1", "SW_OUT"), makePin("2", "2", "GND")],
    }),
  ]);

  const makeSpec = (state: "closed" | "open"): SimSpec => ({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [
      { name: "V1", kind: "voltage", posNet: "VIN", negNet: "GND", waveform: { kind: "dc", value: 3.3 } },
    ],
    switches: [{ ref: "SW1", state, onResistanceOhm: 0.1, offResistanceOhm: 1e9 }],
    substitutions: [
      {
        ref: "U1",
        kind: "subckt",
        modelName: "UNITY_BUF",
        subcktDefinition: [
          ".subckt UNITY_BUF IN OUT GND",
          "E1 OUT GND IN GND 1",
          "Rload OUT GND 100k",
          ".ends UNITY_BUF",
        ].join("\n"),
        pinMap: { "2": "IN", "3": "OUT", "1": "GND" },
      },
    ],
    limits: [{ probe: "v(VOUT)", minV: 0, maxV: 3.5 }],
  });

  const closedCompiled = compileToNetlist(ir, makeSpec("closed"));
  const openCompiled = compileToNetlist(ir, makeSpec("open"));
  assert.equal(closedCompiled.ok, true, JSON.stringify(closedCompiled.diagnostics));
  assert.equal(openCompiled.ok, true, JSON.stringify(openCompiled.diagnostics));
  assert.ok(closedCompiled.netlist && openCompiled.netlist);

  const simClosed = await realSolver.run(closedCompiled.netlist);
  const simOpen = await realSolver.run(openCompiled.netlist);
  assert.equal(simClosed.dataType, "real");
  assert.equal(simOpen.dataType, "real");

  const vClosed = findVariable(simClosed, "v(vout)")?.values[0] ?? -1;
  const vOpen = findVariable(simOpen, "v(vout)")?.values[0] ?? -1;
  assert.ok(Math.abs(vClosed - 3.3) < 0.01, `Expected closed switch v(VOUT) ~ 3.3V, got ${vClosed}`);
  assert.ok(vOpen < 0.001, `Expected open switch v(VOUT) ~ 0V, got ${vOpen}`);
});
