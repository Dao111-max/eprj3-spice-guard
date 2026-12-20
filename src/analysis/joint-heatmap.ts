import type {
  BoundarySearchParameterKind,
  BoundarySearchParameterSpec,
  JointBackgroundMode,
  JointFixedConditionsSpec,
  JointHeatmapAxisResult,
  JointHeatmapCell,
  JointHeatmapResult,
  LimitSpec,
} from "../core/index.js";
import {
  applyParameterValueToCondition,
  canonicalJointPointKey,
  compareJointMetricsWorse,
  evaluateJointOutcomeMetrics,
  getComponentValueCaseInsensitive,
  isAbortLikeError,
  normalizeZero,
  setComponentValueCaseInsensitive,
  type JointBatchEvaluator,
  type JointEvaluationOutcome,
  type JointEvaluationRequest,
  type JointNominalCondition,
  type JointSingleEvaluator,
} from "./joint-space.js";

export const DEFAULT_JOINT_HEATMAP_STEPS = 7;

export interface ResolvedJointHeatmapAxis {
  readonly id: string;
  readonly kind: BoundarySearchParameterKind;
  readonly ref?: string;
  readonly label: string;
  readonly unit?: string;
  readonly values: readonly number[];
}

export interface JointHeatmapOptions {
  readonly id: string;
  readonly title?: string;
  readonly xAxis: ResolvedJointHeatmapAxis;
  readonly yAxis: ResolvedJointHeatmapAxis;
  readonly limits: readonly LimitSpec[];
  readonly nominalCondition: JointNominalCondition;
  readonly backgroundMode?: JointBackgroundMode;
  readonly worstCaseComponentValues?: Readonly<Record<string, number>>;
  readonly worstCaseTemperatureC?: number;
  readonly worstCaseSupplyScale?: number;
  readonly fixed?: JointFixedConditionsSpec;
  readonly limitId?: string;
  readonly caseIdPrefix?: string;
  readonly seedCache?: ReadonlyMap<string, JointEvaluationOutcome>;
  readonly evaluateSingle?: JointSingleEvaluator;
  readonly evaluateBatch?: JointBatchEvaluator;
  readonly signal?: AbortSignal;
}

function axisToParameterSpec(axis: ResolvedJointHeatmapAxis): BoundarySearchParameterSpec {
  if (axis.kind === "component") {
    return { kind: "component", ref: axis.ref ?? axis.id };
  }
  return { kind: axis.kind };
}

function axisSweepsComponent(axis: ResolvedJointHeatmapAxis, ref: string): boolean {
  if (axis.kind !== "component") return false;
  const axisRef = (axis.ref ?? axis.id).trim().toLowerCase();
  return axisRef === ref.trim().toLowerCase();
}

function getNominalValueForAxis(
  axis: ResolvedJointHeatmapAxis,
  nominalCondition: JointNominalCondition,
): number | undefined {
  if (axis.kind === "temperature") {
    return Number.isFinite(nominalCondition.temperatureC)
      ? nominalCondition.temperatureC
      : undefined;
  }
  if (axis.kind === "supplyScale") {
    return Number.isFinite(nominalCondition.supplyScale)
      ? nominalCondition.supplyScale
      : undefined;
  }
  const ref = axis.ref ?? axis.id;
  return getComponentValueCaseInsensitive(nominalCondition.componentValues, ref);
}

function isWithinAxisSpan(value: number, values: readonly number[]): boolean {
  if (values.length === 0 || !Number.isFinite(value)) return false;
  let minVal = values[0]!;
  let maxVal = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    const v = values[i]!;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const tol = 1e-12 * Math.max(1, Math.abs(minVal), Math.abs(maxVal));
  return value >= minVal - tol && value <= maxVal + tol;
}

