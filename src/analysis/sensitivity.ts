import type {
  SensitivityDirection,
  SensitivityEntry,
  SensitivityRanking,
  SensitivityReplayConfirmation,
} from "../core/result.js";
import type { LimitMetric } from "../core/sim-spec.js";

export const DEFAULT_OAT_PERTURBATION_RATIO = 0.05;
export const DEFAULT_SENSITIVITY_TIE_TOLERANCE = 1e-9;

const RELATIVE_ZERO_EPS = 1e-12;
const RHO_ZERO_EPS = 1e-12;

export interface SpearmanCorrelationResult {
  readonly available: boolean;
  readonly rho?: number;
  readonly sampleCount: number;
  readonly reason?: string;
}

export interface SensitivityComponentMeta {
  readonly ref: string;
  readonly uniqueId?: string;
  readonly nominalValue: number;
  readonly nets: readonly string[];
}

export interface OatPerturbationSample {
  readonly ref: string;
  readonly plusValue: number;
  readonly minusValue: number;
  readonly yPlus?: number;
  readonly yMinus?: number;
  readonly plusCaseId?: string;
  readonly minusCaseId?: string;
  readonly reason?: string;
}

export interface MonteCarloMetricSample {
  readonly parameters: Readonly<Record<string, number>>;
  readonly metricValue?: number;
}

export interface OatEvalOutcome {
  readonly value?: number;
  readonly caseId?: string;
  readonly reason?: string;
}

export type OatEvaluator = (
  ref: string,
  perturbedValue: number,
  signal?: AbortSignal
) => Promise<OatEvalOutcome> | OatEvalOutcome;

export interface ComputeOatSensitivityOptions {
  readonly perturbationRatio?: number;
  readonly signal?: AbortSignal;
}

export interface RankSensitivityInput {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly components: readonly SensitivityComponentMeta[];
  readonly oatPerturbationRatio?: number;
  readonly oatSamples?: readonly OatPerturbationSample[];
  readonly mcSamples?: readonly MonteCarloMetricSample[];
  readonly tieTolerance?: number;
}

export interface SensitivityReplayOptions {
  readonly perturbationRatio?: number;
  readonly baselineMetricValue?: number;
  readonly signal?: AbortSignal;
}

interface InternalComponentEval {
  readonly meta: SensitivityComponentMeta;
  readonly oatAvailable: boolean;
  readonly oatDelta?: number;
  readonly oatNormalized?: number;
  readonly oatDirection?: SensitivityDirection;
  readonly oatReason?: string;
  readonly spearmanAvailable: boolean;
  readonly spearmanRho?: number;
  readonly spearmanDirection?: SensitivityDirection;
  readonly spearmanReason?: string;
}

interface RankAssignment {
  readonly rank: number;
  readonly tiedWith: readonly string[];
}

function compareRefs(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function classifyDeltaDirection(a: number, b: number, delta: number): SensitivityDirection {
  const scale = Math.max(Math.abs(a), Math.abs(b));
  const zeroThreshold = scale === 0 ? 0 : scale * RELATIVE_ZERO_EPS;
  if (Math.abs(delta) <= zeroThreshold) {
    return "zero";
  }
  return delta > 0 ? "positive" : "negative";
}

function classifySpearmanDirection(rho: number): SensitivityDirection {
  if (Math.abs(rho) <= RHO_ZERO_EPS) {
    return "zero";
  }
  return rho > 0 ? "positive" : "negative";
}

/**
 * Computes 1-based average ranks with tie averaging in O(n log n) time.
 *
 * Example: `[10, 20, 20, 30]` -> `[1, 2.5, 2.5, 4]`.
 */
export function computeRanksWithAverageTies(values: readonly number[]): number[] {
  const n = values.length;
  if (n === 0) {
    return [];
  }

  const indexed: Array<{ readonly value: number; readonly index: number }> = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const value = values[i];
    if (value === undefined || !Number.isFinite(value)) {
      throw new RangeError(
        `computeRanksWithAverageTies requires all values to be finite numbers (index ${i}: ${String(value)}).`
      );
    }
    indexed[i] = { value, index: i };
  }

  indexed.sort((a, b) => a.value - b.value || a.index - b.index);

  const ranks: number[] = new Array<number>(n);
  let start = 0;
  while (start < n) {
    const startItem = indexed[start];
    if (startItem === undefined) {
      break;
    }
    let end = start + 1;
    while (end < n) {
      const nextItem = indexed[end];
      if (nextItem === undefined || nextItem.value !== startItem.value) {
        break;
      }
      end += 1;
    }

    // 1-based positions are (start + 1) through end inclusive.
    const averageRank = (start + 1 + end) / 2;
    for (let k = start; k < end; k += 1) {
      const item = indexed[k];
      if (item !== undefined) {
        ranks[item.index] = averageRank;
      }
    }
    start = end;
  }

  return ranks;
}

