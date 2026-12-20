import assert from "node:assert/strict";
import test from "node:test";
import type {
  JointAxisMetadata,
  LimitEvaluation,
  LimitSpec,
} from "../../src/core/index.js";
import {
  applyAxisValuesToCondition,
  canonicalJointPointKey,
  computeAxisNormalizedOffset,
  computeFullCombinatorialSpace,
  computeLimitScale,
  computePointNormalizedOffsets,
  evaluateJointOutcomeMetrics,
  expandAxisValues,
  runConditionalBoundary,
  runJointHeatmap,
  runJointWorstCaseSearch,
  type JointBatchEvaluator,
  type JointEvaluationOutcome,
  type JointEvaluationRequest,
  type JointNominalCondition,
  type JointSingleEvaluator,
} from "../../src/analysis/joint-search.js";

function makeComponentAxes(
  count: number,
  bounds: { readonly min?: number; readonly max?: number; readonly nominal?: number } = {},
): JointAxisMetadata[] {
  const min = bounds.min ?? -1;
  const max = bounds.max ?? 1;
  const nominal = bounds.nominal ?? 0;
  const axes: JointAxisMetadata[] = [];
  for (let i = 0; i < count; i += 1) {
    const ref = `X${i + 1}`;
    axes.push({
      id: ref,
      kind: "component",
      ref,
      label: ref,
      nominal,
      min,
      max,
      levels: [min, max],
      source: "tolerance",
    });
  }
  return axes;
}

function makeNominalFromAxes(
  axes: readonly JointAxisMetadata[],
  temperatureC = 25,
  supplyScale = 1,
): JointNominalCondition {
  const componentValues: Record<string, number> = {};
  for (const axis of axes) {
    if (axis.kind === "component" && axis.ref) {
      componentValues[axis.ref] = axis.nominal;
    }
  }
  return { temperatureC, supplyScale, componentValues };
}

function makeScalarLimit(
  id: string,
  bounds: { readonly min?: number; readonly max?: number; readonly unit?: string },
): LimitSpec {
  return {
    id,
    probe: "v(out)",
    metric: "value",
    ...(bounds.min !== undefined ? { min: bounds.min } : {}),
    ...(bounds.max !== undefined ? { max: bounds.max } : {}),
    ...(bounds.unit !== undefined ? { unit: bounds.unit } : {}),
  };
}

function evalScalarLimit(
  limit: LimitSpec,
  measuredValue: number,
): LimitEvaluation {
  const min = limit.minV ?? limit.min;
  const max = limit.maxV ?? limit.max;
  const margin =
    min !== undefined && max !== undefined
      ? Math.min(measuredValue - min, max - measuredValue)
      : min !== undefined
        ? measuredValue - min
        : max! - measuredValue;
  const status = margin >= 0 ? "pass" : "fail";
  return {
    limitId: limit.id ?? "limit-1",
    probe: limit.probe,
    metric: limit.metric ?? "value",
    status,
    measuredValue,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(limit.unit !== undefined ? { unit: limit.unit } : {}),
    margin,
  };
}

function makeAnalyticalEvaluator(
  fn: (req: JointEvaluationRequest) => number,
  limits: readonly LimitSpec[],
): {
  readonly evaluateSingle: JointSingleEvaluator;
  readonly evaluateBatch: JointBatchEvaluator;
  readonly calls: JointEvaluationRequest[];
} {
  const calls: JointEvaluationRequest[] = [];
  const evalOne = (req: JointEvaluationRequest): JointEvaluationOutcome => {
    calls.push(req);
    const val = fn(req);
    const limitEvaluations = limits.map((lim) => evalScalarLimit(lim, val));
    const status = limitEvaluations.some((ev) => ev.status === "fail") ? "fail" : "pass";
    let worstMargin: number | undefined;
    let worstLimitId: string | undefined;
    for (const ev of limitEvaluations) {
      if (ev.margin !== undefined && (worstMargin === undefined || ev.margin < worstMargin)) {
        worstMargin = ev.margin;
        worstLimitId = ev.limitId;
      }
    }
    return {
      caseId: req.caseId,
      status,
      limitEvaluations,
      ...(worstMargin !== undefined ? { worstMargin } : {}),
      ...(worstLimitId !== undefined ? { worstLimitId } : {}),
    };
  };
  return {
    calls,
    evaluateSingle: (req) => evalOne(req),
    evaluateBatch: (reqs) => reqs.map((req) => evalOne(req)),
  };
}

// ============================================================================
// 1. Joint Space Utilities
// ============================================================================

