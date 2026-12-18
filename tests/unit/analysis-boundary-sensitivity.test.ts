import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_BOUNDARY_COARSE_STEPS,
  DEFAULT_BOUNDARY_MAX_EVALUATIONS,
  DEFAULT_BOUNDARY_RELATIVE_TOLERANCE,
  searchParameterBoundary,
  type BoundaryEvaluator,
} from "../../src/analysis/boundary.js";
import {
  DEFAULT_OAT_PERTURBATION_RATIO,
  computeOatSensitivity,
  computeRanksWithAverageTies,
  computeSpearmanCorrelation,
  confirmTopSensitivityReplay,
  rankSensitivity,
  type MonteCarloMetricSample,
  type OatPerturbationSample,
  type SensitivityComponentMeta,
} from "../../src/analysis/sensitivity.js";

// ============================================================================
// U05 · Boundary Search (src/analysis/boundary.ts)
// ============================================================================

test("U05: monotonic x - 3 on [0, 10] converges within <= 0.1 without duplicate or out-of-range calls", async () => {
  const evaluatedPoints: number[] = [];
  let callCounter = 0;

  const evaluator: BoundaryEvaluator = (x) => {
    evaluatedPoints.push(x);
    callCounter += 1;
    return {
      status: x - 3 <= 0 ? "pass" : "fail",
      caseId: `u05-mono-${callCounter}`,
      margin: 3 - x,
    };
  };

  const result = await searchParameterBoundary(
    {
      id: "u05-monotonic",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      relativeTolerance: DEFAULT_BOUNDARY_RELATIVE_TOLERANCE,
      coarseSteps: DEFAULT_BOUNDARY_COARSE_STEPS,
      maxEvaluations: DEFAULT_BOUNDARY_MAX_EVALUATIONS,
    },
    evaluator
  );

  assert.equal(result.status, "found", `U05 expected status="found", got "${result.status}"`);
  assert.equal(result.intervals.length, 1);
  assert.deepEqual(result.searchRange, [0, 10]);
  assert.equal(result.initialSpan, 10);
  assert.equal(result.targetWidth, 0.1);
  assert.equal(result.evaluationsUsed, evaluatedPoints.length);
  assert.equal(new Set(evaluatedPoints).size, evaluatedPoints.length, "cache must prevent duplicate evaluations");
  for (const point of evaluatedPoints) {
    assert.ok(point >= 0 && point <= 10, `point ${point} must stay within [0, 10]`);
  }

  const interval = result.intervals[0];
  assert.ok(interval !== undefined);
  assert.equal(interval.direction, "pass-to-fail");
  assert.equal(interval.converged, true);
  assert.ok(
    interval.lowerBound <= 3 && interval.upperBound >= 3,
    `interval [${interval.lowerBound}, ${interval.upperBound}] must bracket 3`
  );
  assert.ok(interval.width <= 0.1, `interval width ${interval.width} must be <= 0.1`);
  assert.ok(interval.relativeWidth <= 0.01);
  assert.equal(interval.lastPassValue, interval.lowerBound);
  assert.equal(interval.firstFailValue, interval.upperBound);
  assert.ok(interval.lastPassCaseId?.startsWith("u05-mono-"));
  assert.ok(interval.firstFailCaseId?.startsWith("u05-mono-"));
});

test("U05: multiple transitions (x - 2) * (x - 7) on [0, 10] reports both converged intervals", async () => {
  const evaluator: BoundaryEvaluator = (x) => ({
    // Pass inside [2, 7], fail outside -> transitions at x = 2 (fail-to-pass) and x = 7 (pass-to-fail).
    status: (x - 2) * (x - 7) <= 0 ? "pass" : "fail",
  });

  const result = await searchParameterBoundary(
    {
      id: "u05-multi",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      coarseSteps: 8,
      relativeTolerance: 0.01,
      maxEvaluations: 32,
    },
    evaluator
  );

  assert.equal(result.status, "multiple-transitions");
  assert.equal(result.intervals.length, 2);

  const first = result.intervals[0];
  const second = result.intervals[1];
  assert.ok(first !== undefined && second !== undefined);

  assert.equal(first.direction, "fail-to-pass");
  assert.equal(first.converged, true);
  assert.ok(first.lowerBound <= 2 && first.upperBound >= 2);
  assert.ok(first.width <= 0.1);

  assert.equal(second.direction, "pass-to-fail");
  assert.equal(second.converged, true);
  assert.ok(second.lowerBound <= 7 && second.upperBound >= 7);
  assert.ok(second.width <= 0.1);
});