/**
 * Computes Spearman rank correlation `rho` between two numeric series using exact
 * Pearson correlation on average tie-ranks.
 *
 * Only finite `(x_i, y_i)` pairs are considered. Returns `available: false` (never `NaN`)
 * when fewer than 3 valid pairs exist or when either column is constant (zero variance).
 */
export function computeSpearmanCorrelation(
  xs: readonly number[],
  ys: readonly number[]
): SpearmanCorrelationResult {
  const pairLimit = Math.min(xs.length, ys.length);
  const validXs: number[] = [];
  const validYs: number[] = [];

  for (let i = 0; i < pairLimit; i += 1) {
    const x = xs[i];
    const y = ys[i];
    if (
      typeof x === "number" &&
      Number.isFinite(x) &&
      typeof y === "number" &&
      Number.isFinite(y)
    ) {
      validXs.push(x);
      validYs.push(y);
    }
  }

  const sampleCount = validXs.length;
  if (sampleCount < 3) {
    return {
      available: false,
      sampleCount,
      reason: `Insufficient valid sample pairs for Spearman correlation (${sampleCount} < 3).`,
    };
  }

  const firstX = validXs[0];
  const firstY = validYs[0];
  let xConstant = true;
  let yConstant = true;
  for (let i = 1; i < sampleCount; i += 1) {
    if (validXs[i] !== firstX) {
      xConstant = false;
    }
    if (validYs[i] !== firstY) {
      yConstant = false;
    }
    if (!xConstant && !yConstant) {
      break;
    }
  }

  if (xConstant && yConstant) {
    return {
      available: false,
      sampleCount,
      reason:
        "Both parameter and metric columns are constant (zero variance); Spearman correlation cannot be computed.",
    };
  }
  if (xConstant) {
    return {
      available: false,
      sampleCount,
      reason: "Constant parameter column (zero variance); Spearman correlation cannot be computed.",
    };
  }
  if (yConstant) {
    return {
      available: false,
      sampleCount,
      reason: "Constant metric column (zero variance); Spearman correlation cannot be computed.",
    };
  }

  const rankX = computeRanksWithAverageTies(validXs);
  const rankY = computeRanksWithAverageTies(validYs);

  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    meanX += rankX[i] ?? 0;
    meanY += rankY[i] ?? 0;
  }
  meanX /= sampleCount;
  meanY /= sampleCount;

  let sumXY = 0;
  let sumX2 = 0;
  let sumY2 = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const dx = (rankX[i] ?? 0) - meanX;
    const dy = (rankY[i] ?? 0) - meanY;
    sumXY += dx * dy;
    sumX2 += dx * dx;
    sumY2 += dy * dy;
  }

  const denom = Math.sqrt(sumX2 * sumY2);
  if (!Number.isFinite(denom) || denom === 0) {
    return {
      available: false,
      sampleCount,
      reason: "Constant rank column (zero variance); Spearman correlation cannot be computed.",
    };
  }

  const rawRho = sumXY / denom;
  if (!Number.isFinite(rawRho)) {
    return {
      available: false,
      sampleCount,
      reason: "Spearman correlation produced a non-finite result.",
    };
  }

  const rho = normalizeZero(Math.max(-1, Math.min(1, rawRho)));
  return {
    available: true,
    rho,
    sampleCount,
  };
}

/**
 * Runs equal-ratio one-at-a-time (OAT) `+delta` / `-delta` perturbations for each
 * component via the supplied solver-agnostic `evaluator`.
 */