test("joint-space: combinatorial space, canonical key, offsets, limit scale, metrics, and axis expansion", () => {
  assert.equal(computeFullCombinatorialSpace([]), 1);
  const axes: JointAxisMetadata[] = [
    {
      id: "temp",
      kind: "temperature",
      label: "T",
      unit: "degC",
      nominal: 25,
      min: 0,
      max: 85,
      levels: [0, 25, 85],
      source: "environment",
    },
    {
      id: "R1",
      kind: "component",
      ref: "R1",
      label: "R1",
      unit: "ohm",
      nominal: 1000,
      min: 1000,
      max: 1100,
      levels: [1000, 1100],
      source: "tolerance",
    },
    {
      id: "R2",
      kind: "component",
      ref: "R2",
      label: "R2",
      unit: "ohm",
      nominal: 500,
      min: 450,
      max: 500,
      levels: [450, 500],
      source: "tolerance",
    },
  ];
  assert.equal(computeFullCombinatorialSpace(axes), 3 * 2 * 2);

  // Canonical key: -0 vs 0, FP noise within 12 significant digits, key sorting & case insensitivity
  const keyA = canonicalJointPointKey(-0, 1.0, { R2: 500, R1: 1000 });
  const keyB = canonicalJointPointKey(0, 1 + 1e-14, { r1: 1000.00000000001, r2: 500 });
  assert.equal(keyA, keyB);

  // Normalized offsets handle asymmetric ranges and nominal===min / nominal===max without NaN/Infinity
  assert.equal(computeAxisNormalizedOffset(axes[0]!, 25), 0);
  assert.equal(computeAxisNormalizedOffset(axes[0]!, 85), 1);
  assert.equal(computeAxisNormalizedOffset(axes[0]!, 0), -1);
  assert.equal(computeAxisNormalizedOffset(axes[0]!, 55), 0.5);
  assert.equal(computeAxisNormalizedOffset(axes[1]!, 1000), 0);
  assert.equal(computeAxisNormalizedOffset(axes[1]!, 1050), 0.5);
  assert.equal(computeAxisNormalizedOffset(axes[2]!, 500), 0);
  assert.equal(computeAxisNormalizedOffset(axes[2]!, 475), -0.5);

  const offsets = computePointNormalizedOffsets(axes, { temp: 85, R1: 1050, R2: 450 });
  assert.deepEqual(offsets, { temp: 1, R1: 0.5, R2: -1 });

  // Immutable condition application
  const nom: JointNominalCondition = {
    temperatureC: 25,
    supplyScale: 1,
    componentValues: { R1: 1000, R2: 500 },
  };
  const applied = applyAxisValuesToCondition(axes, { temp: 85, R1: 1050 }, nom);
  assert.equal(applied.temperatureC, 85);
  assert.equal(applied.componentValues.R1, 1050);
  assert.equal(applied.componentValues.R2, 500);
  assert.equal(nom.temperatureC, 25);
  assert.equal(nom.componentValues.R1, 1000);

  // Limit scale
  assert.equal(computeLimitScale(makeScalarLimit("v", { min: 4.5, max: 5.5 })), 0.5);
  assert.equal(computeLimitScale(makeScalarLimit("f", { min: 1000 })), 1000);
  assert.equal(computeLimitScale(makeScalarLimit("z", { min: 0 })), 1e-9);

  // Multi-limit dimensionless comparison & focusLimitId behavior
  const vLim = makeScalarLimit("vout", { min: 4.5, max: 5.5, unit: "V" }); // scale=0.5
  const fLim = makeScalarLimit("freq", { min: 900, max: 1100, unit: "Hz" }); // scale=100
  const outcome: JointEvaluationOutcome = {
    caseId: "c1",
    status: "pass",
    limitEvaluations: [
      evalScalarLimit(vLim, 5.2), // margin=0.3, norm=0.6
      evalScalarLimit(fLim, 1090), // margin=10, norm=0.1 -> worse normalized!
    ],
  };
  const mAll = evaluateJointOutcomeMetrics(outcome, [vLim, fLim]);
  assert.equal(mAll.worstLimitId, "freq");
  assert.equal(mAll.worstMargin, 10);
  assert.equal(mAll.unit, "Hz");
  assert.ok(Math.abs((mAll.normalizedMargin ?? 0) - 0.1) < 1e-12);

  // Focus strictly on vout even if overall outcome failed due to freq
  const failFreqOutcome: JointEvaluationOutcome = {
    caseId: "c2",
    status: "fail",
    limitEvaluations: [
      evalScalarLimit(vLim, 5.1), // pass
      evalScalarLimit(fLim, 1150), // fail
    ],
  };
  const mFocusPass = evaluateJointOutcomeMetrics(failFreqOutcome, [vLim, fLim], "vout");
  assert.equal(mFocusPass.status, "pass");
  assert.equal(mFocusPass.worstLimitId, "vout");

  // Unknown outcome preserves unknown even with focusLimitId
  const unknownOutcome: JointEvaluationOutcome = {
    caseId: "c3",
    status: "unknown",
    limitEvaluations: [evalScalarLimit(vLim, 5.1)],
  };
  assert.equal(evaluateJointOutcomeMetrics(unknownOutcome, [vLim], "vout").status, "unknown");

  // expandAxisValues exact endpoints
  assert.deepEqual(expandAxisValues(-10, 10, 5), [-10, -5, 0, 5, 10]);
  assert.deepEqual(expandAxisValues(0.9, 1.1, 2), [0.9, 1.1]);
  assert.deepEqual(expandAxisValues(25, 25, 1), [25]);
});

// ============================================================================
// 2. Worst-Case Search: Interaction, Non-Monotonic Valley, High-Dim, Radius, Budget
// ============================================================================

test("joint-worst-case: interaction y = x1 + x2 + 2*x1*x2 finds upper (+1,+1)=4 AND lower (-1,+1)=-2 beating first-order (-1,-1)=0", async () => {
  const axes = makeComponentAxes(2);
  const nominalCondition = makeNominalFromAxes(axes);
  const interactionFn = (req: JointEvaluationRequest): number => {
    const x1 = req.componentValues.X1 ?? 0;
    const x2 = req.componentValues.X2 ?? 0;
    return x1 + x2 + 2 * x1 * x2;
  };

  // (a) Upper-bound failure: max = 3.0 -> fails at (+1, +1) = 4.0
  const upperLimits = [makeScalarLimit("y_max", { max: 3.0, unit: "V" })];
  const upperEval = makeAnalyticalEvaluator(interactionFn, upperLimits);
  const upperRes = await runJointWorstCaseSearch({
    axes,
    limits: upperLimits,
    nominalCondition,
    maxEvaluations: 32,
    evaluateSingle: upperEval.evaluateSingle,
    evaluateBatch: upperEval.evaluateBatch,
  });

  assert.equal(upperRes.status, "converged");
  assert.equal(upperRes.converged, true);
  assert.equal(upperRes.worstCase.status, "fail");
  assert.equal(upperRes.worstCase.measuredValue, 4);
  assert.equal(upperRes.worstCase.axisValues.X1, 1);
  assert.equal(upperRes.worstCase.axisValues.X2, 1);

  // (b) Lower-bound failure: min = -1.5 -> Stage 1 predicts (-1, -1) => y = 0 (PASS!),
  // Stage 3 must find (-1, +1) or (+1, -1) => y = -2.0 (FAIL, margin = -0.5).
  const lowerLimits = [makeScalarLimit("y_min", { min: -1.5, unit: "V" })];
  const lowerEval = makeAnalyticalEvaluator(interactionFn, lowerLimits);
  const lowerRes = await runJointWorstCaseSearch({
    axes,
    limits: lowerLimits,
    nominalCondition,
    maxEvaluations: 32,
    evaluateSingle: lowerEval.evaluateSingle,
    evaluateBatch: lowerEval.evaluateBatch,
  });

  assert.equal(lowerRes.status, "converged");
  assert.equal(lowerRes.converged, true);
  assert.equal(lowerRes.worstCase.status, "fail");
  assert.equal(lowerRes.worstCase.measuredValue, -2);
  assert.equal(lowerRes.worstCase.worstMargin, -0.5);
  assert.equal(
    (lowerRes.worstCase.axisValues.X1 ?? 0) * (lowerRes.worstCase.axisValues.X2 ?? 0),
    -1,
  );
  assert.equal(
    lowerRes.evaluationsUsed,
    lowerRes.stageBreakdown.screening +
      lowerRes.stageBreakdown.predictedCorner +
      lowerRes.stageBreakdown.interactionRefinement +
      lowerRes.stageBreakdown.localSearch +
      lowerRes.stageBreakdown.safetyRadius,
  );

  // (c) Pure interaction y = 2*x1*x2 where all first-order sensitivities are 0
  const pureLimits = [makeScalarLimit("pure_min", { min: -1.5 })];
  const pureEval = makeAnalyticalEvaluator(
    (req) => 2 * (req.componentValues.X1 ?? 0) * (req.componentValues.X2 ?? 0),
    pureLimits,
  );
  const pureRes = await runJointWorstCaseSearch({
    axes,
    limits: pureLimits,
    nominalCondition,
    maxEvaluations: 32,
    evaluateSingle: pureEval.evaluateSingle,
    evaluateBatch: pureEval.evaluateBatch,
  });
  assert.equal(pureRes.status, "converged");
  assert.equal(pureRes.topKAxisIds.length, 2);
  assert.equal(pureRes.worstCase.status, "fail");
  assert.equal(pureRes.worstCase.measuredValue, -2);
});

