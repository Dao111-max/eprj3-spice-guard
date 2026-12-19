import assert from "node:assert/strict";
import test from "node:test";
import type {
  CaseEvaluation,
  CaseStatus,
  CircuitIR,
  ComponentIR,
  LimitSpec,
  MonteCarloSpec,
  SimSpec,
} from "../../src/core/index.js";
import type { CompiledNodeMap } from "../../src/spice/compile.js";
import type { SpiceComplexNumber, SpiceSimulationResult } from "../../src/spice/types.js";
import {
  DEFAULT_MAX_CORNER_CASES,
  DEFAULT_MAX_MONTE_CARLO_SAMPLES,
  MONTE_CARLO_ALGORITHM_VERSION,
  createNominalPlan,
  expandCornerPlans,
  generateMonteCarloPlans,
  resolveLoadResistorRef,
} from "../../src/analysis/sampling.js";
import {
  computeCpk,
  computeMetricDistributionStats,
  computePercentileAscending,
  computeYieldStats,
  createFailedCaseEvaluation,
  evaluateCase,
  extractLimitMetric,
  resolveProbeValues,
  summarizeCasesToCornerSummary,
  summarizeCasesToMonteCarloSummary,
} from "../../src/analysis/metrics.js";

function makeComponent(partial: {
  ref: string;
  kind: ComponentIR["kind"];
  value: number;
  unit?: "ohm" | "F" | "H" | "V";
  tolerance?: number;
  pins?: Array<{ pinNumber: string; pinName: string; netName: string }>;
}): ComponentIR {
  const unit = partial.unit ?? (partial.kind === "capacitor" ? "F" : "ohm");
  return {
    uniqueId: `uid-${partial.ref}`,
    primitiveId: `prim-${partial.ref}`,
    ref: partial.ref,
    sheetId: "S1",
    sheetName: "Sheet1",
    kind: partial.kind,
    name: partial.ref,
    valueRaw: `${partial.value}`,
    parsedValue: {
      value: partial.value,
      unit,
      syntax: "eda",
      raw: `${partial.value}`,
    },
    ...(partial.tolerance !== undefined
      ? { tolerance: { value: partial.tolerance, source: "schematic" as const } }
      : {}),
    attributes: {},
    transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
    pins: (partial.pins ?? []).map((p, idx) => ({
      pinNumber: p.pinNumber,
      pinName: p.pinName,
      x: idx * 10,
      y: 0,
      netName: p.netName,
      connection: "connected" as const,
    })),
    source: { file: "sch/P1.esch2", line: 10 },
  };
}

function makeDividerIr(extraComponents: readonly ComponentIR[] = []): CircuitIR {
  const r1 = makeComponent({
    ref: "R1",
    kind: "resistor",
    value: 1000,
    tolerance: 0.01,
    pins: [
      { pinNumber: "1", pinName: "1", netName: "VIN" },
      { pinNumber: "2", pinName: "2", netName: "OUT" },
    ],
  });
  const r2 = makeComponent({
    ref: "R2",
    kind: "resistor",
    value: 1000,
    tolerance: 0.05,
    pins: [
      { pinNumber: "1", pinName: "1", netName: "OUT" },
      { pinNumber: "2", pinName: "2", netName: "GND" },
    ],
  });
  const components = [r1, r2, ...extraComponents];
  return {
    schemaVersion: 1,
    project: {
      name: "divider-load",
      manifestPath: "divider-load.eprj3",
      rootDir: ".",
      schematicNames: ["Schematic1"],
      sheets: [{ id: "S1", name: "Sheet1", schematicName: "Schematic1", file: "sch/P1.esch2" }],
    },
    components,
    nets: [
      {
        name: "VIN",
        normalizedName: "VIN",
        isGround: false,
        isPower: true,
        pins: [{ ref: "R1", uniqueId: "uid-R1", pinNumber: "1", pinName: "1" }],
        labels: ["VIN"],
        wireSegments: 1,
      },
      {
        name: "OUT",
        normalizedName: "OUT",
        isGround: false,
        isPower: false,
        pins: [
          { ref: "R1", uniqueId: "uid-R1", pinNumber: "2", pinName: "2" },
          { ref: "R2", uniqueId: "uid-R2", pinNumber: "1", pinName: "1" },
        ],
        labels: ["OUT"],
        wireSegments: 1,
      },
      {
        name: "GND",
        normalizedName: "GND",
        isGround: true,
        isPower: false,
        pins: [{ ref: "R2", uniqueId: "uid-R2", pinNumber: "2", pinName: "2" }],
        labels: ["GND"],
        wireSegments: 1,
      },
    ],
    unconnectedPins: [],
    diagnostics: [],
  };
}

function makeRealSimResult(
  analysis: "tran" | "dc" | "op",
  variables: ReadonlyArray<{ name: string; type: "time" | "voltage" | "current" | "notype"; values: number[] }>
): SpiceSimulationResult {
  const numPoints = variables[0]?.values.length ?? 0;
  return {
    header: `Synthetic ${analysis}`,
    analysis,
    numVariables: variables.length,
    numPoints,
    variableNames: variables.map((v) => v.name),
    dataType: "real",
    data: variables.map((v) => ({ name: v.name, type: v.type, values: [...v.values] })),
    info: "",
    errors: [],
    durationMs: 2.5,
  };
}

function makeComplexAcSimResult(
  freqs: readonly number[],
  signals: ReadonlyArray<{ name: string; type?: "voltage" | "current"; values: SpiceComplexNumber[] }>
): SpiceSimulationResult {
  const data = [
    {
      name: "frequency",
      type: "frequency" as const,
      values: freqs.map((f) => ({ real: f, img: 0 })),
    },
    ...signals.map((sig) => ({
      name: sig.name,
      type: sig.type ?? ("voltage" as const),
      values: sig.values.map((c) => ({ real: c.real, img: c.img })),
    })),
  ];
  return {
    header: "Synthetic ac",
    analysis: "ac",
    numVariables: data.length,
    numPoints: freqs.length,
    variableNames: data.map((v) => v.name),
    dataType: "complex",
    data,
    info: "",
    errors: [],
    durationMs: 3.1,
  };
}

