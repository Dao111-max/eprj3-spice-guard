import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractLimitMetric } from "../../src/analysis/metrics.js";
import type {
  CircuitIR,
  ComponentIR,
  ComponentPinIR,
  NetIR,
  SimSpec,
} from "../../src/core/index.js";
import { compileToNetlist } from "../../src/spice/compile.js";
import {
  BUILTIN_SPICE_MODELS,
  getBuiltInModelByName,
  loadModelAsset,
  resolveModelAssetsDir,
} from "../../src/spice/models.js";
import { findVariable } from "../../src/spice/netlist.js";
import type { SpiceSimulationResult } from "../../src/spice/types.js";
import { preflightValidate } from "../../src/spice/validate.js";
import { WasmSpiceSolver } from "../../src/spice/wasm-solver.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");

const solver = new WasmSpiceSolver({ defaultTimeoutMs: 20_000 });

after(async () => {
  await solver.dispose();
});

function makePin(
  pinNumber: string,
  pinName: string,
  netName?: string,
  connection?: ComponentPinIR["connection"]
): ComponentPinIR {
  const conn: ComponentPinIR["connection"] = connection ?? (netName ? "connected" : "floating");
  return {
    pinNumber,
    pinName,
    x: 0,
    y: 0,
    connection: conn,
    ...(netName !== undefined ? { netName } : {}),
  };
}

function makeComponent(
  partial: Partial<ComponentIR> & Pick<ComponentIR, "ref" | "kind" | "pins">
): ComponentIR {
  return {
    uniqueId: partial.uniqueId ?? `uid_${partial.ref}`,
    primitiveId: partial.primitiveId ?? `prim_${partial.ref}`,
    ref: partial.ref,
    sheetId: "P1",
    sheetName: "Schematic1/P1",
    kind: partial.kind,
    name: partial.name ?? partial.valueRaw ?? partial.ref,
    valueRaw: partial.valueRaw ?? "",
    attributes: partial.attributes ?? {},
    transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
    pins: partial.pins,
    source: { file: "sch/Schematic1/P1.esch2", line: 10 },
    ...(partial.parsedValue !== undefined ? { parsedValue: partial.parsedValue } : {}),
    ...(partial.deviceName !== undefined ? { deviceName: partial.deviceName } : {}),
    ...(partial.tempcoPpm !== undefined ? { tempcoPpm: partial.tempcoPpm } : {}),
    ...(partial.dielectric !== undefined ? { dielectric: partial.dielectric } : {}),
  };
}