function buildBaseCondition(options: JointHeatmapOptions): JointNominalCondition {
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
  options: JointHeatmapOptions,
  baseCondition: JointNominalCondition,
  backgroundMode: JointBackgroundMode,
): Readonly<Record<string, number | string>> {
  const summary: Record<string, number | string> = {};
  const sweepsTemp =
    options.xAxis.kind === "temperature" || options.yAxis.kind === "temperature";
  const sweepsSupply =
    options.xAxis.kind === "supplyScale" || options.yAxis.kind === "supplyScale";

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
        !axisSweepsComponent(options.xAxis, ref) &&
        !axisSweepsComponent(options.yAxis, ref)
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

/**
 * Evaluates a 2D `(xAxis, yAxis)` operating region grid with canonical-key cache deduplication,
 * background mode (`nominal` vs `worst-tolerance`), fixed condition overrides, and axis precedence.
 */
export async function runJointHeatmap(
  options: JointHeatmapOptions,
): Promise<JointHeatmapResult> {
  if (typeof options.id !== "string" || options.id.trim().length === 0) {
    throw new RangeError("JointHeatmapOptions.id must be a non-empty string.");
  }
  if (options.evaluateBatch === undefined && options.evaluateSingle === undefined) {
    throw new RangeError(
      "JointHeatmapOptions requires at least one of evaluateBatch or evaluateSingle.",
    );
  }

  const id = options.id.trim();
  const title = options.title?.trim() || undefined;
  const focusLimitId = options.limitId?.trim() || undefined;
  const backgroundMode: JointBackgroundMode = options.backgroundMode ?? "nominal";
  const caseIdPrefix = options.caseIdPrefix?.trim() || `hm-${id}`;
  const { xAxis, yAxis, limits, nominalCondition, signal } = options;

  const xValues = xAxis.values.map((v) => normalizeZero(v));
  const yValues = yAxis.values.map((v) => normalizeZero(v));
  const xParam = axisToParameterSpec(xAxis);
  const yParam = axisToParameterSpec(yAxis);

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

  interface GridPlanItem {
    readonly xi: number;
    readonly yi: number;
    readonly x: number;
    readonly y: number;
    readonly key: string;
    readonly caseId: string;
  }

  const gridItems: GridPlanItem[] = [];
  const pendingRequests: JointEvaluationRequest[] = [];
  const queuedByKey = new Map<string, string>();
  let cacheHits = 0;

  for (let yi = 0; yi < yValues.length; yi += 1) {
    const y = yValues[yi]!;
    for (let xi = 0; xi < xValues.length; xi += 1) {
      const x = xValues[xi]!;
      // Axis values ALWAYS take highest precedence over background and fixed conditions.
      const withX = applyParameterValueToCondition(baseCondition, xParam, x);
      const cellCond = applyParameterValueToCondition(withX, yParam, y);
      const key = canonicalJointPointKey(
        cellCond.temperatureC,
        cellCond.supplyScale,
        cellCond.componentValues,
      );
      const defaultCaseId = `${caseIdPrefix}-x${xi}-y${yi}`;

      const cached = cache.get(key);
      if (cached !== undefined) {
        cacheHits += 1;
        gridItems.push({ xi, yi, x, y, key, caseId: cached.caseId });
        continue;
      }

      const existingQueuedId = queuedByKey.get(key);
      if (existingQueuedId !== undefined) {
        cacheHits += 1;
        gridItems.push({ xi, yi, x, y, key, caseId: existingQueuedId });
        continue;
      }

      queuedByKey.set(key, defaultCaseId);
      gridItems.push({ xi, yi, x, y, key, caseId: defaultCaseId });
      pendingRequests.push({
        caseId: defaultCaseId,
        temperatureC: cellCond.temperatureC,
        supplyScale: cellCond.supplyScale,
        componentValues: cellCond.componentValues,
        axisValues: {
          [xAxis.id]: x,
          [yAxis.id]: y,
        },
      });
    }
  }

  let evaluationsUsed = 0;
  const keyByCaseId = new Map<string, string>();
  for (const item of gridItems) {
    if (!keyByCaseId.has(item.caseId)) {
      keyByCaseId.set(item.caseId, item.key);
    }
  }

  if (pendingRequests.length > 0 && !signal?.aborted) {
    if (options.evaluateBatch !== undefined) {
      evaluationsUsed = pendingRequests.length;
      try {
        const outcomes = await options.evaluateBatch(pendingRequests, signal);
        if (!signal?.aborted) {
          for (let i = 0; i < pendingRequests.length; i += 1) {
            const req = pendingRequests[i]!;
            const matched =
              outcomes.find((o) => o.caseId === req.caseId) ??
              (outcomes.length === pendingRequests.length ? outcomes[i] : undefined);
            const key = keyByCaseId.get(req.caseId);
            if (key !== undefined) {
              cache.set(
                key,
                matched ?? {
                  caseId: req.caseId,
                  status: "unknown",
                  limitEvaluations: [],
                  errorMessage: `Batch evaluator omitted outcome for "${req.caseId}".`,
                },
              );
            }
          }
        }
      } catch (error: unknown) {
        if (!signal?.aborted && !isAbortLikeError(error)) {
          const msg = error instanceof Error ? error.message : String(error);
          for (const req of pendingRequests) {
            const key = keyByCaseId.get(req.caseId);
            if (key !== undefined && !cache.has(key)) {
              cache.set(key, {
                caseId: req.caseId,
                status: "unknown",
                limitEvaluations: [],
                errorMessage: msg,
              });
            }
          }
        }
      }
    } else if (options.evaluateSingle !== undefined) {
      for (const req of pendingRequests) {
        if (signal?.aborted) {
          break;
        }
        evaluationsUsed += 1;
        const key = keyByCaseId.get(req.caseId);
        try {
          const outcome = await options.evaluateSingle(req, signal);
          if (signal?.aborted) {
            break;
          }
          if (key !== undefined) {
            cache.set(key, outcome);
          }
        } catch (error: unknown) {
          if (signal?.aborted || isAbortLikeError(error)) {
            break;
          }
          const msg = error instanceof Error ? error.message : String(error);
          if (key !== undefined) {
            cache.set(key, {
              caseId: req.caseId,
              status: "unknown",
              limitEvaluations: [],
              errorMessage: msg,
            });
          }
        }
      }
    }
  }

  const cells: JointHeatmapCell[] = [];
  let passCount = 0;
  let failCount = 0;
  let unknownCount = 0;
  let minMargin: number | undefined;
  let maxMargin: number | undefined;
  let worstCell: JointHeatmapCell | undefined;
  let resolvedUnit: string | undefined;

  if (focusLimitId !== undefined) {
    const focusSpec = limits.find((spec) => spec.id?.trim() === focusLimitId);
    if (focusSpec?.unit !== undefined) {
      resolvedUnit = focusSpec.unit;
    }
  }

  for (const item of gridItems) {
    const outcome = cache.get(item.key);
    if (outcome === undefined) {
      unknownCount += 1;
      const cell: JointHeatmapCell = {
        xi: item.xi,
        yi: item.yi,
        x: item.x,
        y: item.y,
        status: "unknown",
        caseId: item.caseId,
      };
      cells.push(cell);
      if (worstCell === undefined) {
        worstCell = cell;
      }
      continue;
    }

    const metrics = evaluateJointOutcomeMetrics(outcome, limits, focusLimitId);
    if (metrics.status === "pass") {
      passCount += 1;
    } else if (metrics.status === "fail") {
      failCount += 1;
    } else {
      unknownCount += 1;
    }

    if (metrics.worstMargin !== undefined && Number.isFinite(metrics.worstMargin)) {
      if (minMargin === undefined || metrics.worstMargin < minMargin) {
        minMargin = metrics.worstMargin;
      }
      if (maxMargin === undefined || metrics.worstMargin > maxMargin) {
        maxMargin = metrics.worstMargin;
      }
    }
    if (resolvedUnit === undefined && metrics.unit !== undefined) {
      resolvedUnit = metrics.unit;
    }

    const cell: JointHeatmapCell = {
      xi: item.xi,
      yi: item.yi,
      x: item.x,
      y: item.y,
      status: metrics.status,
      ...(metrics.worstMargin !== undefined ? { worstMargin: metrics.worstMargin } : {}),
      ...(metrics.normalizedMargin !== undefined
        ? { normalizedMargin: metrics.normalizedMargin }
        : {}),
      ...(metrics.worstLimitId !== undefined ? { worstLimitId: metrics.worstLimitId } : {}),
      ...(metrics.measuredValue !== undefined ? { measuredValue: metrics.measuredValue } : {}),
      ...(metrics.unit !== undefined ? { unit: metrics.unit } : {}),
      caseId: outcome.caseId,
    };
    cells.push(cell);

    if (worstCell === undefined || compareJointMetricsWorse(cell, worstCell)) {
      worstCell = cell;
    }
  }

  const totalCells = cells.length;
  const safeRatio = totalCells > 0 ? passCount / totalCells : 0;
  const failRatio = totalCells > 0 ? failCount / totalCells : 0;

  const nomX = getNominalValueForAxis(xAxis, nominalCondition);
  const nomY = getNominalValueForAxis(yAxis, nominalCondition);
  const nominalMarker =
    nomX !== undefined &&
    nomY !== undefined &&
    isWithinAxisSpan(nomX, xValues) &&
    isWithinAxisSpan(nomY, yValues)
      ? { x: normalizeZero(nomX), y: normalizeZero(nomY) }
      : undefined;

  const xAxisResult: JointHeatmapAxisResult = {
    id: xAxis.id,
    kind: xAxis.kind,
    ...(xAxis.ref !== undefined ? { ref: xAxis.ref } : {}),
    label: xAxis.label,
    ...(xAxis.unit !== undefined ? { unit: xAxis.unit } : {}),
    values: xValues,
  };
  const yAxisResult: JointHeatmapAxisResult = {
    id: yAxis.id,
    kind: yAxis.kind,
    ...(yAxis.ref !== undefined ? { ref: yAxis.ref } : {}),
    label: yAxis.label,
    ...(yAxis.unit !== undefined ? { unit: yAxis.unit } : {}),
    values: yValues,
  };

  return {
    id,
    ...(title !== undefined ? { title } : {}),
    ...(focusLimitId !== undefined ? { limitId: focusLimitId } : {}),
    ...(resolvedUnit !== undefined ? { unit: resolvedUnit } : {}),
    backgroundMode,
    fixedConditions,
    xAxis: xAxisResult,
    yAxis: yAxisResult,
    cells,
    totalCells,
    passCount,
    failCount,
    unknownCount,
    safeRatio,
    failRatio,
    ...(minMargin !== undefined ? { minMargin } : {}),
    ...(maxMargin !== undefined ? { maxMargin } : {}),
    ...(nominalMarker !== undefined ? { nominalMarker } : {}),
    ...(worstCell !== undefined ? { worstCell } : {}),
    evaluationsUsed,
    cacheHits,
  };
}