test("U04: corner expansion produces exact 3x2x2 = 12 plans, resolves loadRef, and enforces budget guard", () => {
  const ir = makeDividerIr();
  const spec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "dc", source: "V1", start: 5, stop: 5, step: 1 },
    corners: {
      temperatureC: [0, 25, 70],
      supplyScale: [0.95, 1.05],
      loadOhm: [620, 1200],
    },
    limits: [{ id: "vout-min", probe: "v(out)", minV: 2.0 }],
  };

  assert.equal(resolveLoadResistorRef(ir, spec), "R2");
  assert.equal(resolveLoadResistorRef(ir, spec, "R1"), "R1");

  const irWithRl = makeDividerIr([
    makeComponent({
      ref: "RLOAD",
      kind: "resistor",
      value: 2000,
      pins: [
        { pinNumber: "1", pinName: "1", netName: "OUT" },
        { pinNumber: "2", pinName: "2", netName: "GND" },
      ],
    }),
  ]);
  assert.equal(resolveLoadResistorRef(irWithRl, spec), "RLOAD");

  const nominal = createNominalPlan(ir, spec, { componentValues: { R1: 1000 }, loadOhm: 820 });
  assert.equal(nominal.id, "nominal");
  assert.equal(nominal.kind, "nominal");
  assert.equal(nominal.index, 0);
  assert.equal(nominal.temperatureC, 25);
  assert.equal(nominal.supplyScale, 1);
  assert.equal(nominal.loadRef, "R2");
  assert.equal(nominal.loadOhm, 820);
  assert.deepEqual(nominal.componentValues, { R1: 1000, R2: 820 });

  const expanded = expandCornerPlans(ir, spec);
  assert.equal(expanded.ok, true);
  if (!expanded.ok) return;

  assert.equal(expanded.planned, 12);
  assert.equal(expanded.plans.length, 12);
  assert.equal(expanded.dimensions.loadRef, "R2");
  assert.deepEqual(expanded.dimensions.temperatureC, [0, 25, 70]);
  assert.deepEqual(expanded.dimensions.supplyScale, [0.95, 1.05]);
  assert.deepEqual(expanded.dimensions.loadOhm, [620, 1200]);

  assert.equal(expanded.plans[0]?.id, "corner-0001");
  assert.equal(expanded.plans[0]?.kind, "corner");
  assert.equal(expanded.plans[0]?.index, 0);
  assert.equal(expanded.plans[0]?.temperatureC, 0);
  assert.equal(expanded.plans[0]?.supplyScale, 0.95);
  assert.equal(expanded.plans[0]?.loadRef, "R2");
  assert.equal(expanded.plans[0]?.loadOhm, 620);
  assert.deepEqual(expanded.plans[0]?.componentValues, { R2: 620 });
  assert.ok(typeof expanded.plans[0]?.labels?.summary === "string");
  assert.equal(expanded.plans[11]?.id, "corner-0012");
  assert.equal(expanded.plans[11]?.temperatureC, 70);
  assert.equal(expanded.plans[11]?.supplyScale, 1.05);
  assert.equal(expanded.plans[11]?.loadOhm, 1200);

  // Tolerance extrema expansion excludes loadRef swept by loadOhm and sorts refs canonically
  const irWithCap = makeDividerIr([
    makeComponent({
      ref: "C1",
      kind: "capacitor",
      value: 1e-6,
      pins: [
        { pinNumber: "1", pinName: "1", netName: "OUT" },
        { pinNumber: "2", pinName: "2", netName: "GND" },
      ],
    }),
  ]);
  const specWithTol: SimSpec = {
    ...spec,
    tolerances: [
      { componentKind: "capacitor", distribution: "uniform", relativeHalfWidth: 0.1, source: "spec" },
    ],
    corners: {
      temperatureC: [25],
      supplyScale: [1],
      loadOhm: [620, 1200],
      includeToleranceExtrema: true,
    },
  };
  const tolExpanded = expandCornerPlans(irWithCap, specWithTol, {
    nominalOverrides: { R1: 2000 },
  });
  assert.equal(tolExpanded.ok, true);
  if (!tolExpanded.ok) return;
  // 1 temp * 1 supply * 2 loads * 2 (C1) * 2 (R1) = 8; R2 excluded because swept by loadOhm
  assert.equal(tolExpanded.planned, 8);
  assert.deepEqual(
    tolExpanded.dimensions.componentExtrema.map((e) => e.ref),
    ["C1", "R1"]
  );
  assert.deepEqual(tolExpanded.dimensions.componentExtrema[1]?.values, [1980, 2020]);
  assert.deepEqual(Object.keys(tolExpanded.plans[0]!.componentValues), ["C1", "R1", "R2"]);

  // Budget guard rejects BEFORE allocating plans
  const overBudget = expandCornerPlans(ir, spec, { maxCases: 10 });
  assert.equal(overBudget.ok, false);
  if (overBudget.ok) return;
  assert.equal(overBudget.planned, 12);
  assert.equal(overBudget.budget, 10);
  assert.equal(overBudget.diagnostic.code, "BUDGET_EXCEEDED");
  assert.equal(overBudget.diagnostic.stage, "analysis");
  assert.ok(overBudget.diagnostic.suggestion && overBudget.diagnostic.suggestion.length > 0);
  assert.equal(DEFAULT_MAX_CORNER_CASES, 1024);

  // High-dimensional explosion checked before allocation (2^20 = 1,048,576 > 1024)
  const hugeExtrema = Array.from({ length: 20 }, (_, i) => ({
    ref: `R${i + 1}`,
    values: [990, 1010] as const,
  }));
  const hugeRes = expandCornerPlans(undefined, spec, { extraComponentExtrema: hugeExtrema });
  assert.equal(hugeRes.ok, false);
  if (!hugeRes.ok) {
    assert.equal(hugeRes.diagnostic.code, "BUDGET_EXCEEDED");
    assert.equal(hugeRes.planned, 12 * 2 ** 20);
  }
});

