import type {
  BoundarySearchParameterKind,
  BoundarySearchParameterSpec,
  BoundaryTransitionDirection,
  ConditionalBoundaryResult,
  ConditionalBoundarySlice,
  JointBackgroundMode,
  JointFixedConditionsSpec,
  JointHeatmapAxisResult,
  LimitSpec,
} from "../core/index.js";
import { searchParameterBoundary } from "./boundary.js";
import type { ResolvedJointHeatmapAxis } from "./joint-heatmap.js";
import {
  applyParameterValueToCondition,
  canonicalJointPointKey,
  evaluateJointOutcomeMetrics,
  isAbortLikeError,
  normalizeZero,
  setComponentValueCaseInsensitive,
  type JointEvaluationOutcome,
  type JointEvaluationRequest,
  type JointNominalCondition,
  type JointSingleEvaluator,
} from "./joint-space.js";

export interface JointConditionalSearchAxis {
  readonly id: string;
  readonly kind: BoundarySearchParameterKind;
  readonly ref?: string;
  readonly label: string;
  readonly unit?: string;
  readonly min: number;
  readonly max: number;
}

export interface JointConditionalBoundaryOptions {
  readonly id: string;
  readonly title?: string;
  readonly conditionAxis: ResolvedJointHeatmapAxis;
  readonly searchAxis: JointConditionalSearchAxis;
  readonly limits: readonly LimitSpec[];
  readonly nominalCondition: JointNominalCondition;
  readonly coarseSteps?: number;
  readonly relativeTolerance?: number;
  readonly maxEvaluations?: number;
  readonly maxEvaluationsPerSlice?: number;
  readonly limitId?: string;
  readonly backgroundMode?: JointBackgroundMode;
  readonly worstCaseComponentValues?: Readonly<Record<string, number>>;
  readonly worstCaseTemperatureC?: number;
  readonly worstCaseSupplyScale?: number;
  readonly fixed?: JointFixedConditionsSpec;
  readonly caseIdPrefix?: string;
  readonly seedCache?: ReadonlyMap<string, JointEvaluationOutcome>;
  readonly evaluateSingle: JointSingleEvaluator;
  readonly signal?: AbortSignal;
}

function toParameterSpec(axis: {
  readonly id: string;
  readonly kind: BoundarySearchParameterKind;
  readonly ref?: string;
}): BoundarySearchParameterSpec {
  if (axis.kind === "component") {
    return { kind: "component", ref: axis.ref ?? axis.id };
  }
  return { kind: axis.kind };
}

function sweepsComponent(
  axis: { readonly id: string; readonly kind: BoundarySearchParameterKind; readonly ref?: string },
  ref: string,
): boolean {
  if (axis.kind !== "component") return false;
  return (axis.ref ?? axis.id).trim().toLowerCase() === ref.trim().toLowerCase();
}

function formatNumberCompact(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(normalizeZero(value).toPrecision(6)));
}

function formatConditionLabel(value: number, unit?: string): string {
  const numStr = formatNumberCompact(value);
  return unit ? `${numStr} ${unit}` : numStr;
}

function buildBaseCondition(
  options: JointConditionalBoundaryOptions,
): JointNominalCondition {
  const backgroundMode: JointBackgroundMode = options.backgroundMode ?? "nominal";
  let temperatureC = options.nominalCondition.temperatureC;
  let supplyScale = options.nominalCondition.supplyScale;
  const componentValues: Record<string, number> = {
    ...options.nominalCondition.componentValues,
  };

  if (backgroundMode === "worst-tolerance") {
    if (options.worstCaseComponentValues !== undefined) {
      for (const [ref, val] of Object.entries(options.worstCaseComponentValues)) {
        setComponentValueCaseInsensitive(componentValues, ref, val);
      }
    }
    if (
      options.worstCaseTemperatureC !== undefined &&
      Number.isFinite(options.worstCaseTemperatureC)
    ) {
      temperatureC = normalizeZero(options.worstCaseTemperatureC);
    }
    if (
      options.worstCaseSupplyScale !== undefined &&
      Number.isFinite(options.worstCaseSupplyScale)
    ) {
      supplyScale = normalizeZero(options.worstCaseSupplyScale);
    }
  }

  if (options.fixed !== undefined) {
    if (
      options.fixed.temperatureC !== undefined &&
      Number.isFinite(options.fixed.temperatureC)
    ) {
      temperatureC = normalizeZero(options.fixed.temperatureC);
    }
    if (
      options.fixed.supplyScale !== undefined &&
      Number.isFinite(options.fixed.supplyScale)
    ) {
      supplyScale = normalizeZero(options.fixed.supplyScale);
    }
    if (options.fixed.componentValues !== undefined) {
      for (const [ref, val] of Object.entries(options.fixed.componentValues)) {
        setComponentValueCaseInsensitive(componentValues, ref, val);
      }
    }
  }

  return { temperatureC, supplyScale, componentValues };
}

