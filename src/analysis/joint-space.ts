import type {
  BoundarySearchParameterSpec,
  CaseStatus,
  JointAxisMetadata,
  LimitEvaluation,
  LimitSpec,
} from "../core/index.js";

export interface JointNominalCondition {
  readonly temperatureC: number;
  readonly supplyScale: number;
  readonly componentValues: Readonly<Record<string, number>>;
}

export interface JointEvaluationRequest {
  readonly caseId: string;
  readonly temperatureC: number;
  readonly supplyScale: number;
  readonly componentValues: Readonly<Record<string, number>>;
  readonly axisValues: Readonly<Record<string, number>>;
}

export interface JointEvaluationOutcome {
  readonly caseId: string;
  readonly status: CaseStatus;
  readonly limitEvaluations: readonly LimitEvaluation[];
  readonly worstMargin?: number;
  readonly worstLimitId?: string;
  readonly errorMessage?: string;
}

export type JointSingleEvaluator = (
  request: JointEvaluationRequest,
  signal?: AbortSignal,
) => Promise<JointEvaluationOutcome> | JointEvaluationOutcome;

export type JointBatchEvaluator = (
  requests: readonly JointEvaluationRequest[],
  signal?: AbortSignal,
) => Promise<readonly JointEvaluationOutcome[]> | readonly JointEvaluationOutcome[];

export interface JointOutcomeMetrics {
  readonly status: CaseStatus;
  readonly worstMargin?: number;
  readonly worstLimitId?: string;
  readonly measuredValue?: number;
  readonly unit?: string;
  readonly normalizedMargin?: number;
}

const MIN_LIMIT_SCALE = 1e-9;
const COMPARE_EPS = 1e-12;

export function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

export function isAbortLikeError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function formatCanonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  const rounded = Number(value.toPrecision(12));
  return String(normalizeZero(rounded));
}

function compareCanonicalRef(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la < lb) return -1;
  if (la > lb) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function findComponentKeyCaseInsensitive(
  record: Readonly<Record<string, number>>,
  ref: string,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(record, ref)) {
    return ref;
  }
  const lower = ref.trim().toLowerCase();
  for (const key of Object.keys(record)) {
    if (key.trim().toLowerCase() === lower) {
      return key;
    }
  }
  return undefined;
}

export function setComponentValueCaseInsensitive(
  target: Record<string, number>,
  ref: string,
  value: number,
): void {
  const cleanRef = ref.trim();
  if (!cleanRef || !Number.isFinite(value)) {
    return;
  }
  const existing = findComponentKeyCaseInsensitive(target, cleanRef);
  target[existing ?? cleanRef] = normalizeZero(value);
}

export function getComponentValueCaseInsensitive(
  record: Readonly<Record<string, number>>,
  ref: string,
): number | undefined {
  const key = findComponentKeyCaseInsensitive(record, ref);
  if (key === undefined) {
    return undefined;
  }
  const val = record[key];
  return val !== undefined && Number.isFinite(val) ? val : undefined;
}

/**
 * Exact product of `Math.max(1, axis.levels.length)` across all axes.
 * Returns `1` when `axes` is empty.
 */
export function computeFullCombinatorialSpace(
  axes: readonly JointAxisMetadata[],
): number {
  let product = 1;
  for (const axis of axes) {
    product *= Math.max(1, axis.levels.length);
  }
  return product;
}

/**
 * Deterministic high-precision cache key for a joint operating condition.
 * Uses 12 significant digits with `-0` normalized to `0` and sorted lowercase component keys.
 */
export function canonicalJointPointKey(
  temperatureC: number,
  supplyScale: number,
  componentValues: Readonly<Record<string, number>>,
): string {
  const entries: Array<{ readonly key: string; readonly value: number }> = [];
  for (const rawKey of Object.keys(componentValues)) {
    const val = componentValues[rawKey];
    if (val !== undefined && Number.isFinite(val)) {
      entries.push({ key: rawKey.trim().toLowerCase(), value: val });
    }
  }
  entries.sort((a, b) => compareCanonicalRef(a.key, b.key));
  const compStr = entries
    .map((entry) => `${entry.key}=${formatCanonicalNumber(entry.value)}`)
    .join(",");
  return `T=${formatCanonicalNumber(temperatureC)}|S=${formatCanonicalNumber(supplyScale)}|C=${compStr}`;
}