test("Monte Carlo sampler is deterministic, input-order invariant, positive-guarded, and budget-checked", () => {
  assert.equal(MONTE_CARLO_ALGORITHM_VERSION, "mulberry32-boxmuller-v1");
  assert.equal(DEFAULT_MAX_MONTE_CARLO_SAMPLES, 10_000);

  const mcA: MonteCarloSpec = {
    seed: 20261218,
    samples: 200,
    temperatureC: 25,
    vary: [
      { ref: "R1", distribution: "uniform", relativeHalfWidth: 0.01 },
      { ref: "C1", distribution: "gaussian", relativeHalfWidth: 0.1 },
    ],
  };
  const mcB: MonteCarloSpec = {
    ...mcA,
    vary: [...mcA.vary].reverse(),
  };

  const nominalValues = { R1: 1000, C1: 1e-6 };
  const resA = generateMonteCarloPlans(undefined, mcA, { nominalValues });
  const resB = generateMonteCarloPlans(undefined, mcB, { nominalValues });
  const resA2 = generateMonteCarloPlans(undefined, mcA, { nominalValues });

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA2.ok, true);
  if (!resA.ok || !resB.ok || !resA2.ok) return;

  assert.equal(resA.algorithmVersion, MONTE_CARLO_ALGORITHM_VERSION);
  assert.equal(resA.seed, 20261218);
  assert.equal(resA.temperatureC, 25);
  assert.deepEqual(resA.varyRefs, ["C1", "R1"]);
  assert.deepEqual(resA.plans, resB.plans, "Vary input order must never alter generated samples");
  assert.deepEqual(resA.plans, resA2.plans, "Same seed must produce bit-identical SamplePlan[]");
  assert.equal(resA.plans.length, 200);
  assert.equal(resA.plans[0]?.id, "mc-0001");
  assert.equal(resA.plans[0]?.kind, "monte-carlo");
  assert.equal(resA.plans[0]?.index, 0);
  assert.equal(resA.plans[199]?.id, "mc-0200");

  // Uniform R1 stays strictly within [990, 1010]; Gaussian C1 stays strictly positive with ~sigma=0.1/3
  const c1Values: number[] = [];
  for (const plan of resA.plans) {
    const r1 = plan.componentValues.R1!;
    const c1 = plan.componentValues.C1!;
    assert.ok(r1 >= 990 && r1 <= 1010, `Uniform R1 out of [990, 1010]: ${r1}`);
    assert.ok(c1 > 0 && Number.isFinite(c1), `Gaussian C1 must stay > 0, got ${c1}`);
    c1Values.push(c1);
  }
  const c1Mean = c1Values.reduce((a, b) => a + b, 0) / c1Values.length;
  const c1Std = Math.sqrt(
    c1Values.reduce((acc, x) => acc + (x - c1Mean) ** 2, 0) / (c1Values.length - 1)
  );
  const expectedSigma = 1e-6 * (0.1 / 3);
  assert.ok(Math.abs(c1Mean - 1e-6) < 0.03 * 1e-6, `Expected C1 mean near 1e-6, got ${c1Mean}`);
  assert.ok(
    c1Std > expectedSigma * 0.7 && c1Std < expectedSigma * 1.35,
    `Expected C1 stdDev near ${expectedSigma}, got ${c1Std}`
  );

  // Different seed produces distinct samples
  const resDiff = generateMonteCarloPlans(undefined, { ...mcA, seed: 20261219 }, { nominalValues });
  assert.equal(resDiff.ok, true);
  if (resDiff.ok) {
    assert.notDeepEqual(resDiff.plans[0]?.componentValues, resA.plans[0]?.componentValues);
  }

  // Extreme Gaussian relativeHalfWidth (0.95 => sigma=0.3167) still guarantees strictly positive values via resampling
  const extremeMc = generateMonteCarloPlans(
    undefined,
    {
      seed: 42,
      samples: 500,
      vary: [{ ref: "R1", distribution: "gaussian", relativeHalfWidth: 0.95 }],
    },
    { nominalValues: { R1: 100 } }
  );
  assert.equal(extremeMc.ok, true);
  if (extremeMc.ok) {
    for (const p of extremeMc.plans) {
      assert.ok(p.componentValues.R1! > 0, "Resampled Gaussian passive must be strictly positive");
    }
  }

  // Budget guard
  const overBudget = generateMonteCarloPlans(
    undefined,
    { ...mcA, samples: 10_001 },
    { nominalValues }
  );
  assert.equal(overBudget.ok, false);
  if (!overBudget.ok) {
    assert.equal(overBudget.diagnostic.code, "BUDGET_EXCEEDED");
    assert.equal(overBudget.diagnostic.stage, "analysis");
    assert.equal(overBudget.planned, 10_001);
    assert.equal(overBudget.budget, 10_000);
  }

  // Missing nominal value diagnostic
  const missingNom = generateMonteCarloPlans(undefined, mcA, { nominalValues: { R1: 1000 } });
  assert.equal(missingNom.ok, false);
  if (!missingNom.ok) {
    assert.equal(missingNom.diagnostic.stage, "analysis");
    assert.equal(missingNom.diagnostic.ref, "C1");
  }

  // nominalOverrides shifts MC distribution around overridden nominal (taking precedence over IR and nominalValues)
  const irDivider = makeDividerIr([
    makeComponent({
      ref: "C1",
      kind: "capacitor",
      value: 1e-6,
      pins: [
        { pinNumber: "1", pinName: "1", netName: "OUT" },
        { pinNumber: "2", pinName: "2", netName: "GND" },
      ],
    }),
  ]);
  const resOverridden = generateMonteCarloPlans(irDivider, mcA, {
    nominalValues: { R1: 1000, C1: 1e-6 },
    nominalOverrides: { r1: 910 },
  });
  assert.equal(resOverridden.ok, true);
  if (resOverridden.ok) {
    assert.equal(resOverridden.plans.length, 200);
    for (let i = 0; i < 200; i++) {
      const baseR1: number = resA.plans[i]!.componentValues.R1!;
      const ovR1: number = resOverridden.plans[i]!.componentValues.R1!;
      const baseC1: number = resA.plans[i]!.componentValues.C1!;
      const ovC1: number = resOverridden.plans[i]!.componentValues.C1!;
      assert.ok(ovR1 >= 910 * 0.99 && ovR1 <= 910 * 1.01, `Overridden R1 out of ±1%: ${ovR1}`);
      assert.ok(
        Math.abs(ovR1 / baseR1 - 910 / 1000) < 1e-12,
        `Expected exact proportional shift for R1 at sample ${i}: ${ovR1} vs ${baseR1}`
      );
      assert.equal(ovC1, baseC1, `Un-overridden C1 must stay identical at sample ${i}`);
    }
  }

  // Non-positive or NaN nominalOverrides must fail cleanly instead of falling back to IR
  for (const badVal of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const badOv = generateMonteCarloPlans(irDivider, mcA, { nominalOverrides: { R1: badVal } });
    assert.equal(badOv.ok, false, `Expected failure for nominalOverrides.R1=${String(badVal)}`);
    if (!badOv.ok) {
      assert.equal(badOv.diagnostic.code, "INVALID_UNIT_VALUE");
      assert.equal(badOv.diagnostic.ref, "R1");
    }
  }
});