function makeCircuitIR(components: readonly ComponentIR[], name = "macro-test"): CircuitIR {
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
      isGround: upper === "GND" || upper === "0",
      isPower: upper === "VCC" || upper === "VDD" || upper === "VEE",
      pins: entry.pins,
      labels: [entry.name],
      wireSegments: Math.max(1, entry.pins.length),
    };
  });

  return {
    schemaVersion: 1,
    project: {
      name,
      manifestPath: `${name}.eprj3`,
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

function make555Cmos50Circuit(options: {
  rOhm: number;
  cFarad: number;
  contCapFarad?: number;
  dielectric?: "C0G" | "X5R" | "X7R";
  rTc1Ppm?: number;
}): CircuitIR {
  const components: ComponentIR[] = [
    makeComponent({
      ref: "U1",
      kind: "ic",
      name: "TLC555CD",
      deviceName: "TLC555CD",
      pins: [
        makePin("1", "GND", "GND"),
        makePin("2", "TRIG", "V_RAMP"),
        makePin("3", "OUT", "OUT_555"),
        makePin("4", "RESET", "VCC"),
        options.contCapFarad !== undefined
          ? makePin("5", "CONT", "CONT_555")
          : makePin("5", "CONT", undefined, "explicit-nc"),
        makePin("6", "THRES", "V_RAMP"),
        makePin("7", "DISCH", undefined, "explicit-nc"),
        makePin("8", "VDD", "VCC"),
      ],
    }),
    makeComponent({
      ref: "R1",
      kind: "resistor",
      valueRaw: `${options.rOhm}`,
      parsedValue: { value: options.rOhm, unit: "ohm", syntax: "spice", raw: `${options.rOhm}` },
      ...(options.rTc1Ppm !== undefined
        ? { tempcoPpm: { value: options.rTc1Ppm, source: "schematic" as const } }
        : {}),
      pins: [makePin("1", "1", "OUT_555"), makePin("2", "2", "V_RAMP")],
    }),
    makeComponent({
      ref: "C1",
      kind: "capacitor",
      valueRaw: `${options.cFarad}`,
      parsedValue: { value: options.cFarad, unit: "F", syntax: "spice", raw: `${options.cFarad}` },
      ...(options.dielectric !== undefined
        ? { dielectric: { value: options.dielectric, source: "schematic" as const } }
        : {}),
      pins: [makePin("1", "1", "V_RAMP"), makePin("2", "2", "GND")],
    }),
  ];

  if (options.contCapFarad !== undefined) {
    components.push(
      makeComponent({
        ref: "C2",
        kind: "capacitor",
        valueRaw: `${options.contCapFarad}`,
        parsedValue: {
          value: options.contCapFarad,
          unit: "F",
          syntax: "spice",
          raw: `${options.contCapFarad}`,
        },
        pins: [makePin("1", "1", "CONT_555"), makePin("2", "2", "GND")],
      })
    );
  }

  return makeCircuitIR(components, "ne555-cmos50");
}

function getRealSeries(
  res: SpiceSimulationResult,
  name: string
): readonly number[] {
  assert.equal(res.dataType, "real");
  const variable = findVariable(res, name);
  assert.ok(variable, `Missing variable "${name}" in ${res.variableNames.join(", ")}`);
  return variable.values;
}

function measureMetric(
  sim: SpiceSimulationResult,
  limit: SimSpec["limits"][number],
  nodeMap?: ReturnType<typeof compileToNetlist>["nodeMap"]
): number {
  const withBounds: SimSpec["limits"][number] =
    limit.min !== undefined ||
    limit.max !== undefined ||
    limit.minV !== undefined ||
    limit.maxV !== undefined
      ? limit
      : { ...limit, min: -1e12, max: 1e12 };
  const ev = extractLimitMetric(sim, withBounds, nodeMap);
  assert.ok(
    ev.measuredValue !== undefined && Number.isFinite(ev.measuredValue),
    `Metric extraction failed for ${limit.probe}:${limit.metric ?? "default"}: ${JSON.stringify(ev)}`
  );
  return ev.measuredValue;
}

test("SG_NE555: marks DISCH optional, oscillates in 50% CMOS topology (uic true & false) within <=5% of 2*ln(2)*R*C, and solves fast", async () => {
  const ne555 = getBuiltInModelByName("NE555");
  assert.ok(ne555);
  assert.equal(ne555.assetFile, "sg-ne555.subckt");
  const contPin = ne555.pins.find((p) => p.canonicalName === "CONT");
  const dischPin = ne555.pins.find((p) => p.canonicalName === "DISCH");
  assert.equal(contPin?.optional, true, "NE555 pin 5 CONT must be optional");
  assert.equal(dischPin?.optional, true, "NE555 pin 7 DISCH must be optional");
  assert.ok(ne555.spiceDefinition && !/Eout\s+out_int\s+GND\s+VCC\s+GND\s+0\.5/i.test(ne555.spiceDefinition));

  // Also verify unconnected (floating) DISCH emits only warning (non-blocking), while explicit-nc emits 0 diagnostics
  const ir = make555Cmos50Circuit({ rOhm: 10_000, cFarad: 100e-9, rTc1Ppm: 0 });
  const preflight = preflightValidate(ir);
  assert.equal(preflight.ok, true, JSON.stringify(preflight.diagnostics));
  assert.equal(
    preflight.diagnostics.some((d) => d.code === "FLOATING_NODE"),
    false,
    "Explicit NC CONT/DISCH must not emit FLOATING_NODE"
  );

  const theoryPeriodS = 2 * Math.LN2 * 10_000 * 100e-9; // 1.386294 ms

  // Warm up Worker thread and WASM ngspice module before timing .tran runs
  // so cold-start overhead (especially on Node 20 CI runners) does not pollute latency checks.
  await solver.init();

  for (const uic of [true, false]) {
    const spec: SimSpec = {
      schemaVersion: 1,
      ground: "GND",
      analysis: { kind: "tran", stepS: 5e-6, stopS: 10e-3, uic },
      sources: [
        { name: "VCC", kind: "voltage", posNet: "VCC", negNet: "GND", waveform: { kind: "dc", value: 5 } },
      ],
      limits: [
        {
          id: "period",
          probe: "v(OUT_555)",
          metric: "period",
          windowStartS: 2e-3,
          windowEndS: 10e-3,
          min: 1.0e-3,
          max: 2.0e-3,
        },
        {
          id: "duty",
          probe: "v(OUT_555)",
          metric: "duty-cycle",
          windowStartS: 2e-3,
          windowEndS: 10e-3,
          min: 0.45,
          max: 0.55,
        },
      ],
    };

    const compiled = compileToNetlist(ir, spec, { temperatureC: 25 });
    assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
    assert.ok(compiled.netlist);

    const t0 = performance.now();
    const sim = await solver.run(compiled.netlist);
    const elapsedMs = performance.now() - t0;

    const periodEval = extractLimitMetric(sim, spec.limits[0]!, compiled.nodeMap);
    const dutyEval = extractLimitMetric(sim, spec.limits[1]!, compiled.nodeMap);
    assert.equal(periodEval.status, "pass", `uic=${uic} period eval failed: ${JSON.stringify(periodEval)}`);
    assert.equal(dutyEval.status, "pass", `uic=${uic} duty eval failed: ${JSON.stringify(dutyEval)}`);

    const periodS = periodEval.measuredValue!;
    const duty = dutyEval.measuredValue!;
    const relErr = Math.abs(periodS - theoryPeriodS) / theoryPeriodS;
    assert.ok(
      relErr <= 0.05,
      `NE555 50% CMOS (uic=${uic}): period=${periodS}s vs theory=${theoryPeriodS}s (err=${(relErr * 100).toFixed(2)}%)`
    );
    assert.ok(
      duty >= 0.47 && duty <= 0.53,
      `NE555 50% CMOS (uic=${uic}): expected duty ~0.50, got ${duty}`
    );

    const vOut = getRealSeries(sim, "v(out_555)");
    assert.ok(Math.min(...vOut) < 0.1, `Expected rail-to-rail low < 0.1V, got ${Math.min(...vOut)}`);
    assert.ok(Math.max(...vOut) > 4.9, `Expected rail-to-rail high > 4.9V, got ${Math.max(...vOut)}`);
    assert.ok(
      sim.durationMs < 2000,
      `Expected fast NE555 .tran (solver durationMs <2000ms, uic=${uic}), got ${sim.durationMs.toFixed(1)}ms`
    );
    assert.ok(
      elapsedMs < 2000,
      `Expected fast warm NE555 .tran (wall-clock <2000ms, uic=${uic}), got ${elapsedMs.toFixed(1)}ms`
    );
  }
});

test("SG_NE555: breathing-LED scale (47k/47uF @ 3.7V), classic DISCH astable, active-low RESET, and .temp drift", async () => {
  // 1) Breathing-LED timing scale (R=47k, C=47uF, VCC=3.7V, C_CONT=10nF, DISCH NC)
  const breathIr = make555Cmos50Circuit({
    rOhm: 47_000,
    cFarad: 47e-6,
    contCapFarad: 10e-9,
    dielectric: "X5R",
    rTc1Ppm: 100,
  });
  const breathSpec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "tran", stepS: 0.02, stopS: 14, uic: true },
    sources: [
      { name: "VBAT", kind: "voltage", posNet: "VCC", negNet: "GND", waveform: { kind: "dc", value: 3.7 } },
    ],
    limits: [
      {
        id: "period",
        probe: "v(OUT_555)",
        metric: "period",
        windowStartS: 3.0,
        windowEndS: 14.0,
        min: 1.5,
        max: 4.5,
      },
      {
        id: "duty",
        probe: "v(OUT_555)",
        metric: "duty-cycle",
        windowStartS: 3.0,
        windowEndS: 14.0,
        min: 0.45,
        max: 0.55,
      },
    ],
  };

  const c25 = compileToNetlist(breathIr, breathSpec, { temperatureC: 25 });
  const c85 = compileToNetlist(breathIr, breathSpec, { temperatureC: 85 });
  assert.equal(c25.ok, true);
  assert.equal(c85.ok, true);

  await solver.init();
  const t0 = performance.now();
  const sim25 = await solver.run(c25.netlist!);
  const breathMs = performance.now() - t0;
  const sim85 = await solver.run(c85.netlist!);

  const p25 = measureMetric(sim25, breathSpec.limits[0]!, c25.nodeMap);
  const d25 = measureMetric(sim25, breathSpec.limits[1]!, c25.nodeMap);
  const p85 = measureMetric(sim85, breathSpec.limits[0]!, c85.nodeMap);
  const theoryBreathS = 2 * Math.LN2 * 47_000 * 47e-6; // 3.0623 s

  assert.ok(
    Math.abs(p25 - theoryBreathS) / theoryBreathS <= 0.05,
    `Breathing-LED scale period=${p25.toFixed(4)}s vs theory=${theoryBreathS.toFixed(4)}s`
  );
  assert.ok(d25 >= 0.47 && d25 <= 0.53, `Expected duty ~50%, got ${d25}`);
  assert.ok(
    sim25.durationMs < 2000,
    `Breathing-LED .tran too slow for 200 MC (solver durationMs): ${sim25.durationMs.toFixed(1)}ms`
  );
  assert.ok(
    breathMs < 2000,
    `Breathing-LED .tran too slow for 200 MC (wall-clock): ${breathMs.toFixed(1)}ms`
  );
  // X5R derating (-15% at 85C) + internal 555 drift shortens period significantly at 85C
  assert.ok(
    p85 < p25 * 0.90,
    `Expected X5R + 555 thermal drift to shorten period at 85C: p25=${p25.toFixed(4)}s, p85=${p85.toFixed(4)}s`
  );

  // 2) Intrinsic 555 thermal drift (ideal external R/C with tc1=0)
  const idealIr = make555Cmos50Circuit({ rOhm: 10_000, cFarad: 100e-9, rTc1Ppm: 0 });
  const idealSpec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "tran", stepS: 5e-6, stopS: 10e-3, uic: true },
    sources: [
      { name: "VCC", kind: "voltage", posNet: "VCC", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    limits: [
      {
        id: "period",
        probe: "v(OUT_555)",
        metric: "period",
        windowStartS: 2e-3,
        windowEndS: 10e-3,
        min: 1.0e-3,
        max: 2.0e-3,
      },
    ],
  };
  const simNeg20 = await solver.run(compileToNetlist(idealIr, idealSpec, { temperatureC: -20 }).netlist!);
  const simNom25 = await solver.run(compileToNetlist(idealIr, idealSpec, { temperatureC: 25 }).netlist!);
  const simHot85 = await solver.run(compileToNetlist(idealIr, idealSpec, { temperatureC: 85 }).netlist!);
  const tNeg20 = measureMetric(simNeg20, idealSpec.limits[0]!);
  const tNom25 = measureMetric(simNom25, idealSpec.limits[0]!);
  const tHot85 = measureMetric(simHot85, idealSpec.limits[0]!);
  assert.ok(
    tNeg20 > tNom25 && tNom25 > tHot85,
    `Expected monotonic intrinsic 555 .temp drift: -20C=${tNeg20}, 25C=${tNom25}, 85C=${tHot85}`
  );

  // 3) Classic astable using open-drain DISCH pin 7 (RA=10k, RB=10k, C=100nF -> T=2.0794ms, duty=66.7%)
  const sgNe555 = loadModelAsset("sg-ne555.subckt");
  const classicNet = [
    "NE555 classic DISCH astable",
    ".options tnom=25",
    ".temp 25",
    sgNe555,
    "Vcc vcc 0 DC 5",
    "X1 0 vcap out vcc nc_cont vcap disch vcc SG_NE555",
    "Ra vcc disch 10k",
    "Rb disch vcap 10k",
    "C1 vcap 0 100n",
    ".tran 5u 12m uic",
    ".end",
  ].join("\n");
  const simClassic = await solver.run(classicNet);
  const classicPeriod = measureMetric(simClassic, {
    probe: "v(out)",
    metric: "period",
    windowStartS: 3e-3,
    windowEndS: 12e-3,
  });
  const classicDuty = measureMetric(simClassic, {
    probe: "v(out)",
    metric: "duty-cycle",
    windowStartS: 3e-3,
    windowEndS: 12e-3,
  });
  const theoryClassic = Math.LN2 * (10_000 + 2 * 10_000) * 100e-9; // 2.0794 ms
  assert.ok(
    Math.abs(classicPeriod - theoryClassic) / theoryClassic <= 0.05,
    `Classic DISCH astable period=${classicPeriod}s vs theory=${theoryClassic}s`
  );
  assert.ok(
    Math.abs(classicDuty - 2 / 3) <= 0.03,
    `Classic DISCH astable duty=${classicDuty} vs theory=0.6667`
  );

  // 4) Active-low RESET=0 holds OUT low and DISCH conducting
  const resetNet = [
    "NE555 active-low RESET",
    ".options tnom=25",
    ".temp 25",
    sgNe555,
    "Vcc vcc 0 DC 5",
    "X1 0 vramp out 0 nc_cont vramp disch vcc SG_NE555",
    "R1 out vramp 10k",
    "C1 vramp 0 100n",
    "Rpu vcc disch 1k",
    ".tran 5u 4m uic",
    ".end",
  ].join("\n");
  const simReset = await solver.run(resetNet);
  const vOutRst = getRealSeries(simReset, "v(out)");
  const vDisRst = getRealSeries(simReset, "v(disch)");
  assert.ok(Math.max(...vOutRst) < 0.05, `Expected RESET=0 to hold OUT low, max=${Math.max(...vOutRst)}`);
  assert.ok(vDisRst[vDisRst.length - 1]! < 0.2, `Expected RESET=0 to pull DISCH low, got ${vDisRst[vDisRst.length - 1]}`);
});

