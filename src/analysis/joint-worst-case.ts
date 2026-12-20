import type {
  JointAxisMetadata,
  JointAxisSensitivity,
  JointEvaluatedPoint,
  JointSafetyRadiusResult,
  JointSearchStatus,
  JointWorstCaseSearchResult,
  LimitSpec,
} from "../core/index.js";
import {
  applyAxisValuesToCondition,
  canonicalJointPointKey,
  compareJointMetricsWorse,
  computeFullCombinatorialSpace,
  computeLimitScale,
  computePointNormalizedOffsets,
  evaluateJointOutcomeMetrics,
  isAbortLikeError,
  normalizeZero,
  resolveLimitBounds,
  type JointBatchEvaluator,
  type JointEvaluationOutcome,
  type JointEvaluationRequest,
  type JointNominalCondition,
  type JointSingleEvaluator,
} from "./joint-space.js";

export const JOINT_WORST_CASE_ALGORITHM_VERSION = "adaptive-sensitivity-joint-v1" as const;
export const DEFAULT_JOINT_TOP_K = 4;
export const DEFAULT_JOINT_MAX_EVALUATIONS = 64;
export const DEFAULT_JOINT_RADIUS_RELATIVE_TOLERANCE = 0.01;
export const DEFAULT_JOINT_RADIUS_MAX_EVALUATIONS = 16;

export interface JointWorstCaseSearchOptions {
  readonly axes: readonly JointAxisMetadata[];
  readonly limits: readonly LimitSpec[];
  readonly nominalCondition: JointNominalCondition;
  readonly topK?: number;
  readonly maxEvaluations?: number;
  readonly findNearestFailure?: boolean;
  readonly radiusRelativeTolerance?: number;
  readonly radiusMaxEvaluations?: number;
  readonly limitId?: string;
  readonly caseIdPrefix?: string;
  readonly seedCache?: ReadonlyMap<string, JointEvaluationOutcome>;
  readonly evaluateSingle: JointSingleEvaluator;
  readonly evaluateBatch?: JointBatchEvaluator;
  readonly signal?: AbortSignal;
}

type SearchStage =
  | "screening"
  | "predictedCorner"
  | "interactionRefinement"
  | "localSearch"
  | "safetyRadius";

const STAGE_SHORT_PREFIX: Readonly<Record<SearchStage, string>> = {
  screening: "s1",
  predictedCorner: "s2",
  interactionRefinement: "s3i",
  localSearch: "s3l",
  safetyRadius: "rad",
};

interface EvaluatedRecord {
  readonly key: string;
  readonly point: JointEvaluatedPoint;
  readonly outcome: JointEvaluationOutcome;
}

interface BoundTarget {
  readonly index: number;
  readonly limitId: string;
  readonly side: "min" | "max";
  readonly bound: number;
  readonly scale: number;
}

interface TargetPrediction {
  readonly target: BoundTarget;
  readonly nomNormMargin: number;
  readonly predictedNormMargin: number;
  readonly totalDegradation: number;
  readonly cornerValues: Readonly<Record<string, number>>;
}

interface InteriorValleyHint {
  readonly nonMonotonic: boolean;
  readonly xStar?: number;
}

const VALUE_EPS = 1e-12;
const MIN_ACTIVE_SENSITIVITY_EPS = 1e-4;
const RELATIVE_ACTIVE_SENSITIVITY_RATIO = 1e-3;
const LOCAL_SWEEP_IMPROVEMENT_EPS = 1e-5;
const GOLDEN_RATIO_CONJUGATE = (3 - Math.sqrt(5)) / 2; // ~0.381966
const MAX_PREDICTED_CORNERS = 6;
const MAX_INTERIOR_REFINE_STEPS = 5;
const MAX_LOCAL_SEARCH_SWEEPS = 10;

function valuesClose(a: number, b: number): boolean {
  return Math.abs(a - b) <= VALUE_EPS * Math.max(1, Math.abs(a), Math.abs(b));
}

function buildFullAxisValues(
  axes: readonly JointAxisMetadata[],
  partial?: Readonly<Record<string, number>>,
): Record<string, number> {
  const full: Record<string, number> = {};
  for (const axis of axes) {
    const raw = partial?.[axis.id];
    const resolved = raw !== undefined && Number.isFinite(raw) ? raw : axis.nominal;
    full[axis.id] = normalizeZero(resolved);
  }
  return full;
}

function collectStage1ValuesForAxis(axis: JointAxisMetadata): number[] {
  const candidates: number[] = [];
  const pushUniqueNonNominal = (val: number): void => {
    if (!Number.isFinite(val)) return;
    if (valuesClose(val, axis.nominal)) return;
    for (const existing of candidates) {
      if (valuesClose(existing, val)) return;
    }
    candidates.push(normalizeZero(val));
  };

  pushUniqueNonNominal(axis.min);
  pushUniqueNonNominal(axis.max);
  if (axis.levels.length <= 3) {
    for (const level of axis.levels) {
      pushUniqueNonNominal(level);
    }
  }
  return candidates;
}

function extractBoundTargets(
  nominalOutcome: JointEvaluationOutcome,
  limits: readonly LimitSpec[],
  focusLimitId?: string,
): BoundTarget[] {
  const cleanFocus = focusLimitId?.trim();
  const targets: BoundTarget[] = [];
  const evals = nominalOutcome.limitEvaluations;

  if (evals.length > 0) {
    for (let i = 0; i < evals.length; i += 1) {
      const ev = evals[i];
      if (ev === undefined) continue;
      if (cleanFocus && ev.limitId !== cleanFocus) continue;

      const matchedSpec =
        limits.find((spec) => spec.id?.trim() === ev.limitId) ??
        (limits.length === evals.length ? limits[i] : undefined);

      const bounds =
        matchedSpec !== undefined
          ? resolveLimitBounds(matchedSpec)
          : {
              ...(ev.min !== undefined && Number.isFinite(ev.min) ? { min: ev.min } : {}),
              ...(ev.max !== undefined && Number.isFinite(ev.max) ? { max: ev.max } : {}),
            };
      const scale =
        matchedSpec !== undefined
          ? computeLimitScale(matchedSpec)
          : computeLimitScale(bounds);

      if (bounds.min !== undefined) {
        targets.push({
          index: targets.length,
          limitId: ev.limitId,
          side: "min",
          bound: bounds.min,
          scale,
        });
      }
      if (bounds.max !== undefined) {
        targets.push({
          index: targets.length,
          limitId: ev.limitId,
          side: "max",
          bound: bounds.max,
          scale,
        });
      }
    }
    return targets;
  }

  // Fallback if nominalOutcome had no limitEvaluations
  for (let i = 0; i < limits.length; i += 1) {
    const spec = limits[i];
    if (spec === undefined) continue;
    const limitId = spec.id?.trim() || `${spec.probe}:${spec.metric ?? "value"}`;
    if (cleanFocus && limitId !== cleanFocus) continue;
    const bounds = resolveLimitBounds(spec);
    const scale = computeLimitScale(spec);
    if (bounds.min !== undefined) {
      targets.push({
        index: targets.length,
        limitId,
        side: "min",
        bound: bounds.min,
        scale,
      });
    }
    if (bounds.max !== undefined) {
      targets.push({
        index: targets.length,
        limitId,
        side: "max",
        bound: bounds.max,
        scale,
      });
    }
  }
  return targets;
}

function computeTargetNormMargin(
  target: BoundTarget,
  outcome: JointEvaluationOutcome,
): number | undefined {
  const ev = outcome.limitEvaluations.find((e) => e.limitId === target.limitId);
  if (ev === undefined) {
    return undefined;
  }
  if (ev.measuredValue !== undefined && Number.isFinite(ev.measuredValue)) {
    const boundMargin =
      target.side === "min"
        ? ev.measuredValue - target.bound
        : target.bound - ev.measuredValue;
    return normalizeZero(boundMargin / target.scale);
  }
  if (ev.margin !== undefined && Number.isFinite(ev.margin)) {
    return normalizeZero(ev.margin / target.scale);
  }
  return undefined;
}

/**
 * Fits the unique parabola through three strictly ordered points `(x0, m0), (x1, m1), (x2, m2)`
 * to detect a strict interior valley (local minimum of margin inside `(x0, x2)`).
 * Returns `{ nonMonotonic: false }` for linear and monotonic circuits so monotonic circuits
 * incur zero extra evaluations.
 */