test("U04: yield statistics, ascending P95 percentile, Cpk availability guards, and summaries", () => {
  // 190 P / 8 F / 2 U
  const statuses: CaseStatus[] = [
    ...Array<CaseStatus>(190).fill("pass"),
    ...Array<CaseStatus>(8).fill("fail"),
    ...Array<CaseStatus>(2).fill("unknown"),
  ];
  const y = computeYieldStats(statuses);
  assert.equal(y.planned, 200);
  assert.equal(y.passed, 190);
  assert.equal(y.failed, 8);
  assert.equal(y.unknown, 2);
  assert.equal(y.evaluated, 198);
  assert.equal(y.effectiveYield, 190 / 198);
  assert.equal(y.overallYieldLowerBound, 0.95);
  assert.equal(y.overallYieldUpperBound, 0.96);
  assert.equal(y.allPassed, false);

  // Edge cases: all-pass, all-unknown, empty
  const allPass = computeYieldStats(["pass", "pass"]);
  assert.equal(allPass.allPassed, true);
  assert.equal(allPass.effectiveYield, 1);

  const allUnknown = computeYieldStats(["unknown", "unknown", "unknown"]);
  assert.equal(allUnknown.evaluated, 0);
  assert.equal(allUnknown.effectiveYield, undefined);
  assert.equal(allUnknown.overallYieldLowerBound, 0);
  assert.equal(allUnknown.overallYieldUpperBound, 1);
  assert.equal(allUnknown.allPassed, false);

  const emptyYield = computeYieldStats([]);
  assert.equal(emptyYield.planned, 0);
  assert.equal(emptyYield.effectiveYield, undefined);
  assert.equal(emptyYield.allPassed, false);

  // P95 on 1..200 (shuffled order to ensure ascending sort) => exact 190
  const seq200 = Array.from({ length: 200 }, (_, i) => i + 1);
  const shuffled200 = [...seq200].reverse();
  assert.equal(computePercentileAscending(shuffled200, 0.95), 190);
  assert.equal(computePercentileAscending(shuffled200, 0.5), 100);
  assert.equal(computePercentileAscending(shuffled200, 0.05), 10);
  assert.equal(computePercentileAscending([Number.NaN, 10, Number.POSITIVE_INFINITY, 20], 0.5), 10);
  // IEEE-754 boundary: 0.05 * 60 === 3.0000000000000004 should still select 3rd item (3), not 4
  const seq60 = Array.from({ length: 60 }, (_, i) => i + 1);
  assert.equal(computePercentileAscending(seq60, 0.05), 3);

  // Cpk: zero-variance 200 samples (both exact 5.0 and IEEE-drift-prone 0.1)
  const cpkZeroExact = computeCpk(Array<number>(200).fill(5.0), { lsl: 4.85, usl: 5.05 });
  assert.equal(cpkZeroExact.available, false);
  assert.equal(cpkZeroExact.stdDev, 0);
  assert.ok(cpkZeroExact.unavailableReason && /zero|constant/i.test(cpkZeroExact.unavailableReason));

  const cpkZeroFloat = computeCpk(Array<number>(200).fill(0.1), { lsl: 0.05, usl: 0.15 });
  assert.equal(cpkZeroFloat.available, false);
  assert.equal(cpkZeroFloat.stdDev, 0);

  // Cpk: one-sided bound => unavailable
  const cpkOneSided = computeCpk(seq200, { lsl: 0 });
  assert.equal(cpkOneSided.available, false);
  assert.ok(cpkOneSided.unavailableReason && /two-sided/i.test(cpkOneSided.unavailableReason));

  // Cpk: non-i.i.d. corner sweep => unavailable
  const cpkCorner = computeCpk(seq200, { lsl: 0, usl: 250 }, { iidAssumed: false });
  assert.equal(cpkCorner.available, false);
  assert.ok(cpkCorner.unavailableReason && /i\.i\.d\./i.test(cpkCorner.unavailableReason));

  // Cpk: insufficient samples (< 30 default) => unavailable
  const cpkSmall = computeCpk([1, 2, 3, 4, 5], { lsl: 0, usl: 10 });
  assert.equal(cpkSmall.available, false);
  assert.ok(cpkSmall.unavailableReason && /insufficient/i.test(cpkSmall.unavailableReason));

  // Cpk: valid 200 Gaussian samples from deterministic generator
  const mcGauss = generateMonteCarloPlans(
    undefined,
    {
      seed: 123456,
      samples: 200,
      vary: [{ ref: "R1", distribution: "gaussian", relativeHalfWidth: 0.03 }],
    },
    { nominalValues: { R1: 1000 } }
  );
  assert.equal(mcGauss.ok, true);
  if (!mcGauss.ok) return;
  const r1Samples = mcGauss.plans.map((p) => p.componentValues.R1!);
  const cpkValid = computeCpk(r1Samples, { lsl: 950, usl: 1050 }, { iidAssumed: true });
  assert.equal(cpkValid.available, true);
  assert.equal(cpkValid.sampleCount, 200);
  assert.ok(cpkValid.mean !== undefined && cpkValid.stdDev !== undefined && cpkValid.stdDev > 0);
  assert.ok(cpkValid.cpu !== undefined && cpkValid.cpl !== undefined && cpkValid.value !== undefined);
  const expectedCpu = (1050 - cpkValid.mean!) / (3 * cpkValid.stdDev!);
  const expectedCpl = (cpkValid.mean! - 950) / (3 * cpkValid.stdDev!);
  assert.ok(Math.abs(cpkValid.cpu! - expectedCpu) < 1e-12);
  assert.ok(Math.abs(cpkValid.cpl! - expectedCpl) < 1e-12);
  assert.equal(cpkValid.value, Math.min(expectedCpu, expectedCpl));
  assert.ok(cpkValid.value! > 1.2 && cpkValid.value! < 2.2, `Expected Cpk ~1.67, got ${cpkValid.value}`);
  assert.ok(cpkValid.assumptions && cpkValid.assumptions.length >= 1);

  // CornerSummary vs MonteCarloSummary Cpk gating + worstCaseId + partial corner padding
  const limits: readonly LimitSpec[] = [{ id: "vout", probe: "v(out)", minV: 4.85, maxV: 5.05 }];
  const mcCases: CaseEvaluation[] = mcGauss.plans.map((plan, idx) => {
    const measured = 4.95 + ((plan.componentValues.R1! - 1000) / 1000) * 1.5;
    const sim = makeRealSimResult("op", [{ name: "v(out)", type: "voltage", values: [measured] }]);
    return evaluateCase({ ...plan, index: idx }, sim, limits);
  });

  const mcSummary = summarizeCasesToMonteCarloSummary(
    {
      seed: 123456,
      algorithmVersion: MONTE_CARLO_ALGORITHM_VERSION,
      temperatureC: 25,
      varyRefs: ["R1"],
    },
    mcCases,
    limits
  );
  assert.equal(mcSummary.yield.planned, 200);
  assert.equal(mcSummary.metrics.length, 1);
  assert.equal(mcSummary.metrics[0]?.cpk.available, true);
  assert.ok(mcSummary.worstCaseId !== undefined && mcSummary.worstMargin !== undefined);

  const cornerSummary = summarizeCasesToCornerSummary(202, mcCases, limits);
  assert.equal(cornerSummary.totalPlanned, 202);
  assert.equal(cornerSummary.yield.planned, 202);
  assert.equal(cornerSummary.yield.unknown, 2, "Unexecuted planned corners must count as unknown");
  assert.equal(cornerSummary.yield.allPassed, false);
  assert.equal(cornerSummary.metrics[0]?.cpk.available, false, "Corner summary must disable Cpk");

  const distDirect = computeMetricDistributionStats(mcCases, limits, { iidAssumed: true });
  assert.equal(distDirect[0]?.validCount, 200);
  assert.ok(distDirect[0]?.p05 !== undefined && distDirect[0]?.p50 !== undefined && distDirect[0]?.p95 !== undefined);
  assert.ok(distDirect[0]!.p05! <= distDirect[0]!.p50! && distDirect[0]!.p50! <= distDirect[0]!.p95!);
});

