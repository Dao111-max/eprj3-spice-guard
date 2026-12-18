import type {
  BoundaryInterval,
  BoundarySearchResult,
  BoundarySearchStatus,
  CaseStatus,
} from "../core/result.js";

export const DEFAULT_BOUNDARY_COARSE_STEPS = 8;
export const DEFAULT_BOUNDARY_RELATIVE_TOLERANCE = 0.01;
export const DEFAULT_BOUNDARY_MAX_EVALUATIONS = 32;

export type BoundaryParameterKind = "component" | "temperature" | "supplyScale" | "custom";

export interface BoundaryEvalOutcome {
  readonly status: CaseStatus;
  readonly caseId?: string;
  readonly margin?: number;
  readonly errorMessage?: string;
}

export type BoundaryEvaluator = (
  value: number,
  signal?: AbortSignal
) => Promise<BoundaryEvalOutcome> | BoundaryEvalOutcome;

export interface BoundarySearchConfig {
  readonly id: string;
  readonly parameterLabel: string;
  readonly parameterKind: BoundaryParameterKind;
  readonly ref?: string;
  readonly unit?: string;
  readonly limitId?: string;
  readonly min: number;
  readonly max: number;
  readonly coarseSteps?: number;
  readonly relativeTolerance?: number;
  readonly maxEvaluations?: number;
  readonly signal?: AbortSignal;
}

interface EvaluatedPoint {
  readonly value: number;
  readonly outcome: BoundaryEvalOutcome;
}

interface TransitionBracket {
  passX: number;
  passCaseId?: string;
  failX: number;
  failCaseId?: string;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === "AbortError";
  }
  return false;
}

function validateConfig(config: BoundarySearchConfig): {
  readonly id: string;
  readonly parameterLabel: string;
  readonly min: number;
  readonly max: number;
  readonly initialSpan: number;
  readonly coarseSteps: number;
  readonly relativeTolerance: number;
  readonly targetWidth: number;
  readonly budget: number;
} {
  if (typeof config.id !== "string" || config.id.trim().length === 0) {
    throw new RangeError("BoundarySearchConfig.id must be a non-empty string.");
  }
  if (typeof config.parameterLabel !== "string" || config.parameterLabel.trim().length === 0) {
    throw new RangeError("BoundarySearchConfig.parameterLabel must be a non-empty string.");
  }
  if (!Number.isFinite(config.min) || !Number.isFinite(config.max)) {
    throw new RangeError(
      `BoundarySearchConfig bounds must be finite numbers (got min=${config.min}, max=${config.max}).`
    );
  }
  if (config.min >= config.max) {
    throw new RangeError(
      `BoundarySearchConfig requires min < max (got min=${config.min}, max=${config.max}).`
    );
  }
  const initialSpan = config.max - config.min;
  if (!Number.isFinite(initialSpan) || initialSpan <= 0) {
    throw new RangeError(
      `BoundarySearchConfig initial span (max - min) must be finite and > 0 (got ${initialSpan}).`
    );
  }

  const relativeTolerance = config.relativeTolerance ?? DEFAULT_BOUNDARY_RELATIVE_TOLERANCE;
  if (!Number.isFinite(relativeTolerance) || relativeTolerance <= 0 || relativeTolerance >= 1) {
    throw new RangeError(
      `BoundarySearchConfig.relativeTolerance must be finite and in (0, 1) (got ${relativeTolerance}).`
    );
  }
  const targetWidth = initialSpan * relativeTolerance;
  if (!Number.isFinite(targetWidth) || targetWidth <= 0) {
    throw new RangeError(
      `BoundarySearchConfig targetWidth must be finite and > 0 (got ${targetWidth}).`
    );
  }

  const coarseSteps = config.coarseSteps ?? DEFAULT_BOUNDARY_COARSE_STEPS;
  if (!Number.isInteger(coarseSteps) || coarseSteps < 1) {
    throw new RangeError(
      `BoundarySearchConfig.coarseSteps must be an integer >= 1 (got ${coarseSteps}).`
    );
  }

  const budget = config.maxEvaluations ?? DEFAULT_BOUNDARY_MAX_EVALUATIONS;
  if (!Number.isInteger(budget) || budget < 2) {
    throw new RangeError(
      `BoundarySearchConfig.maxEvaluations must be an integer >= 2 (got ${budget}).`
    );
  }

  return {
    id: config.id.trim(),
    parameterLabel: config.parameterLabel.trim(),
    min: normalizeZero(config.min),
    max: normalizeZero(config.max),
    initialSpan,
    coarseSteps,
    relativeTolerance,
    targetWidth,
    budget,
  };
}