test("U05: always-pass and always-fail report empty intervals and never extrapolate outside [min, max]", async () => {
  const seenPass: number[] = [];
  const alwaysPass = await searchParameterBoundary(
    {
      id: "u05-always-pass",
      parameterLabel: "T",
      parameterKind: "temperature",
      unit: "degC",
      min: -20,
      max: 85,
      coarseSteps: 8,
    },
    (x) => {
      seenPass.push(x);
      return { status: "pass" };
    }
  );

  assert.equal(alwaysPass.status, "always-pass");
  assert.equal(alwaysPass.intervals.length, 0);
  assert.equal(alwaysPass.evaluationsUsed, 9);
  assert.ok(alwaysPass.message && alwaysPass.message.length > 0);
  for (const x of seenPass) {
    assert.ok(x >= -20 && x <= 85, `always-pass evaluated out-of-range value ${x}`);
  }

  const seenFail: number[] = [];
  const alwaysFail = await searchParameterBoundary(
    {
      id: "u05-always-fail",
      parameterLabel: "Vscale",
      parameterKind: "supplyScale",
      min: 0.9,
      max: 1.1,
      coarseSteps: 4,
    },
    (x) => {
      seenFail.push(x);
      return { status: "fail" };
    }
  );

  assert.equal(alwaysFail.status, "always-fail");
  assert.equal(alwaysFail.intervals.length, 0);
  assert.equal(alwaysFail.evaluationsUsed, 5);
  assert.ok(alwaysFail.message && alwaysFail.message.length > 0);
  for (const x of seenFail) {
    assert.ok(x >= 0.9 && x <= 1.1, `always-fail evaluated out-of-range value ${x}`);
  }
});

test("U05: solver failure or timeout (unknown) produces solver-failed status", async () => {
  // Case A: unknown during coarse scan (no transition brackets)
  const coarseFail = await searchParameterBoundary(
    {
      id: "u05-solver-coarse",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      coarseSteps: 4,
    },
    (x) => {
      if (x === 5) {
        return { status: "unknown", errorMessage: "RUN_TIMEOUT at x=5" };
      }
      return { status: "pass" };
    }
  );

  assert.equal(coarseFail.status, "solver-failed");
  assert.equal(coarseFail.intervals.length, 0);
  assert.match(coarseFail.message ?? "", /RUN_TIMEOUT/);

  // Case B: unknown during bisection refinement
  const bisectFail = await searchParameterBoundary(
    {
      id: "u05-solver-bisect",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      coarseSteps: 1,
    },
    (x) => {
      if (x === 0) return { status: "pass" };
      if (x === 10) return { status: "fail" };
      return { status: "unknown", errorMessage: "SOLVER_ERROR non-convergence" };
    }
  );

  assert.equal(bisectFail.status, "solver-failed");
  assert.equal(bisectFail.intervals.length, 1);
  assert.equal(bisectFail.intervals[0]?.converged, false);
  assert.match(bisectFail.message ?? "", /SOLVER_ERROR/);

  // Case C: evaluator throws unexpected error
  const thrownFail = await searchParameterBoundary(
    {
      id: "u05-solver-throw",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      coarseSteps: 2,
    },
    (x) => {
      if (x === 5) {
        throw new Error("worker crashed");
      }
      return { status: "pass" };
    }
  );

  assert.equal(thrownFail.status, "solver-failed");
  assert.match(thrownFail.message ?? "", /worker crashed/);
});

test("U05: budget exhaustion stops cleanly during bisection or truncated coarse scan", async () => {
  // Tight budget during bisection
  const bisectBudget = await searchParameterBoundary(
    {
      id: "u05-budget-bisect",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      coarseSteps: 1,
      relativeTolerance: 0.01,
      maxEvaluations: 5,
    },
    (x) => ({ status: x <= 3 ? "pass" : "fail" })
  );

  assert.equal(bisectBudget.status, "budget-exhausted");
  assert.equal(bisectBudget.evaluationsUsed, 5);
  assert.equal(bisectBudget.budget, 5);
  assert.equal(bisectBudget.intervals.length, 1);
  assert.equal(bisectBudget.intervals[0]?.converged, false);
  assert.ok((bisectBudget.intervals[0]?.width ?? 0) > 0.1);

  // Budget smaller than coarseSteps + 1 on an all-pass function must NOT falsely report always-pass
  const coarseBudget = await searchParameterBoundary(
    {
      id: "u05-budget-coarse",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      coarseSteps: 8,
      relativeTolerance: 0.01,
      maxEvaluations: 3,
    },
    () => ({ status: "pass" })
  );

  assert.equal(coarseBudget.status, "budget-exhausted");
  assert.equal(coarseBudget.evaluationsUsed, 3);
  assert.equal(coarseBudget.intervals.length, 0);
});