test("Transient, DC, and OP metric extraction covers all real metrics, windowing, and periodic hysteresis", () => {
  // 1. RC step response: v(t) = 5 * (1 - exp(-t / 0.001)) on [0, 0.005]
  const times: number[] = [];
  const vStep: number[] = [];
  for (let i = 0; i <= 500; i++) {
    const t = i * 1e-5;
    times.push(t);
    vStep.push(5 * (1 - Math.exp(-t / 0.001)));
  }
  const nodeMap: CompiledNodeMap = {
    netToSpice: { "V_OUT+": "v_outp", GND: "0" },
    spiceToNet: { v_outp: "V_OUT+", "0": "GND" },
  };
  const stepSim = makeRealSimResult("tran", [
    { name: "time", type: "time", values: times },
    { name: "v(v_outp)", type: "voltage", values: vStep },
    { name: "v1#branch", type: "current", values: times.map(() => -0.005) },
  ]);

  // Default tran metric is "value"; maps schematic net case-insensitively via nodeMap
  const at1ms = extractLimitMetric(
    stepSim,
    { id: "step-1ms", probe: "v(v_out+)", atS: 0.001005, minV: 3.15, maxV: 3.2 },
    nodeMap
  );
  assert.equal(at1ms.status, "pass");
  assert.equal(at1ms.metric, "value");
  assert.ok(Math.abs(at1ms.measuredValue! - 5 * (1 - Math.exp(-1.005))) < 1e-4);

  // Tran without atS takes final point
  const finalPt = extractLimitMetric(stepSim, { probe: "v(V_OUT+)", minV: 4.95, maxV: 5.0 }, nodeMap);
  assert.equal(finalPt.status, "pass");
  assert.ok(Math.abs(finalPt.measuredValue! - vStep[vStep.length - 1]!) < 1e-12);

  // Current probe via #branch
  const currEv = extractLimitMetric(stepSim, { probe: "i(V1)", min: -0.01, max: 0 }, nodeMap);
  assert.equal(currEv.status, "pass");
  assert.equal(currEv.measuredValue, -0.005);

  // Out-of-range atS -> unknown
  const oobAtS = extractLimitMetric(stepSim, { probe: "v(V_OUT+)", atS: 0.006, minV: 0 }, nodeMap);
  assert.equal(oobAtS.status, "unknown");
  assert.ok(oobAtS.reason && /outside/i.test(oobAtS.reason));

  // Monotonic step has only 1 rising edge -> period/frequency/duty-cycle must be unknown
  for (const m of ["period", "frequency", "duty-cycle"] as const) {
    const ev = extractLimitMetric(stepSim, { probe: "v(V_OUT+)", metric: m, min: 0 }, nodeMap);
    assert.equal(ev.status, "unknown", `Monotonic step must yield unknown for ${m}`);
  }

  // 2. Non-uniform time steps for trapezoidal avg/rms + window endpoint interpolation + min/max/pk-pk/ripple
  // Piecewise linear ramp: v(t) = 2 + 2*t on t in [0, 2], sampled non-uniformly at [0, 0.2, 0.5, 1.8, 2.0]
  // Over window [0.5, 1.5] (1.5 is NOT on grid!): v goes linearly from 3 to 5 -> min=3, max=5, avg=4, pk-pk=ripple=2
  const rampSim = makeRealSimResult("tran", [
    { name: "time", type: "time", values: [0, 0.2, 0.5, 1.8, 2.0] },
    { name: "v(out)", type: "voltage", values: [2, 2.4, 3.0, 5.6, 6.0] },
  ]);
  const winOpts = { probe: "v(out)", windowStartS: 0.5, windowEndS: 1.5 };
  assert.ok(Math.abs(extractLimitMetric(rampSim, { ...winOpts, metric: "min", min: 2.9, max: 3.1 }).measuredValue! - 3) < 1e-12);
  assert.ok(Math.abs(extractLimitMetric(rampSim, { ...winOpts, metric: "max", min: 4.9, max: 5.1 }).measuredValue! - 5) < 1e-12);
  assert.ok(Math.abs(extractLimitMetric(rampSim, { ...winOpts, metric: "avg", min: 3.9, max: 4.1 }).measuredValue! - 4) < 1e-12);
  assert.ok(Math.abs(extractLimitMetric(rampSim, { ...winOpts, metric: "peak-to-peak", min: 1.9, max: 2.1 }).measuredValue! - 2) < 1e-12);
  assert.ok(Math.abs(extractLimitMetric(rampSim, { ...winOpts, metric: "ripple", min: 1.9, max: 2.1 }).measuredValue! - 2) < 1e-12);

  // Pure sine wave: 500 Hz (T = 2 ms), amplitude 2V around 1V DC offset on [0, 0.01] (5 full cycles)
  // RMS = sqrt(1^2 + 2^2 / 2) = sqrt(3) ≈ 1.73205, avg = 1.0, period = 0.002, freq = 500, duty = 0.5
  const sinT: number[] = [];
  const sinV: number[] = [];
  const nSin = 2000;
  for (let i = 0; i <= nSin; i++) {
    const t = (i / nSin) * 0.01;
    sinT.push(t);
    sinV.push(1.0 + 2.0 * Math.sin(2 * Math.PI * 500 * t));
  }
  const sinSim = makeRealSimResult("tran", [
    { name: "time", type: "time", values: sinT },
    { name: "v(sig)", type: "voltage", values: sinV },
  ]);
  const rmsEv = extractLimitMetric(sinSim, { probe: "v(sig)", metric: "rms", min: 1.7, max: 1.76 });
  assert.equal(rmsEv.status, "pass");
  assert.ok(Math.abs(rmsEv.measuredValue! - Math.sqrt(3)) < 1e-3);
  const perEv = extractLimitMetric(sinSim, { probe: "v(sig)", metric: "period", min: 0.00195, max: 0.00205 });
  assert.equal(perEv.status, "pass");
  assert.ok(Math.abs(perEv.measuredValue! - 0.002) < 1e-5);
  const freqEv = extractLimitMetric(sinSim, { probe: "v(sig)", metric: "frequency", min: 495, max: 505 });
  assert.equal(freqEv.status, "pass");
  assert.ok(Math.abs(freqEv.measuredValue! - 500) < 0.5);
  const dutySinEv = extractLimitMetric(sinSim, { probe: "v(sig)", metric: "duty-cycle", min: 0.48, max: 0.52 });
  assert.equal(dutySinEv.status, "pass");
  assert.ok(Math.abs(dutySinEv.measuredValue! - 0.5) < 0.005);

  // Asymmetric 1 kHz 30% duty pulse wave with mid-band chatter noise (must be filtered by 10% pk-pk hysteresis!)
  const pulseT: number[] = [];
  const pulseV: number[] = [];
  const period = 0.001;
  for (let i = 0; i <= 1000; i++) {
    const t = i * 4e-6; // 4 ms total (4 cycles)
    const phase = (t % period) / period;
    // Smooth transitions + chatter within 2.4V..2.6V (inside 10% hysteresis of 5V => [2.25, 2.75])
    let v: number;
    if (phase < 0.02) {
      v = (phase / 0.02) * 5;
    } else if (phase < 0.3) {
      v = 5;
    } else if (phase < 0.32) {
      v = (1 - (phase - 0.3) / 0.02) * 5;
    } else {
      v = 0;
    }
    pulseT.push(t);
    pulseV.push(v);
  }
  const pulseSim = makeRealSimResult("tran", [
    { name: "time", type: "time", values: pulseT },
    { name: "v(pwm)", type: "voltage", values: pulseV },
  ]);
  const pwmPeriod = extractLimitMetric(pulseSim, { probe: "v(pwm)", metric: "period", min: 0.00095, max: 0.00105 });
  const pwmFreq = extractLimitMetric(pulseSim, { probe: "v(pwm)", metric: "frequency", min: 950, max: 1050 });
  const pwmDuty = extractLimitMetric(pulseSim, { probe: "v(pwm)", metric: "duty-cycle", min: 0.28, max: 0.32 });
  assert.equal(pwmPeriod.status, "pass");
  assert.equal(pwmFreq.status, "pass");
  assert.equal(pwmDuty.status, "pass");
  assert.ok(Math.abs(pwmPeriod.measuredValue! - 0.001) < 1e-5);
  assert.ok(Math.abs(pwmFreq.measuredValue! - 1000) < 5);
  assert.ok(Math.abs(pwmDuty.measuredValue! - 0.3) < 0.01);

  // Flat signal fails periodic metrics cleanly as unknown
  const flatSim = makeRealSimResult("tran", [
    { name: "time", type: "time", values: [0, 0.001, 0.002, 0.003] },
    { name: "v(flat)", type: "voltage", values: [2.5, 2.5, 2.5, 2.5] },
  ]);
  assert.equal(extractLimitMetric(flatSim, { probe: "v(flat)", metric: "period", min: 0 }).status, "unknown");

  // OP & DC sweep + real differential v(a, b) and v(a, gnd)
  const opSim = makeRealSimResult("op", [
    { name: "v(a)", type: "voltage", values: [5.0] },
    { name: "v(b)", type: "voltage", values: [1.8] },
  ]);
  const diffReal = extractLimitMetric(opSim, { probe: "v(a, b)", minV: 3.1, maxV: 3.3 });
  assert.equal(diffReal.status, "pass");
  assert.ok(Math.abs(diffReal.measuredValue! - 3.2) < 1e-12);
  const diffGnd = extractLimitMetric(opSim, { probe: "v(a, GND)", minV: 4.9, maxV: 5.1 }, nodeMap);
  assert.equal(diffGnd.status, "pass");
  assert.equal(diffGnd.measuredValue, 5.0);

  const dcSweep = makeRealSimResult("dc", [
    { name: "v(out)", type: "voltage", values: [1.0, 2.0, 3.0] },
  ]);
  assert.equal(extractLimitMetric(dcSweep, { probe: "v(out)", minV: 2.5 }).measuredValue, 3.0);
});