test("joint-worst-case: non-monotonic interior valley y = (x1 - 0.25)^2 + 0.1*x2 discovers interior failure", async () => {
  const axes = makeComponentAxes(2);
  const nominalCondition = makeNominalFromAxes(axes);
  const limits = [makeScalarLimit("valley", { min: 0.05, unit: "V" })];

  // Nominal (0, 0) -> 0.0625 (pass); endpoints x1=+-1 -> >= 0.4625 (pass);
  // interior minimum (0.25, -1) -> -0.1 (fail, margin = -0.15).
  const valleyEval = makeAnalyticalEvaluator((req) => {
    const x1 = req.componentValues.X1 ?? 0;
    const x2 = req.componentValues.X2 ?? 0;
    return (x1 - 0.25) ** 2 + 0.1 * x2;
  }, limits);

  const res = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    maxEvaluations: 48,
    evaluateSingle: valleyEval.evaluateSingle,
    evaluateBatch: valleyEval.evaluateBatch,
  });

  assert.equal(res.status, "converged");
  assert.equal(res.converged, true);
  assert.equal(res.nominalPoint.status, "pass");
  assert.equal(res.worstCase.status, "fail");
  assert.ok(
    Math.abs((res.worstCase.axisValues.X1 ?? 999) - 0.25) <= 0.02,
    `expected interior X1 near 0.25, got ${res.worstCase.axisValues.X1}`,
  );
  assert.equal(res.worstCase.axisValues.X2, -1);
  assert.ok((res.worstCase.measuredValue ?? 999) < -0.09);

  // Also verify non-quadratic valley y = |x1 - 0.37| + 0.1*x2 via 1D golden-section refinement
  const absEval = makeAnalyticalEvaluator((req) => {
    const x1 = req.componentValues.X1 ?? 0;
    const x2 = req.componentValues.X2 ?? 0;
    return Math.abs(x1 - 0.37) + 0.1 * x2;
  }, limits);
  const absRes = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    maxEvaluations: 48,
    evaluateSingle: absEval.evaluateSingle,
    evaluateBatch: absEval.evaluateBatch,
  });
  assert.equal(absRes.status, "converged");
  assert.equal(absRes.worstCase.status, "fail");
  assert.ok(
    Math.abs((absRes.worstCase.axisValues.X1 ?? 999) - 0.37) <= 0.04,
    `expected interior X1 near 0.37, got ${absRes.worstCase.axisValues.X1}`,
  );
});

test("joint-worst-case: 15-dim sparse space (32,768 corners) finds exact worst corner in <= 55 evals (speedup > 500x)", async () => {
  const axes = makeComponentAxes(15);
  const nominalCondition = makeNominalFromAxes(axes);
  const limits = [makeScalarLimit("sparse", { max: 3.0, unit: "V" })];

  // Only X2, X7, X13 are active; remaining 12 axes are inactive.
  // Exact worst corner: X2=+1, X7=-1, X13=+1 -> y = 2.0 + 1.5 + 1.0 = 4.5 (fail).
  const sparseEval = makeAnalyticalEvaluator((req) => {
    const x2 = req.componentValues.X2 ?? 0;
    const x7 = req.componentValues.X7 ?? 0;
    const x13 = req.componentValues.X13 ?? 0;
    return 2.0 * x2 - 1.5 * x7 + 1.0 * x13;
  }, limits);

  const res = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    topK: 4,
    maxEvaluations: 55,
    evaluateSingle: sparseEval.evaluateSingle,
    evaluateBatch: sparseEval.evaluateBatch,
  });

  assert.equal(res.fullCombinatorialSpace, 32768);
  assert.equal(res.status, "converged");
  assert.equal(res.converged, true);
  assert.ok(
    res.evaluationsUsed <= 55,
    `expected evaluationsUsed <= 55, got ${res.evaluationsUsed}`,
  );
  assert.ok(
    res.speedupRatio > 500,
    `expected speedupRatio > 500, got ${res.speedupRatio}`,
  );
  assert.equal(res.worstCase.status, "fail");
  assert.equal(res.worstCase.measuredValue, 4.5);
  assert.equal(res.worstCase.axisValues.X2, 1);
  assert.equal(res.worstCase.axisValues.X7, -1);
  assert.equal(res.worstCase.axisValues.X13, 1);
  assert.deepEqual(res.topKAxisIds.slice(0, 3), ["X2", "X7", "X13"]);
  assert.equal(res.safetyRadius.status, "found");
  assert.equal(res.safetyRadius.converged, true);
  assert.equal(
    res.evaluationsUsed,
    res.stageBreakdown.screening +
      res.stageBreakdown.predictedCorner +
      res.stageBreakdown.interactionRefinement +
      res.stageBreakdown.localSearch +
      res.stageBreakdown.safetyRadius,
  );
});