/**
 * Computes signed normalized offset relative to axis nominal:
 * - `0` at nominal
 * - `(value - nominal) / (max - nominal)` when `value > nominal && max > nominal`
 * - `(value - nominal) / (nominal - min)` when `value < nominal && nominal > min`
 * Safely handles `nominal === min`, `nominal === max`, and degenerate spans without NaN/Infinity.
 */
export function computeAxisNormalizedOffset(
  axis: JointAxisMetadata,
  value: number,
): number {
  if (!Number.isFinite(value) || !Number.isFinite(axis.nominal)) {
    return 0;
  }
  if (value === axis.nominal) {
    return 0;
  }
  if (value > axis.nominal) {
    if (Number.isFinite(axis.max) && axis.max > axis.nominal) {
      return normalizeZero((value - axis.nominal) / (axis.max - axis.nominal));
    }
    if (Number.isFinite(axis.min) && axis.nominal > axis.min) {
      return normalizeZero((value - axis.nominal) / (axis.nominal - axis.min));
    }
    return 0;
  }
  if (Number.isFinite(axis.min) && axis.nominal > axis.min) {
    return normalizeZero((value - axis.nominal) / (axis.nominal - axis.min));
  }
  if (Number.isFinite(axis.max) && axis.max > axis.nominal) {
    return normalizeZero((value - axis.nominal) / (axis.max - axis.nominal));
  }
  return 0;
}

export function computePointNormalizedOffsets(
  axes: readonly JointAxisMetadata[],
  axisValues: Readonly<Record<string, number>>,
): Record<string, number> {
  const offsets: Record<string, number> = {};
  for (const axis of axes) {
    const val = axisValues[axis.id];
    const resolved = val !== undefined && Number.isFinite(val) ? val : axis.nominal;
    offsets[axis.id] = computeAxisNormalizedOffset(axis, resolved);
  }
  return offsets;
}

/**
 * Returns an immutable condition copy with a single parameter value applied.
 */
export function applyParameterValueToCondition(
  condition: JointNominalCondition,
  parameter: BoundarySearchParameterSpec,
  value: number,
): JointNominalCondition {
  const componentValues: Record<string, number> = { ...condition.componentValues };
  let temperatureC = condition.temperatureC;
  let supplyScale = condition.supplyScale;

  if (Number.isFinite(value)) {
    if (parameter.kind === "temperature") {
      temperatureC = normalizeZero(value);
    } else if (parameter.kind === "supplyScale") {
      supplyScale = normalizeZero(value);
    } else if (parameter.kind === "component") {
      setComponentValueCaseInsensitive(componentValues, parameter.ref, value);
    }
  }

  return {
    temperatureC,
    supplyScale,
    componentValues,
  };
}

/**
 * Maps axis values onto a fresh copy of `nominalCondition`.
 */
export function applyAxisValuesToCondition(
  axes: readonly JointAxisMetadata[],
  axisValues: Readonly<Record<string, number>>,
  nominalCondition: JointNominalCondition,
): JointNominalCondition {
  let temperatureC = nominalCondition.temperatureC;
  let supplyScale = nominalCondition.supplyScale;
  const componentValues: Record<string, number> = { ...nominalCondition.componentValues };

  for (const axis of axes) {
    const rawValue = axisValues[axis.id];
    if (rawValue === undefined || !Number.isFinite(rawValue)) {
      continue;
    }
    const value = normalizeZero(rawValue);
    if (axis.kind === "temperature") {
      temperatureC = value;
    } else if (axis.kind === "supplyScale") {
      supplyScale = value;
    } else if (axis.kind === "component" && axis.ref !== undefined) {
      setComponentValueCaseInsensitive(componentValues, axis.ref, value);
    }
  }

  return {
    temperatureC,
    supplyScale,
    componentValues,
  };
}

export function resolveLimitBounds(
  limit: Pick<LimitSpec, "min" | "max" | "minV" | "maxV">,
): { readonly min?: number; readonly max?: number } {
  const rawMin = limit.minV ?? limit.min;
  const rawMax = limit.maxV ?? limit.max;
  return {
    ...(rawMin !== undefined && Number.isFinite(rawMin) ? { min: rawMin } : {}),
    ...(rawMax !== undefined && Number.isFinite(rawMax) ? { max: rawMax } : {}),
  };
}

/**
 * Dimensionless normalization scale for a limit specification:
 * - `(max - min) / 2` when both bounds exist and `max > min`
 * - `Math.max(Math.abs(min ?? max ?? 1), 1e-9)` otherwise
 */