test("AC complex metric extraction covers magnitude, gain-db, phase-deg unwrap, cutoff-hz, and differential v(a, b)", () => {
  // 1st-order RC low-pass H(jw) = 1 / (1 + j * f / 1000), log-spaced frequencies NOT landing on 1000 Hz
  const fc = 1000;
  const freqs: number[] = [];
  const hOut: SpiceComplexNumber[] = [];
  const hPos: SpiceComplexNumber[] = [];
  const hNeg: SpiceComplexNumber[] = [];
  // 10 Hz to 100 kHz at 25 points/decade with slight offset so 1000 Hz requires log10(f) interpolation
  for (let i = 0; i <= 100; i++) {
    const exp = 1 + (i + 0.37) * 0.04;
    const f = 10 ** exp;
    const ratio = f / fc;
    const denom = 1 + ratio * ratio;
    const h: SpiceComplexNumber = { real: 1 / denom, img: -ratio / denom };
    freqs.push(f);
    hOut.push(h);
    // Differential nodes: v(p) = 0.5 + H, v(n) = 0.5 => v(p, n) = H
    hPos.push({ real: h.real + 0.5, img: h.img + 0.25 });
    hNeg.push({ real: 0.5, img: 0.25 });
  }
  const acSim = makeComplexAcSimResult(freqs, [
    { name: "v(out)", values: hOut },
    { name: "v(p)", values: hPos },
    { name: "v(n)", values: hNeg },
  ]);

  // Default AC metric when omitted is "magnitude"
  const magEv = extractLimitMetric(acSim, { probe: "v(out)", atHz: 1000, min: 0.69, max: 0.72 });
  assert.equal(magEv.status, "pass");
  assert.equal(magEv.metric, "magnitude");
  assert.ok(Math.abs(magEv.measuredValue! - Math.SQRT1_2) < 0.005);

  const gainEv = extractLimitMetric(acSim, { probe: "v(out)", metric: "gain-db", atHz: 1000, min: -3.2, max: -2.8 });
  assert.equal(gainEv.status, "pass");
  assert.ok(Math.abs(gainEv.measuredValue! - -3.0103) < 0.05);

  const stopGainEv = extractLimitMetric(acSim, { probe: "v(out)", metric: "gain-db", atHz: 10_000, min: -20.5, max: -19.5 });
  assert.equal(stopGainEv.status, "pass");
  assert.ok(Math.abs(stopGainEv.measuredValue! - -20.0432) < 0.05);

  const phaseEv = extractLimitMetric(acSim, { probe: "v(out)", metric: "phase-deg", atHz: 1000, min: -46, max: -44 });
  assert.equal(phaseEv.status, "pass");
  assert.ok(Math.abs(phaseEv.measuredValue! - -45) < 0.5);

  const cutoffEv = extractLimitMetric(acSim, { probe: "v(out)", metric: "cutoff-hz", min: 980, max: 1020 });
  assert.equal(cutoffEv.status, "pass");
  assert.ok(Math.abs(cutoffEv.measuredValue! - 1000) < 10);

  // Differential complex probe v(p, n) equals v(out)
  const diffAcEv = extractLimitMetric(acSim, { probe: "v(p, n)", metric: "magnitude", atHz: 1000, min: 0.69, max: 0.72 });
  assert.equal(diffAcEv.status, "pass");
  assert.ok(Math.abs(diffAcEv.measuredValue! - magEv.measuredValue!) < 1e-12);

  // Shortest-angle phase unwrapping across -180 / +180 boundary!
  // At f=100 Hz: phase = -170 deg; at f=1000 Hz: phase = +170 deg.
  // Geometric midpoint f = sqrt(100*1000) should interpolate through +/-180 deg, NOT 0 deg!
  const toUnitComplex = (deg: number): SpiceComplexNumber => ({
    real: Math.cos((deg * Math.PI) / 180),
    img: Math.sin((deg * Math.PI) / 180),
  });
  const wrapSim = makeComplexAcSimResult(
    [100, 1000],
    [{ name: "v(w)", values: [toUnitComplex(-170), toUnitComplex(170)] }]
  );
  const wrapPhase = extractLimitMetric(wrapSim, {
    probe: "v(w)",
    metric: "phase-deg",
    atHz: Math.sqrt(100 * 1000),
    min: -180,
    max: 180,
  });
  assert.equal(wrapPhase.status, "pass");
  assert.ok(
    Math.abs(Math.abs(wrapPhase.measuredValue!) - 180) < 1e-9,
    `Expected unwrapped midpoint phase at +/-180 deg, got ${wrapPhase.measuredValue}`
  );

  // Non-crossing AC response returns unknown for cutoff-hz; zero magnitude returns unknown for gain-db; out-of-range atHz -> unknown
  const flatAc = makeComplexAcSimResult(
    [10, 100, 1000],
    [
      { name: "v(flat)", values: [{ real: 1, img: 0 }, { real: 0.95, img: 0 }, { real: 0.9, img: 0 }] },
      { name: "v(zero)", values: [{ real: 0, img: 0 }, { real: 0, img: 0 }, { real: 0, img: 0 }] },
    ]
  );
  assert.equal(extractLimitMetric(flatAc, { probe: "v(flat)", metric: "cutoff-hz", min: 10 }).status, "unknown");
  assert.equal(extractLimitMetric(flatAc, { probe: "v(zero)", metric: "gain-db", atHz: 100, min: -100 }).status, "unknown");
  assert.equal(extractLimitMetric(flatAc, { probe: "v(flat)", metric: "magnitude", atHz: 5000, min: 0 }).status, "unknown");
});