test("U05: AbortSignal cancels cleanly before start and mid-search", async () => {
  // Pre-aborted signal
  const preAborted = new AbortController();
  preAborted.abort();
  let calledPre = 0;

  const preResult = await searchParameterBoundary(
    {
      id: "u05-cancel-pre",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      signal: preAborted.signal,
    },
    () => {
      calledPre += 1;
      return { status: "pass" };
    }
  );

  assert.equal(preResult.status, "cancelled");
  assert.equal(preResult.evaluationsUsed, 0);
  assert.equal(calledPre, 0);
  assert.equal(preResult.intervals.length, 0);

  // Abort mid-bisection
  const midController = new AbortController();
  let midCalls = 0;

  const midResult = await searchParameterBoundary(
    {
      id: "u05-cancel-mid",
      parameterLabel: "x",
      parameterKind: "custom",
      min: 0,
      max: 10,
      coarseSteps: 1,
      signal: midController.signal,
    },
    (x) => {
      midCalls += 1;
      if (midCalls === 4) {
        midController.abort();
      }
      return { status: x <= 3 ? "pass" : "fail" };
    }
  );

  assert.equal(midResult.status, "cancelled");
  assert.equal(midCalls, 4);
  assert.equal(midResult.evaluationsUsed, 4);
});

test("U05: divider-load R2 in [620, 1200] locates critical 666.6667 ohm inside [665, 670] with width <= 5.8", async () => {
  const criticalR2 = 2000 / 3; // 666.666666... ohm
  const evalDivider: BoundaryEvaluator = (r2) => {
    const vout = (5 * r2) / (1000 + r2);
    return {
      status: vout >= 2.0 ? "pass" : "fail",
      margin: vout - 2.0,
    };
  };

  // Default coarseSteps = 8
  const defaultRes = await searchParameterBoundary(
    {
      id: "u05-divider-default",
      parameterLabel: "R2",
      parameterKind: "component",
      ref: "R2",
      unit: "ohm",
      limitId: "vout-min-2v",
      min: 620,
      max: 1200,
      relativeTolerance: 0.01,
    },
    evalDivider
  );

  assert.equal(defaultRes.status, "found");
  assert.equal(defaultRes.ref, "R2");
  assert.equal(defaultRes.unit, "ohm");
  assert.equal(defaultRes.limitId, "vout-min-2v");
  assert.equal(defaultRes.initialSpan, 580);
  assert.ok(Math.abs(defaultRes.targetWidth - 5.8) < 1e-12);
  assert.equal(defaultRes.intervals.length, 1);

  const defaultInterval = defaultRes.intervals[0];
  assert.ok(defaultInterval !== undefined);
  assert.equal(defaultInterval.direction, "fail-to-pass");
  assert.equal(defaultInterval.converged, true);
  assert.ok(defaultInterval.lowerBound >= 665 && defaultInterval.upperBound <= 670);
  assert.ok(defaultInterval.lowerBound <= criticalR2 && defaultInterval.upperBound >= criticalR2);
  assert.ok(defaultInterval.width <= 5.8);
  assert.equal(defaultInterval.firstFailValue, 665.3125);
  assert.equal(defaultInterval.lastPassValue, 669.84375);

  // Endpoint-only coarseSteps = 1 (matches project-plan section 4.3 prototype: 2 endpoints + 7 bisections = 9 evals)
  const endpointRes = await searchParameterBoundary(
    {
      id: "u05-divider-endpoints",
      parameterLabel: "R2",
      parameterKind: "component",
      ref: "R2",
      unit: "ohm",
      min: 620,
      max: 1200,
      coarseSteps: 1,
      relativeTolerance: 0.01,
    },
    evalDivider
  );

  assert.equal(endpointRes.status, "found");
  assert.equal(endpointRes.evaluationsUsed, 9);
  assert.equal(endpointRes.intervals.length, 1);
  assert.equal(endpointRes.intervals[0]?.firstFailValue, 665.3125);
  assert.equal(endpointRes.intervals[0]?.lastPassValue, 669.84375);
  assert.equal(endpointRes.intervals[0]?.evaluationsUsed, 7);
});