export async function computeOatSensitivity(
  components: readonly SensitivityComponentMeta[],
  evaluator: OatEvaluator,
  options?: ComputeOatSensitivityOptions
): Promise<readonly OatPerturbationSample[]> {
  const ratio = options?.perturbationRatio ?? DEFAULT_OAT_PERTURBATION_RATIO;
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
    throw new RangeError(
      `perturbationRatio must be a finite number strictly in (0, 1) (got ${ratio}).`
    );
  }
  const signal = options?.signal;
  const samples: OatPerturbationSample[] = [];

  for (const component of components) {
    if (!Number.isFinite(component.nominalValue)) {
      samples.push({
        ref: component.ref,
        plusValue: Number.NaN,
        minusValue: Number.NaN,
        reason: `Component "${component.ref}" has non-finite nominal value.`,
      });
      continue;
    }
    if (component.nominalValue === 0) {
      samples.push({
        ref: component.ref,
        plusValue: 0,
        minusValue: 0,
        reason: `Component "${component.ref}" has zero nominal value; relative OAT perturbation produces identical bounds.`,
      });
      continue;
    }

    const plusValue = component.nominalValue * (1 + ratio);
    const minusValue = component.nominalValue * (1 - ratio);

    if (signal?.aborted) {
      samples.push({
        ref: component.ref,
        plusValue,
        minusValue,
        reason: "OAT sensitivity evaluation was cancelled.",
      });
      continue;
    }

    let plusOutcome: OatEvalOutcome | undefined;
    let plusError: string | undefined;
    try {
      plusOutcome = await evaluator(component.ref, plusValue, signal);
    } catch (error: unknown) {
      if (signal?.aborted || isAbortLikeError(error)) {
        samples.push({
          ref: component.ref,
          plusValue,
          minusValue,
          reason: "OAT sensitivity evaluation was cancelled.",
        });
        continue;
      }
      plusError = error instanceof Error ? error.message : String(error);
    }

    if (signal?.aborted) {
      samples.push({
        ref: component.ref,
        plusValue,
        minusValue,
        ...(plusOutcome?.value !== undefined && Number.isFinite(plusOutcome.value)
          ? { yPlus: plusOutcome.value }
          : {}),
        ...(plusOutcome?.caseId !== undefined ? { plusCaseId: plusOutcome.caseId } : {}),
        reason: "OAT sensitivity evaluation was cancelled.",
      });
      continue;
    }

    let minusOutcome: OatEvalOutcome | undefined;
    let minusError: string | undefined;
    try {
      minusOutcome = await evaluator(component.ref, minusValue, signal);
    } catch (error: unknown) {
      if (signal?.aborted || isAbortLikeError(error)) {
        samples.push({
          ref: component.ref,
          plusValue,
          minusValue,
          ...(plusOutcome?.value !== undefined && Number.isFinite(plusOutcome.value)
            ? { yPlus: plusOutcome.value }
            : {}),
          ...(plusOutcome?.caseId !== undefined ? { plusCaseId: plusOutcome.caseId } : {}),
          reason: "OAT sensitivity evaluation was cancelled.",
        });
        continue;
      }
      minusError = error instanceof Error ? error.message : String(error);
    }

    const yPlus =
      plusOutcome?.value !== undefined && Number.isFinite(plusOutcome.value)
        ? plusOutcome.value
        : undefined;
    const yMinus =
      minusOutcome?.value !== undefined && Number.isFinite(minusOutcome.value)
        ? minusOutcome.value
        : undefined;

    const reasons: string[] = [];
    if (yPlus === undefined) {
      reasons.push(plusError ?? plusOutcome?.reason ?? "Missing finite +delta OAT metric value.");
    }
    if (yMinus === undefined) {
      reasons.push(minusError ?? minusOutcome?.reason ?? "Missing finite -delta OAT metric value.");
    }

    samples.push({
      ref: component.ref,
      plusValue,
      minusValue,
      ...(yPlus !== undefined ? { yPlus } : {}),
      ...(yMinus !== undefined ? { yMinus } : {}),
      ...(plusOutcome?.caseId !== undefined ? { plusCaseId: plusOutcome.caseId } : {}),
      ...(minusOutcome?.caseId !== undefined ? { minusCaseId: minusOutcome.caseId } : {}),
      ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
    });
  }

  return samples;
}

function assignCompetitionRanks(
  items: readonly { readonly ref: string; readonly score: number }[],
  tieTolerance: number
): Map<string, RankAssignment> {
  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.score - b.score) <= tieTolerance) {
      return compareRefs(a.ref, b.ref);
    }
    return b.score - a.score;
  });

  const result = new Map<string, RankAssignment>();
  let start = 0;
  while (start < sorted.length) {
    const groupAnchor = sorted[start];
    if (groupAnchor === undefined) {
      break;
    }
    let end = start + 1;
    while (end < sorted.length) {
      const candidate = sorted[end];
      if (candidate === undefined || Math.abs(groupAnchor.score - candidate.score) > tieTolerance) {
        break;
      }
      end += 1;
    }

    const rank = start + 1;
    const groupRefs: string[] = [];
    for (let k = start; k < end; k += 1) {
      const item = sorted[k];
      if (item !== undefined) {
        groupRefs.push(item.ref);
      }
    }
    groupRefs.sort(compareRefs);

    for (const ref of groupRefs) {
      const tiedWith = groupRefs.filter((other) => other !== ref);
      result.set(ref, { rank, tiedWith });
    }

    start = end;
  }

  return result;
}