function detectInteriorValley3Pt(
  x0: number,
  m0: number,
  x1: number,
  m1: number,
  x2: number,
  m2: number,
): InteriorValleyHint {
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(x2) ||
    !Number.isFinite(m0) ||
    !Number.isFinite(m1) ||
    !Number.isFinite(m2) ||
    !(x0 < x1 && x1 < x2)
  ) {
    return { nonMonotonic: false };
  }

  const h1 = x1 - x0;
  const h2 = x2 - x1;
  const span = x2 - x0;
  const d0 = m0 - m1;
  const d2 = m2 - m1;
  const s1 = -d0 / h1;
  const s2 = d2 / h2;
  const a = (s2 - s1) / span;
  const b = (h1 * s2 + h2 * s1) / span;

  const isValleyAtMiddle =
    d0 >= -1e-9 && d2 >= -1e-9 && (d0 > 1e-9 || d2 > 1e-9);

  if (a > 0) {
    const xStar = x1 - b / (2 * a);
    const scaleMag = Math.max(1e-9, Math.abs(d0), Math.abs(d2));
    const curvatureSig = a * span * span > 1e-5 * scaleMag;
    const insideInterval =
      xStar > x0 + 0.01 * span && xStar < x2 - 0.01 * span;
    const qStar = m1 - (b * b) / (4 * a);
    const strictlyBelow = qStar < Math.min(m0, m1, m2) - 1e-7;

    if (curvatureSig && insideInterval && (strictlyBelow || isValleyAtMiddle)) {
      return { nonMonotonic: true, xStar: normalizeZero(xStar) };
    }
  }

  if (isValleyAtMiddle) {
    return { nonMonotonic: true, xStar: normalizeZero(x1) };
  }

  return { nonMonotonic: false };
}

function isRecordWorse(candidate: EvaluatedRecord, current: EvaluatedRecord): boolean {
  return compareJointMetricsWorse(candidate.point, current.point);
}

function isMeaningfulLocalImprovement(
  candidate: EvaluatedRecord,
  previous: EvaluatedRecord,
): boolean {
  if (candidate.point.status === "fail" && previous.point.status === "pass") {
    return true;
  }
  const candNorm = candidate.point.normalizedMargin;
  const prevNorm = previous.point.normalizedMargin;
  if (candNorm !== undefined && prevNorm !== undefined) {
    return prevNorm - candNorm >= LOCAL_SWEEP_IMPROVEMENT_EPS;
  }
  return true;
}

function validateSearchOptions(options: JointWorstCaseSearchOptions): {
  readonly requestedTopK: number;
  readonly budget: number;
  readonly findNearestFailure: boolean;
  readonly radiusRelativeTolerance: number;
  readonly radiusMaxEvaluations: number;
  readonly caseIdPrefix: string;
  readonly focusLimitId?: string;
} {
  const requestedTopK = options.topK ?? DEFAULT_JOINT_TOP_K;
  if (!Number.isInteger(requestedTopK) || requestedTopK < 1) {
    throw new RangeError(
      `JointWorstCaseSearchOptions.topK must be an integer >= 1 (got ${requestedTopK}).`,
    );
  }
  const budget = options.maxEvaluations ?? DEFAULT_JOINT_MAX_EVALUATIONS;
  if (!Number.isInteger(budget) || budget < 1) {
    throw new RangeError(
      `JointWorstCaseSearchOptions.maxEvaluations must be an integer >= 1 (got ${budget}).`,
    );
  }
  const radiusRelativeTolerance =
    options.radiusRelativeTolerance ?? DEFAULT_JOINT_RADIUS_RELATIVE_TOLERANCE;
  if (
    !Number.isFinite(radiusRelativeTolerance) ||
    radiusRelativeTolerance <= 0 ||
    radiusRelativeTolerance > 0.5
  ) {
    throw new RangeError(
      `JointWorstCaseSearchOptions.radiusRelativeTolerance must be in (0, 0.5] (got ${radiusRelativeTolerance}).`,
    );
  }
  const radiusMaxEvaluations =
    options.radiusMaxEvaluations ?? DEFAULT_JOINT_RADIUS_MAX_EVALUATIONS;
  if (!Number.isInteger(radiusMaxEvaluations) || radiusMaxEvaluations < 1) {
    throw new RangeError(
      `JointWorstCaseSearchOptions.radiusMaxEvaluations must be an integer >= 1 (got ${radiusMaxEvaluations}).`,
    );
  }
  const caseIdPrefix = options.caseIdPrefix?.trim() || "joint-wc";
  const focusLimitId = options.limitId?.trim() || undefined;

  return {
    requestedTopK,
    budget,
    findNearestFailure: options.findNearestFailure ?? true,
    radiusRelativeTolerance,
    radiusMaxEvaluations,
    caseIdPrefix,
    ...(focusLimitId !== undefined ? { focusLimitId } : {}),
  };
}

/**
 * Adaptive sensitivity-driven joint worst-case search across environment and component axes,
 * followed by nearest-failure safety radius bisection along the nominal-to-worst-case ray.
 *
 * Guarantees:
 * - 100% deterministic and concurrency-independent.
 * - Strict adherence to `maxEvaluations` budget across all stages including safety radius.
 * - Cache hits (including `seedCache`) never consume budget.
 * - Clean `AbortSignal` cancellation at every stage boundary and evaluator call.
 */