test("Invalid simulation data yields unknown status with explicit reason and evaluateCase aggregates priorities", () => {
  const limit: LimitSpec = { id: "vout", probe: "v(out)", minV: 2.0, maxV: 5.0 };

  // Empty vectors
  const emptyTran = makeRealSimResult("tran", [
    { name: "time", type: "time", values: [] },
    { name: "v(out)", type: "voltage", values: [] },
  ]);
  const emptyEv = extractLimitMetric(emptyTran, limit);
  assert.equal(emptyEv.status, "unknown");
  assert.ok(emptyEv.reason && /empty/i.test(emptyEv.reason));

  // Length mismatch between axis and signal
  const mismatchTran = makeRealSimResult("tran", [
    { name: "time", type: "time", values: [0, 0.001, 0.002] },
    { name: "v(out)", type: "voltage", values: [1, 2] },
  ]);
  const mismatchEv = extractLimitMetric(mismatchTran, limit);
  assert.equal(mismatchEv.status, "unknown");
  assert.ok(mismatchEv.reason && /mismatch/i.test(mismatchEv.reason));

  // NaN / Infinity in real and complex vectors
  const nanSim = makeRealSimResult("op", [{ name: "v(out)", type: "voltage", values: [Number.NaN] }]);
  assert.equal(extractLimitMetric(nanSim, limit).status, "unknown");

  const infSim = makeRealSimResult("op", [{ name: "v(out)", type: "voltage", values: [Number.POSITIVE_INFINITY] }]);
  assert.equal(extractLimitMetric(infSim, limit).status, "unknown");

  const badComplex = makeComplexAcSimResult([100, 1000], [
    { name: "v(out)", values: [{ real: 1, img: 0 }, { real: 0.5, img: Number.NaN }] },
  ]);
  assert.equal(resolveProbeValues(badComplex, "v(out)").ok, false);

  // Missing probe & missing time axis
  const missingProbe = makeRealSimResult("op", [{ name: "v(other)", type: "voltage", values: [3.3] }]);
  const missingEv = extractLimitMetric(missingProbe, limit);
  assert.equal(missingEv.status, "unknown");
  assert.ok(missingEv.reason && /not found/i.test(missingEv.reason));

  const noTimeAxis = makeRealSimResult("tran", [{ name: "v(out)", type: "voltage", values: [3.0, 3.1] }]);
  assert.equal(extractLimitMetric(noTimeAxis, limit).status, "unknown");

  // evaluateCase priority: fail overrides unknown; unknown prevents pass; worstMargin tracks min margin
  const plan = createNominalPlan(undefined, {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    limits: [limit],
  });
  const opMixed = makeRealSimResult("op", [
    { name: "v(a)", type: "voltage", values: [3.0] },
    { name: "v(b)", type: "voltage", values: [1.5] },
  ]);

  const casePass = evaluateCase(plan, opMixed, [
    { id: "l1", probe: "v(a)", minV: 2.5, maxV: 3.5 },
    { id: "l2", probe: "v(b)", minV: 1.4, maxV: 2.0 },
  ]);
  assert.equal(casePass.status, "pass");
  assert.ok(Math.abs(casePass.worstMargin! - 0.1) < 1e-12);

  const caseUnknown = evaluateCase(plan, opMixed, [
    { id: "l1", probe: "v(a)", minV: 2.5 },
    { id: "l2", probe: "v(missing)", minV: 1.0 },
  ]);
  assert.equal(caseUnknown.status, "unknown");

  const caseFail = evaluateCase(plan, opMixed, [
    { id: "l1", probe: "v(b)", minV: 2.0 },
    { id: "l2", probe: "v(missing)", minV: 1.0 },
  ]);
  assert.equal(caseFail.status, "fail");
  assert.ok(Math.abs(caseFail.worstMargin! - -0.5) < 1e-12);

  // createFailedCaseEvaluation marks all limits unknown and preserves error metadata
  const failedCase = createFailedCaseEvaluation(
    plan,
    [
      { id: "l1", probe: "v(a)", minV: 2.0 },
      { id: "l2", probe: "v(b)", maxV: 4.0 },
    ],
    { code: "RUN_TIMEOUT", message: "Solver timed out after 15000ms", durationMs: 15000 }
  );
  assert.equal(failedCase.status, "unknown");
  assert.equal(failedCase.solverErrorCode, "RUN_TIMEOUT");
  assert.equal(failedCase.errorMessage, "Solver timed out after 15000ms");
  assert.equal(failedCase.durationMs, 15000);
  assert.equal(failedCase.limits.length, 2);
  assert.ok(failedCase.limits.every((ev) => ev.status === "unknown" && ev.reason === "Solver timed out after 15000ms"));
});