test("U05: rejects invalid search configuration bounds and parameters", async () => {
  const noop: BoundaryEvaluator = () => ({ status: "pass" });

  await assert.rejects(
    searchParameterBoundary(
      { id: "bad-range", parameterLabel: "x", parameterKind: "custom", min: 10, max: 10 },
      noop
    ),
    RangeError
  );
  await assert.rejects(
    searchParameterBoundary(
      {
        id: "bad-tol",
        parameterLabel: "x",
        parameterKind: "custom",
        min: 0,
        max: 10,
        relativeTolerance: 1,
      },
      noop
    ),
    RangeError
  );
  await assert.rejects(
    searchParameterBoundary(
      {
        id: "bad-coarse",
        parameterLabel: "x",
        parameterKind: "custom",
        min: 0,
        max: 10,
        coarseSteps: 0,
      },
      noop
    ),
    RangeError
  );
  await assert.rejects(
    searchParameterBoundary(
      {
        id: "bad-budget",
        parameterLabel: "x",
        parameterKind: "custom",
        min: 0,
        max: 10,
        maxEvaluations: 1,
      },
      noop
    ),
    RangeError
  );
});

// ============================================================================
// U06 · Sensitivity Analysis (src/analysis/sensitivity.ts)
// ============================================================================

test("U06: computeRanksWithAverageTies and computeSpearmanCorrelation match exact tie formulas", () => {
  assert.deepEqual(computeRanksWithAverageTies([10, 20, 20, 30]), [1, 2.5, 2.5, 4]);
  assert.deepEqual(computeRanksWithAverageTies([30, 10, 20, 10, 20, 10]), [6, 2, 4.5, 2, 4.5, 2]);
  assert.deepEqual(computeRanksWithAverageTies([]), []);
  assert.throws(() => computeRanksWithAverageTies([1, Number.NaN, 3]), RangeError);

  // Exact hand-verified Pearson correlation on average tie-ranks:
  // xs = [1, 2, 2, 4, 5] -> rx = [1, 2.5, 2.5, 4, 5], sum((rx-3)^2) = 9.5
  // ys = [10, 20, 30, 30, 50] -> ry = [1, 2, 3.5, 3.5, 5], sum((ry-3)^2) = 9.5
  // sum((rx-3)*(ry-3)) = 8.75 -> rho = 8.75 / 9.5 = 35 / 38
  const tiedRes = computeSpearmanCorrelation([1, 2, 2, 4, 5], [10, 20, 30, 30, 50]);
  assert.equal(tiedRes.available, true);
  assert.equal(tiedRes.sampleCount, 5);
  assert.ok(
    tiedRes.rho !== undefined && Math.abs(tiedRes.rho - 35 / 38) < 1e-12,
    `U06 expected rho = ${35 / 38}, got ${tiedRes.rho}`
  );

  // Non-finite pairs are filtered out before computing correlation
  const filteredRes = computeSpearmanCorrelation(
    [1, Number.NaN, 2, 3, Number.POSITIVE_INFINITY, 4],
    [10, 20, 8, 6, 4, 2]
  );
  assert.equal(filteredRes.available, true);
  assert.equal(filteredRes.sampleCount, 4);
  assert.ok(filteredRes.rho !== undefined && Math.abs(filteredRes.rho - -1) < 1e-12);

  // Insufficient valid pairs (< 3)
  const tooFew = computeSpearmanCorrelation([1, 2, Number.NaN], [10, 20, 30]);
  assert.equal(tooFew.available, false);
  assert.equal(tooFew.sampleCount, 2);
  assert.equal(tooFew.rho, undefined);
  assert.match(tooFew.reason ?? "", /Insufficient/i);

  // Constant X or constant Y -> unavailable, never NaN
  const constX = computeSpearmanCorrelation([5, 5, 5, 5], [1, 2, 3, 4]);
  assert.equal(constX.available, false);
  assert.equal(constX.rho, undefined);
  assert.match(constX.reason ?? "", /constant|zero variance/i);

  const constY = computeSpearmanCorrelation([1, 2, 3, 4], [7, 7, 7, 7]);
  assert.equal(constY.available, false);
  assert.equal(constY.rho, undefined);
  assert.match(constY.reason ?? "", /constant|zero variance/i);
});