export function computeLimitScale(
  limit: Pick<LimitSpec, "min" | "max" | "minV" | "maxV">,
): number {
  const { min, max } = resolveLimitBounds(limit);
  if (min !== undefined && max !== undefined && max > min) {
    return Math.max((max - min) / 2, MIN_LIMIT_SCALE);
  }
  return Math.max(Math.abs(min ?? max ?? 1), MIN_LIMIT_SCALE);
}

function findMatchingLimitSpec(
  ev: LimitEvaluation,
  evIndex: number,
  limits: readonly LimitSpec[],
  totalEvals: number,
): LimitSpec | undefined {
  for (const spec of limits) {
    const specId = spec.id?.trim();
    if (specId && specId === ev.limitId) {
      return spec;
    }
  }
  if (limits.length === totalEvals && evIndex < limits.length) {
    return limits[evIndex];
  }
  return undefined;
}

function resolveScaleForEvaluation(
  ev: LimitEvaluation,
  evIndex: number,
  limits: readonly LimitSpec[],
  totalEvals: number,
): number {
  const matchedSpec = findMatchingLimitSpec(ev, evIndex, limits, totalEvals);
  if (matchedSpec !== undefined) {
    return computeLimitScale(matchedSpec);
  }
  if (ev.min !== undefined || ev.max !== undefined) {
    return computeLimitScale({
      ...(ev.min !== undefined ? { min: ev.min } : {}),
      ...(ev.max !== undefined ? { max: ev.max } : {}),
    });
  }
  return 1;
}

function statusSeverity(status: CaseStatus): number {
  if (status === "fail") return 2;
  if (status === "pass") return 1;
  return 0;
}

/**
 * Evaluates dimensionless normalized margin and native winning-limit metrics for an outcome.
 * When `focusLimitId` is provided, focuses strictly on that limit's evaluation and derives
 * `status` from that limit unless `outcome.status === "unknown"`.
 */
export function evaluateJointOutcomeMetrics(
  outcome: JointEvaluationOutcome,
  limits: readonly LimitSpec[],
  focusLimitId?: string,
): JointOutcomeMetrics {
  const cleanFocus = focusLimitId?.trim();
  const evals = outcome.limitEvaluations;

  if (cleanFocus) {
    const idx = evals.findIndex((ev) => ev.limitId === cleanFocus);
    const ev = idx >= 0 ? evals[idx] : undefined;
    const status: CaseStatus =
      outcome.status === "unknown" ? "unknown" : (ev?.status ?? "unknown");

    if (ev === undefined) {
      return {
        status,
        worstLimitId: cleanFocus,
      };
    }

    const scale = resolveScaleForEvaluation(ev, idx, limits, evals.length);
    const margin =
      ev.margin !== undefined && Number.isFinite(ev.margin)
        ? normalizeZero(ev.margin)
        : undefined;
    const normalizedMargin =
      margin !== undefined ? normalizeZero(margin / scale) : undefined;
    const measuredValue =
      ev.measuredValue !== undefined && Number.isFinite(ev.measuredValue)
        ? normalizeZero(ev.measuredValue)
        : undefined;

    return {
      status,
      worstLimitId: ev.limitId,
      ...(margin !== undefined ? { worstMargin: margin } : {}),
      ...(measuredValue !== undefined ? { measuredValue } : {}),
      ...(ev.unit !== undefined ? { unit: ev.unit } : {}),
      ...(normalizedMargin !== undefined ? { normalizedMargin } : {}),
    };
  }

  let bestIdx = -1;
  let bestEval: LimitEvaluation | undefined;
  let bestNorm: number | undefined;
  let bestRaw: number | undefined;

  for (let i = 0; i < evals.length; i += 1) {
    const ev = evals[i];
    if (ev === undefined || ev.margin === undefined || !Number.isFinite(ev.margin)) {
      continue;
    }
    const scale = resolveScaleForEvaluation(ev, i, limits, evals.length);
    const norm = normalizeZero(ev.margin / scale);
    const raw = normalizeZero(ev.margin);

    if (bestEval === undefined || bestNorm === undefined || bestRaw === undefined) {
      bestIdx = i;
      bestEval = ev;
      bestNorm = norm;
      bestRaw = raw;
      continue;
    }

    const isLowerNorm = norm < bestNorm - COMPARE_EPS;
    const isTiedNorm = Math.abs(norm - bestNorm) <= COMPARE_EPS;
    const isHigherSeverity =
      isTiedNorm && statusSeverity(ev.status) > statusSeverity(bestEval.status);
    const isLowerRaw =
      isTiedNorm &&
      statusSeverity(ev.status) === statusSeverity(bestEval.status) &&
      raw < bestRaw - COMPARE_EPS;

    if (isLowerNorm || isHigherSeverity || isLowerRaw) {
      bestIdx = i;
      bestEval = ev;
      bestNorm = norm;
      bestRaw = raw;
    }
  }

  if (bestEval !== undefined && bestIdx >= 0 && bestNorm !== undefined && bestRaw !== undefined) {
    const measuredValue =
      bestEval.measuredValue !== undefined && Number.isFinite(bestEval.measuredValue)
        ? normalizeZero(bestEval.measuredValue)
        : undefined;
    return {
      status: outcome.status,
      worstMargin: bestRaw,
      worstLimitId: bestEval.limitId,
      ...(measuredValue !== undefined ? { measuredValue } : {}),
      ...(bestEval.unit !== undefined ? { unit: bestEval.unit } : {}),
      normalizedMargin: bestNorm,
    };
  }

  // Fallback when outcome has no limitEvaluations with finite margin
  const fallbackMargin =
    outcome.worstMargin !== undefined && Number.isFinite(outcome.worstMargin)
      ? normalizeZero(outcome.worstMargin)
      : undefined;
  let fallbackNorm: number | undefined;
  if (fallbackMargin !== undefined) {
    const matched =
      outcome.worstLimitId !== undefined
        ? limits.find((spec) => spec.id?.trim() === outcome.worstLimitId)
        : limits.length === 1
          ? limits[0]
          : undefined;
    const scale = matched !== undefined ? computeLimitScale(matched) : 1;
    fallbackNorm = normalizeZero(fallbackMargin / scale);
  }

  return {
    status: outcome.status,
    ...(fallbackMargin !== undefined ? { worstMargin: fallbackMargin } : {}),
    ...(outcome.worstLimitId !== undefined ? { worstLimitId: outcome.worstLimitId } : {}),
    ...(fallbackNorm !== undefined ? { normalizedMargin: fallbackNorm } : {}),
  };
}