test("SG_NE555: immune to trapezoidal period-2 latch lockup across coarse timesteps (dt=10-20ms) and dense R6/C5 sweeps", async () => {
  // Regression guard for Case 1 mc-0016 & hot-corner sweeps (R6=24k..82k @ 85C, C5=37.6uF..40.375uF)
  const sgNe555 = loadModelAsset("sg-ne555.subckt");
  const sgNpn = loadModelAsset("sg-npn-generic.model");
  const sgLed = loadModelAsset("sg-led-generic.model");

  const runBreathingCase = async (r6Ohm: number, c5F: number, tempC: number, stepS: number) => {
    const net = [
      `NE555 trap-immunity R6=${r6Ohm} C5=${c5F} T=${tempC} dt=${stepS}`,
      ".options tnom=25",
      `.temp ${tempC}`,
      sgNe555,
      sgNpn,
      sgLed,
      "Vcc vcc 0 DC 3.7",
      "X1 0 vramp out vcc cont vramp nc_disch vcc SG_NE555",
      "C3 vcc 0 100n",
      "C4 cont 0 10n",
      `R6 out vramp ${r6Ohm} tc1=1e-4`,
      `C5 vramp 0 ${c5F}`,
      "Q1 vcc vramp vbuf SG_NPN_GENERIC",
      "R7 vbuf 0 10k",
      "R8 vbuf q2b 4.7k",
      "Q2 led_k q2b q2e SG_NPN_GENERIC",
      "R9 q2e 0 100",
      "Dled led_a led_k SG_LED_GENERIC",
      "R10 vcc led_a 22",
      `.tran ${stepS} 20 uic`,
      ".end",
    ].join("\n");
    const sim = await solver.run(net);
    const periodS = measureMetric(sim, {
      probe: "v(out)",
      metric: "period",
      windowStartS: 4,
      windowEndS: 20,
      min: 0.5,
      max: 10,
    });
    const vOut = getRealSeries(sim, "v(out)");
    const swing = Math.max(...vOut) - Math.min(...vOut);
    const idealRcPeriod = 2 * Math.LN2 * r6Ohm * c5F;
    const relErr = Math.abs(periodS - idealRcPeriod) / idealRcPeriod;
    assert.ok(
      swing > 3.5,
      `Latch lockup (collapsed swing=${swing.toFixed(3)}V) at R6=${r6Ohm}, C5=${c5F}, T=${tempC}, dt=${stepS}`
    );
    assert.ok(
      relErr <= 0.05,
      `Period drift/lockup at R6=${r6Ohm}, C5=${c5F}, T=${tempC}, dt=${stepS}: T=${periodS.toFixed(4)}s vs ideal=${idealRcPeriod.toFixed(4)}s (err=${(relErr * 100).toFixed(2)}%)`
    );
  };

  // Exact mc-0016 repro + hot-corner R6 sweep across dt=0.02 and dt=0.01
  await runBreathingCase(46703.44, 40.375e-6, 25, 0.02);
  for (const stepS of [0.02, 0.01]) {
    for (const r6 of [24_000, 27_000, 33_000, 36_000, 47_000, 62_000, 82_000]) {
      await runBreathingCase(r6, 37.6e-6, 85, stepS);
    }
  }
});