test("U06: y = 10*x1 + x2 puts R1 at rank #1 in both OAT and Spearman with ref/uniqueId/nets traceability", async () => {
  const components: readonly SensitivityComponentMeta[] = [
    { ref: "R1", uniqueId: "uid-R1", nominalValue: 1000, nets: ["VIN", "VOUT"] },
    { ref: "R2", uniqueId: "uid-R2", nominalValue: 1000, nets: ["VOUT", "GND"] },
  ];

  const evalLinear = (x1: number, x2: number): number => 10 * x1 + x2;

  const oatSamples = await computeOatSensitivity(
    components,
    (ref, perturbedValue) => ({
      value: ref === "R1" ? evalLinear(perturbedValue, 1000) : evalLinear(1000, perturbedValue),
      caseId: `oat-${ref}-${perturbedValue}`,
    }),
    { perturbationRatio: DEFAULT_OAT_PERTURBATION_RATIO }
  );

  // Equal-amplitude orthogonal 5x5 grid around nominal (±10%)
  const offsets = [-0.1, -0.05, 0, 0.05, 0.1];
  const mcSamples: MonteCarloMetricSample[] = [];
  for (const d1 of offsets) {
    for (const d2 of offsets) {
      const x1 = 1000 * (1 + d1);
      const x2 = 1000 * (1 + d2);
      mcSamples.push({
        parameters: { R1: x1, R2: x2 },
        metricValue: evalLinear(x1, x2),
      });
    }
  }

  const ranking = rankSensitivity({
    limitId: "lim-vout",
    probe: "v(out)",
    metric: "value",
    components,
    oatPerturbationRatio: DEFAULT_OAT_PERTURBATION_RATIO,
    oatSamples,
    mcSamples,
  });

  assert.equal(ranking.limitId, "lim-vout");
  assert.equal(ranking.probe, "v(out)");
  assert.equal(ranking.metric, "value");
  assert.equal(ranking.sampleCount, 25);
  assert.equal(ranking.oatPerturbationRatio, 0.05);
  assert.equal(ranking.hasRankConflict, false);
  assert.deepEqual(ranking.topCandidates, ["R1"]);
  assert.equal(ranking.entries.length, 2);

  const first = ranking.entries[0];
  const second = ranking.entries[1];
  assert.ok(first !== undefined && second !== undefined);

  assert.equal(first.ref, "R1");
  assert.equal(first.uniqueId, "uid-R1");
  assert.deepEqual(first.nets, ["VIN", "VOUT"]);
  assert.equal(first.rank, 1);
  assert.equal(first.oatAvailable, true);
  assert.ok(first.oatDelta !== undefined && Math.abs(first.oatDelta - 1000) < 1e-9);
  assert.ok(first.oatNormalized !== undefined && Math.abs(first.oatNormalized - 10000) < 1e-9);
  assert.equal(first.oatDirection, "positive");
  assert.equal(first.spearmanAvailable, true);
  assert.ok(first.spearmanRho !== undefined && first.spearmanRho > 0.95);
  assert.equal(first.spearmanDirection, "positive");
  assert.equal(first.rankConflict, false);

  assert.equal(second.ref, "R2");
  assert.equal(second.uniqueId, "uid-R2");
  assert.deepEqual(second.nets, ["VOUT", "GND"]);
  assert.equal(second.rank, 2);
  assert.equal(second.oatAvailable, true);
  assert.ok(second.oatDelta !== undefined && Math.abs(second.oatDelta - 100) < 1e-9);
  assert.ok(second.oatNormalized !== undefined && Math.abs(second.oatNormalized - 1000) < 1e-9);
  assert.equal(second.oatDirection, "positive");
  assert.equal(second.spearmanAvailable, true);
  assert.ok(second.spearmanRho !== undefined && second.spearmanRho > 0 && second.spearmanRho < first.spearmanRho);
  assert.equal(second.rankConflict, false);
});