function buildFixedConditionsSummary(
  options: JointConditionalBoundaryOptions,
  baseCondition: JointNominalCondition,
  backgroundMode: JointBackgroundMode,
): Readonly<Record<string, number | string>> {
  const summary: Record<string, number | string> = {};
  const sweepsTemp =
    options.conditionAxis.kind === "temperature" ||
    options.searchAxis.kind === "temperature";
  const sweepsSupply =
    options.conditionAxis.kind === "supplyScale" ||
    options.searchAxis.kind === "supplyScale";

  if (!sweepsTemp) {
    summary.temperatureC = normalizeZero(baseCondition.temperatureC);
  }
  if (!sweepsSupply) {
    summary.supplyScale = normalizeZero(baseCondition.supplyScale);
  }
  if (options.fixed?.componentValues !== undefined) {
    for (const [ref, val] of Object.entries(options.fixed.componentValues)) {
      if (
        Number.isFinite(val) &&
        !sweepsComponent(options.conditionAxis, ref) &&
        !sweepsComponent(options.searchAxis, ref)
      ) {
        summary[ref] = normalizeZero(val);
      }
    }
  }
  if (backgroundMode === "worst-tolerance") {
    summary.tolerances = "worst-case";
  }
  return summary;
}

function summarizeConditionalEnvelope(
  slices: readonly ConditionalBoundarySlice[],
  searchAxis: JointConditionalSearchAxis,
): {
  readonly mostRestrictiveSliceIndex?: number;
  readonly safeEnvelope?: ConditionalBoundaryResult["safeEnvelope"];
} {
  if (slices.length === 0) {
    return {};
  }

  const searchMin = normalizeZero(searchAxis.min);
  const searchMax = normalizeZero(searchAxis.max);
  const unitSuffix = searchAxis.unit ? ` ${searchAxis.unit}` : "";

  const alwaysFailSlice = slices.find((s) => s.status === "always-fail");
  if (alwaysFailSlice !== undefined) {
    return {
      mostRestrictiveSliceIndex: alwaysFailSlice.index,
      safeEnvelope: {
        summary: `No guaranteed safe ${searchAxis.label} range: condition ${alwaysFailSlice.conditionLabel} fails across the entire [${formatNumberCompact(searchMin)}, ${formatNumberCompact(searchMax)}]${unitSuffix} range.`,
      },
    };
  }

  const transitionSlices = slices.filter(
    (s) =>
      s.direction !== undefined &&
      s.lowerBound !== undefined &&
      s.upperBound !== undefined,
  );

  const failToPass = transitionSlices.filter((s) => s.direction === "fail-to-pass");
  const passToFail = transitionSlices.filter((s) => s.direction === "pass-to-fail");

  const hasIncompleteSlice = slices.some(
    (s) =>
      !s.converged ||
      s.status === "budget-exhausted" ||
      s.status === "solver-failed" ||
      s.status === "cancelled",
  );

  if (hasIncompleteSlice) {
    let restrictiveIdx: number | undefined;
    if (failToPass.length > 0 && passToFail.length === 0) {
      let best = failToPass[0]!;
      for (let i = 1; i < failToPass.length; i += 1) {
        if (failToPass[i]!.upperBound! > best.upperBound!) {
          best = failToPass[i]!;
        }
      }
      restrictiveIdx = best.index;
    } else if (passToFail.length > 0 && failToPass.length === 0) {
      let best = passToFail[0]!;
      for (let i = 1; i < passToFail.length; i += 1) {
        if (passToFail[i]!.lowerBound! < best.lowerBound!) {
          best = passToFail[i]!;
        }
      }
      restrictiveIdx = best.index;
    }
    return {
      ...(restrictiveIdx !== undefined ? { mostRestrictiveSliceIndex: restrictiveIdx } : {}),
      safeEnvelope: {
        summary: `Incomplete conditional boundary sweep: one or more condition slices did not converge or complete, so no guaranteed safe ${searchAxis.label} envelope can be established.`,
      },
    };
  }

  if (transitionSlices.length === 0) {
    // Every slice completed and none failed -> all always-pass
    return {
      safeEnvelope: {
        guaranteedSafeMin: searchMin,
        guaranteedSafeMax: searchMax,
        summary: `All ${slices.length} condition slices passed across the full ${searchAxis.label} range [${formatNumberCompact(searchMin)}, ${formatNumberCompact(searchMax)}]${unitSuffix}.`,
      },
    };
  }

  if (failToPass.length > 0 && passToFail.length === 0) {
    let mostRestrictive = failToPass[0]!;
    for (let i = 1; i < failToPass.length; i += 1) {
      const candidate = failToPass[i]!;
      if (candidate.upperBound! > mostRestrictive.upperBound!) {
        mostRestrictive = candidate;
      }
    }
    const guaranteedSafeMin = normalizeZero(mostRestrictive.upperBound!);
    return {
      mostRestrictiveSliceIndex: mostRestrictive.index,
      safeEnvelope: {
        guaranteedSafeMin,
        guaranteedSafeMax: searchMax,
        direction: "fail-to-pass",
        summary: `Guaranteed safe across all conditions for ${searchAxis.label} >= ${formatNumberCompact(guaranteedSafeMin)}${unitSuffix} (up to ${formatNumberCompact(searchMax)}${unitSuffix}); most restrictive at ${mostRestrictive.conditionLabel}.`,
      },
    };
  }

  if (passToFail.length > 0 && failToPass.length === 0) {
    let mostRestrictive = passToFail[0]!;
    for (let i = 1; i < passToFail.length; i += 1) {
      const candidate = passToFail[i]!;
      if (candidate.lowerBound! < mostRestrictive.lowerBound!) {
        mostRestrictive = candidate;
      }
    }
    const guaranteedSafeMax = normalizeZero(mostRestrictive.lowerBound!);
    return {
      mostRestrictiveSliceIndex: mostRestrictive.index,
      safeEnvelope: {
        guaranteedSafeMin: searchMin,
        guaranteedSafeMax,
        direction: "pass-to-fail",
        summary: `Guaranteed safe across all conditions for ${searchAxis.label} <= ${formatNumberCompact(guaranteedSafeMax)}${unitSuffix} (down to ${formatNumberCompact(searchMin)}${unitSuffix}); most restrictive at ${mostRestrictive.conditionLabel}.`,
      },
    };
  }

  // Mixed directions across slices: intersect guaranteed safe intervals
  let safeMin = searchMin;
  let safeMax = searchMax;
  for (const s of failToPass) {
    if (s.upperBound! > safeMin) safeMin = normalizeZero(s.upperBound!);
  }
  for (const s of passToFail) {
    if (s.lowerBound! < safeMax) safeMax = normalizeZero(s.lowerBound!);
  }

  const totalSpan = Math.max(1e-12, searchMax - searchMin);
  let mostRestrictive = transitionSlices[0]!;
  let minSafeFraction = Infinity;
  for (const s of transitionSlices) {
    const safeWidth =
      s.direction === "fail-to-pass"
        ? Math.max(0, searchMax - s.upperBound!)
        : Math.max(0, s.lowerBound! - searchMin);
    const frac = safeWidth / totalSpan;
    if (frac < minSafeFraction) {
      minSafeFraction = frac;
      mostRestrictive = s;
    }
  }

  if (safeMin <= safeMax) {
    return {
      mostRestrictiveSliceIndex: mostRestrictive.index,
      safeEnvelope: {
        guaranteedSafeMin: safeMin,
        guaranteedSafeMax: safeMax,
        summary: `Guaranteed safe across all conditions for ${searchAxis.label} in [${formatNumberCompact(safeMin)}, ${formatNumberCompact(safeMax)}]${unitSuffix}; most restrictive at ${mostRestrictive.conditionLabel}.`,
      },
    };
  }

  return {
    mostRestrictiveSliceIndex: mostRestrictive.index,
    safeEnvelope: {
      summary: `No overlapping guaranteed safe ${searchAxis.label} interval across all conditions (fail-to-pass min ${formatNumberCompact(safeMin)} > pass-to-fail max ${formatNumberCompact(safeMax)}).`,
    },
  };
}