function buildResult(
  config: BoundarySearchConfig,
  validated: ReturnType<typeof validateConfig>,
  status: BoundarySearchStatus,
  intervals: readonly BoundaryInterval[],
  evaluationsUsed: number,
  message?: string
): BoundarySearchResult {
  return {
    id: validated.id,
    parameterLabel: validated.parameterLabel,
    parameterKind: config.parameterKind,
    ...(config.ref !== undefined ? { ref: config.ref } : {}),
    ...(config.unit !== undefined ? { unit: config.unit } : {}),
    ...(config.limitId !== undefined ? { limitId: config.limitId } : {}),
    searchRange: [validated.min, validated.max] as const,
    initialSpan: validated.initialSpan,
    targetWidth: validated.targetWidth,
    status,
    intervals,
    evaluationsUsed,
    budget: validated.budget,
    ...(message !== undefined ? { message } : {}),
  };
}

function buildInterval(
  bracket: TransitionBracket,
  initialSpan: number,
  targetWidth: number,
  bisectionEvaluations: number
): BoundaryInterval {
  const lowerBound = Math.min(bracket.passX, bracket.failX);
  const upperBound = Math.max(bracket.passX, bracket.failX);
  const width = Math.max(0, upperBound - lowerBound);
  const relativeWidth = width / initialSpan;
  const direction = bracket.passX < bracket.failX ? "pass-to-fail" : "fail-to-pass";
  const converged = width <= targetWidth;

  return {
    lastPassValue: bracket.passX,
    firstFailValue: bracket.failX,
    lowerBound,
    upperBound,
    width,
    relativeWidth,
    direction,
    converged,
    evaluationsUsed: bisectionEvaluations,
    ...(bracket.passCaseId !== undefined ? { lastPassCaseId: bracket.passCaseId } : {}),
    ...(bracket.failCaseId !== undefined ? { firstFailCaseId: bracket.failCaseId } : {}),
  };
}

/**
 * Searches for pass/fail transition boundaries of a single scalar parameter inside
 * the closed interval `[min, max]` using a coarse grid scan followed by bisection
 * on each discovered transition bracket.
 *
 * Guarantees:
 * - Never evaluates or extrapolates outside `[min, max]`.
 * - Caches evaluations by parameter value so identical points are never re-evaluated.
 * - Reports multiple transitions, always-pass, always-fail, solver failures,
 *   budget exhaustion, and `AbortSignal` cancellation explicitly.
 * - Each `BoundaryInterval.evaluationsUsed` records the number of bisection
 *   refinement evaluations performed for that interval, while top-level
 *   `evaluationsUsed` records total unique calls to `evaluator`.
 */