test("U06: constant column R3 is marked unavailable with rank undefined and zero fake ranking", () => {
  const components: readonly SensitivityComponentMeta[] = [
    { ref: "R1", uniqueId: "uid-R1", nominalValue: 1000, nets: ["VIN", "VOUT"] },
    { ref: "R2", uniqueId: "uid-R2", nominalValue: 1000, nets: ["VOUT", "GND"] },
    { ref: "R3", uniqueId: "uid-R3", nominalValue: 4700, nets: ["AUX", "GND"] },
  ];

  const offsets = [-0.1, -0.05, 0, 0.05, 0.1];
  const mcSamples: MonteCarloMetricSample[] = [];
  for (const d1 of offsets) {
    for (const d2 of offsets) {
      const x1 = 1000 * (1 + d1);
      const x2 = 1000 * (1 + d2);
      mcSamples.push({
        parameters: { R1: x1, R2: x2, R3: 4700 },
        metricValue: 10 * x1 + x2,
      });
    }
  }

  // Case A: MC-only with constant R3
  const mcOnly = rankSensitivity({
    limitId: "lim-const-mc",
    probe: "v(out)",
    metric: "value",
    components,
    mcSamples,
  });

  const r3Mc = mcOnly.entries.find((e) => e.ref === "R3");
  assert.ok(r3Mc !== undefined);
  assert.equal(r3Mc.spearmanAvailable, false);
  assert.equal(r3Mc.oatAvailable, false);
  assert.equal(r3Mc.rank, undefined);
  assert.equal("rank" in r3Mc, false, "unrankable constant column must omit rank");
  assert.equal(r3Mc.combinedScore, undefined);
  assert.match(r3Mc.spearmanReason ?? "", /constant|zero variance/i);
  assert.deepEqual(mcOnly.topCandidates, ["R1"]);

  // Case B: OAT+MC where R3 also has constant OAT bounds (plusValue === minusValue)
  const oatSamples: readonly OatPerturbationSample[] = [
    { ref: "R1", plusValue: 1050, minusValue: 950, yPlus: 11500, yMinus: 10500 },
    { ref: "R2", plusValue: 1050, minusValue: 950, yPlus: 11050, yMinus: 10950 },
    { ref: "R3", plusValue: 4700, minusValue: 4700, yPlus: 11000, yMinus: 11000 },
  ];

  const combined = rankSensitivity({
    limitId: "lim-const-both",
    probe: "v(out)",
    metric: "value",
    components,
    oatPerturbationRatio: 0.05,
    oatSamples,
    mcSamples,
  });

  const r3Both = combined.entries.find((e) => e.ref === "R3");
  assert.ok(r3Both !== undefined);
  assert.equal(r3Both.oatAvailable, false);
  assert.equal(r3Both.spearmanAvailable, false);
  assert.equal(r3Both.rank, undefined);
  assert.equal(r3Both.combinedScore, undefined);

  // Case C: constant metric y across all MC samples -> no component receives a fake rank
  const constantMetricSamples: MonteCarloMetricSample[] = mcSamples.map((s) => ({
    parameters: s.parameters,
    metricValue: 5.0,
  }));
  const flatRanking = rankSensitivity({
    limitId: "lim-flat-y",
    probe: "v(vcc)",
    metric: "value",
    components,
    mcSamples: constantMetricSamples,
  });
  assert.deepEqual(flatRanking.topCandidates, []);
  for (const entry of flatRanking.entries) {
    assert.equal(entry.spearmanAvailable, false);
    assert.equal(entry.rank, undefined);
  }
});

test("U06: ties (y = x1 + x2) populate tiedWith and topCandidates deterministically regardless of input order", async () => {
  const compsAB: readonly SensitivityComponentMeta[] = [
    { ref: "R1", uniqueId: "uid-R1", nominalValue: 1000, nets: ["N1", "N2"] },
    { ref: "R2", uniqueId: "uid-R2", nominalValue: 1000, nets: ["N2", "GND"] },
  ];
  const compsBA: readonly SensitivityComponentMeta[] = [compsAB[1]!, compsAB[0]!];

  const oatSamples = await computeOatSensitivity(compsAB, (_ref, value) => ({
    value: value + 1000,
  }));

  const offsets = [-0.1, -0.05, 0, 0.05, 0.1];
  const mcSamples: MonteCarloMetricSample[] = [];
  for (const d1 of offsets) {
    for (const d2 of offsets) {
      const x1 = 1000 * (1 + d1);
      const x2 = 1000 * (1 + d2);
      mcSamples.push({
        parameters: { R1: x1, R2: x2 },
        metricValue: x1 + x2,
      });
    }
  }

  const rankAB = rankSensitivity({
    limitId: "lim-tie",
    probe: "v(sum)",
    metric: "value",
    components: compsAB,
    oatPerturbationRatio: 0.05,
    oatSamples,
    mcSamples,
  });

  const rankBA = rankSensitivity({
    limitId: "lim-tie",
    probe: "v(sum)",
    metric: "value",
    components: compsBA,
    oatPerturbationRatio: 0.05,
    oatSamples,
    mcSamples,
  });

  assert.equal(rankAB.hasRankConflict, false);
  assert.deepEqual(rankAB.topCandidates, ["R1", "R2"]);
  assert.equal(rankAB.entries[0]?.ref, "R1");
  assert.equal(rankAB.entries[0]?.rank, 1);
  assert.deepEqual(rankAB.entries[0]?.tiedWith, ["R2"]);
  assert.equal(rankAB.entries[1]?.ref, "R2");
  assert.equal(rankAB.entries[1]?.rank, 1);
  assert.deepEqual(rankAB.entries[1]?.tiedWith, ["R1"]);

  // Input order invariance
  assert.deepEqual(rankBA, rankAB);
});