test("joint-worst-case: nearest-failure safety radius matches closed-form alpha*, safe-in-box, and nominal-failed", async () => {
  const axes = makeComponentAxes(2);
  const nominalCondition = makeNominalFromAxes(axes);

  // (a) Closed-form ray: y = 2*x1 + 1*x2, limit max = 1.8 -> worst (+1,+1)=3.0, alpha* = 1.8/3.0 = 0.6
  const rayLimits = [makeScalarLimit("ray", { max: 1.8, unit: "V" })];
  const rayEval = makeAnalyticalEvaluator(
    (req) => 2 * (req.componentValues.X1 ?? 0) + 1 * (req.componentValues.X2 ?? 0),
    rayLimits,
  );
  const rayRes = await runJointWorstCaseSearch({
    axes,
    limits: rayLimits,
    nominalCondition,
    radiusRelativeTolerance: 0.01,
    radiusMaxEvaluations: 16,
    maxEvaluations: 48,
    evaluateSingle: rayEval.evaluateSingle,
    evaluateBatch: rayEval.evaluateBatch,
  });

  assert.equal(rayRes.safetyRadius.status, "found");
  assert.equal(rayRes.safetyRadius.converged, true);
  assert.ok(rayRes.safetyRadius.alpha !== undefined);
  assert.ok(rayRes.safetyRadius.alphaLower !== undefined);
  assert.ok(rayRes.safetyRadius.alphaUpper !== undefined);
  assert.ok(rayRes.safetyRadius.intervalWidth !== undefined);
  assert.ok(
    Math.abs(rayRes.safetyRadius.alpha - 0.6) <= 0.01,
    `expected |alpha - 0.6| <= 0.01, got ${rayRes.safetyRadius.alpha}`,
  );
  assert.ok(rayRes.safetyRadius.intervalWidth <= 0.01);
  assert.ok(
    rayRes.safetyRadius.alphaLower <= 0.6 && rayRes.safetyRadius.alphaUpper >= 0.6,
  );
  assert.equal(rayRes.safetyRadius.nearestFailure?.status, "fail");
  assert.ok(
    Math.abs(
      (rayRes.safetyRadius.nearestFailure?.normalizedOffsets.X1 ?? 0) -
        rayRes.safetyRadius.alphaUpper,
    ) <= 1e-12,
  );
  assert.ok(
    Math.abs(
      (rayRes.safetyRadius.nearestFailure?.normalizedOffsets.X2 ?? 0) -
        rayRes.safetyRadius.alphaUpper,
    ) <= 1e-12,
  );

  // (b) safe-in-box: max = 5.0 -> never fails inside [-1, 1]^2 => alpha === 1
  const safeLimits = [makeScalarLimit("safe", { max: 5.0 })];
  const safeEval = makeAnalyticalEvaluator(
    (req) => 2 * (req.componentValues.X1 ?? 0) + (req.componentValues.X2 ?? 0),
    safeLimits,
  );
  const safeRes = await runJointWorstCaseSearch({
    axes,
    limits: safeLimits,
    nominalCondition,
    evaluateSingle: safeEval.evaluateSingle,
    evaluateBatch: safeEval.evaluateBatch,
  });
  assert.equal(safeRes.safetyRadius.status, "safe-in-box");
  assert.equal(safeRes.safetyRadius.converged, true);
  assert.equal(safeRes.safetyRadius.alpha, 1);
  assert.equal(safeRes.safetyRadius.evaluationsUsed, 0);

  // (c) nominal-failed: max = -0.5 -> nominal y=0 already fails => alpha === 0
  const nomFailLimits = [makeScalarLimit("nomfail", { max: -0.5 })];
  const nomFailEval = makeAnalyticalEvaluator(
    (req) => 2 * (req.componentValues.X1 ?? 0) + (req.componentValues.X2 ?? 0),
    nomFailLimits,
  );
  const nomFailRes = await runJointWorstCaseSearch({
    axes,
    limits: nomFailLimits,
    nominalCondition,
    evaluateSingle: nomFailEval.evaluateSingle,
    evaluateBatch: nomFailEval.evaluateBatch,
  });
  assert.equal(nomFailRes.safetyRadius.status, "nominal-failed");
  assert.equal(nomFailRes.safetyRadius.converged, true);
  assert.equal(nomFailRes.safetyRadius.alpha, 0);
  assert.equal(nomFailRes.safetyRadius.evaluationsUsed, 0);
  assert.equal(nomFailRes.safetyRadius.nearestFailure?.caseId, nomFailRes.nominalPoint.caseId);
});

test("joint-worst-case: budget exhaustion enforces evaluationsUsed <= budget and seedCache avoids re-evaluation", async () => {
  const axes = makeComponentAxes(10);
  const nominalCondition = makeNominalFromAxes(axes);
  const limits = [makeScalarLimit("lin", { max: 5.0 })];
  const evalFn = (req: JointEvaluationRequest): number =>
    Object.values(req.componentValues).reduce((sum, v) => sum + v, 0);

  const ev1 = makeAnalyticalEvaluator(evalFn, limits);
  const budget = 5;
  const res = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    maxEvaluations: budget,
    evaluateSingle: ev1.evaluateSingle,
    evaluateBatch: ev1.evaluateBatch,
  });

  assert.equal(res.status, "budget-exhausted");
  assert.equal(res.converged, false);
  assert.ok(res.evaluationsUsed <= budget);
  assert.equal(ev1.calls.length, res.evaluationsUsed);

  // seedCache reuse: nominal pre-seeded -> cacheHits >= 1 and 0 budget spent on nominal
  const axes2 = axes.slice(0, 2);
  const nom2 = makeNominalFromAxes(axes2);
  const seedKey = canonicalJointPointKey(
    nom2.temperatureC,
    nom2.supplyScale,
    nom2.componentValues,
  );
  const seedCache = new Map<string, JointEvaluationOutcome>([
    [
      seedKey,
      {
        caseId: "pre-seeded-nominal",
        status: "pass",
        limitEvaluations: [evalScalarLimit(limits[0]!, 0)],
        worstMargin: 5,
        worstLimitId: "lin",
      },
    ],
  ]);

  const ev2 = makeAnalyticalEvaluator(evalFn, limits);
  const resSeeded = await runJointWorstCaseSearch({
    axes: axes2,
    limits,
    nominalCondition: nom2,
    maxEvaluations: 16,
    findNearestFailure: false,
    seedCache,
    evaluateSingle: ev2.evaluateSingle,
    evaluateBatch: ev2.evaluateBatch,
  });
  assert.equal(resSeeded.nominalPoint.caseId, "pre-seeded-nominal");
  assert.ok(resSeeded.cacheHits >= 1);
  assert.equal(resSeeded.safetyRadius.status, "skipped");
  assert.equal(ev2.calls.length, resSeeded.evaluationsUsed);

  // Nominal unknown -> solver-failed
  const resUnknown = await runJointWorstCaseSearch({
    axes: axes2,
    limits,
    nominalCondition: nom2,
    evaluateSingle: (req) => ({
      caseId: req.caseId,
      status: "unknown",
      limitEvaluations: [],
      errorMessage: "SPICE convergence failure",
    }),
  });
  assert.equal(resUnknown.status, "solver-failed");
  assert.equal(resUnknown.converged, false);
  assert.equal(resUnknown.safetyRadius.status, "solver-failed");
});

// ============================================================================
// 3. 2D Joint Heatmap
// ============================================================================