/**
 * Combines OAT perturbation results and Monte Carlo Spearman rank correlations into a
 * deterministic `SensitivityRanking`, tracing each entry back to `ref`, `uniqueId`, and `nets`.
 *
 * Constant or uncomputable components never receive a fake rank (`rank: undefined`).
 */
export function rankSensitivity(input: RankSensitivityInput): SensitivityRanking {
  if (typeof input.limitId !== "string" || input.limitId.trim().length === 0) {
    throw new RangeError("RankSensitivityInput.limitId must be a non-empty string.");
  }
  if (typeof input.probe !== "string" || input.probe.trim().length === 0) {
    throw new RangeError("RankSensitivityInput.probe must be a non-empty string.");
  }

  const tieTolerance = input.tieTolerance ?? DEFAULT_SENSITIVITY_TIE_TOLERANCE;
  if (!Number.isFinite(tieTolerance) || tieTolerance < 0) {
    throw new RangeError(
      `RankSensitivityInput.tieTolerance must be a finite number >= 0 (got ${tieTolerance}).`
    );
  }

  const hasOatInput = input.oatSamples !== undefined && input.oatSamples.length > 0;
  const effectiveOatRatio =
    input.oatPerturbationRatio ?? (hasOatInput ? DEFAULT_OAT_PERTURBATION_RATIO : undefined);
  if (
    effectiveOatRatio !== undefined &&
    (!Number.isFinite(effectiveOatRatio) || effectiveOatRatio <= 0)
  ) {
    throw new RangeError(
      `RankSensitivityInput.oatPerturbationRatio must be a finite number > 0 (got ${effectiveOatRatio}).`
    );
  }

  const seenRefs = new Set<string>();
  for (const comp of input.components) {
    if (typeof comp.ref !== "string" || comp.ref.trim().length === 0) {
      throw new RangeError("SensitivityComponentMeta.ref must be a non-empty string.");
    }
    if (seenRefs.has(comp.ref)) {
      throw new RangeError(`Duplicate component ref "${comp.ref}" in rankSensitivity input.`);
    }
    seenRefs.add(comp.ref);
  }

  const oatByRef = new Map<string, OatPerturbationSample>();
  if (input.oatSamples !== undefined) {
    for (const sample of input.oatSamples) {
      oatByRef.set(sample.ref, sample);
    }
  }

  const mcSamples = input.mcSamples;
  const validMcSampleCount =
    mcSamples === undefined
      ? 0
      : mcSamples.reduce(
          (count, sample) =>
            typeof sample.metricValue === "number" && Number.isFinite(sample.metricValue)
              ? count + 1
              : count,
          0
        );

  // Step 1: Evaluate OAT and Spearman independently for each component.
  const evaluated: InternalComponentEval[] = [];
  for (const comp of input.components) {
    // OAT evaluation
    let oatAvailable = false;
    let oatDelta: number | undefined;
    let oatNormalized: number | undefined;
    let oatDirection: SensitivityDirection | undefined;
    let oatReason: string | undefined;

    const oatSample = oatByRef.get(comp.ref);
    if (input.oatSamples === undefined) {
      oatReason = "OAT perturbation samples were not provided.";
    } else if (oatSample === undefined) {
      oatReason = `No OAT perturbation sample provided for component "${comp.ref}".`;
    } else if (effectiveOatRatio === undefined) {
      oatReason = "OAT perturbation ratio was not provided.";
    } else if (
      !Number.isFinite(oatSample.plusValue) ||
      !Number.isFinite(oatSample.minusValue)
    ) {
      oatReason = oatSample.reason ?? "OAT perturbation bounds are not finite.";
    } else if (oatSample.plusValue === oatSample.minusValue) {
      oatReason =
        oatSample.reason ??
        "Constant OAT parameter (plusValue === minusValue); OAT sensitivity cannot be computed.";
    } else if (
      typeof oatSample.yPlus !== "number" ||
      !Number.isFinite(oatSample.yPlus) ||
      typeof oatSample.yMinus !== "number" ||
      !Number.isFinite(oatSample.yMinus)
    ) {
      oatReason = oatSample.reason ?? "Missing finite OAT yPlus or yMinus evaluation.";
    } else {
      const delta = normalizeZero(oatSample.yPlus - oatSample.yMinus);
      const normalized = Math.abs(delta) / (2 * effectiveOatRatio);
      if (Number.isFinite(delta) && Number.isFinite(normalized)) {
        oatAvailable = true;
        oatDelta = delta;
        oatNormalized = normalized;
        oatDirection = classifyDeltaDirection(oatSample.yPlus, oatSample.yMinus, delta);
      } else {
        oatReason = "OAT sensitivity computation produced a non-finite value.";
      }
    }

    // Spearman evaluation
    let spearmanAvailable = false;
    let spearmanRho: number | undefined;
    let spearmanDirection: SensitivityDirection | undefined;
    let spearmanReason: string | undefined;

    if (mcSamples === undefined || mcSamples.length === 0) {
      spearmanReason = "Monte Carlo samples were not provided.";
    } else {
      const xs: number[] = [];
      const ys: number[] = [];
      for (const sample of mcSamples) {
        if (!Object.prototype.hasOwnProperty.call(sample.parameters, comp.ref)) {
          continue;
        }
        const xVal = sample.parameters[comp.ref];
        const yVal = sample.metricValue;
        if (
          typeof xVal === "number" &&
          Number.isFinite(xVal) &&
          typeof yVal === "number" &&
          Number.isFinite(yVal)
        ) {
          xs.push(xVal);
          ys.push(yVal);
        }
      }
      const spearman = computeSpearmanCorrelation(xs, ys);
      if (spearman.available && spearman.rho !== undefined) {
        spearmanAvailable = true;
        spearmanRho = spearman.rho;
        spearmanDirection = classifySpearmanDirection(spearman.rho);
      } else {
        spearmanReason = spearman.reason ?? "Spearman correlation is unavailable.";
      }
    }

    evaluated.push({
      meta: comp,
      oatAvailable,
      ...(oatDelta !== undefined ? { oatDelta } : {}),
      ...(oatNormalized !== undefined ? { oatNormalized } : {}),
      ...(oatDirection !== undefined ? { oatDirection } : {}),
      ...(oatReason !== undefined ? { oatReason } : {}),
      spearmanAvailable,
      ...(spearmanRho !== undefined ? { spearmanRho } : {}),
      ...(spearmanDirection !== undefined ? { spearmanDirection } : {}),
      ...(spearmanReason !== undefined ? { spearmanReason } : {}),
    });
  }

  // Step 2: Normalize OAT magnitudes onto [0, 1] and compute method-specific rankings.
  let maxOatNormalized = 0;
  for (const item of evaluated) {
    if (item.oatAvailable && item.oatNormalized !== undefined && item.oatNormalized > maxOatNormalized) {
      maxOatNormalized = item.oatNormalized;
    }
  }

  const oatShareByRef = new Map<string, number>();
  const oatItemsAll: Array<{ readonly ref: string; readonly score: number }> = [];
  const spearmanItemsAll: Array<{ readonly ref: string; readonly score: number }> = [];
  const bothOatItems: Array<{ readonly ref: string; readonly score: number }> = [];
  const bothSpearmanItems: Array<{ readonly ref: string; readonly score: number }> = [];

  for (const item of evaluated) {
    if (item.oatAvailable && item.oatNormalized !== undefined) {
      const share = maxOatNormalized > 0 ? item.oatNormalized / maxOatNormalized : 0;
      oatShareByRef.set(item.meta.ref, share);
      oatItemsAll.push({ ref: item.meta.ref, score: share });
    }
    if (item.spearmanAvailable && item.spearmanRho !== undefined) {
      spearmanItemsAll.push({ ref: item.meta.ref, score: Math.abs(item.spearmanRho) });
    }
    if (
      item.oatAvailable &&
      item.spearmanAvailable &&
      item.spearmanRho !== undefined
    ) {
      const share = oatShareByRef.get(item.meta.ref) ?? 0;
      bothOatItems.push({ ref: item.meta.ref, score: share });
      bothSpearmanItems.push({ ref: item.meta.ref, score: Math.abs(item.spearmanRho) });
    }
  }

  const oatRanksAll = assignCompetitionRanks(oatItemsAll, tieTolerance);
  const spearmanRanksAll = assignCompetitionRanks(spearmanItemsAll, tieTolerance);
  const bothOatRanks =
    bothOatItems.length >= 2 ? assignCompetitionRanks(bothOatItems, tieTolerance) : undefined;
  const bothSpearmanRanks =
    bothSpearmanItems.length >= 2
      ? assignCompetitionRanks(bothSpearmanItems, tieTolerance)
      : undefined;

  // Step 3: Compute combined score and combined ranks ONLY for computable components.
  const combinedScoreByRef = new Map<string, number>();
  const combinedItems: Array<{ readonly ref: string; readonly score: number }> = [];

  for (const item of evaluated) {
    if (!item.oatAvailable && !item.spearmanAvailable) {
      continue;
    }
    let score: number;
    if (item.oatAvailable && item.spearmanAvailable && item.spearmanRho !== undefined) {
      const oatShare = oatShareByRef.get(item.meta.ref) ?? 0;
      score = 0.5 * (oatShare + Math.abs(item.spearmanRho));
    } else if (item.oatAvailable) {
      score = oatShareByRef.get(item.meta.ref) ?? 0;
    } else {
      score = Math.abs(item.spearmanRho ?? 0);
    }
    const clampedScore = Math.max(0, score);
    combinedScoreByRef.set(item.meta.ref, clampedScore);
    combinedItems.push({ ref: item.meta.ref, score: clampedScore });
  }

  const combinedRanks = assignCompetitionRanks(combinedItems, tieTolerance);

  // Step 4: Detect rank conflicts and assemble final SensitivityEntry list.
  let hasRankConflict = false;
  const entries: SensitivityEntry[] = [];

  for (const item of evaluated) {
    const ref = item.meta.ref;
    const combinedRankInfo = combinedRanks.get(ref);
    const combinedScore = combinedScoreByRef.get(ref);

    let rankConflict: boolean | undefined;
    if (item.oatAvailable && item.spearmanAvailable) {
      if (bothOatRanks !== undefined && bothSpearmanRanks !== undefined) {
        const oatRank = bothOatRanks.get(ref)?.rank;
        const spearmanRank = bothSpearmanRanks.get(ref)?.rank;
        rankConflict = oatRank !== undefined && spearmanRank !== undefined && oatRank !== spearmanRank;
        if (rankConflict) {
          hasRankConflict = true;
        }
      } else {
        rankConflict = false;
      }
    }

    const tiedWith =
      combinedRankInfo !== undefined && combinedRankInfo.tiedWith.length > 0
        ? combinedRankInfo.tiedWith
        : undefined;

    entries.push({
      ref,
      ...(item.meta.uniqueId !== undefined ? { uniqueId: item.meta.uniqueId } : {}),
      nets: [...item.meta.nets],
      ...(combinedRankInfo !== undefined ? { rank: combinedRankInfo.rank } : {}),
      oatAvailable: item.oatAvailable,
      ...(item.oatDelta !== undefined ? { oatDelta: item.oatDelta } : {}),
      ...(item.oatNormalized !== undefined ? { oatNormalized: item.oatNormalized } : {}),
      ...(item.oatDirection !== undefined ? { oatDirection: item.oatDirection } : {}),
      ...(item.oatReason !== undefined ? { oatReason: item.oatReason } : {}),
      spearmanAvailable: item.spearmanAvailable,
      ...(item.spearmanRho !== undefined ? { spearmanRho: item.spearmanRho } : {}),
      ...(item.spearmanDirection !== undefined ? { spearmanDirection: item.spearmanDirection } : {}),
      ...(item.spearmanReason !== undefined ? { spearmanReason: item.spearmanReason } : {}),
      ...(combinedScore !== undefined ? { combinedScore } : {}),
      ...(tiedWith !== undefined ? { tiedWith } : {}),
      ...(rankConflict !== undefined ? { rankConflict } : {}),
    });
  }

  // Deterministic ordering: ranked entries by rank asc, combinedScore desc, ref asc;
  // unranked (constant/uncomputable) entries after ranked entries by ref asc.
  entries.sort((a, b) => {
    const aRanked = a.rank !== undefined;
    const bRanked = b.rank !== undefined;
    if (aRanked && bRanked) {
      if (a.rank !== b.rank) {
        return a.rank - b.rank;
      }
      const scoreA = a.combinedScore ?? 0;
      const scoreB = b.combinedScore ?? 0;
      if (Math.abs(scoreA - scoreB) > tieTolerance) {
        return scoreB - scoreA;
      }
      return compareRefs(a.ref, b.ref);
    }
    if (aRanked !== bRanked) {
      return aRanked ? -1 : 1;
    }
    return compareRefs(a.ref, b.ref);
  });

  // Step 5: Build deterministic, deduplicated topCandidates list.
  const topCandidates: string[] = [];
  const topCandidateSet = new Set<string>();
  const addCandidate = (ref: string): void => {
    if (!topCandidateSet.has(ref)) {
      topCandidateSet.add(ref);
      topCandidates.push(ref);
    }
  };

  for (const entry of entries) {
    if (entry.rank === 1) {
      addCandidate(entry.ref);
      if (entry.tiedWith !== undefined) {
        for (const tiedRef of entry.tiedWith) {
          addCandidate(tiedRef);
        }
      }
    }
  }

  // Also include OAT #1 and Spearman #1 candidates so any method conflict surfaces both candidates.
  const oatTopRefs: string[] = [];
  for (const [ref, assignment] of oatRanksAll.entries()) {
    if (assignment.rank === 1) {
      oatTopRefs.push(ref);
    }
  }
  oatTopRefs.sort(compareRefs);

  const spearmanTopRefs: string[] = [];
  for (const [ref, assignment] of spearmanRanksAll.entries()) {
    if (assignment.rank === 1) {
      spearmanTopRefs.push(ref);
    }
  }
  spearmanTopRefs.sort(compareRefs);

  // Flag conflict if OAT #1 set and Spearman #1 set disagree even across partially overlapping sets.
  if (oatTopRefs.length > 0 && spearmanTopRefs.length > 0) {
    const setsMatch =
      oatTopRefs.length === spearmanTopRefs.length &&
      oatTopRefs.every((ref, idx) => ref === spearmanTopRefs[idx]);
    if (!setsMatch) {
      hasRankConflict = true;
    }
  }

  for (const ref of oatTopRefs) {
    addCandidate(ref);
  }
  for (const ref of spearmanTopRefs) {
    addCandidate(ref);
  }

  return {
    limitId: input.limitId.trim(),
    probe: input.probe.trim(),
    metric: input.metric,
    sampleCount: validMcSampleCount,
    ...(effectiveOatRatio !== undefined ? { oatPerturbationRatio: effectiveOatRatio } : {}),
    entries,
    topCandidates,
    hasRankConflict,
  };
}