test("U06: OAT vs Spearman rank conflict sets hasRankConflict and lists both top candidates", async () => {
  const components: readonly SensitivityComponentMeta[] = [
    { ref: "R1", uniqueId: "uid-R1", nominalValue: 1000, nets: ["IN", "MID"] },
    { ref: "R2", uniqueId: "uid-R2", nominalValue: 1000, nets: ["MID", "OUT"] },
  ];

  // Non-monotonic in x1 globally (steep slope near nominal, folds back at large excursions),
  // strictly monotonic in x2 globally -> OAT puts R1 #1, Spearman puts R2 #1.
  const evalNonlinear = (x1: number, x2: number): number => {
    const u1 = (x1 - 1000) / 50;
    const u2 = (x2 - 1000) / 50;
    return (100 * u1) / (1 + 20 * u1 ** 4) + 10 * u2;
  };

  const oatSamples = await computeOatSensitivity(
    components,
    (ref, value) => ({
      value: ref === "R1" ? evalNonlinear(value, 1000) : evalNonlinear(1000, value),
    }),
    { perturbationRatio: 0.01 }
  );

  const grid = [-2, -1, 0, 1, 2];
  const mcSamples: MonteCarloMetricSample[] = [];
  for (const u1 of grid) {
    for (const u2 of grid) {
      const x1 = 1000 + 50 * u1;
      const x2 = 1000 + 50 * u2;
      mcSamples.push({
        parameters: { R1: x1, R2: x2 },
        metricValue: evalNonlinear(x1, x2),
      });
    }
  }

  const ranking = rankSensitivity({
    limitId: "lim-conflict",
    probe: "v(out)",
    metric: "value",
    components,
    oatPerturbationRatio: 0.01,
    oatSamples,
    mcSamples,
  });

  const r1 = ranking.entries.find((e) => e.ref === "R1");
  const r2 = ranking.entries.find((e) => e.ref === "R2");
  assert.ok(r1 !== undefined && r2 !== undefined);

  // Confirm method disagreement directly: OAT(R1) > OAT(R2) while |Spearman(R2)| > |Spearman(R1)|
  assert.ok((r1.oatNormalized ?? 0) > (r2.oatNormalized ?? 0));
  assert.ok(Math.abs(r2.spearmanRho ?? 0) > Math.abs(r1.spearmanRho ?? 0));

  assert.equal(ranking.hasRankConflict, true);
  assert.equal(r1.rankConflict, true);
  assert.equal(r2.rankConflict, true);
  assert.ok(ranking.topCandidates.includes("R1"));
  assert.ok(ranking.topCandidates.includes("R2"));
});