export async function searchParameterBoundary(
  config: BoundarySearchConfig,
  evaluator: BoundaryEvaluator
): Promise<BoundarySearchResult> {
  const validated = validateConfig(config);
  const { min, max, initialSpan, coarseSteps, targetWidth, budget } = validated;
  const signal = config.signal;

  const cache = new Map<number, BoundaryEvalOutcome>();
  let totalEvaluationsUsed = 0;
  let cancelled = false;
  let solverFailed = false;
  let firstErrorMessage: string | undefined;

  async function evaluatePoint(rawValue: number): Promise<BoundaryEvalOutcome | undefined> {
    if (signal?.aborted) {
      cancelled = true;
      return undefined;
    }

    // Hard boundary invariant: never extrapolate outside [min, max].
    const clamped = Math.min(max, Math.max(min, rawValue));
    const value = normalizeZero(clamped);

    const cached = cache.get(value);
    if (cached !== undefined) {
      return cached;
    }

    if (totalEvaluationsUsed >= budget) {
      return undefined;
    }

    totalEvaluationsUsed += 1;
    let outcome: BoundaryEvalOutcome;
    try {
      outcome = await evaluator(value, signal);
    } catch (error: unknown) {
      if (signal?.aborted || isAbortLikeError(error)) {
        cancelled = true;
        return undefined;
      }
      outcome = {
        status: "unknown",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }

    if (signal?.aborted) {
      cancelled = true;
      return undefined;
    }

    cache.set(value, outcome);
    if (outcome.status === "unknown") {
      solverFailed = true;
      if (firstErrorMessage === undefined && outcome.errorMessage) {
        firstErrorMessage = outcome.errorMessage;
      }
    }
    return outcome;
  }

  // Step 1: Coarse scan across [min, max] (inclusive of both endpoints).
  // When budget cannot fit the full requested coarse grid, adapt the grid step
  // count so both endpoints are always covered while recording truncation.
  const effectiveCoarseSteps = Math.min(coarseSteps, budget - 1);
  const coarseScanTruncated = effectiveCoarseSteps < coarseSteps;
  const coarsePoints: EvaluatedPoint[] = [];
  let coarseScanExhaustedBudget = coarseScanTruncated;

  for (let i = 0; i <= effectiveCoarseSteps; i += 1) {
    const pointValue =
      i === 0
        ? min
        : i === effectiveCoarseSteps
          ? max
          : min + (initialSpan * i) / effectiveCoarseSteps;

    const outcome = await evaluatePoint(pointValue);
    if (cancelled) {
      return buildResult(
        config,
        validated,
        "cancelled",
        [],
        totalEvaluationsUsed,
        "Boundary search was cancelled before coarse scan completed."
      );
    }
    if (outcome === undefined) {
      coarseScanExhaustedBudget = true;
      break;
    }
    coarsePoints.push({
      value: normalizeZero(Math.min(max, Math.max(min, pointValue))),
      outcome,
    });
  }

  // Step 2: Bracket discovery across adjacent coarse points.
  const brackets: TransitionBracket[] = [];
  let passCount = 0;
  let failCount = 0;

  for (let i = 0; i < coarsePoints.length; i += 1) {
    const current = coarsePoints[i];
    if (current === undefined) {
      continue;
    }
    if (current.outcome.status === "pass") {
      passCount += 1;
    } else if (current.outcome.status === "fail") {
      failCount += 1;
    }

    if (i + 1 < coarsePoints.length) {
      const next = coarsePoints[i + 1];
      if (next === undefined) {
        continue;
      }
      if (current.outcome.status === "pass" && next.outcome.status === "fail") {
        brackets.push({
          passX: current.value,
          ...(current.outcome.caseId !== undefined ? { passCaseId: current.outcome.caseId } : {}),
          failX: next.value,
          ...(next.outcome.caseId !== undefined ? { failCaseId: next.outcome.caseId } : {}),
        });
      } else if (current.outcome.status === "fail" && next.outcome.status === "pass") {
        brackets.push({
          passX: next.value,
          ...(next.outcome.caseId !== undefined ? { passCaseId: next.outcome.caseId } : {}),
          failX: current.value,
          ...(current.outcome.caseId !== undefined ? { failCaseId: current.outcome.caseId } : {}),
        });
      }
    }
  }

  if (brackets.length === 0) {
    if (cancelled) {
      return buildResult(
        config,
        validated,
        "cancelled",
        [],
        totalEvaluationsUsed,
        "Boundary search was cancelled."
      );
    }
    if (solverFailed) {
      const detail = firstErrorMessage ? `: ${firstErrorMessage}` : "";
      return buildResult(
        config,
        validated,
        "solver-failed",
        [],
        totalEvaluationsUsed,
        `Boundary search encountered an unknown/failed solver evaluation during coarse scan${detail}.`
      );
    }
    if (coarseScanExhaustedBudget) {
      return buildResult(
        config,
        validated,
        "budget-exhausted",
        [],
        totalEvaluationsUsed,
        `Evaluation budget (${budget}) was exhausted before completing the requested ${coarseSteps + 1}-point coarse scan across [${min}, ${max}].`
      );
    }
    if (passCount > 0 && failCount === 0) {
      return buildResult(
        config,
        validated,
        "always-pass",
        [],
        totalEvaluationsUsed,
        `All ${passCount} coarse scan points across [${min}, ${max}] passed; no pass/fail boundary exists within the search range (no extrapolation performed).`
      );
    }
    if (failCount > 0 && passCount === 0) {
      return buildResult(
        config,
        validated,
        "always-fail",
        [],
        totalEvaluationsUsed,
        `All ${failCount} coarse scan points across [${min}, ${max}] failed; no pass/fail boundary exists within the search range (no extrapolation performed).`
      );
    }
    return buildResult(
      config,
      validated,
      "budget-exhausted",
      [],
      totalEvaluationsUsed,
      "Unable to bracket a transition within the evaluation budget."
    );
  }

  // Step 3: Bisection refinement on each discovered bracket.
  const intervals: BoundaryInterval[] = [];

  for (const bracket of brackets) {
    let bracketEvaluations = 0;

    while (Math.abs(bracket.failX - bracket.passX) > targetWidth) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }

      const rawMid = bracket.passX + (bracket.failX - bracket.passX) / 2;
      const mid = normalizeZero(Math.min(max, Math.max(min, rawMid)));

      // Guard against floating-point exhaustion where midpoint collapses onto an endpoint.
      if (mid === bracket.passX || mid === bracket.failX) {
        break;
      }

      const wasCached = cache.has(mid);
      if (!wasCached && totalEvaluationsUsed >= budget) {
        break;
      }

      const outcome = await evaluatePoint(mid);
      if (cancelled) {
        break;
      }
      if (outcome === undefined) {
        break;
      }
      if (!wasCached) {
        bracketEvaluations += 1;
      }

      if (outcome.status === "unknown") {
        solverFailed = true;
        break;
      }
      if (outcome.status === "pass") {
        bracket.passX = mid;
        bracket.passCaseId = outcome.caseId;
      } else {
        bracket.failX = mid;
        bracket.failCaseId = outcome.caseId;
      }
    }

    intervals.push(buildInterval(bracket, initialSpan, targetWidth, bracketEvaluations));

    if (cancelled) {
      break;
    }
  }

  // Step 4: Determine overall status.
  if (cancelled) {
    return buildResult(
      config,
      validated,
      "cancelled",
      intervals,
      totalEvaluationsUsed,
      "Boundary search was cancelled during bisection refinement."
    );
  }

  if (solverFailed) {
    const detail = firstErrorMessage ? `: ${firstErrorMessage}` : "";
    return buildResult(
      config,
      validated,
      "solver-failed",
      intervals,
      totalEvaluationsUsed,
      `Boundary search encountered a solver failure or timeout during evaluation${detail}.`
    );
  }

  const hasUnconverged = intervals.some((interval) => !interval.converged);
  if (hasUnconverged) {
    return buildResult(
      config,
      validated,
      "budget-exhausted",
      intervals,
      totalEvaluationsUsed,
      `Evaluation budget (${budget}) was exhausted before all transition intervals converged to target width <= ${targetWidth}.`
    );
  }

  if (intervals.length > 1) {
    return buildResult(
      config,
      validated,
      "multiple-transitions",
      intervals,
      totalEvaluationsUsed,
      `Found ${intervals.length} pass/fail transition intervals within [${min}, ${max}].`
    );
  }

  return buildResult(
    config,
    validated,
    "found",
    intervals,
    totalEvaluationsUsed,
    `Found converged pass/fail boundary within [${min}, ${max}].`
  );
}