test("SG_TL431: shunt regulation (~2.495V Vref), unidirectional clamp (no reverse sourcing or K<A), .temp drift, .dc, and .tran load-step", async () => {
  const tl431 = getBuiltInModelByName("TL431");
  assert.ok(tl431);
  assert.equal(tl431.assetFile, "sg-tl431.subckt");
  const sgTl431 = loadModelAsset("sg-tl431.subckt");

  // 1) Regulated shunt output & monotonic .temp drift (-20C, 25C, 85C)
  const runRegAtTemp = async (tempC: number) => {
    const net = [
      `TL431 regulation @ ${tempC}C`,
      ".options tnom=25",
      `.temp ${tempC}`,
      sgTl431,
      "Vcc vcc 0 DC 12",
      "Rbias vcc vout 470",
      "Rtop vout vref 10k",
      "Rbot vref 0 10k",
      "Rload vout 0 1k",
      "X1 vref 0 vout SG_TL431",
      ".op",
      ".end",
    ].join("\n");
    const sim = await solver.run(net);
    return {
      vref: getRealSeries(sim, "v(vref)")[0]!,
      vout: getRealSeries(sim, "v(vout)")[0]!,
    };
  };

  const rNeg20 = await runRegAtTemp(-20);
  const r25 = await runRegAtTemp(25);
  const r85 = await runRegAtTemp(85);

  assert.ok(Math.abs(r25.vref - 2.495) <= 0.005, `Expected Vref(25C) ~ 2.495V, got ${r25.vref}`);
  assert.ok(r25.vout >= 4.98 && r25.vout <= 5.04, `Expected regulated Vout(25C) ~ 5.01V, got ${r25.vout}`);
  assert.ok(
    rNeg20.vref > r25.vref && r25.vref > r85.vref,
    `Expected monotonic TL431 Vref temp drift: -20C=${rNeg20.vref}, 25C=${r25.vref}, 85C=${r85.vref}`
  );
  const totalVrefDriftV = rNeg20.vref - r85.vref;
  assert.ok(
    totalVrefDriftV >= 0.015 && totalVrefDriftV <= 0.045,
    `Expected realistic TL431 Vref drift (15..45 mV over -20..85C), got ${(totalVrefDriftV * 1e3).toFixed(2)}mV`
  );

  // 2) Unidirectional clamp under heavy-load dropout (V(REF) < Vref -> NO negative shunt sourcing!)
  const dropoutNet = [
    "TL431 heavy-load dropout unidirectional check",
    ".options tnom=25",
    ".temp 25",
    sgTl431,
    "Vcc vcc 0 DC 12",
    "Rbias vcc vout 470",
    "Rtop vout vref 10k",
    "Rbot vref 0 10k",
    "Rload vout 0 100",
    "Vmeas vout k_node DC 0",
    "X1 vref 0 k_node SG_TL431",
    ".op",
    ".end",
  ].join("\n");
  const simDrop = await solver.run(dropoutNet);
  const voutDrop = getRealSeries(simDrop, "v(vout)")[0]!;
  const vrefDrop = getRealSeries(simDrop, "v(vref)")[0]!;
  assert.equal(simDrop.dataType, "real");
  const ikVar = findVariable(simDrop, "i(vmeas)") ?? findVariable(simDrop, "vmeas#branch");
  assert.ok(ikVar, `Missing cathode current probe in ${simDrop.variableNames.join(", ")}`);
  const ikA = ikVar.values[0]!;

  const rLoadEff = 1 / (1 / 100 + 1 / 20_000);
  const expectedPassiveVout = (12 * rLoadEff) / (470 + rLoadEff);
  assert.ok(vrefDrop < 2.0, `Expected V(REF) < Vref in dropout, got ${vrefDrop}`);
  assert.ok(ikA >= 0 && ikA < 5e-6, `Expected unidirectional off-state Ik in [0, 5uA), got ${ikA}A`);
  assert.ok(
    Math.abs(voutDrop - expectedPassiveVout) < 0.005,
    `Expected passive dropout Vout=${expectedPassiveVout.toFixed(4)}V, got ${voutDrop.toFixed(4)}V`
  );

  // 3) Cathode never pulled below anode even if V(REF) > Vref while K has no positive pullup
  const noNegKNet = [
    "TL431 cathode never below anode",
    ".options tnom=25",
    ".temp 25",
    sgTl431,
    "Vref_ext vref 0 DC 4",
    "Rk 0 k_node 1k",
    "X1 vref 0 k_node SG_TL431",
    ".op",
    ".end",
  ].join("\n");
  const simNoNeg = await solver.run(noNegKNet);
  const vkNoNeg = getRealSeries(simNoNeg, "v(k_node)")[0]!;
  assert.ok(vkNoNeg >= -1e-6, `TL431 must never pull K below A: got V(K)=${vkNoNeg}V`);

  // 4) Clean .dc sweep & .tran load-step convergence
  const dcNet = [
    "TL431 DC line sweep",
    ".options tnom=25",
    ".temp 25",
    sgTl431,
    "Vin vin 0 DC 0",
    "Rbias vin vout 470",
    "Rtop vout vref 10k",
    "Rbot vref 0 10k",
    "Rload vout 0 1k",
    "X1 vref 0 vout SG_TL431",
    ".dc Vin 0 12 0.5",
    ".end",
  ].join("\n");
  const simDc = await solver.run(dcNet);
  const vDc = getRealSeries(simDc, "v(vout)");
  assert.ok(simDc.numPoints >= 20);
  assert.ok(vDc[0]! >= -1e-6 && vDc[0]! < 0.01, `Expected ~0V at Vin=0, got ${vDc[0]}`);
  assert.ok(
    Math.abs(vDc[vDc.length - 1]! - r25.vout) < 0.005,
    `Expected .dc Vin=12V to match .op (${r25.vout}), got ${vDc[vDc.length - 1]}`
  );

  const tranNet = [
    "TL431 tran load step",
    ".options tnom=25",
    ".temp 25",
    sgTl431,
    "Vcc vcc 0 DC 12",
    "Rbias vcc vout 470",
    "Rtop vout vref 10k",
    "Rbot vref 0 10k",
    "Rload vout 0 1k",
    "Cout vout 0 100n",
    "Istep vout 0 PULSE(0 10m 1m 10u 10u 2m 5m)",
    "X1 vref 0 vout SG_TL431",
    ".tran 10u 5m",
    ".end",
  ].join("\n");
  const simTran = await solver.run(tranNet);
  const vTran = getRealSeries(simTran, "v(vout)");
  assert.ok(vTran.every((v) => Number.isFinite(v) && v >= 0 && v <= 12));
  assert.ok(
    Math.abs(vTran[vTran.length - 1]! - r25.vout) < 0.02,
    `Expected .tran load-step to recover near ${r25.vout}V, final=${vTran[vTran.length - 1]}`
  );
});