test("U06: confirmTopSensitivityReplay verifies confirmed, contradicted, negative-direction, zero-skip, and cancelled replays", async () => {
  const components: readonly SensitivityComponentMeta[] = [
    { ref: "R1", uniqueId: "uid-R1", nominalValue: 1000, nets: ["VIN", "VOUT"] },
    { ref: "R2", uniqueId: "uid-R2", nominalValue: 1000, nets: ["VOUT", "GND"] },
  ];

  // Positive sensitivity ranking (R1 is #1 with expectedDirection = "positive")
  const positiveRanking = rankSensitivity({
    limitId: "lim-replay-pos",
    probe: "v(out)",
    metric: "value",
    components,
    oatPerturbationRatio: 0.05,
    oatSamples: [
      { ref: "R1", plusValue: 1050, minusValue: 950, yPlus: 11500, yMinus: 10500 },
      { ref: "R2", plusValue: 1050, minusValue: 950, yPlus: 11050, yMinus: 10950 },
    ],
  });

  // 1. Confirmed replay (evaluator supplies both baseline and perturbed)
  const confirmed = await confirmTopSensitivityReplay(
    positiveRanking,
    components,
    (ref, value) => ({
      value: 10 * value + 1000,
      caseId: `replay-${ref}-${value}`,
    })
  );
  assert.ok(confirmed !== undefined);
  assert.equal(confirmed.ref, "R1");
  assert.equal(confirmed.perturbationRatio, 0.05);
  assert.equal(confirmed.baselineValue, 1000);
  assert.equal(confirmed.perturbedValue, 1050);
  assert.equal(confirmed.expectedDirection, "positive");
  assert.equal(confirmed.observedDirection, "positive");
  assert.equal(confirmed.confirmed, true);
  assert.ok(confirmed.metricDelta !== undefined && Math.abs(confirmed.metricDelta - 500) < 1e-9);
  assert.equal(confirmed.caseId, "replay-R1-1050");

  // 2. Confirmed replay with explicit baselineMetricValue (calls evaluator only once)
  let evalCallsWithBaseline = 0;
  const confirmedFast = await confirmTopSensitivityReplay(
    positiveRanking,
    components,
    (_ref, value) => {
      evalCallsWithBaseline += 1;
      return { value: 10 * value + 1000 };
    },
    { baselineMetricValue: 11000 }
  );
  assert.equal(evalCallsWithBaseline, 1);
  assert.equal(confirmedFast?.confirmed, true);
  assert.equal(confirmedFast?.metricDelta, 500);

  // 3. Contradicted replay (returns negative delta when expected positive)
  const contradicted = await confirmTopSensitivityReplay(
    positiveRanking,
    components,
    (_ref, value) => ({ value: 20000 - 10 * value, caseId: `contra-${value}` })
  );
  assert.ok(contradicted !== undefined);
  assert.equal(contradicted.expectedDirection, "positive");
  assert.equal(contradicted.observedDirection, "negative");
  assert.equal(contradicted.confirmed, false);
  assert.ok(contradicted.metricDelta !== undefined && contradicted.metricDelta < 0);
  assert.match(contradicted.reason ?? "", /contradicting/i);

  // 4. Negative expected direction confirmed (voltage divider Vout = 5 * R2 / (R1 + R2) vs R1)
  const dividerRanking = rankSensitivity({
    limitId: "lim-divider",
    probe: "v(out)",
    metric: "value",
    components,
    oatPerturbationRatio: 0.05,
    oatSamples: [
      {
        ref: "R1",
        plusValue: 1050,
        minusValue: 950,
        yPlus: (5 * 1000) / (1050 + 1000),
        yMinus: (5 * 1000) / (950 + 1000),
      },
      {
        ref: "R2",
        plusValue: 1050,
        minusValue: 950,
        yPlus: (5 * 1050) / (1000 + 1050),
        yMinus: (5 * 950) / (1000 + 950),
      },
    ],
  });
  const dividerConfirm = await confirmTopSensitivityReplay(dividerRanking, components, (ref, val) => ({
    value: ref === "R1" ? (5 * 1000) / (val + 1000) : (5 * val) / (1000 + val),
  }));
  assert.ok(dividerConfirm !== undefined);
  assert.equal(dividerConfirm.ref, "R1");
  assert.equal(dividerConfirm.expectedDirection, "negative");
  assert.equal(dividerConfirm.observedDirection, "negative");
  assert.equal(dividerConfirm.confirmed, true);

  // 5. Skips replay (returns undefined) when no ranked entries or zero direction
  const zeroRanking = rankSensitivity({
    limitId: "lim-zero",
    probe: "v(const)",
    metric: "value",
    components,
    oatPerturbationRatio: 0.05,
    oatSamples: [
      { ref: "R1", plusValue: 1050, minusValue: 950, yPlus: 5, yMinus: 5 },
      { ref: "R2", plusValue: 1050, minusValue: 950, yPlus: 5, yMinus: 5 },
    ],
  });
  const skippedZero = await confirmTopSensitivityReplay(zeroRanking, components, () => ({ value: 5 }));
  assert.equal(skippedZero, undefined);

  // 6. Cancelled replay
  const controller = new AbortController();
  controller.abort();
  const cancelledReplay = await confirmTopSensitivityReplay(
    positiveRanking,
    components,
    () => ({ value: 0 }),
    { signal: controller.signal }
  );
  assert.ok(cancelledReplay !== undefined);
  assert.equal(cancelledReplay.confirmed, false);
  assert.equal(cancelledReplay.observedDirection, "unknown");
  assert.match(cancelledReplay.reason ?? "", /cancelled/i);
});

test("U06: computeOatSensitivity respects AbortSignal and stops evaluating cancelled components", async () => {
  const components: readonly SensitivityComponentMeta[] = [
    { ref: "R1", nominalValue: 1000, nets: ["N1", "N2"] },
    { ref: "R2", nominalValue: 2000, nets: ["N2", "GND"] },
  ];

  const controller = new AbortController();
  let evalCalls = 0;

  const samples = await computeOatSensitivity(
    components,
    (_ref, value) => {
      evalCalls += 1;
      if (evalCalls === 2) {
        controller.abort();
      }
      return { value: value * 0.01 };
    },
    { perturbationRatio: 0.05, signal: controller.signal }
  );

  assert.equal(evalCalls, 2);
  assert.equal(samples.length, 2);
  assert.equal(samples[0]?.ref, "R1");
  assert.ok(samples[0]?.yPlus !== undefined && samples[0]?.yMinus !== undefined);
  assert.equal(samples[1]?.ref, "R2");
  assert.equal(samples[1]?.yPlus, undefined);
  assert.match(samples[1]?.reason ?? "", /cancelled/i);
});