test("joint-heatmap: nominal vs worst-tolerance background, ratios, worstCell, nominalMarker, and axis precedence", async () => {
  const limits = [makeScalarLimit("vout", { min: 4.5, unit: "V" })];
  const nominalCondition: JointNominalCondition = {
    temperatureC: 25,
    supplyScale: 1.0,
    componentValues: { R1: 1000, R2: 1000, R_LOAD: 200 },
  };

  // Analytical Vout = 5.0 * supplyScale * (R2 / (R1 + R2)) * 2 * (1 - 0.002*(T - 25))
  // Nominal at T=25, S=1.0, R1=R2=1000 => Vout = 5.0 V (margin = +0.5 V).
  // Under worst-tolerance R1=1100, R2=900 => divider drops by 0.9 => Vout drops by 10%!
  const modelFn = (req: JointEvaluationRequest): number => {
    const r1 = req.componentValues.R1 ?? 1000;
    const r2 = req.componentValues.R2 ?? 1000;
    const divider = (2 * r2) / (r1 + r2);
    const tempFactor = 1 - 0.002 * (req.temperatureC - 25);
    return 5.0 * req.supplyScale * divider * tempFactor;
  };

  const xAxis = {
    id: "temperature",
    kind: "temperature" as const,
    label: "Temperature",
    unit: "degC",
    values: [0, 25, 85],
  };
  const yAxis = {
    id: "supplyScale",
    kind: "supplyScale" as const,
    label: "Supply Scale",
    values: [0.9, 1.0, 1.1],
  };

  const evalNom = makeAnalyticalEvaluator(modelFn, limits);
  const hmNom = await runJointHeatmap({
    id: "temp-vs-supply-nom",
    title: "Temp vs Supply (Nominal)",
    xAxis,
    yAxis,
    limits,
    nominalCondition,
    backgroundMode: "nominal",
    evaluateBatch: evalNom.evaluateBatch,
  });

  assert.equal(hmNom.totalCells, 9);
  assert.equal(hmNom.evaluationsUsed, 9);
  assert.equal(hmNom.cacheHits, 0);
  assert.equal(hmNom.passCount + hmNom.failCount + hmNom.unknownCount, 9);
  assert.equal(hmNom.safeRatio, hmNom.passCount / 9);
  assert.equal(hmNom.failRatio, hmNom.failCount / 9);
  assert.deepEqual(hmNom.nominalMarker, { x: 25, y: 1 });
  // Worst cell is highest temperature (85) and lowest supplyScale (0.9)
  assert.equal(hmNom.worstCell?.x, 85);
  assert.equal(hmNom.worstCell?.y, 0.9);
  assert.equal(hmNom.worstCell?.status, "fail");
  assert.equal(hmNom.unit, "V");

  // Compare with worst-tolerance background
  const evalWorst = makeAnalyticalEvaluator(modelFn, limits);
  const hmWorst = await runJointHeatmap({
    id: "temp-vs-supply-wc",
    xAxis,
    yAxis,
    limits,
    nominalCondition,
    backgroundMode: "worst-tolerance",
    worstCaseComponentValues: { R1: 1100, R2: 900 },
    evaluateBatch: evalWorst.evaluateBatch,
  });
  assert.ok(
    hmWorst.safeRatio < hmNom.safeRatio,
    `expected worst-tolerance safeRatio (${hmWorst.safeRatio}) < nominal (${hmNom.safeRatio})`,
  );
  assert.ok((hmWorst.minMargin ?? 0) < (hmNom.minMargin ?? 0));

  // Verify axis precedence over BOTH worstCaseComponentValues AND fixed overrides!
  const seenR1: number[] = [];
  const seenTemp: number[] = [];
  const precedenceRes = await runJointHeatmap({
    id: "precedence-check",
    xAxis: {
      id: "R1",
      kind: "component",
      ref: "R1",
      label: "R1",
      unit: "ohm",
      values: [950, 1050],
    },
    yAxis: {
      id: "temperature",
      kind: "temperature",
      label: "T",
      unit: "degC",
      values: [0, 85],
    },
    limits,
    nominalCondition,
    backgroundMode: "worst-tolerance",
    worstCaseComponentValues: { R1: 9999, R2: 900 },
    fixed: { temperatureC: 50, componentValues: { R1: 8888, R_LOAD: 150 } },
    evaluateBatch: (reqs) =>
      reqs.map((req) => {
        seenR1.push(req.componentValues.R1 ?? -1);
        seenTemp.push(req.temperatureC);
        assert.equal(req.componentValues.R2, 900);
        assert.equal(req.componentValues.R_LOAD, 150);
        return {
          caseId: req.caseId,
          status: "pass",
          limitEvaluations: [evalScalarLimit(limits[0]!, 5.0)],
          worstMargin: 0.5,
          worstLimitId: "vout",
        };
      }),
  });
  assert.equal(precedenceRes.totalCells, 4);
  assert.deepEqual([...new Set(seenR1)].sort((a, b) => a - b), [950, 1050]);
  assert.deepEqual([...new Set(seenTemp)].sort((a, b) => a - b), [0, 85]);
  // Swept parameters must not be listed in fixedConditions summary
  assert.equal(precedenceRes.fixedConditions.temperatureC, undefined);
  assert.equal(precedenceRes.fixedConditions.R1, undefined);
  assert.equal(precedenceRes.fixedConditions.R_LOAD, 150);

  // seedCache & AbortSignal on heatmap
  const hmSeedKey = canonicalJointPointKey(25, 1.0, nominalCondition.componentValues);
  const hmSeed = new Map<string, JointEvaluationOutcome>([
    [
      hmSeedKey,
      {
        caseId: "seeded-center",
        status: "pass",
        limitEvaluations: [evalScalarLimit(limits[0]!, 5.0)],
        worstMargin: 0.5,
        worstLimitId: "vout",
      },
    ],
  ]);
  const evalCached = makeAnalyticalEvaluator(modelFn, limits);
  const hmCached = await runJointHeatmap({
    id: "hm-cached",
    xAxis,
    yAxis,
    limits,
    nominalCondition,
    seedCache: hmSeed,
    evaluateBatch: evalCached.evaluateBatch,
  });
  assert.equal(hmCached.cacheHits, 1);
  assert.equal(hmCached.evaluationsUsed, 8);
  assert.equal(evalCached.calls.length, 8);

  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const evalAborted = makeAnalyticalEvaluator(modelFn, limits);
  const hmAborted = await runJointHeatmap({
    id: "hm-aborted",
    xAxis,
    yAxis,
    limits,
    nominalCondition,
    evaluateBatch: evalAborted.evaluateBatch,
    signal: abortCtrl.signal,
  });
  assert.equal(hmAborted.evaluationsUsed, 0);
  assert.equal(hmAborted.unknownCount, 9);
  assert.equal(evalAborted.calls.length, 0);
});

// ============================================================================
// 4. Conditional Boundary Curves
// ============================================================================