test("SG_OPAMP_5PIN & SG_OPAMP_DUAL_8PIN: 1 MHz GBW, rail clamping in .tran, and Sallen-Key .ac analytical match across -20C..85C", async () => {
  const sgOpamp5 = loadModelAsset("sg-opamp-5pin.subckt");
  const sgOpamp8 = loadModelAsset("sg-opamp-dual-8pin.subckt");

  // 1) Open-loop 1 MHz GBW verification
  const olNet = [
    "Opamp open-loop GBW",
    ".options tnom=25",
    ".temp 25",
    sgOpamp5,
    "Vcc vcc 0 DC 5",
    "Vee vee 0 DC -5",
    "Vin inp 0 DC 0 AC 1",
    "Rfb out inn 1G",
    "Cfb inn 0 1",
    "X1 inp inn vcc vee out SG_OPAMP_5PIN",
    ".ac dec 25 1 10meg",
    ".end",
  ].join("\n");
  const olSim = await solver.run(olNet);
  const gain1Hz = measureMetric(olSim, { probe: "v(out)", metric: "gain-db", atHz: 1 });
  const gain10Hz = measureMetric(olSim, { probe: "v(out)", metric: "gain-db", atHz: 10 });
  const gain1kHz = measureMetric(olSim, { probe: "v(out)", metric: "gain-db", atHz: 1_000 });
  const gain1MHz = measureMetric(olSim, { probe: "v(out)", metric: "gain-db", atHz: 1_000_000 });

  assert.ok(Math.abs(gain1Hz - 100) <= 0.5, `Expected ~100 dB @ 1Hz, got ${gain1Hz.toFixed(2)} dB`);
  assert.ok(Math.abs(gain10Hz - 97) <= 0.5, `Expected ~97 dB (-3dB pole) @ 10Hz, got ${gain10Hz.toFixed(2)} dB`);
  assert.ok(Math.abs(gain1kHz - 60) <= 0.5, `Expected ~60 dB @ 1kHz, got ${gain1kHz.toFixed(2)} dB`);
  assert.ok(Math.abs(gain1MHz - 0) <= 0.5, `Expected ~0 dB (1 MHz GBW) @ 1MHz, got ${gain1MHz.toFixed(2)} dB`);

  // 2) 2nd-order Sallen-Key Butterworth LPF (unity gain, fc = 1000 Hz) across -20C, 25C, 85C
  // Analytical: R1=R2=10k, C1=22.5079nF, C2=11.2540nF -> fc = 1/(2*pi*R*sqrt(C1*C2)) = 1000.0 Hz, Q = 1/sqrt(2)
  for (const tempC of [-20, 25, 85]) {
    const skNet = [
      `Sallen-Key Butterworth 1kHz @ ${tempC}C`,
      ".options tnom=25",
      `.temp ${tempC}`,
      sgOpamp5,
      "Vcc vcc 0 DC 5",
      "Vin vin 0 DC 2.5 AC 1",
      "R1 vin n1 10k",
      "R2 n1 inp 10k",
      "C1 n1 out 22.5079n",
      "C2 inp 0 11.2540n",
      "X1 inp out vcc 0 out SG_OPAMP_5PIN",
      ".ac dec 50 10 100k",
      ".end",
    ].join("\n");
    const skSim = await solver.run(skNet);
    const fc = measureMetric(skSim, { probe: "v(out)", metric: "cutoff-hz" });
    const dcGain = measureMetric(skSim, { probe: "v(out)", metric: "gain-db", atHz: 10 });
    const gain1k = measureMetric(skSim, { probe: "v(out)", metric: "gain-db", atHz: 1_000 });
    const phase1k = measureMetric(skSim, { probe: "v(out)", metric: "phase-deg", atHz: 1_000 });

    assert.ok(
      Math.abs(fc - 1000) / 1000 <= 0.01,
      `Sallen-Key (${tempC}C) fc=${fc.toFixed(2)}Hz deviates >1% from analytical 1000Hz`
    );
    assert.ok(Math.abs(dcGain - 0) <= 0.05, `Sallen-Key (${tempC}C) passband gain=${dcGain.toFixed(4)}dB`);
    assert.ok(
      Math.abs(gain1k - -3.0103) <= 0.1,
      `Sallen-Key (${tempC}C) @1kHz gain=${gain1k.toFixed(3)}dB vs analytical -3.010dB`
    );
    assert.ok(
      Math.abs(phase1k - -90) <= 1.5,
      `Sallen-Key (${tempC}C) @1kHz phase=${phase1k.toFixed(2)}deg vs analytical -90deg`
    );
  }

  // 3) Supply-rail saturation clamping in .tran (VCC=5V, VEE=0V, input sweeps -3V..+8V)
  const clampNet = [
    "Opamp rail clamp tran",
    ".options tnom=25",
    ".temp 25",
    sgOpamp5,
    "Vcc vcc 0 DC 5",
    "Vin vin 0 SIN(2.5 5.5 1k)",
    "X1 vin out vcc 0 out SG_OPAMP_5PIN",
    "Rload out 0 10k",
    ".tran 5u 2m",
    ".end",
  ].join("\n");
  const clampSim = await solver.run(clampNet);
  const vClamp = getRealSeries(clampSim, "v(out)");
  const vMin = Math.min(...vClamp);
  const vMax = Math.max(...vClamp);
  assert.ok(vMin >= 0 && vMin < 0.15, `Expected low rail clamp in [0, 0.15V), got ${vMin.toFixed(4)}V`);
  assert.ok(vMax <= 5.0 && vMax > 4.8, `Expected high rail clamp in (4.8, 5.0V], got ${vMax.toFixed(4)}V`);

  // 4) Dual 8-pin opamp: Channel A = Sallen-Key 1kHz LPF, Channel B = independent follower, plus coexistence with 5-pin
  const dualNet = [
    "Dual 8-pin + Single 5-pin coexistence",
    ".options tnom=25",
    ".temp 25",
    sgOpamp5,
    sgOpamp8,
    "Vcc vcc 0 DC 5",
    "Vina vina 0 DC 2.5 AC 1",
    "Vinb vinb 0 DC 3.6",
    "R1 vina n1 10k",
    "R2 n1 inpa 10k",
    "C1 n1 outa 22.5079n",
    "C2 inpa 0 11.2540n",
    "Xdual outa outa inpa 0 vinb outb outb vcc SG_OPAMP_DUAL_8PIN",
    "Xsingle vinb outc vcc 0 outc SG_OPAMP_5PIN",
    ".ac dec 40 10 100k",
    ".end",
  ].join("\n");
  const dualAc = await solver.run(dualNet);
  const dualFc = measureMetric(dualAc, { probe: "v(outa)", metric: "cutoff-hz" });
  assert.ok(Math.abs(dualFc - 1000) / 1000 <= 0.01, `Dual opamp Ch A Sallen-Key fc=${dualFc.toFixed(2)}Hz`);

  const dualOp = await solver.run(dualNet.replace(".ac dec 40 10 100k", ".op"));
  assert.ok(Math.abs(getRealSeries(dualOp, "v(outa)")[0]! - 2.5) < 0.005);
  assert.ok(Math.abs(getRealSeries(dualOp, "v(outb)")[0]! - 3.6) < 0.005);
  assert.ok(Math.abs(getRealSeries(dualOp, "v(outc)")[0]! - 3.6) < 0.005);
});