/**
 * Returns true if `candidate` represents a strictly worse operating point than `current`.
 * `"unknown"` never displaces a valid `"pass"` or `"fail"` point.
 */
export function compareJointMetricsWorse(
  candidate: JointOutcomeMetrics,
  current: JointOutcomeMetrics,
): boolean {
  if (candidate.status === "unknown") {
    return false;
  }
  if (current.status === "unknown") {
    return true;
  }
  if (candidate.status === "fail" && current.status === "pass") {
    return true;
  }
  if (candidate.status === "pass" && current.status === "fail") {
    return false;
  }
  if (
    candidate.normalizedMargin !== undefined &&
    current.normalizedMargin !== undefined
  ) {
    if (candidate.normalizedMargin < current.normalizedMargin - COMPARE_EPS) {
      return true;
    }
    if (candidate.normalizedMargin > current.normalizedMargin + COMPARE_EPS) {
      return false;
    }
  } else if (
    candidate.normalizedMargin !== undefined &&
    current.normalizedMargin === undefined
  ) {
    return true;
  }

  if (candidate.worstMargin !== undefined && current.worstMargin !== undefined) {
    if (candidate.worstMargin < current.worstMargin - COMPARE_EPS) {
      return true;
    }
  }
  return false;
}

/**
 * Generates a deterministic linearly spaced array with exact endpoints `[min, ..., max]`.
 */
export function expandAxisValues(
  min: number,
  max: number,
  steps: number,
): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeError(
      `expandAxisValues requires finite min and max (got min=${min}, max=${max}).`,
    );
  }
  if (!Number.isInteger(steps) || steps < 1) {
    throw new RangeError(
      `expandAxisValues requires integer steps >= 1 (got ${steps}).`,
    );
  }
  if (steps === 1) {
    return [normalizeZero(min)];
  }
  if (steps === 2) {
    return [normalizeZero(min), normalizeZero(max)];
  }
  const span = max - min;
  const result: number[] = new Array<number>(steps);
  for (let i = 0; i < steps; i += 1) {
    if (i === 0) {
      result[i] = normalizeZero(min);
    } else if (i === steps - 1) {
      result[i] = normalizeZero(max);
    } else {
      result[i] = normalizeZero(min + (span * i) / (steps - 1));
    }
  }
  return result;
}