/**
 * Evaluates a conditional critical boundary curve by sweeping ordered values of `conditionAxis`
 * and delegating each slice to `searchParameterBoundary(...)` from `src/analysis/boundary.ts`.
 */
export async function runConditionalBoundary(
  options: JointConditionalBoundaryOptions,
): Promise<ConditionalBoundaryResult> {
  if (typeof options.id !== "string" || options.id.trim().length === 0) {
    throw new RangeError("JointConditionalBoundaryOptions.id must be a non-empty string.");
  }

  const id = options.id.trim();
  const title = options.title?.trim() || undefined;
  const focusLimitId = options.limitId?.trim() || undefined;
  const backgroundMode: JointBackgroundMode = options.backgroundMode ?? "nominal";
  const caseIdPrefix = options.caseIdPrefix?.trim() || `cb-${id}`;
  const maxEvalPerSlice = options.maxEvaluationsPerSlice ?? options.maxEvaluations;
  const { conditionAxis, searchAxis, limits, evaluateSingle, signal } = options;

  const conditionValues = conditionAxis.values.map((v) => normalizeZero(v));
  const condParam = toParameterSpec(conditionAxis);
  const searchParam = toParameterSpec(searchAxis);

  const baseCondition = buildBaseCondition(options);
  const fixedConditions = buildFixedConditionsSummary(
    options,
    baseCondition,
    backgroundMode,
  );

  const cache = new Map<string, JointEvaluationOutcome>();
  if (options.seedCache !== undefined) {
    for (const [k, v] of options.seedCache) {
      cache.set(k, v);
    }
  }

  const slices: ConditionalBoundarySlice[] = [];
  let totalEvaluationsUsed = 0;

  for (let index = 0; index < conditionValues.length; index += 1) {
    const conditionValue = conditionValues[index]!;
    const conditionLabel = formatConditionLabel(conditionValue, conditionAxis.unit);
    const sliceBaseCondition = applyParameterValueToCondition(
      baseCondition,
      condParam,
      conditionValue,
    );

    let sliceNewEvals = 0;
    let sliceCallSeq = 0;

    const bsResult = await searchParameterBoundary(
      {
        id: `${id}-slice-${index}`,
        parameterLabel: searchAxis.label,
        parameterKind: searchAxis.kind,
        ...(searchAxis.ref !== undefined ? { ref: searchAxis.ref } : {}),
        ...(searchAxis.unit !== undefined ? { unit: searchAxis.unit } : {}),
        ...(focusLimitId !== undefined ? { limitId: focusLimitId } : {}),
        min: searchAxis.min,
        max: searchAxis.max,
        ...(options.coarseSteps !== undefined ? { coarseSteps: options.coarseSteps } : {}),
        ...(options.relativeTolerance !== undefined
          ? { relativeTolerance: options.relativeTolerance }
          : {}),
        ...(maxEvalPerSlice !== undefined ? { maxEvaluations: maxEvalPerSlice } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
      async (searchValue, evalSignal) => {
        // Condition and search axis values ALWAYS take highest precedence over background/fixed.
        const pointCond = applyParameterValueToCondition(
          sliceBaseCondition,
          searchParam,
          searchValue,
        );
        const key = canonicalJointPointKey(
          pointCond.temperatureC,
          pointCond.supplyScale,
          pointCond.componentValues,
        );

        let outcome = cache.get(key);
        if (outcome === undefined) {
          sliceCallSeq += 1;
          sliceNewEvals += 1;
          const req: JointEvaluationRequest = {
            caseId: `${caseIdPrefix}-s${index}-e${String(sliceCallSeq).padStart(3, "0")}`,
            temperatureC: pointCond.temperatureC,
            supplyScale: pointCond.supplyScale,
            componentValues: pointCond.componentValues,
            axisValues: {
              [conditionAxis.id]: conditionValue,
              [searchAxis.id]: normalizeZero(searchValue),
            },
          };
          try {
            outcome = await evaluateSingle(req, evalSignal);
          } catch (error: unknown) {
            if (evalSignal?.aborted || isAbortLikeError(error)) {
              throw error;
            }
            const msg = error instanceof Error ? error.message : String(error);
            outcome = {
              caseId: req.caseId,
              status: "unknown",
              limitEvaluations: [],
              errorMessage: msg,
            };
          }
          if (!evalSignal?.aborted) {
            cache.set(key, outcome);
          }
        }

        const metrics = evaluateJointOutcomeMetrics(outcome, limits, focusLimitId);
        return {
          status: metrics.status,
          caseId: outcome.caseId,
          ...(metrics.worstMargin !== undefined ? { margin: metrics.worstMargin } : {}),
          ...(outcome.errorMessage !== undefined
            ? { errorMessage: outcome.errorMessage }
            : {}),
        };
      },
    );

    totalEvaluationsUsed += sliceNewEvals;

    const primary = bsResult.intervals[0];
    const converged =
      bsResult.status === "found" ||
      bsResult.status === "multiple-transitions" ||
      bsResult.status === "always-pass" ||
      bsResult.status === "always-fail";

    let sliceExtra: {
      lowerBound?: number;
      upperBound?: number;
      midpoint?: number;
      width?: number;
      relativeWidth?: number;
      direction?: BoundaryTransitionDirection;
      lastPassValue?: number;
      firstFailValue?: number;
      lastPassCaseId?: string;
      firstFailCaseId?: string;
    } = {};

    if (primary !== undefined) {
      const lowerBound = normalizeZero(primary.lowerBound);
      const upperBound = normalizeZero(primary.upperBound);
      const midpoint = normalizeZero((lowerBound + upperBound) / 2);
      const direction = primary.direction;
      const lastPassValue =
        direction === "fail-to-pass" ? upperBound : lowerBound;
      const firstFailValue =
        direction === "fail-to-pass" ? lowerBound : upperBound;

      sliceExtra = {
        lowerBound,
        upperBound,
        midpoint,
        width: normalizeZero(primary.width),
        relativeWidth: normalizeZero(primary.relativeWidth),
        direction,
        lastPassValue,
        firstFailValue,
        ...(primary.lastPassCaseId !== undefined
          ? { lastPassCaseId: primary.lastPassCaseId }
          : {}),
        ...(primary.firstFailCaseId !== undefined
          ? { firstFailCaseId: primary.firstFailCaseId }
          : {}),
      };
    }

    slices.push({
      index,
      conditionValue,
      conditionLabel,
      status: bsResult.status,
      converged,
      ...sliceExtra,
      evaluationsUsed: sliceNewEvals,
      ...(bsResult.message !== undefined ? { message: bsResult.message } : {}),
    });
  }

  const envelopeSummary = summarizeConditionalEnvelope(slices, searchAxis);

  const conditionAxisResult: JointHeatmapAxisResult = {
    id: conditionAxis.id,
    kind: conditionAxis.kind,
    ...(conditionAxis.ref !== undefined ? { ref: conditionAxis.ref } : {}),
    label: conditionAxis.label,
    ...(conditionAxis.unit !== undefined ? { unit: conditionAxis.unit } : {}),
    values: conditionValues,
  };

  return {
    id,
    ...(title !== undefined ? { title } : {}),
    ...(focusLimitId !== undefined ? { limitId: focusLimitId } : {}),
    backgroundMode,
    fixedConditions,
    conditionAxis: conditionAxisResult,
    searchAxis: {
      id: searchAxis.id,
      kind: searchAxis.kind,
      ...(searchAxis.ref !== undefined ? { ref: searchAxis.ref } : {}),
      label: searchAxis.label,
      ...(searchAxis.unit !== undefined ? { unit: searchAxis.unit } : {}),
      min: normalizeZero(searchAxis.min),
      max: normalizeZero(searchAxis.max),
    },
    slices,
    ...(envelopeSummary.mostRestrictiveSliceIndex !== undefined
      ? { mostRestrictiveSliceIndex: envelopeSummary.mostRestrictiveSliceIndex }
      : {}),
    ...(envelopeSummary.safeEnvelope !== undefined
      ? { safeEnvelope: envelopeSummary.safeEnvelope }
      : {}),
    evaluationsUsed: totalEvaluationsUsed,
  };
}