test("Externalized model assets: loads from assets/models/ in dev and self-contained dist/assets/models/ in isolated dist/", () => {
  const devAssetsDir = resolveModelAssetsDir();
  assert.equal(resolve(devAssetsDir), resolve(REPO_ROOT, "assets", "models"));

  const modelsWithAssets = BUILTIN_SPICE_MODELS.filter((m) => m.assetFile !== undefined);
  assert.equal(modelsWithAssets.length, 12, "Expected all 12 built-in SPICE definitions externalized as asset files");
  for (const model of modelsWithAssets) {
    assert.ok(model.spiceDefinition && model.spiceDefinition.length > 0, `Empty definition for ${model.id}`);
    assert.match(model.spiceDefinition, /Source attribution:/i, `Missing attribution comment in ${model.assetFile}`);
    const loaded = loadModelAsset(model.assetFile!);
    assert.equal(loaded, model.spiceDefinition);
  }

  // Verify built dist/ artifacts and self-contained loading with ZERO src/ or repo assets/ dependency
  const distDir = join(REPO_ROOT, "dist");
  const distIndex = join(distDir, "index.js");
  assert.ok(existsSync(distIndex), "dist/index.js not found — run 'npm run build' before running tests");
  assert.ok(existsSync(join(distDir, "assets", "models", "manifest.json")), "dist/assets/models/manifest.json missing");
  assert.ok(existsSync(join(distDir, "schemas", "sim-spec.v1.schema.json")), "dist/schemas/sim-spec.v1.schema.json missing");
  assert.ok(existsSync(join(distDir, "schemas", "result.v1.schema.json")), "dist/schemas/result.v1.schema.json missing");

  const tempRoot = mkdtempSync(join(tmpdir(), "spice-guard-dist-isolated-"));
  try {
    const isolatedDist = join(tempRoot, "dist");
    cpSync(distDir, isolatedDist, { recursive: true });

    const isolatedIndexUrl = pathToFileURL(join(isolatedDist, "index.js")).href;
    const probeScript = [
      `const mod = await import(${JSON.stringify(isolatedIndexUrl)});`,
      `const dir = mod.resolveModelAssetsDir();`,
      `const ne555 = mod.getBuiltInModelByName("NE555");`,
      `const tl431 = mod.getBuiltInModelByName("TL431");`,
      `const op5 = mod.getBuiltInModelByName("OPAMP_5PIN");`,
      `const op8 = mod.getBuiltInModelByName("OPAMP_DUAL_8PIN");`,
      `console.log(JSON.stringify({`,
      `  dir,`,
      `  dischOptional: ne555?.pins.find(p => p.canonicalName === "DISCH")?.optional ?? false,`,
      `  ne555Len: ne555?.spiceDefinition?.length ?? 0,`,
      `  tl431Len: tl431?.spiceDefinition?.length ?? 0,`,
      `  op5Len: op5?.spiceDefinition?.length ?? 0,`,
      `  op8Len: op8?.spiceDefinition?.length ?? 0,`,
      `}));`,
    ].join("\n");

    const res = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      cwd: tempRoot,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `Isolated dist/ import failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as {
      dir: string;
      dischOptional: boolean;
      ne555Len: number;
      tl431Len: number;
      op5Len: number;
      op8Len: number;
    };
    assert.equal(
      resolve(parsed.dir),
      resolve(isolatedDist, "assets", "models"),
      `Isolated dist/ must resolve assets from dist/assets/models, got ${parsed.dir}`
    );
    assert.equal(parsed.dischOptional, true);
    assert.ok(parsed.ne555Len > 500);
    assert.ok(parsed.tl431Len > 300);
    assert.ok(parsed.op5Len > 300);
    assert.ok(parsed.op8Len > 500);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