test("Edge cases: hysteresis noise immunity, high-start PWM, arithmetic avg/rms, explicit extrema override, and unnamed AC stats", () => {
  // 1. Pulse starting HIGH with mid-band chatter noise inside hysteresis band [2.25V, 2.75V]
  const noisyT: number[] = [];
  const noisyV: number[] = [];
  for (let i = 0; i <= 400; i++) {
    const t = i * 1e-5; // 0..4ms, period = 1ms, 40% duty, starts HIGH at t=0
    const phase = (t % 0.001) / 0.001;
    let v: number;
    if (phase < 0.4) {
      v = 5;
    } else if (phase < 0.43) {
      // Mid-band bounce inside [2.3, 2.7] around mid=2.5 during falling edge
      v = i % 2 === 0 ? 2.65 : 2.35;
    } else if (phase < 0.97) {
      v = 0;
    } else {
      // Mid-band bounce inside [2.3, 2.7] around mid=2.5 during rising edge
      v = i % 2 === 0 ? 2.35 : 2.65;
    }
    noisyT.push(t);
    noisyV.push(v);
  }
  const noisySim = makeRealSimResult("tran", [
    { name: "time", type: "time", values: noisyT },
    { name: "v(clk)", type: "voltage", values: noisyV },
  ]);
  const noisyPeriod = extractLimitMetric(noisySim, { probe: "v(clk)", metric: "period", min: 0.0009, max: 0.0011 });
  const noisyDuty = extractLimitMetric(noisySim, { probe: "v(clk)", metric: "duty-cycle", min: 0.35, max: 0.45 });
  assert.equal(noisyPeriod.status, "pass");
  assert.equal(noisyDuty.status, "pass");
  assert.ok(Math.abs(noisyPeriod.measuredValue! - 0.001) < 3e-5);
  assert.ok(Math.abs(noisyDuty.measuredValue! - 0.4) < 0.04);

  // 2. Arithmetic fallback for avg/rms when no time axis is present (DC sweep)
  const dcSim = makeRealSimResult("dc", [
    { name: "v(out)", type: "voltage", values: [1, 2, 3] },
  ]);
  assert.equal(extractLimitMetric(dcSim, { probe: "v(out)", metric: "avg", min: 0 }).measuredValue, 2);
  assert.ok(
    Math.abs(
      extractLimitMetric(dcSim, { probe: "v(out)", metric: "rms", min: 0 }).measuredValue! -
        Math.sqrt((1 + 4 + 9) / 3)
    ) < 1e-12
  );

  // 3. Differential probe through nodeMap + non-positive / non-monotonic AC frequency rejection
  const diffNodeMap: CompiledNodeMap = {
    netToSpice: { "SIG+": "n_sigp", "SIG-": "n_sign" },
    spiceToNet: { n_sigp: "SIG+", n_sign: "SIG-" },
  };
  const diffAcSim = makeComplexAcSimResult(
    [100, 1000],
    [
      { name: "v(n_sigp)", values: [{ real: 3, img: 4 }, { real: 1, img: 2 }] },
      { name: "v(n_sign)", values: [{ real: 0, img: 0 }, { real: 1, img: 1 }] },
    ]
  );
  const diffMag = extractLimitMetric(
    diffAcSim,
    { probe: "v(sig+, sig-)", atHz: 100, min: 4.9, max: 5.1 },
    diffNodeMap
  );
  assert.equal(diffMag.status, "pass");
  assert.ok(Math.abs(diffMag.measuredValue! - 5) < 1e-12);

  const zeroFreqAc = makeComplexAcSimResult(
    [0, 100],
    [{ name: "v(out)", values: [{ real: 1, img: 0 }, { real: 0.5, img: 0 }] }]
  );
  assert.equal(resolveProbeValues(zeroFreqAc, "v(out)").ok, false);

  const nonMonoFreqAc = makeComplexAcSimResult(
    [100, 1000, 500],
    [{ name: "v(out)", values: [{ real: 1, img: 0 }, { real: 0.7, img: 0 }, { real: 0.8, img: 0 }] }]
  );
  assert.equal(extractLimitMetric(nonMonoFreqAc, { probe: "v(out)", atHz: 500, min: 0 }).status, "unknown");

  // 4. Corner includeToleranceExtrema picks up monteCarlo.vary while respecting explicit componentExtrema override
  const ir = makeDividerIr([
    makeComponent({ ref: "C1", kind: "capacitor", value: 100e-9 }),
  ]);
  const spec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    corners: {
      temperatureC: [25],
      includeToleranceExtrema: true,
      componentExtrema: [{ ref: "R1", values: [950, 1050] }],
    },
    monteCarlo: {
      seed: 1,
      samples: 10,
      vary: [{ ref: "C1", distribution: "uniform", relativeHalfWidth: 0.2 }],
    },
    limits: [{ probe: "v(out)", minV: 1.0 }],
  };
  const exp = expandCornerPlans(ir, spec);
  assert.equal(exp.ok, true);
  if (exp.ok) {
    // C1 (from mc.vary ±20%), R1 (explicit [950, 1050]), R2 (from comp.tolerance ±5%) => 2*2*2 = 8
    assert.equal(exp.planned, 8);
    assert.deepEqual(
      exp.dimensions.componentExtrema.map((e) => e.ref),
      ["C1", "R1", "R2"]
    );
    assert.deepEqual(exp.dimensions.componentExtrema[1]?.values, [950, 1050]);
    assert.ok(Math.abs(exp.dimensions.componentExtrema[0]!.values[0]! - 80e-9) < 1e-18);
  }

  // 5. Unnamed AC LimitSpec (no id, no metric) aggregates cleanly in computeMetricDistributionStats
  const unnamedAcLimit: readonly LimitSpec[] = [{ probe: "v(out)", atHz: 100, min: 0.5, max: 1.5 }];
  const plan = createNominalPlan(undefined, spec);
  const acCases = [0.9, 1.0, 1.1].map((mag, idx) => {
    const sim = makeComplexAcSimResult([100], [{ name: "v(out)", values: [{ real: mag, img: 0 }] }]);
    return evaluateCase({ ...plan, id: `c-${idx}`, index: idx }, sim, unnamedAcLimit);
  });
  const acDist = computeMetricDistributionStats(acCases, unnamedAcLimit, { iidAssumed: false });
  assert.equal(acDist.length, 1);
  assert.equal(acDist[0]?.metric, "magnitude");
  assert.equal(acDist[0]?.validCount, 3);
  assert.equal(acDist[0]?.min, 0.9);
  assert.equal(acDist[0]?.max, 1.1);
});