test("joint-boundary: fail-to-pass, pass-to-fail, and always-fail curves compute exact bounds and safeEnvelope", async () => {
  const nominalCondition: JointNominalCondition = {
    temperatureC: 25,
    supplyScale: 1.0,
    componentValues: { R_LOAD: 300, R1: 1000 },
  };

  // (a) fail-to-pass: Vout = 5.0 * S * R_LOAD / (R_LOAD + 100) >= 4.0
  // Exact critical R_LOAD*(S) = 400 / (5*S - 4):
  //   S = 0.9 -> 400 / 0.5 = 800
  //   S = 1.0 -> 400 / 1.0 = 400
  //   S = 1.1 -> 400 / 1.5 = 266.6667
  const limitsFtp = [makeScalarLimit("vout_min", { min: 4.0, unit: "V" })];
  const evalFtp = makeAnalyticalEvaluator((req) => {
    const rl = req.componentValues.R_LOAD ?? 300;
    return (5.0 * req.supplyScale * rl) / (rl + 100);
  }, limitsFtp);

  const ftpRes = await runConditionalBoundary({
    id: "rload-vs-supply",
    title: "Minimum R_LOAD vs Supply Scale",
    conditionAxis: {
      id: "supplyScale",
      kind: "supplyScale",
      label: "Supply Scale",
      values: [0.9, 1.0, 1.1],
    },
    searchAxis: {
      id: "R_LOAD",
      kind: "component",
      ref: "R_LOAD",
      label: "R_LOAD",
      unit: "ohm",
      min: 100,
      max: 1000,
    },
    limits: limitsFtp,
    nominalCondition,
    coarseSteps: 8,
    relativeTolerance: 0.01,
    maxEvaluations: 32,
    evaluateSingle: evalFtp.evaluateSingle,
  });

  assert.equal(ftpRes.slices.length, 3);
  const expectedCriticalFtp = [800, 400, 400 / 1.5];
  for (let i = 0; i < 3; i += 1) {
    const s = ftpRes.slices[i]!;
    const exact = expectedCriticalFtp[i]!;
    assert.equal(s.status, "found");
    assert.equal(s.converged, true);
    assert.equal(s.direction, "fail-to-pass");
    assert.ok(s.lowerBound !== undefined && s.upperBound !== undefined);
    assert.equal(s.firstFailValue, s.lowerBound);
    assert.equal(s.lastPassValue, s.upperBound);
    assert.ok(
      s.lowerBound <= exact && s.upperBound >= exact,
      `slice ${i}: [${s.lowerBound}, ${s.upperBound}] must bracket ${exact}`,
    );
    assert.ok((s.relativeWidth ?? 1) <= 0.01);
  }
  assert.equal(ftpRes.mostRestrictiveSliceIndex, 0);
  assert.equal(ftpRes.safeEnvelope?.direction, "fail-to-pass");
  assert.equal(ftpRes.safeEnvelope?.guaranteedSafeMin, ftpRes.slices[0]!.upperBound);
  assert.equal(ftpRes.safeEnvelope?.guaranteedSafeMax, 1000);
  assert.equal(
    ftpRes.evaluationsUsed,
    ftpRes.slices.reduce((sum, s) => sum + s.evaluationsUsed, 0),
  );

  // (b) pass-to-fail: max safe temperature T*(S) = 50 + 30*(S - 0.9)/0.2
  // Passes when T <= T*(S): S=0.9 -> 50°C, S=1.0 -> 65°C, S=1.1 -> 80°C
  const limitsPtf = [makeScalarLimit("tmax", { max: 0, unit: "degC" })];
  const evalPtf = makeAnalyticalEvaluator((req) => {
    const tCrit = 50 + (30 * (req.supplyScale - 0.9)) / 0.2;
    return req.temperatureC - tCrit; // <= 0 passes, > 0 fails
  }, limitsPtf);

  const ptfRes = await runConditionalBoundary({
    id: "tmax-vs-supply",
    conditionAxis: {
      id: "supplyScale",
      kind: "supplyScale",
      label: "Supply Scale",
      values: [0.9, 1.0, 1.1],
    },
    searchAxis: {
      id: "temperature",
      kind: "temperature",
      label: "Temperature",
      unit: "degC",
      min: 0,
      max: 100,
    },
    limits: limitsPtf,
    nominalCondition,
    coarseSteps: 8,
    relativeTolerance: 0.01,
    maxEvaluations: 32,
    evaluateSingle: evalPtf.evaluateSingle,
  });

  const expectedCriticalPtf = [50, 65, 80];
  for (let i = 0; i < 3; i += 1) {
    const s = ptfRes.slices[i]!;
    const exact = expectedCriticalPtf[i]!;
    assert.equal(s.status, "found");
    assert.equal(s.converged, true);
    assert.equal(s.direction, "pass-to-fail");
    assert.equal(s.lastPassValue, s.lowerBound);
    assert.equal(s.firstFailValue, s.upperBound);
    assert.ok(s.lowerBound! <= exact && s.upperBound! >= exact);
  }
  assert.equal(ptfRes.mostRestrictiveSliceIndex, 0);
  assert.equal(ptfRes.safeEnvelope?.direction, "pass-to-fail");
  assert.equal(ptfRes.safeEnvelope?.guaranteedSafeMin, 0);
  assert.equal(ptfRes.safeEnvelope?.guaranteedSafeMax, ptfRes.slices[0]!.lowerBound);

  // (c) always-fail slice -> most restrictive with no guaranteed safe range
  const alwaysFailRes = await runConditionalBoundary({
    id: "always-fail-slice",
    conditionAxis: {
      id: "supplyScale",
      kind: "supplyScale",
      label: "Supply Scale",
      values: [0.7, 1.0],
    },
    searchAxis: {
      id: "R_LOAD",
      kind: "component",
      ref: "R_LOAD",
      label: "R_LOAD",
      unit: "ohm",
      min: 100,
      max: 1000,
    },
    limits: limitsFtp,
    nominalCondition,
    evaluateSingle: evalFtp.evaluateSingle,
  });
  assert.equal(alwaysFailRes.slices[0]!.status, "always-fail");
  assert.equal(alwaysFailRes.mostRestrictiveSliceIndex, 0);
  assert.equal(alwaysFailRes.safeEnvelope?.guaranteedSafeMin, undefined);
  assert.equal(alwaysFailRes.safeEnvelope?.guaranteedSafeMax, undefined);

  // (d) worst-tolerance background & axis precedence + pre-aborted AbortSignal
  const seenCondSupply = new Set<number>();
  const seenSearchRload: number[] = [];
  const cbPrecRes = await runConditionalBoundary({
    id: "cb-precedence",
    conditionAxis: {
      id: "supplyScale",
      kind: "supplyScale",
      label: "Supply Scale",
      values: [0.95, 1.05],
    },
    searchAxis: {
      id: "R_LOAD",
      kind: "component",
      ref: "R_LOAD",
      label: "R_LOAD",
      unit: "ohm",
      min: 100,
      max: 1000,
    },
    limits: limitsFtp,
    nominalCondition,
    backgroundMode: "worst-tolerance",
    worstCaseComponentValues: { R_LOAD: 9999, R1: 1100 },
    fixed: { supplyScale: 0.5, componentValues: { R_LOAD: 8888 } },
    coarseSteps: 4,
    maxEvaluations: 16,
    evaluateSingle: (req) => {
      seenCondSupply.add(req.supplyScale);
      seenSearchRload.push(req.componentValues.R_LOAD ?? -1);
      assert.equal(req.componentValues.R1, 1100);
      assert.ok(
        (req.componentValues.R_LOAD ?? -1) >= 100 &&
          (req.componentValues.R_LOAD ?? -1) <= 1000,
      );
      return evalFtp.evaluateSingle(req);
    },
  });
  assert.deepEqual([...seenCondSupply].sort((a, b) => a - b), [0.95, 1.05]);
  assert.ok(seenSearchRload.length > 0);
  assert.equal(cbPrecRes.fixedConditions.supplyScale, undefined);
  assert.equal(cbPrecRes.fixedConditions.R_LOAD, undefined);

  const cbAbort = new AbortController();
  cbAbort.abort();
  const cbAbortedCalls: JointEvaluationRequest[] = [];
  const cbAbortedRes = await runConditionalBoundary({
    id: "cb-aborted",
    conditionAxis: {
      id: "supplyScale",
      kind: "supplyScale",
      label: "Supply Scale",
      values: [0.9, 1.0],
    },
    searchAxis: {
      id: "R_LOAD",
      kind: "component",
      ref: "R_LOAD",
      label: "R_LOAD",
      min: 100,
      max: 1000,
    },
    limits: limitsFtp,
    nominalCondition,
    evaluateSingle: (req) => {
      cbAbortedCalls.push(req);
      return evalFtp.evaluateSingle(req);
    },
    signal: cbAbort.signal,
  });
  assert.equal(cbAbortedCalls.length, 0);
  assert.equal(cbAbortedRes.evaluationsUsed, 0);
  assert.equal(cbAbortedRes.slices[0]!.status, "cancelled");
  assert.equal(cbAbortedRes.slices[1]!.status, "cancelled");
});