export async function runJointWorstCaseSearch(
  options: JointWorstCaseSearchOptions,
): Promise<JointWorstCaseSearchResult> {
  const validated = validateSearchOptions(options);
  const {
    requestedTopK,
    budget,
    findNearestFailure,
    radiusRelativeTolerance,
    radiusMaxEvaluations,
    caseIdPrefix,
    focusLimitId,
  } = validated;
  const { axes, limits, nominalCondition, evaluateSingle, evaluateBatch, signal } = options;

  const fullCombinatorialSpace = computeFullCombinatorialSpace(axes);
  const effectiveTopK = Math.min(requestedTopK, axes.length);
  const nominalAxisValues = buildFullAxisValues(axes);

  const cache = new Map<string, JointEvaluationOutcome>();
  if (options.seedCache !== undefined) {
    for (const [k, v] of options.seedCache) {
      cache.set(k, v);
    }
  }

  const stageBreakdown = {
    screening: 0,
    predictedCorner: 0,
    interactionRefinement: 0,
    localSearch: 0,
    safetyRadius: 0,
  };
  let evaluationsUsed = 0;
  let cacheHits = 0;
  let caseSeq = 0;
  let cancelled = false;
  let hadSolverFailure = false;
  let firstErrorMessage: string | undefined;

  function makeEvaluatedRecord(
    axisValues: Readonly<Record<string, number>>,
    cond: JointNominalCondition,
    key: string,
    outcome: JointEvaluationOutcome,
  ): EvaluatedRecord {
    const metrics = evaluateJointOutcomeMetrics(outcome, limits, focusLimitId);
    const normalizedOffsets = computePointNormalizedOffsets(axes, axisValues);
    const point: JointEvaluatedPoint = {
      caseId: outcome.caseId,
      status: metrics.status,
      ...(metrics.worstMargin !== undefined ? { worstMargin: metrics.worstMargin } : {}),
      ...(metrics.worstLimitId !== undefined ? { worstLimitId: metrics.worstLimitId } : {}),
      ...(metrics.measuredValue !== undefined ? { measuredValue: metrics.measuredValue } : {}),
      ...(metrics.unit !== undefined ? { unit: metrics.unit } : {}),
      ...(metrics.normalizedMargin !== undefined
        ? { normalizedMargin: metrics.normalizedMargin }
        : {}),
      temperatureC: cond.temperatureC,
      supplyScale: cond.supplyScale,
      componentValues: cond.componentValues,
      axisValues,
      normalizedOffsets,
    };
    return { key, point, outcome };
  }

  function makePlaceholderPoint(
    axisValues: Readonly<Record<string, number>>,
    caseId: string,
  ): JointEvaluatedPoint {
    const cond = applyAxisValuesToCondition(axes, axisValues, nominalCondition);
    return {
      caseId,
      status: "unknown",
      temperatureC: cond.temperatureC,
      supplyScale: cond.supplyScale,
      componentValues: cond.componentValues,
      axisValues,
      normalizedOffsets: computePointNormalizedOffsets(axes, axisValues),
    };
  }

  async function evaluateCandidates(
    candidateAxisValuesList: readonly Readonly<Record<string, number>>[],
    stage: SearchStage,
    extraMaxNewEvals?: number,
  ): Promise<{ readonly records: readonly EvaluatedRecord[]; readonly truncatedByBudget: boolean }> {
    if (signal?.aborted) {
      cancelled = true;
      return { records: [], truncatedByBudget: false };
    }

    interface PlannedItem {
      readonly axisValues: Readonly<Record<string, number>>;
      readonly cond: JointNominalCondition;
      readonly key: string;
      readonly cached?: JointEvaluationOutcome;
      readonly request?: JointEvaluationRequest;
    }

    const planned: PlannedItem[] = [];
    const seenInBatch = new Set<string>();
    const uncachedRequests: JointEvaluationRequest[] = [];
    let truncatedByBudget = false;

    const totalRemaining = Math.max(0, budget - evaluationsUsed);
    const allowedNew =
      extraMaxNewEvals !== undefined
        ? Math.min(totalRemaining, Math.max(0, extraMaxNewEvals))
        : totalRemaining;

    for (const rawAxisValues of candidateAxisValuesList) {
      const fullAxis = buildFullAxisValues(axes, rawAxisValues);
      const cond = applyAxisValuesToCondition(axes, fullAxis, nominalCondition);
      const key = canonicalJointPointKey(
        cond.temperatureC,
        cond.supplyScale,
        cond.componentValues,
      );

      if (seenInBatch.has(key)) {
        continue;
      }
      seenInBatch.add(key);

      const cached = cache.get(key);
      if (cached !== undefined) {
        cacheHits += 1;
        planned.push({ axisValues: fullAxis, cond, key, cached });
        continue;
      }

      if (uncachedRequests.length >= allowedNew) {
        truncatedByBudget = true;
        continue;
      }

      caseSeq += 1;
      const caseId = `${caseIdPrefix}-${STAGE_SHORT_PREFIX[stage]}-${String(caseSeq).padStart(3, "0")}`;
      const request: JointEvaluationRequest = {
        caseId,
        temperatureC: cond.temperatureC,
        supplyScale: cond.supplyScale,
        componentValues: cond.componentValues,
        axisValues: fullAxis,
      };
      uncachedRequests.push(request);
      planned.push({ axisValues: fullAxis, cond, key, request });
    }

    const outcomeByCaseId = new Map<string, JointEvaluationOutcome>();

    if (uncachedRequests.length > 0) {
      if (signal?.aborted) {
        cancelled = true;
        return { records: [], truncatedByBudget };
      }

      if (evaluateBatch !== undefined && uncachedRequests.length > 1) {
        evaluationsUsed += uncachedRequests.length;
        stageBreakdown[stage] += uncachedRequests.length;
        try {
          const outcomes = await evaluateBatch(uncachedRequests, signal);
          if (signal?.aborted) {
            cancelled = true;
            return { records: [], truncatedByBudget };
          }
          for (let i = 0; i < uncachedRequests.length; i += 1) {
            const req = uncachedRequests[i]!;
            const matched =
              outcomes.find((o) => o.caseId === req.caseId) ??
              (outcomes.length === uncachedRequests.length ? outcomes[i] : undefined);
            if (matched !== undefined) {
              outcomeByCaseId.set(req.caseId, matched);
            } else {
              const msg = `Batch evaluator omitted outcome for case "${req.caseId}".`;
              if (firstErrorMessage === undefined) firstErrorMessage = msg;
              outcomeByCaseId.set(req.caseId, {
                caseId: req.caseId,
                status: "unknown",
                limitEvaluations: [],
                errorMessage: msg,
              });
            }
          }
        } catch (error: unknown) {
          if (signal?.aborted || isAbortLikeError(error)) {
            cancelled = true;
            return { records: [], truncatedByBudget };
          }
          const msg = error instanceof Error ? error.message : String(error);
          if (firstErrorMessage === undefined) firstErrorMessage = msg;
          for (const req of uncachedRequests) {
            outcomeByCaseId.set(req.caseId, {
              caseId: req.caseId,
              status: "unknown",
              limitEvaluations: [],
              errorMessage: msg,
            });
          }
        }
      } else {
        for (const req of uncachedRequests) {
          if (signal?.aborted) {
            cancelled = true;
            return { records: [], truncatedByBudget };
          }
          evaluationsUsed += 1;
          stageBreakdown[stage] += 1;
          try {
            const outcome = await evaluateSingle(req, signal);
            if (signal?.aborted) {
              cancelled = true;
              return { records: [], truncatedByBudget };
            }
            outcomeByCaseId.set(req.caseId, outcome);
          } catch (error: unknown) {
            if (signal?.aborted || isAbortLikeError(error)) {
              cancelled = true;
              return { records: [], truncatedByBudget };
            }
            const msg = error instanceof Error ? error.message : String(error);
            if (firstErrorMessage === undefined) firstErrorMessage = msg;
            outcomeByCaseId.set(req.caseId, {
              caseId: req.caseId,
              status: "unknown",
              limitEvaluations: [],
              errorMessage: msg,
            });
          }
        }
      }
    }

    const records: EvaluatedRecord[] = [];
    for (const item of planned) {
      let outcome = item.cached;
      if (outcome === undefined && item.request !== undefined) {
        outcome = outcomeByCaseId.get(item.request.caseId);
        if (outcome !== undefined) {
          cache.set(item.key, outcome);
        }
      }
      if (outcome !== undefined) {
        const rec = makeEvaluatedRecord(item.axisValues, item.cond, item.key, outcome);
        if (outcome.status === "unknown" || rec.point.status === "unknown") {
          hadSolverFailure = true;
          if (firstErrorMessage === undefined) {
            firstErrorMessage =
              outcome.errorMessage ??
              `Evaluation "${outcome.caseId}" returned unknown status.`;
          }
        }
        records.push(rec);
      }
    }

    return { records, truncatedByBudget };
  }

  function buildResult(params: {
    readonly status: JointSearchStatus;
    readonly converged: boolean;
    readonly axisSensitivities: readonly JointAxisSensitivity[];
    readonly topKAxisIds: readonly string[];
    readonly nominalPoint: JointEvaluatedPoint;
    readonly worstCase: JointEvaluatedPoint;
    readonly safetyRadius: JointSafetyRadiusResult;
    readonly message?: string;
  }): JointWorstCaseSearchResult {
    const totalUsed =
      stageBreakdown.screening +
      stageBreakdown.predictedCorner +
      stageBreakdown.interactionRefinement +
      stageBreakdown.localSearch +
      stageBreakdown.safetyRadius;
    const speedupRatio = Number(
      (fullCombinatorialSpace / Math.max(1, totalUsed)).toFixed(2),
    );
    return {
      status: params.status,
      converged: params.converged,
      algorithm: JOINT_WORST_CASE_ALGORITHM_VERSION,
      ...(focusLimitId !== undefined ? { limitId: focusLimitId } : {}),
      fullCombinatorialSpace,
      evaluationsUsed: totalUsed,
      budget,
      cacheHits,
      speedupRatio,
      topK: effectiveTopK,
      stageBreakdown: { ...stageBreakdown },
      axes,
      axisSensitivities: params.axisSensitivities,
      topKAxisIds: params.topKAxisIds,
      nominalPoint: params.nominalPoint,
      worstCase: params.worstCase,
      safetyRadius: params.safetyRadius,
      ...(params.message !== undefined ? { message: params.message } : {}),
    };
  }

  function buildEmptySensitivities(): {
    readonly axisSensitivities: JointAxisSensitivity[];
    readonly topKAxisIds: string[];
  } {
    const list: JointAxisSensitivity[] = axes.map((axis, idx) => ({
      axisId: axis.id,
      label: axis.label,
      kind: axis.kind,
      ...(axis.ref !== undefined ? { ref: axis.ref } : {}),
      ...(axis.unit !== undefined ? { unit: axis.unit } : {}),
      sensitivityScore: 0,
      worstDirection: "nominal",
      worstValue: normalizeZero(axis.nominal),
      selectedInTopK: idx < effectiveTopK,
    }));
    return {
      axisSensitivities: list,
      topKAxisIds: list.slice(0, effectiveTopK).map((s) => s.axisId),
    };
  }

  async function runSafetyRadius(
    nominalRec: EvaluatedRecord,
    worstRec: EvaluatedRecord,
  ): Promise<JointSafetyRadiusResult> {
    if (cancelled || signal?.aborted) {
      cancelled = true;
      return {
        status: "cancelled",
        converged: false,
        nominalStatus: nominalRec.point.status,
        evaluationsUsed: stageBreakdown.safetyRadius,
        reason: "Search was cancelled before safety radius bisection.",
      };
    }
    if (!findNearestFailure) {
      return {
        status: "skipped",
        converged: false,
        nominalStatus: nominalRec.point.status,
        evaluationsUsed: 0,
        reason: "Nearest-failure safety radius search was disabled.",
      };
    }
    if (nominalRec.point.status === "unknown") {
      return {
        status: "solver-failed",
        converged: false,
        nominalStatus: "unknown",
        evaluationsUsed: 0,
        reason: "Nominal operating point evaluation returned unknown status.",
      };
    }
    if (nominalRec.point.status === "fail") {
      return {
        status: "nominal-failed",
        converged: true,
        nominalStatus: "fail",
        alpha: 0,
        alphaLower: 0,
        alphaUpper: 0,
        intervalWidth: 0,
        evaluationsUsed: 0,
        nearestFailure: nominalRec.point,
        reason: "Nominal operating point already fails specification limits (alpha = 0).",
      };
    }
    if (worstRec.point.status === "pass") {
      if (hadSolverFailure) {
        return {
          status: "solver-failed",
          converged: false,
          nominalStatus: "pass",
          evaluationsUsed: 0,
          reason:
            firstErrorMessage ??
            "Solver failure occurred during joint search; cannot certify safe-in-box.",
        };
      }
      return {
        status: "safe-in-box",
        converged: true,
        nominalStatus: "pass",
        alpha: 1,
        alphaLower: 1,
        alphaUpper: 1,
        intervalWidth: 0,
        evaluationsUsed: 0,
        reason: "No failing point found inside search box; full box is safe along ray (alpha = 1).",
      };
    }
    if (worstRec.point.status === "unknown") {
      return {
        status: "solver-failed",
        converged: false,
        nominalStatus: "pass",
        evaluationsUsed: 0,
        reason: "Worst-case point returned unknown status; cannot bracket safety radius.",
      };
    }

    let lo = 0;
    let hi = 1;
    let nearestFailure: JointEvaluatedPoint = worstRec.point;

    while (hi - lo > radiusRelativeTolerance) {
      if (signal?.aborted) {
        cancelled = true;
        const width = hi - lo;
        return {
          status: "cancelled",
          converged: false,
          nominalStatus: "pass",
          alpha: normalizeZero(lo + width / 2),
          alphaLower: normalizeZero(lo),
          alphaUpper: normalizeZero(hi),
          intervalWidth: normalizeZero(width),
          evaluationsUsed: stageBreakdown.safetyRadius,
          nearestFailure,
          reason: "Safety radius bisection was cancelled.",
        };
      }

      const mid = lo + (hi - lo) / 2;
      if (mid <= lo || mid >= hi) {
        break;
      }

      const midAxisValues: Record<string, number> = {};
      for (const axis of axes) {
        const nomVal = axis.nominal;
        const worstVal = worstRec.point.axisValues[axis.id] ?? nomVal;
        midAxisValues[axis.id] = normalizeZero(nomVal + mid * (worstVal - nomVal));
      }

      const radiusRemaining = Math.max(0, radiusMaxEvaluations - stageBreakdown.safetyRadius);
      const { records } = await evaluateCandidates(
        [midAxisValues],
        "safetyRadius",
        radiusRemaining,
      );

      if (cancelled) {
        const width = hi - lo;
        return {
          status: "cancelled",
          converged: false,
          nominalStatus: "pass",
          alpha: normalizeZero(lo + width / 2),
          alphaLower: normalizeZero(lo),
          alphaUpper: normalizeZero(hi),
          intervalWidth: normalizeZero(width),
          evaluationsUsed: stageBreakdown.safetyRadius,
          nearestFailure,
          reason: "Safety radius bisection was cancelled.",
        };
      }

      const midRec = records[0];
      if (midRec === undefined) {
        break;
      }

      if (midRec.point.status === "unknown") {
        const width = hi - lo;
        return {
          status: "solver-failed",
          converged: false,
          nominalStatus: "pass",
          alpha: normalizeZero(lo + width / 2),
          alphaLower: normalizeZero(lo),
          alphaUpper: normalizeZero(hi),
          intervalWidth: normalizeZero(width),
          evaluationsUsed: stageBreakdown.safetyRadius,
          nearestFailure,
          reason:
            midRec.outcome.errorMessage ??
            "Solver returned unknown status during safety radius bisection.",
        };
      }

      if (midRec.point.status === "pass") {
        lo = mid;
      } else {
        hi = mid;
        nearestFailure = midRec.point;
      }
    }

    const width = hi - lo;
    const alpha = normalizeZero(lo + width / 2);
    const converged = width <= radiusRelativeTolerance;

    return {
      status: converged ? "found" : "budget-exhausted",
      converged,
      nominalStatus: "pass",
      alpha,
      alphaLower: normalizeZero(lo),
      alphaUpper: normalizeZero(hi),
      intervalWidth: normalizeZero(width),
      evaluationsUsed: stageBreakdown.safetyRadius,
      nearestFailure,
      ...(converged
        ? {}
        : {
            reason:
              "Evaluation budget was exhausted before safety radius converged to target tolerance.",
          }),
    };
  }

  // Stage 0: Pre-abort check & nominal evaluation
  if (signal?.aborted) {
    cancelled = true;
    const placeholder = makePlaceholderPoint(nominalAxisValues, `${caseIdPrefix}-nom-cancelled`);
    const { axisSensitivities, topKAxisIds } = buildEmptySensitivities();
    return buildResult({
      status: "cancelled",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: placeholder,
      worstCase: placeholder,
      safetyRadius: {
        status: "cancelled",
        converged: false,
        nominalStatus: "unknown",
        evaluationsUsed: 0,
        reason: "Joint worst-case search was cancelled before nominal evaluation.",
      },
      message: "Joint worst-case search was cancelled before starting.",
    });
  }

  const nomRes = await evaluateCandidates([nominalAxisValues], "screening");
  if (cancelled) {
    const placeholder = makePlaceholderPoint(nominalAxisValues, `${caseIdPrefix}-nom-cancelled`);
    const { axisSensitivities, topKAxisIds } = buildEmptySensitivities();
    return buildResult({
      status: "cancelled",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: placeholder,
      worstCase: placeholder,
      safetyRadius: {
        status: "cancelled",
        converged: false,
        nominalStatus: "unknown",
        evaluationsUsed: 0,
        reason: "Joint worst-case search was cancelled during nominal evaluation.",
      },
      message: "Joint worst-case search was cancelled during nominal evaluation.",
    });
  }

  const nominalRec = nomRes.records[0];
  if (nominalRec === undefined) {
    const placeholder = makePlaceholderPoint(nominalAxisValues, `${caseIdPrefix}-nom-budget`);
    const { axisSensitivities, topKAxisIds } = buildEmptySensitivities();
    return buildResult({
      status: "budget-exhausted",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: placeholder,
      worstCase: placeholder,
      safetyRadius: {
        status: "budget-exhausted",
        converged: false,
        nominalStatus: "unknown",
        evaluationsUsed: 0,
        reason: "Evaluation budget exhausted before evaluating nominal operating point.",
      },
      message: "Evaluation budget exhausted before nominal evaluation.",
    });
  }

  let bestWorst: EvaluatedRecord = nominalRec;

  if (nominalRec.point.status === "unknown") {
    const { axisSensitivities, topKAxisIds } = buildEmptySensitivities();
    const safetyRadius = await runSafetyRadius(nominalRec, nominalRec);
    return buildResult({
      status: "solver-failed",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: nominalRec.point,
      safetyRadius,
      message:
        nominalRec.outcome.errorMessage ??
        firstErrorMessage ??
        "Nominal operating point evaluation returned unknown status.",
    });
  }

  if (axes.length === 0) {
    return buildResult({
      status: cancelled ? "cancelled" : "converged",
      converged: !cancelled,
      axisSensitivities: [],
      topKAxisIds: [],
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius: {
        status: "skipped",
        converged: false,
        nominalStatus: nominalRec.point.status,
        evaluationsUsed: 0,
        reason: "No joint search axes configured; safety radius bisection skipped.",
      },
      message: "No joint search axes configured; evaluated nominal operating point only.",
    });
  }

  // Stage 1: First-order O(2d) screening
  interface Stage1Item {
    readonly axisIndex: number;
    readonly axis: JointAxisMetadata;
    readonly value: number;
    readonly axisValues: Readonly<Record<string, number>>;
    readonly key: string;
  }

  const stage1Items: Stage1Item[] = [];
  for (let axisIndex = 0; axisIndex < axes.length; axisIndex += 1) {
    const axis = axes[axisIndex]!;
    const perturbValues = collectStage1ValuesForAxis(axis);
    for (const val of perturbValues) {
      const axisValues: Record<string, number> = { ...nominalAxisValues, [axis.id]: val };
      const cond = applyAxisValuesToCondition(axes, axisValues, nominalCondition);
      const key = canonicalJointPointKey(
        cond.temperatureC,
        cond.supplyScale,
        cond.componentValues,
      );
      stage1Items.push({ axisIndex, axis, value: val, axisValues, key });
    }
  }

  const stage1Res = await evaluateCandidates(
    stage1Items.map((item) => item.axisValues),
    "screening",
  );
  const recordByKey = new Map<string, EvaluatedRecord>();
  recordByKey.set(nominalRec.key, nominalRec);
  for (const rec of stage1Res.records) {
    recordByKey.set(rec.key, rec);
    if (isRecordWorse(rec, bestWorst)) {
      bestWorst = rec;
    }
  }

  if (cancelled) {
    const { axisSensitivities, topKAxisIds } = buildEmptySensitivities();
    const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
    return buildResult({
      status: "cancelled",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message: "Joint worst-case search was cancelled during Stage 1 screening.",
    });
  }

  // Organize Stage 1 records per axis
  const stage1ByAxisId = new Map<
    string,
    Array<{ readonly value: number; readonly record: EvaluatedRecord }>
  >();
  for (const item of stage1Items) {
    const rec = recordByKey.get(item.key);
    if (rec === undefined) continue;
    let list = stage1ByAxisId.get(item.axis.id);
    if (list === undefined) {
      list = [];
      stage1ByAxisId.set(item.axis.id, list);
    }
    list.push({ value: item.value, record: rec });
  }

  // Per-(limitId, boundSide) directional target analysis
  const boundTargets = extractBoundTargets(nominalRec.outcome, limits, focusLimitId);
  const targetPredictions: TargetPrediction[] = [];

  for (const target of boundTargets) {
    const nomNorm = computeTargetNormMargin(target, nominalRec.outcome);
    if (nomNorm === undefined || !Number.isFinite(nomNorm)) {
      continue;
    }
    const cornerValues: Record<string, number> = { ...nominalAxisValues };
    let totalDegradation = 0;

    for (const axis of axes) {
      const samples = stage1ByAxisId.get(axis.id) ?? [];
      let bestDeg = 0;
      let bestVal: number | undefined;
      for (const sample of samples) {
        if (sample.record.point.status === "unknown") continue;
        const valNorm = computeTargetNormMargin(target, sample.record.outcome);
        if (valNorm === undefined || !Number.isFinite(valNorm)) continue;
        const degradation = nomNorm - valNorm;
        if (degradation > bestDeg + VALUE_EPS) {
          bestDeg = degradation;
          bestVal = sample.value;
        }
      }
      if (bestVal !== undefined && bestDeg > VALUE_EPS) {
        cornerValues[axis.id] = bestVal;
        totalDegradation += bestDeg;
      }
    }

    targetPredictions.push({
      target,
      nomNormMargin: nomNorm,
      predictedNormMargin: normalizeZero(nomNorm - totalDegradation),
      totalDegradation: normalizeZero(totalDegradation),
      cornerValues,
    });
  }

  targetPredictions.sort((a, b) => {
    if (Math.abs(a.predictedNormMargin - b.predictedNormMargin) > VALUE_EPS) {
      return a.predictedNormMargin - b.predictedNormMargin;
    }
    return a.target.index - b.target.index;
  });

  // Compute per-axis sensitivity scores & non-monotonicity hints
  const nonMonotonicHints = new Map<string, InteriorValleyHint>();
  const nomOverallNorm = nominalRec.point.normalizedMargin;
  const topTarget = targetPredictions[0]?.target;
  const topTargetNomNorm =
    topTarget !== undefined ? computeTargetNormMargin(topTarget, nominalRec.outcome) : undefined;

  interface RawSensitivityEntry {
    readonly axisIndex: number;
    readonly axis: JointAxisMetadata;
    readonly sensitivityScore: number;
    readonly worstDirection: "min" | "max" | "nominal";
    readonly worstValue: number;
    readonly deltaMarginAtMin?: number;
    readonly deltaMarginAtMax?: number;
  }

  const rawSensitivities: RawSensitivityEntry[] = [];
  for (let axisIndex = 0; axisIndex < axes.length; axisIndex += 1) {
    const axis = axes[axisIndex]!;
    const samples = stage1ByAxisId.get(axis.id) ?? [];

    let minRec: EvaluatedRecord | undefined;
    let maxRec: EvaluatedRecord | undefined;
    for (const sample of samples) {
      if (valuesClose(sample.value, axis.min)) minRec = sample.record;
      if (valuesClose(sample.value, axis.max)) maxRec = sample.record;
    }

    const deltaMarginAtMin =
      minRec?.point.normalizedMargin !== undefined && nomOverallNorm !== undefined
        ? normalizeZero(minRec.point.normalizedMargin - nomOverallNorm)
        : undefined;
    const deltaMarginAtMax =
      maxRec?.point.normalizedMargin !== undefined && nomOverallNorm !== undefined
        ? normalizeZero(maxRec.point.normalizedMargin - nomOverallNorm)
        : undefined;

    let maxAbsShift = 0;
    for (const sample of samples) {
      if (sample.record.point.status === "unknown") continue;
      if (
        sample.record.point.normalizedMargin !== undefined &&
        nomOverallNorm !== undefined
      ) {
        const shift = Math.abs(sample.record.point.normalizedMargin - nomOverallNorm);
        if (shift > maxAbsShift) maxAbsShift = shift;
      }
      for (const pred of targetPredictions) {
        const valNorm = computeTargetNormMargin(pred.target, sample.record.outcome);
        if (valNorm !== undefined) {
          const shift = Math.abs(valNorm - pred.nomNormMargin);
          if (shift > maxAbsShift) maxAbsShift = shift;
        }
      }
    }

    // Determine worstDirection and worstValue from Stage 1
    let worstDirection: "min" | "max" | "nominal" = "nominal";
    let worstValue = normalizeZero(axis.nominal);
    let bestAxisRec: EvaluatedRecord = nominalRec;

    if (minRec !== undefined && isRecordWorse(minRec, bestAxisRec)) {
      bestAxisRec = minRec;
      worstDirection = "min";
      worstValue = normalizeZero(axis.min);
    }
    if (maxRec !== undefined && isRecordWorse(maxRec, bestAxisRec)) {
      bestAxisRec = maxRec;
      worstDirection = "max";
      worstValue = normalizeZero(axis.max);
    }

    // If overall margin did not decrease at min/max, check top-ranked directional target
    if (
      worstDirection === "nominal" &&
      topTarget !== undefined &&
      topTargetNomNorm !== undefined
    ) {
      const minTargetNorm =
        minRec !== undefined && minRec.point.status !== "unknown"
          ? computeTargetNormMargin(topTarget, minRec.outcome)
          : undefined;
      const maxTargetNorm =
        maxRec !== undefined && maxRec.point.status !== "unknown"
          ? computeTargetNormMargin(topTarget, maxRec.outcome)
          : undefined;
      const minDeg =
        minTargetNorm !== undefined ? topTargetNomNorm - minTargetNorm : -Infinity;
      const maxDeg =
        maxTargetNorm !== undefined ? topTargetNomNorm - maxTargetNorm : -Infinity;
      if (minDeg > VALUE_EPS && minDeg >= maxDeg) {
        worstDirection = "min";
        worstValue = normalizeZero(axis.min);
      } else if (maxDeg > VALUE_EPS) {
        worstDirection = "max";
        worstValue = normalizeZero(axis.max);
      }
    }

    // Non-monotonic interior valley detection along this axis
    const probePointsOverall: Array<{ readonly x: number; readonly m: number }> = [];
    if (nomOverallNorm !== undefined) {
      probePointsOverall.push({ x: axis.nominal, m: nomOverallNorm });
    }
    for (const sample of samples) {
      if (
        sample.record.point.status !== "unknown" &&
        sample.record.point.normalizedMargin !== undefined
      ) {
        probePointsOverall.push({
          x: sample.value,
          m: sample.record.point.normalizedMargin,
        });
      }
    }
    probePointsOverall.sort((a, b) => a.x - b.x);
    let valleyHint: InteriorValleyHint = { nonMonotonic: false };
    if (probePointsOverall.length >= 3) {
      const p0 = probePointsOverall[0]!;
      const p1 = probePointsOverall[Math.floor(probePointsOverall.length / 2)]!;
      const p2 = probePointsOverall[probePointsOverall.length - 1]!;
      valleyHint = detectInteriorValley3Pt(p0.x, p0.m, p1.x, p1.m, p2.x, p2.m);
    }
    if (!valleyHint.nonMonotonic && topTarget !== undefined && topTargetNomNorm !== undefined) {
      const probePointsTarget: Array<{ readonly x: number; readonly m: number }> = [
        { x: axis.nominal, m: topTargetNomNorm },
      ];
      for (const sample of samples) {
        if (sample.record.point.status === "unknown") continue;
        const tm = computeTargetNormMargin(topTarget, sample.record.outcome);
        if (tm !== undefined) {
          probePointsTarget.push({ x: sample.value, m: tm });
        }
      }
      probePointsTarget.sort((a, b) => a.x - b.x);
      if (probePointsTarget.length >= 3) {
        const p0 = probePointsTarget[0]!;
        const p1 = probePointsTarget[Math.floor(probePointsTarget.length / 2)]!;
        const p2 = probePointsTarget[probePointsTarget.length - 1]!;
        valleyHint = detectInteriorValley3Pt(p0.x, p0.m, p1.x, p1.m, p2.x, p2.m);
      }
    }
    nonMonotonicHints.set(axis.id, valleyHint);

    rawSensitivities.push({
      axisIndex,
      axis,
      sensitivityScore: normalizeZero(maxAbsShift),
      worstDirection,
      worstValue,
      ...(deltaMarginAtMin !== undefined ? { deltaMarginAtMin } : {}),
      ...(deltaMarginAtMax !== undefined ? { deltaMarginAtMax } : {}),
    });
  }

  rawSensitivities.sort((a, b) => {
    if (Math.abs(a.sensitivityScore - b.sensitivityScore) > VALUE_EPS) {
      return b.sensitivityScore - a.sensitivityScore;
    }
    return a.axisIndex - b.axisIndex;
  });

  const axisSensitivities: JointAxisSensitivity[] = rawSensitivities.map((entry, idx) => ({
    axisId: entry.axis.id,
    label: entry.axis.label,
    kind: entry.axis.kind,
    ...(entry.axis.ref !== undefined ? { ref: entry.axis.ref } : {}),
    ...(entry.axis.unit !== undefined ? { unit: entry.axis.unit } : {}),
    sensitivityScore: entry.sensitivityScore,
    worstDirection: entry.worstDirection,
    worstValue: entry.worstValue,
    ...(entry.deltaMarginAtMin !== undefined
      ? { deltaMarginAtMin: entry.deltaMarginAtMin }
      : {}),
    ...(entry.deltaMarginAtMax !== undefined
      ? { deltaMarginAtMax: entry.deltaMarginAtMax }
      : {}),
    selectedInTopK: idx < effectiveTopK,
  }));

  const topKAxisIds = axisSensitivities
    .slice(0, effectiveTopK)
    .map((entry) => entry.axisId);

  if (stage1Res.truncatedByBudget) {
    const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
    const earlyStatus: JointSearchStatus = cancelled
      ? "cancelled"
      : hadSolverFailure
        ? "solver-failed"
        : "budget-exhausted";
    return buildResult({
      status: earlyStatus,
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message:
        earlyStatus === "solver-failed"
          ? (firstErrorMessage ??
              "Joint worst-case search encountered a solver failure during Stage 1 screening.")
          : `Evaluation budget (${budget}) was exhausted during Stage 1 first-order screening.`,
    });
  }

  // Stage 2: Directed joint worst-case corner construction & verification
  const stage2Candidates: Array<Readonly<Record<string, number>>> = [];
  const stage2Keys = new Set<string>([nominalRec.key]);

  for (const pred of targetPredictions) {
    if (stage2Candidates.length >= MAX_PREDICTED_CORNERS) {
      break;
    }
    const cond = applyAxisValuesToCondition(axes, pred.cornerValues, nominalCondition);
    const key = canonicalJointPointKey(
      cond.temperatureC,
      cond.supplyScale,
      cond.componentValues,
    );
    if (!stage2Keys.has(key)) {
      stage2Keys.add(key);
      stage2Candidates.push(pred.cornerValues);
    }
  }

  // Combined worst-direction corner from overall axis sensitivities
  const combinedWorstCorner: Record<string, number> = { ...nominalAxisValues };
  for (const sens of axisSensitivities) {
    if (sens.worstDirection !== "nominal") {
      combinedWorstCorner[sens.axisId] = sens.worstValue;
    }
  }
  const combinedCond = applyAxisValuesToCondition(
    axes,
    combinedWorstCorner,
    nominalCondition,
  );
  const combinedKey = canonicalJointPointKey(
    combinedCond.temperatureC,
    combinedCond.supplyScale,
    combinedCond.componentValues,
  );
  if (!stage2Keys.has(combinedKey)) {
    stage2Keys.add(combinedKey);
    stage2Candidates.push(combinedWorstCorner);
  }

  if (stage2Candidates.length > 0) {
    const stage2Res = await evaluateCandidates(stage2Candidates, "predictedCorner");
    for (const rec of stage2Res.records) {
      recordByKey.set(rec.key, rec);
      if (isRecordWorse(rec, bestWorst)) {
        bestWorst = rec;
      }
    }
    if (cancelled) {
      const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
      return buildResult({
        status: "cancelled",
        converged: false,
        axisSensitivities,
        topKAxisIds,
        nominalPoint: nominalRec.point,
        worstCase: bestWorst.point,
        safetyRadius,
        message: "Joint worst-case search was cancelled during Stage 2 predicted corner verification.",
      });
    }
    if (stage2Res.truncatedByBudget) {
      const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
      const earlyStatus: JointSearchStatus = cancelled
        ? "cancelled"
        : hadSolverFailure
          ? "solver-failed"
          : "budget-exhausted";
      return buildResult({
        status: earlyStatus,
        converged: false,
        axisSensitivities,
        topKAxisIds,
        nominalPoint: nominalRec.point,
        worstCase: bestWorst.point,
        safetyRadius,
        message:
          earlyStatus === "solver-failed"
            ? (firstErrorMessage ??
                "Joint worst-case search encountered a solver failure during Stage 2 verification.")
            : `Evaluation budget (${budget}) was exhausted during Stage 2 predicted corner verification.`,
      });
    }
  }

  // Stage 3: Top-K interaction refinement, non-monotonic interior probe, and local search
  const axisById = new Map<string, JointAxisMetadata>();
  for (const axis of axes) {
    axisById.set(axis.id, axis);
  }
  const topKSet = new Set<string>(topKAxisIds);
  const topKAxes: JointAxisMetadata[] = [];
  for (const id of topKAxisIds) {
    const axis = axisById.get(id);
    if (axis !== undefined) topKAxes.push(axis);
  }
  const sensByAxisId = new Map<string, JointAxisSensitivity>();
  let maxSensitivity = 0;
  for (const sens of axisSensitivities) {
    sensByAxisId.set(sens.axisId, sens);
    if (sens.sensitivityScore > maxSensitivity) {
      maxSensitivity = sens.sensitivityScore;
    }
  }
  const activeSensitivityThreshold = Math.max(
    MIN_ACTIVE_SENSITIVITY_EPS,
    RELATIVE_ACTIVE_SENSITIVITY_RATIO * maxSensitivity,
  );
  const priorityAxes: JointAxisMetadata[] = [];
  const inactiveAxes: JointAxisMetadata[] = [];
  for (const sens of axisSensitivities) {
    const axis = axisById.get(sens.axisId);
    if (axis === undefined) continue;
    if (topKSet.has(axis.id) || sens.sensitivityScore > activeSensitivityThreshold) {
      priorityAxes.push(axis);
    } else {
      inactiveAxes.push(axis);
    }
  }

  function estimateRadiusReserve(): number {
    if (
      !findNearestFailure ||
      nominalRec === undefined ||
      nominalRec.point.status !== "pass" ||
      bestWorst.point.status !== "fail"
    ) {
      return 0;
    }
    const needed = Math.ceil(Math.log2(1 / radiusRelativeTolerance));
    return Math.min(radiusMaxEvaluations, Math.max(1, needed));
  }

  let stage3TruncatedByBudget = false;

  // Stage 3a: Top-K interaction corners
  if (topKAxes.length > 0 && !cancelled) {
    const k = topKAxes.length;
    if (k <= 3) {
      const cornerCount = 1 << k;
      const interactionCandidates: Array<Readonly<Record<string, number>>> = [];
      for (let mask = 0; mask < cornerCount; mask += 1) {
        const cand: Record<string, number> = { ...bestWorst.point.axisValues };
        for (let bit = 0; bit < k; bit += 1) {
          const axis = topKAxes[bit]!;
          cand[axis.id] = (mask & (1 << bit)) !== 0 ? axis.max : axis.min;
        }
        interactionCandidates.push(cand);
      }
      const res3a = await evaluateCandidates(
        interactionCandidates,
        "interactionRefinement",
      );
      for (const rec of res3a.records) {
        recordByKey.set(rec.key, rec);
        if (isRecordWorse(rec, bestWorst)) {
          bestWorst = rec;
        }
      }
      if (res3a.truncatedByBudget) {
        stage3TruncatedByBudget = true;
      }
    } else {
      // K >= 4: anchor each Top-K axis to an endpoint, then test pairwise flips + all-K flip
      const anchorValues: Record<string, number> = { ...bestWorst.point.axisValues };
      const flippedValues: number[] = new Array<number>(k);
      for (let i = 0; i < k; i += 1) {
        const axis = topKAxes[i]!;
        const curr = bestWorst.point.axisValues[axis.id] ?? axis.nominal;
        if (valuesClose(curr, axis.min)) {
          anchorValues[axis.id] = axis.min;
          flippedValues[i] = axis.max;
        } else if (valuesClose(curr, axis.max)) {
          anchorValues[axis.id] = axis.max;
          flippedValues[i] = axis.min;
        } else {
          const sens = sensByAxisId.get(axis.id);
          if (sens?.worstDirection === "min") {
            anchorValues[axis.id] = axis.min;
            flippedValues[i] = axis.max;
          } else {
            anchorValues[axis.id] = axis.max;
            flippedValues[i] = axis.min;
          }
        }
      }

      const tier1Candidates: Array<Readonly<Record<string, number>>> = [anchorValues];
      for (let i = 0; i < k; i += 1) {
        for (let j = i + 1; j < k; j += 1) {
          const cand: Record<string, number> = { ...anchorValues };
          cand[topKAxes[i]!.id] = flippedValues[i]!;
          cand[topKAxes[j]!.id] = flippedValues[j]!;
          tier1Candidates.push(cand);
        }
      }
      const allFlipCand: Record<string, number> = { ...anchorValues };
      for (let i = 0; i < k; i += 1) {
        allFlipCand[topKAxes[i]!.id] = flippedValues[i]!;
      }
      tier1Candidates.push(allFlipCand);

      const resTier1 = await evaluateCandidates(
        tier1Candidates,
        "interactionRefinement",
      );
      for (const rec of resTier1.records) {
        recordByKey.set(rec.key, rec);
        if (isRecordWorse(rec, bestWorst)) {
          bestWorst = rec;
        }
      }
      if (resTier1.truncatedByBudget) {
        stage3TruncatedByBudget = true;
      }

      // Optional Tier-2 remaining Top-K corners when budget has comfortable headroom
      const remainingAfterTier1 = budget - evaluationsUsed;
      const radiusReserve = estimateRadiusReserve();
      const localAndRadiusReserve = radiusReserve + priorityAxes.length;
      if (
        !cancelled &&
        !stage3TruncatedByBudget &&
        remainingAfterTier1 > 18 + localAndRadiusReserve
      ) {
        const tier2Candidates: Array<Readonly<Record<string, number>>> = [];
        for (let i = 0; i < k; i += 1) {
          const cand: Record<string, number> = { ...anchorValues };
          cand[topKAxes[i]!.id] = flippedValues[i]!;
          tier2Candidates.push(cand);
        }
        if (k === 4) {
          for (let omit = 0; omit < 4; omit += 1) {
            const cand: Record<string, number> = { ...anchorValues };
            for (let i = 0; i < 4; i += 1) {
              if (i !== omit) {
                cand[topKAxes[i]!.id] = flippedValues[i]!;
              }
            }
            tier2Candidates.push(cand);
          }
        }
        const headroomLimit = Math.max(0, remainingAfterTier1 - localAndRadiusReserve);
        if (tier2Candidates.length > 0 && headroomLimit > 0) {
          const resTier2 = await evaluateCandidates(
            tier2Candidates,
            "interactionRefinement",
            headroomLimit,
          );
          for (const rec of resTier2.records) {
            recordByKey.set(rec.key, rec);
            if (isRecordWorse(rec, bestWorst)) {
              bestWorst = rec;
            }
          }
        }
      }
    }
  }

  if (cancelled) {
    const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
    return buildResult({
      status: "cancelled",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message: "Joint worst-case search was cancelled during Stage 3a interaction refinement.",
    });
  }

  if (stage3TruncatedByBudget) {
    const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
    const earlyStatus: JointSearchStatus = cancelled
      ? "cancelled"
      : hadSolverFailure
        ? "solver-failed"
        : "budget-exhausted";
    return buildResult({
      status: earlyStatus,
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message:
        earlyStatus === "solver-failed"
          ? (firstErrorMessage ??
              "Joint worst-case search encountered a solver failure during Stage 3a interaction refinement.")
          : `Evaluation budget (${budget}) was exhausted during Stage 3a Top-K interaction refinement.`,
    });
  }

  // Stage 3b: Non-monotonic interior valley/peak probe + 1D golden-section refinement
  for (const axis of topKAxes) {
    if (cancelled || stage3TruncatedByBudget) break;
    const hint = nonMonotonicHints.get(axis.id);
    if (!hint?.nonMonotonic) continue;
    const span = axis.max - axis.min;
    if (!(span > 0)) continue;

    const baseSlice = { ...bestWorst.point.axisValues };
    const probeXs: number[] = [];
    const pushInteriorX = (val: number | undefined): void => {
      if (val === undefined || !Number.isFinite(val)) return;
      if (val <= axis.min + 1e-6 * span || val >= axis.max - 1e-6 * span) return;
      for (const existing of probeXs) {
        if (Math.abs(existing - val) <= 1e-6 * span) return;
      }
      probeXs.push(normalizeZero(val));
    };

    pushInteriorX(hint.xStar);
    if (axis.nominal > axis.min && axis.nominal < axis.max) {
      pushInteriorX((axis.min + axis.nominal) / 2);
      pushInteriorX((axis.nominal + axis.max) / 2);
      pushInteriorX(axis.nominal);
    } else {
      pushInteriorX((axis.min + axis.max) / 2);
    }

    if (probeXs.length === 0) continue;

    const probeCandidates = probeXs.map((x) => ({ ...baseSlice, [axis.id]: x }));
    const res3b = await evaluateCandidates(probeCandidates, "interactionRefinement");
    const sliceSamples: Array<{ readonly x: number; readonly rec: EvaluatedRecord }> = [];

    // Include endpoints / current bestWorst on this slice if already evaluated
    const knownXs = [axis.min, axis.nominal, axis.max, baseSlice[axis.id] ?? axis.nominal];
    for (const kx of knownXs) {
      const cand = { ...baseSlice, [axis.id]: kx };
      const cond = applyAxisValuesToCondition(axes, cand, nominalCondition);
      const key = canonicalJointPointKey(
        cond.temperatureC,
        cond.supplyScale,
        cond.componentValues,
      );
      const existingRec = recordByKey.get(key);
      if (existingRec !== undefined) {
        sliceSamples.push({ x: normalizeZero(kx), rec: existingRec });
      }
    }

    let interiorImproved = false;
    for (const rec of res3b.records) {
      recordByKey.set(rec.key, rec);
      const xVal = rec.point.axisValues[axis.id] ?? axis.nominal;
      sliceSamples.push({ x: normalizeZero(xVal), rec });
      if (isRecordWorse(rec, bestWorst)) {
        bestWorst = rec;
        interiorImproved = true;
      }
    }

    if (cancelled) break;
    if (res3b.truncatedByBudget) {
      stage3TruncatedByBudget = true;
      break;
    }

    // Deduplicate & sort sliceSamples by x
    sliceSamples.sort((a, b) => a.x - b.x);
    const uniqueSlice: Array<{ readonly x: number; readonly rec: EvaluatedRecord }> = [];
    for (const item of sliceSamples) {
      const prev = uniqueSlice[uniqueSlice.length - 1];
      if (prev === undefined || Math.abs(prev.x - item.x) > 1e-9 * Math.max(1, span)) {
        uniqueSlice.push(item);
      }
    }

    // Find worst point on this 1D slice
    let bestSliceIdx = 0;
    for (let i = 1; i < uniqueSlice.length; i += 1) {
      if (isRecordWorse(uniqueSlice[i]!.rec, uniqueSlice[bestSliceIdx]!.rec)) {
        bestSliceIdx = i;
      }
    }

    // Run 1D golden-section refinement when an interior point beats endpoints or improved bestWorst
    const isStrictlyInterior = bestSliceIdx > 0 && bestSliceIdx < uniqueSlice.length - 1;
    if (isStrictlyInterior && (interiorImproved || bestSliceIdx > 0)) {
      let leftX = uniqueSlice[bestSliceIdx - 1]!.x;
      let midX = uniqueSlice[bestSliceIdx]!.x;
      let midRec = uniqueSlice[bestSliceIdx]!.rec;
      let rightX = uniqueSlice[bestSliceIdx + 1]!.x;

      for (let step = 0; step < MAX_INTERIOR_REFINE_STEPS; step += 1) {
        if (cancelled) break;
        if (rightX - leftX <= 0.005 * span) break;
        if (evaluationsUsed >= budget) {
          stage3TruncatedByBudget = true;
          break;
        }
        const trialX =
          rightX - midX >= midX - leftX
            ? normalizeZero(midX + GOLDEN_RATIO_CONJUGATE * (rightX - midX))
            : normalizeZero(midX - GOLDEN_RATIO_CONJUGATE * (midX - leftX));
        if (valuesClose(trialX, midX) || valuesClose(trialX, leftX) || valuesClose(trialX, rightX)) {
          break;
        }

        const refineCand = { ...baseSlice, [axis.id]: trialX };
        const refRes = await evaluateCandidates([refineCand], "interactionRefinement");
        if (cancelled) break;
        const trialRec = refRes.records[0];
        if (trialRec === undefined) {
          if (refRes.truncatedByBudget) stage3TruncatedByBudget = true;
          break;
        }
        recordByKey.set(trialRec.key, trialRec);

        if (isRecordWorse(trialRec, midRec)) {
          if (isRecordWorse(trialRec, bestWorst)) {
            bestWorst = trialRec;
          }
          if (trialX > midX) {
            leftX = midX;
            midX = trialX;
            midRec = trialRec;
          } else {
            rightX = midX;
            midX = trialX;
            midRec = trialRec;
          }
        } else {
          if (trialX > midX) {
            rightX = trialX;
          } else {
            leftX = trialX;
          }
        }
      }
    }
  }

  if (cancelled) {
    const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
    return buildResult({
      status: "cancelled",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message: "Joint worst-case search was cancelled during Stage 3b non-monotonic interior refinement.",
    });
  }

  if (stage3TruncatedByBudget) {
    const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
    const earlyStatus: JointSearchStatus = cancelled
      ? "cancelled"
      : hadSolverFailure
        ? "solver-failed"
        : "budget-exhausted";
    return buildResult({
      status: earlyStatus,
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message:
        earlyStatus === "solver-failed"
          ? (firstErrorMessage ??
              "Joint worst-case search encountered a solver failure during Stage 3b interior refinement.")
          : `Evaluation budget (${budget}) was exhausted during Stage 3b interior refinement.`,
    });
  }

  // Stage 3c: Coordinate-flip local search
  let localSearchConverged = false;
  let sweepCapReached = false;

  for (let sweep = 0; sweep < MAX_LOCAL_SEARCH_SWEEPS; sweep += 1) {
    if (cancelled) break;
    let improvedInSweep = false;
    let sweepTruncated = false;

    for (const axis of priorityAxes) {
      if (cancelled) break;
      const currentVal = bestWorst.point.axisValues[axis.id] ?? axis.nominal;
      const isNonMono = nonMonotonicHints.get(axis.id)?.nonMonotonic === true;
      const isTopK = topKSet.has(axis.id);
      const remaining = budget - evaluationsUsed;
      const allowNominal =
        isNonMono ||
        (isTopK && remaining > estimateRadiusReserve() + priorityAxes.length + 2);

      const scalarCandidates: number[] = [];
      const addScalar = (v: number): void => {
        if (!Number.isFinite(v) || valuesClose(v, currentVal)) return;
        for (const existing of scalarCandidates) {
          if (valuesClose(existing, v)) return;
        }
        scalarCandidates.push(normalizeZero(v));
      };

      addScalar(axis.min);
      addScalar(axis.max);
      if (allowNominal) {
        addScalar(axis.nominal);
      }

      if (scalarCandidates.length === 0) continue;

      const candPoints = scalarCandidates.map((val) => ({
        ...bestWorst.point.axisValues,
        [axis.id]: val,
      }));
      const stepRes = await evaluateCandidates(candPoints, "localSearch");
      if (cancelled) break;

      for (const rec of stepRes.records) {
        recordByKey.set(rec.key, rec);
        if (isRecordWorse(rec, bestWorst)) {
          const meaningful = isMeaningfulLocalImprovement(rec, bestWorst);
          bestWorst = rec;
          if (meaningful) {
            improvedInSweep = true;
          }
        }
      }
      if (stepRes.truncatedByBudget) {
        sweepTruncated = true;
        break;
      }
    }

    if (cancelled) break;
    if (sweepTruncated) {
      stage3TruncatedByBudget = true;
      break;
    }

    if (!improvedInSweep) {
      // Optional confirming pass over inactive axes only when budget comfortably permits
      if (inactiveAxes.length > 0) {
        const inactiveCandidates: Array<Readonly<Record<string, number>>> = [];
        for (const axis of inactiveAxes) {
          const currentVal = bestWorst.point.axisValues[axis.id] ?? axis.nominal;
          if (!valuesClose(axis.min, currentVal)) {
            inactiveCandidates.push({ ...bestWorst.point.axisValues, [axis.id]: axis.min });
          }
          if (!valuesClose(axis.max, currentVal)) {
            inactiveCandidates.push({ ...bestWorst.point.axisValues, [axis.id]: axis.max });
          }
        }
        // Count how many are uncached
        let uncachedInactiveCount = 0;
        const seenInactiveKeys = new Set<string>();
        for (const cand of inactiveCandidates) {
          const cond = applyAxisValuesToCondition(axes, cand, nominalCondition);
          const key = canonicalJointPointKey(
            cond.temperatureC,
            cond.supplyScale,
            cond.componentValues,
          );
          if (!seenInactiveKeys.has(key) && !cache.has(key)) {
            seenInactiveKeys.add(key);
            uncachedInactiveCount += 1;
          }
        }
        const remaining = budget - evaluationsUsed;
        const reserve = estimateRadiusReserve();
        if (uncachedInactiveCount > 0 && remaining >= reserve + uncachedInactiveCount) {
          const inactiveRes = await evaluateCandidates(inactiveCandidates, "localSearch");
          if (cancelled) break;
          for (const rec of inactiveRes.records) {
            recordByKey.set(rec.key, rec);
            if (isRecordWorse(rec, bestWorst)) {
              const meaningful = isMeaningfulLocalImprovement(rec, bestWorst);
              bestWorst = rec;
              if (meaningful) {
                improvedInSweep = true;
              }
            }
          }
        }
      }

      if (!improvedInSweep && !cancelled) {
        localSearchConverged = true;
        break;
      }
    }

    if (sweep === MAX_LOCAL_SEARCH_SWEEPS - 1 && improvedInSweep) {
      sweepCapReached = true;
    }
  }

  if (cancelled) {
    const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);
    return buildResult({
      status: "cancelled",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message: "Joint worst-case search was cancelled during Stage 3c local search.",
    });
  }

  const safetyRadius = await runSafetyRadius(nominalRec, bestWorst);

  if (cancelled) {
    return buildResult({
      status: "cancelled",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message: "Joint worst-case search was cancelled during safety radius bisection.",
    });
  }

  if (hadSolverFailure) {
    return buildResult({
      status: "solver-failed",
      converged: false,
      axisSensitivities,
      topKAxisIds,
      nominalPoint: nominalRec.point,
      worstCase: bestWorst.point,
      safetyRadius,
      message:
        firstErrorMessage ??
        "Joint worst-case search encountered a solver failure or unknown evaluation.",
    });
  }

  const finalConverged = localSearchConverged && !stage3TruncatedByBudget;
  const finalStatus: JointSearchStatus = finalConverged
    ? "converged"
    : "budget-exhausted";
  const finalMessage = finalConverged
    ? undefined
    : sweepCapReached && !stage3TruncatedByBudget
      ? `Local search reached maximum sweep cap (${MAX_LOCAL_SEARCH_SWEEPS}) before convergence.`
      : `Evaluation budget (${budget}) was exhausted before local search convergence.`;

  return buildResult({
    status: finalStatus,
    converged: finalConverged,
    axisSensitivities,
    topKAxisIds,
    nominalPoint: nominalRec.point,
    worstCase: bestWorst.point,
    safetyRadius,
    ...(finalMessage !== undefined ? { message: finalMessage } : {}),
  });
}