/**
 * Performs an independent single-component replay confirmation on the #1 ranked
 * sensitivity component by comparing nominal baseline `y0` against a `+perturbationRatio`
 * perturbed evaluation `y1` and checking whether the observed direction matches the
 * expected sensitivity direction.
 *
 * Returns `undefined` if there is no ranked #1 component, its expected direction is
 * `"zero"`, or its component metadata cannot be found.
 */
export async function confirmTopSensitivityReplay(
  ranking: SensitivityRanking,
  components: readonly SensitivityComponentMeta[],
  evaluator: OatEvaluator,
  options?: SensitivityReplayOptions
): Promise<SensitivityReplayConfirmation | undefined> {
  const ratio = options?.perturbationRatio ?? DEFAULT_OAT_PERTURBATION_RATIO;
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new RangeError(
      `SensitivityReplayOptions.perturbationRatio must be a finite number > 0 (got ${ratio}).`
    );
  }

  const topEntry = ranking.entries.find((entry) => entry.rank === 1);
  if (topEntry === undefined) {
    return undefined;
  }

  const expectedDirection = topEntry.oatDirection ?? topEntry.spearmanDirection;
  if (expectedDirection === undefined || expectedDirection === "zero") {
    return undefined;
  }

  const component = components.find((comp) => comp.ref === topEntry.ref);
  if (component === undefined || !Number.isFinite(component.nominalValue)) {
    return undefined;
  }

  const baselineValue = component.nominalValue;
  if (baselineValue === 0) {
    return {
      ref: topEntry.ref,
      perturbationRatio: ratio,
      baselineValue: 0,
      perturbedValue: 0,
      expectedDirection,
      observedDirection: "unknown",
      confirmed: false,
      reason: `Nominal value of "${topEntry.ref}" is zero; relative replay perturbation cannot vary the parameter.`,
    };
  }

  const perturbedValue = baselineValue * (1 + ratio);
  const signal = options?.signal;

  if (signal?.aborted) {
    return {
      ref: topEntry.ref,
      perturbationRatio: ratio,
      baselineValue,
      perturbedValue,
      expectedDirection,
      observedDirection: "unknown",
      confirmed: false,
      reason: "Top-1 sensitivity replay confirmation was cancelled.",
    };
  }

  let y0: number | undefined;
  if (
    options?.baselineMetricValue !== undefined &&
    Number.isFinite(options.baselineMetricValue)
  ) {
    y0 = options.baselineMetricValue;
  } else {
    let baseOutcome: OatEvalOutcome | undefined;
    let baseError: string | undefined;
    try {
      baseOutcome = await evaluator(topEntry.ref, baselineValue, signal);
    } catch (error: unknown) {
      if (signal?.aborted || isAbortLikeError(error)) {
        return {
          ref: topEntry.ref,
          perturbationRatio: ratio,
          baselineValue,
          perturbedValue,
          expectedDirection,
          observedDirection: "unknown",
          confirmed: false,
          reason: "Top-1 sensitivity replay confirmation was cancelled during baseline evaluation.",
        };
      }
      baseError = error instanceof Error ? error.message : String(error);
    }
    if (signal?.aborted) {
      return {
        ref: topEntry.ref,
        perturbationRatio: ratio,
        baselineValue,
        perturbedValue,
        expectedDirection,
        observedDirection: "unknown",
        confirmed: false,
        reason: "Top-1 sensitivity replay confirmation was cancelled during baseline evaluation.",
      };
    }
    if (baseOutcome?.value !== undefined && Number.isFinite(baseOutcome.value)) {
      y0 = baseOutcome.value;
    } else {
      return {
        ref: topEntry.ref,
        perturbationRatio: ratio,
        baselineValue,
        perturbedValue,
        expectedDirection,
        observedDirection: "unknown",
        confirmed: false,
        ...(baseOutcome?.caseId !== undefined ? { caseId: baseOutcome.caseId } : {}),
        reason:
          baseError ??
          baseOutcome?.reason ??
          "Baseline replay evaluation failed to produce a finite metric value.",
      };
    }
  }

  if (signal?.aborted) {
    return {
      ref: topEntry.ref,
      perturbationRatio: ratio,
      baselineValue,
      perturbedValue,
      expectedDirection,
      observedDirection: "unknown",
      confirmed: false,
      reason: "Top-1 sensitivity replay confirmation was cancelled before perturbed evaluation.",
    };
  }

  let pertOutcome: OatEvalOutcome | undefined;
  let pertError: string | undefined;
  try {
    pertOutcome = await evaluator(topEntry.ref, perturbedValue, signal);
  } catch (error: unknown) {
    if (signal?.aborted || isAbortLikeError(error)) {
      return {
        ref: topEntry.ref,
        perturbationRatio: ratio,
        baselineValue,
        perturbedValue,
        expectedDirection,
        observedDirection: "unknown",
        confirmed: false,
        reason: "Top-1 sensitivity replay confirmation was cancelled during perturbed evaluation.",
      };
    }
    pertError = error instanceof Error ? error.message : String(error);
  }

  if (signal?.aborted) {
    return {
      ref: topEntry.ref,
      perturbationRatio: ratio,
      baselineValue,
      perturbedValue,
      expectedDirection,
      observedDirection: "unknown",
      confirmed: false,
      reason: "Top-1 sensitivity replay confirmation was cancelled during perturbed evaluation.",
    };
  }

  if (pertOutcome?.value === undefined || !Number.isFinite(pertOutcome.value)) {
    return {
      ref: topEntry.ref,
      perturbationRatio: ratio,
      baselineValue,
      perturbedValue,
      expectedDirection,
      observedDirection: "unknown",
      confirmed: false,
      ...(pertOutcome?.caseId !== undefined ? { caseId: pertOutcome.caseId } : {}),
      reason:
        pertError ??
        pertOutcome?.reason ??
        "Perturbed replay evaluation failed to produce a finite metric value.",
    };
  }

  const y1 = pertOutcome.value;
  const metricDelta = normalizeZero(y1 - y0);
  const paramDelta = perturbedValue - baselineValue;
  const directionalDelta = paramDelta >= 0 ? metricDelta : -metricDelta;
  const observedDirection = classifyDeltaDirection(y1, y0, directionalDelta);
  const confirmed = observedDirection === expectedDirection;

  return {
    ref: topEntry.ref,
    perturbationRatio: ratio,
    baselineValue,
    perturbedValue,
    expectedDirection,
    observedDirection,
    confirmed,
    metricDelta,
    ...(pertOutcome.caseId !== undefined ? { caseId: pertOutcome.caseId } : {}),
    ...(!confirmed
      ? {
          reason: `Replay observed "${observedDirection}" direction (delta=${metricDelta}), contradicting expected "${expectedDirection}" sensitivity.`,
        }
      : {}),
  };
}