// ============================================================================
// 5. AbortSignal Cancellation & Concurrency-Independent Determinism
// ============================================================================

test("joint-worst-case: AbortSignal pre-abort, mid-search abort, and concurrency-independent determinism", async () => {
  const axes = makeComponentAxes(4);
  const nominalCondition = makeNominalFromAxes(axes);
  const limits = [makeScalarLimit("det", { min: -2.0, max: 2.5, unit: "V" })];
  const fn = (req: JointEvaluationRequest): number => {
    const x1 = req.componentValues.X1 ?? 0;
    const x2 = req.componentValues.X2 ?? 0;
    const x3 = req.componentValues.X3 ?? 0;
    const x4 = req.componentValues.X4 ?? 0;
    return 1.2 * x1 - 0.9 * x2 + 0.8 * x1 * x2 + 0.4 * x3 + 0.1 * x4;
  };

  // (a) Pre-aborted signal: 0 evaluations invoked
  const preController = new AbortController();
  preController.abort();
  const preEval = makeAnalyticalEvaluator(fn, limits);
  const preRes = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    evaluateSingle: preEval.evaluateSingle,
    evaluateBatch: preEval.evaluateBatch,
    signal: preController.signal,
  });
  assert.equal(preRes.status, "cancelled");
  assert.equal(preRes.converged, false);
  assert.equal(preRes.evaluationsUsed, 0);
  assert.equal(preEval.calls.length, 0);
  assert.equal(preRes.safetyRadius.status, "cancelled");

  // (b) Mid-search abort after 3 evaluator invocations
  const midController = new AbortController();
  let midCount = 0;
  const baseEval = makeAnalyticalEvaluator(fn, limits);
  const midRes = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    evaluateSingle: (req, sig) => {
      midCount += 1;
      if (midCount >= 3) {
        midController.abort();
      }
      return baseEval.evaluateSingle(req, sig);
    },
    signal: midController.signal,
  });
  assert.equal(midRes.status, "cancelled");
  assert.equal(midRes.converged, false);
  assert.ok(midRes.evaluationsUsed <= 3);

  // (c) Determinism: sequential single-eval run vs async reversed-order batch run produce deepStrictEqual results
  const evalA = makeAnalyticalEvaluator(fn, limits);
  const runA = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    maxEvaluations: 48,
    evaluateSingle: evalA.evaluateSingle,
  });

  const evalB = makeAnalyticalEvaluator(fn, limits);
  const runB = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    maxEvaluations: 48,
    evaluateSingle: evalB.evaluateSingle,
    evaluateBatch: async (reqs) => {
      const outcomes = await Promise.resolve(evalB.evaluateBatch(reqs));
      // Return in reversed order to prove concurrency/order independence!
      return [...outcomes].reverse();
    },
  });

  assert.deepStrictEqual(runA, runB);
});

test("joint-worst-case: 17-dim realistic circuit model (294,912 corners) converges within 80 eval budget including safety radius", async () => {
  // 2 environment axes (3 levels each) + 15 component tolerances (2 levels each) = 3*3*2^15 = 294,912
  const envAxes: JointAxisMetadata[] = [
    {
      id: "temperature",
      kind: "temperature",
      label: "Temperature",
      unit: "degC",
      nominal: 25,
      min: 0,
      max: 85,
      levels: [0, 25, 85],
      source: "environment",
    },
    {
      id: "supplyScale",
      kind: "supplyScale",
      label: "Supply Scale",
      nominal: 1.0,
      min: 0.9,
      max: 1.1,
      levels: [0.9, 1.0, 1.1],
      source: "environment",
    },
  ];
  const compAxes = makeComponentAxes(15, { min: 0.95, max: 1.05, nominal: 1.0 });
  const axes: JointAxisMetadata[] = [...envAxes, ...compAxes];
  const nominalCondition = makeNominalFromAxes(axes, 25, 1.0);
  const limits = [makeScalarLimit("freq", { min: 0.85, max: 1.15, unit: "Hz" })];

  // Monotonic frequency model dominated by X1, X2, supplyScale, temperature, plus small drifts
  const modelEval = makeAnalyticalEvaluator((req) => {
    const tDrift = 1 + 0.0005 * (req.temperatureC - 25);
    const sDrift = 1 + 0.6 * (req.supplyScale - 1.0);
    const r1 = req.componentValues.X1 ?? 1.0;
    const c1 = req.componentValues.X2 ?? 1.0;
    const r2 = req.componentValues.X3 ?? 1.0;
    let minor = 0;
    for (let i = 4; i <= 15; i += 1) {
      minor += 0.02 * ((req.componentValues[`X${i}`] ?? 1.0) - 1.0);
    }
    return (sDrift * tDrift) / (r1 * c1 * (0.5 + 0.5 * r2)) + minor;
  }, limits);

  const res = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    topK: 4,
    maxEvaluations: 80,
    evaluateSingle: modelEval.evaluateSingle,
    evaluateBatch: modelEval.evaluateBatch,
  });

  assert.equal(res.fullCombinatorialSpace, 294912);
  assert.equal(res.status, "converged");
  assert.equal(res.converged, true);
  assert.ok(
    res.evaluationsUsed <= 80,
    `expected evaluationsUsed <= 80, got ${res.evaluationsUsed}`,
  );
  assert.equal(res.worstCase.status, "fail");
  assert.equal(res.safetyRadius.status, "found");
  assert.equal(res.safetyRadius.converged, true);
  assert.ok(res.speedupRatio > 3000);
});

// ============================================================================
// 6. Verifier Soundness Regressions (Mid-Search Unknown, Empty Axes, Noise Jitter, Unconverged Boundary)
// ============================================================================

test("joint-worst-case: mid-search unknown evaluation yields solver-failed (never converged or safe-in-box)", async () => {
  const axes = makeComponentAxes(3);
  const nominalCondition = makeNominalFromAxes(axes);
  const limits = [makeScalarLimit("v", { max: 5.0, unit: "V" })];

  // Nominal passes, all valid points pass, but corner (X1=+1, X2=+1, X3=+1) fails to solve ("unknown")
  const res = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    maxEvaluations: 32,
    evaluateSingle: (req) => {
      const x1 = req.componentValues.X1 ?? 0;
      const x2 = req.componentValues.X2 ?? 0;
      const x3 = req.componentValues.X3 ?? 0;
      if (x1 === 1 && x2 === 1 && x3 === 1) {
        return {
          caseId: req.caseId,
          status: "unknown",
          limitEvaluations: [],
          errorMessage: "ngspice timestep too small at extreme corner",
        };
      }
      const val = x1 + 0.5 * x2 + 0.25 * x3;
      return {
        caseId: req.caseId,
        status: "pass",
        limitEvaluations: [evalScalarLimit(limits[0]!, val)],
        worstMargin: 5.0 - val,
        worstLimitId: "v",
      };
    },
  });

  assert.equal(res.status, "solver-failed");
  assert.equal(res.converged, false);
  assert.equal(res.safetyRadius.status, "solver-failed");
  assert.equal(res.safetyRadius.converged, false);
  assert.equal(res.safetyRadius.alpha, undefined);
  assert.ok(res.message?.includes("timestep too small"));

  // Cached unknown from seedCache also triggers solver-failed
  const badKey = canonicalJointPointKey(25, 1, { X1: 1, X2: 0, X3: 0 });
  const seedWithUnknown = new Map<string, JointEvaluationOutcome>([
    [
      badKey,
      {
        caseId: "cached-bad",
        status: "unknown",
        limitEvaluations: [],
        errorMessage: "cached solver failure",
      },
    ],
  ]);
  const resCachedUnknown = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    maxEvaluations: 32,
    seedCache: seedWithUnknown,
    evaluateSingle: (req) => ({
      caseId: req.caseId,
      status: "pass",
      limitEvaluations: [evalScalarLimit(limits[0]!, 0)],
      worstMargin: 5.0,
      worstLimitId: "v",
    }),
  });
  assert.equal(resCachedUnknown.status, "solver-failed");
  assert.equal(resCachedUnknown.converged, false);
  assert.equal(resCachedUnknown.safetyRadius.status, "solver-failed");
});

test("joint-worst-case: empty axes skips safety radius instead of falsely claiming safe-in-box alpha=1", async () => {
  const nominalCondition: JointNominalCondition = {
    temperatureC: 25,
    supplyScale: 1.0,
    componentValues: { R1: 1000 },
  };
  const limits = [makeScalarLimit("v", { min: 4.5, max: 5.5, unit: "V" })];

  const res = await runJointWorstCaseSearch({
    axes: [],
    limits,
    nominalCondition,
    evaluateSingle: (req) => ({
      caseId: req.caseId,
      status: "pass",
      limitEvaluations: [evalScalarLimit(limits[0]!, 5.0)],
      worstMargin: 0.5,
      worstLimitId: "v",
    }),
  });

  assert.equal(res.fullCombinatorialSpace, 1);
  assert.equal(res.evaluationsUsed, 1);
  assert.equal(res.safetyRadius.status, "skipped");
  assert.equal(res.safetyRadius.converged, false);
  assert.equal(res.safetyRadius.alpha, undefined);
});

test("joint-worst-case: SPICE-like 1e-11 interpolation jitter on noise axes does not trigger redundant local-search sweeps", async () => {
  const axes = makeComponentAxes(15);
  const nominalCondition = makeNominalFromAxes(axes);
  const limits = [makeScalarLimit("jitter", { max: 2.0, unit: "s" })];

  // X1, X2, X3 dominate; X4..X15 contribute tiny 1e-11 numerical jitter
  const jitterEval = makeAnalyticalEvaluator((req) => {
    const x1 = req.componentValues.X1 ?? 0;
    const x2 = req.componentValues.X2 ?? 0;
    const x3 = req.componentValues.X3 ?? 0;
    let noise = 0;
    for (let i = 4; i <= 15; i += 1) {
      noise += (i * 1e-11) * (req.componentValues[`X${i}`] ?? 0);
    }
    return 1.5 * x1 + 1.0 * x2 + 0.5 * x3 + noise;
  }, limits);

  const res = await runJointWorstCaseSearch({
    axes,
    limits,
    nominalCondition,
    topK: 4,
    maxEvaluations: 55,
    evaluateSingle: jitterEval.evaluateSingle,
    evaluateBatch: jitterEval.evaluateBatch,
  });

  assert.equal(res.status, "converged");
  assert.equal(res.converged, true);
  assert.ok(res.evaluationsUsed <= 55, `got ${res.evaluationsUsed}`);
  assert.ok(res.stageBreakdown.localSearch <= 8, `localSearch used ${res.stageBreakdown.localSearch}`);
  assert.equal(res.safetyRadius.status, "found");
  assert.equal(res.safetyRadius.converged, true);
});

test("joint-boundary: unconverged budget-exhausted slice with bracket never claims guaranteed safe envelope", async () => {
  const nominalCondition: JointNominalCondition = {
    temperatureC: 25,
    supplyScale: 1.0,
    componentValues: { R_LOAD: 300 },
  };
  const limits = [makeScalarLimit("vout", { min: 4.0, unit: "V" })];
  const ev = makeAnalyticalEvaluator((req) => {
    const rl = req.componentValues.R_LOAD ?? 300;
    return (5.0 * req.supplyScale * rl) / (rl + 100);
  }, limits);

  // maxEvaluations = 5 with coarseSteps = 4 leaves 0 bisection budget -> bracket exists but unconverged!
  const res = await runConditionalBoundary({
    id: "unconverged-envelope",
    conditionAxis: {
      id: "supplyScale",
      kind: "supplyScale",
      label: "Supply Scale",
      values: [0.9, 1.0],
    },
    searchAxis: {
      id: "R_LOAD",
      kind: "component",
      ref: "R_LOAD",
      label: "R_LOAD",
      unit: "ohm",
      min: 100,
      max: 1000,
    },
    limits,
    nominalCondition,
    coarseSteps: 4,
    relativeTolerance: 0.001,
    maxEvaluations: 5,
    evaluateSingle: ev.evaluateSingle,
  });

  assert.equal(res.slices[0]!.status, "budget-exhausted");
  assert.equal(res.slices[0]!.converged, false);
  assert.ok(res.slices[0]!.lowerBound !== undefined);
  assert.equal(res.safeEnvelope?.guaranteedSafeMin, undefined);
  assert.equal(res.safeEnvelope?.guaranteedSafeMax, undefined);
  assert.ok(
    res.safeEnvelope?.summary.includes("Incomplete"),
    `expected incomplete summary, got: ${res.safeEnvelope?.summary}`,
  );
  assert.ok(!res.safeEnvelope?.summary.startsWith("Guaranteed safe"));
});
