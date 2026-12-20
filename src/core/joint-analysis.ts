import {
  createDiagnostic,
  type Diagnostic,
  type DiagnosticCode,
} from "./diagnostic.js";
import type {
  BoundarySearchStatus,
  BoundaryTransitionDirection,
  CaseStatus,
} from "./result.js";
import type {
  BoundarySearchParameterKind,
  BoundarySearchParameterSpec,
} from "./sim-spec.js";

export const JOINT_BACKGROUND_MODES = ["nominal", "worst-tolerance"] as const;
export type JointBackgroundMode = (typeof JOINT_BACKGROUND_MODES)[number];

export const JOINT_SEARCH_STATUSES = [
  "converged",
  "budget-exhausted",
  "solver-failed",
  "cancelled",
] as const;
export type JointSearchStatus = (typeof JOINT_SEARCH_STATUSES)[number];

export const JOINT_SAFETY_RADIUS_STATUSES = [
  "found",
  "safe-in-box",
  "nominal-failed",
  "budget-exhausted",
  "solver-failed",
  "cancelled",
  "skipped",
] as const;
export type JointSafetyRadiusStatus = (typeof JOINT_SAFETY_RADIUS_STATUSES)[number];

export interface JointWorstCaseAxisSpec {
  readonly id?: string;
  readonly parameter: BoundarySearchParameterSpec;
  readonly min?: number;
  readonly max?: number;
  readonly values?: readonly number[];
  readonly relativeTolerance?: number;
}

export interface JointWorstCaseSearchSpec {
  readonly enabled?: boolean;
  readonly includeEnvironment?: boolean;
  readonly includeTemperature?: boolean;
  readonly includeSupply?: boolean;
  readonly includeLoad?: boolean;
  readonly includeTolerances?: boolean;
  readonly refs?: readonly string[];
  readonly axes?: readonly JointWorstCaseAxisSpec[];
  readonly topK?: number;
  readonly maxEvaluations?: number;
  readonly findNearestFailure?: boolean;
  readonly radiusRelativeTolerance?: number;
  readonly radiusMaxEvaluations?: number;
  readonly limitId?: string;
}

export interface JointFixedConditionsSpec {
  readonly temperatureC?: number;
  readonly supplyScale?: number;
  readonly componentValues?: Readonly<Record<string, number>>;
}

export interface JointHeatmapAxisSpec {
  readonly parameter: BoundarySearchParameterSpec;
  readonly min?: number;
  readonly max?: number;
  readonly steps?: number;
  readonly values?: readonly number[];
  readonly label?: string;
}

export interface JointHeatmapSpec {
  readonly id?: string;
  readonly title?: string;
  readonly xAxis: JointHeatmapAxisSpec;
  readonly yAxis: JointHeatmapAxisSpec;
  readonly limitId?: string;
  readonly backgroundMode?: JointBackgroundMode;
  readonly fixed?: JointFixedConditionsSpec;
}

export interface JointConditionAxisSpec {
  readonly parameter: BoundarySearchParameterSpec;
  readonly values: readonly number[];
  readonly label?: string;
}

export interface JointConditionalBoundarySpec {
  readonly id?: string;
  readonly title?: string;
  readonly conditionAxis: JointConditionAxisSpec;
  readonly searchParameter: BoundarySearchParameterSpec;
  readonly min: number;
  readonly max: number;
  readonly coarseSteps?: number;
  readonly relativeTolerance?: number;
  readonly maxEvaluations?: number;
  readonly limitId?: string;
  readonly backgroundMode?: JointBackgroundMode;
  readonly fixed?: JointFixedConditionsSpec;
}

export interface JointAnalysisSpec {
  readonly worstCaseSearch?: JointWorstCaseSearchSpec;
  readonly heatmaps?: readonly JointHeatmapSpec[];
  readonly conditionalBoundaries?: readonly JointConditionalBoundarySpec[];
}

export interface JointAxisMetadata {
  readonly id: string;
  readonly kind: BoundarySearchParameterKind;
  readonly ref?: string;
  readonly label: string;
  readonly unit?: string;
  readonly nominal: number;
  readonly min: number;
  readonly max: number;
  readonly levels: readonly number[];
  readonly source: "environment" | "tolerance" | "explicit";
}

export interface JointAxisSensitivity {
  readonly axisId: string;
  readonly label: string;
  readonly kind: BoundarySearchParameterKind;
  readonly ref?: string;
  readonly unit?: string;
  readonly sensitivityScore: number;
  readonly worstDirection: "min" | "max" | "nominal";
  readonly worstValue: number;
  readonly deltaMarginAtMin?: number;
  readonly deltaMarginAtMax?: number;
  readonly selectedInTopK: boolean;
}

export interface JointEvaluatedPoint {
  readonly caseId: string;
  readonly status: CaseStatus;
  readonly worstMargin?: number;
  readonly worstLimitId?: string;
  readonly measuredValue?: number;
  readonly unit?: string;
  readonly normalizedMargin?: number;
  readonly temperatureC: number;
  readonly supplyScale: number;
  readonly componentValues: Readonly<Record<string, number>>;
  readonly axisValues: Readonly<Record<string, number>>;
  readonly normalizedOffsets: Readonly<Record<string, number>>;
}

export interface JointSafetyRadiusResult {
  readonly status: JointSafetyRadiusStatus;
  readonly converged: boolean;
  readonly nominalStatus: CaseStatus;
  readonly alpha?: number;
  readonly alphaLower?: number;
  readonly alphaUpper?: number;
  readonly intervalWidth?: number;
  readonly evaluationsUsed: number;
  readonly nearestFailure?: JointEvaluatedPoint;
  readonly reason?: string;
}

export interface JointWorstCaseSearchResult {
  readonly status: JointSearchStatus;
  readonly converged: boolean;
  readonly algorithm: "adaptive-sensitivity-joint-v1";
  readonly limitId?: string;
  readonly fullCombinatorialSpace: number;
  readonly evaluationsUsed: number;
  readonly budget: number;
  readonly cacheHits: number;
  readonly speedupRatio: number;
  readonly topK: number;
  readonly stageBreakdown: {
    readonly screening: number;
    readonly predictedCorner: number;
    readonly interactionRefinement: number;
    readonly localSearch: number;
    readonly safetyRadius: number;
  };
  readonly axes: readonly JointAxisMetadata[];
  readonly axisSensitivities: readonly JointAxisSensitivity[];
  readonly topKAxisIds: readonly string[];
  readonly nominalPoint: JointEvaluatedPoint;
  readonly worstCase: JointEvaluatedPoint;
  readonly safetyRadius: JointSafetyRadiusResult;
  readonly message?: string;
}

export interface JointHeatmapAxisResult {
  readonly id: string;
  readonly kind: BoundarySearchParameterKind;
  readonly ref?: string;
  readonly label: string;
  readonly unit?: string;
  readonly values: readonly number[];
}

export interface JointHeatmapCell {
  readonly xi: number;
  readonly yi: number;
  readonly x: number;
  readonly y: number;
  readonly status: CaseStatus;
  readonly worstMargin?: number;
  readonly normalizedMargin?: number;
  readonly worstLimitId?: string;
  readonly measuredValue?: number;
  readonly unit?: string;
  readonly caseId?: string;
}

export interface JointHeatmapResult {
  readonly id: string;
  readonly title?: string;
  readonly limitId?: string;
  readonly unit?: string;
  readonly backgroundMode: JointBackgroundMode;
  readonly fixedConditions: Readonly<Record<string, number | string>>;
  readonly xAxis: JointHeatmapAxisResult;
  readonly yAxis: JointHeatmapAxisResult;
  readonly cells: readonly JointHeatmapCell[];
  readonly totalCells: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly unknownCount: number;
  readonly safeRatio: number;
  readonly failRatio: number;
  readonly minMargin?: number;
  readonly maxMargin?: number;
  readonly nominalMarker?: { readonly x: number; readonly y: number };
  readonly worstCell?: JointHeatmapCell;
  readonly evaluationsUsed: number;
  readonly cacheHits: number;
}

export interface ConditionalBoundarySlice {
  readonly index: number;
  readonly conditionValue: number;
  readonly conditionLabel: string;
  readonly status: BoundarySearchStatus;
  readonly converged: boolean;
  readonly lowerBound?: number;
  readonly upperBound?: number;
  readonly midpoint?: number;
  readonly width?: number;
  readonly relativeWidth?: number;
  readonly direction?: BoundaryTransitionDirection;
  readonly lastPassValue?: number;
  readonly firstFailValue?: number;
  readonly lastPassCaseId?: string;
  readonly firstFailCaseId?: string;
  readonly evaluationsUsed: number;
  readonly message?: string;
}

export interface ConditionalBoundaryResult {
  readonly id: string;
  readonly title?: string;
  readonly limitId?: string;
  readonly backgroundMode: JointBackgroundMode;
  readonly fixedConditions: Readonly<Record<string, number | string>>;
  readonly conditionAxis: JointHeatmapAxisResult;
  readonly searchAxis: {
    readonly id: string;
    readonly kind: BoundarySearchParameterKind;
    readonly ref?: string;
    readonly label: string;
    readonly unit?: string;
    readonly min: number;
    readonly max: number;
  };
  readonly slices: readonly ConditionalBoundarySlice[];
  readonly mostRestrictiveSliceIndex?: number;
  readonly safeEnvelope?: {
    readonly guaranteedSafeMin?: number;
    readonly guaranteedSafeMax?: number;
    readonly direction?: BoundaryTransitionDirection;
    readonly summary: string;
  };
  readonly evaluationsUsed: number;
}

export interface JointAnalysisResult {
  readonly worstCaseSearch?: JointWorstCaseSearchResult;
  readonly heatmaps?: readonly JointHeatmapResult[];
  readonly conditionalBoundaries?: readonly ConditionalBoundaryResult[];
}

const ABSOLUTE_ZERO_C = -273.15;
const JOINT_BACKGROUND_MODE_SET: ReadonlySet<string> = new Set(JOINT_BACKGROUND_MODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

function pushDiag(
  diagnostics: Diagnostic[],
  code: DiagnosticCode,
  message: string,
  extra?: {
    readonly ref?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  }
): void {
  diagnostics.push(
    createDiagnostic({
      code,
      severity: "error",
      stage: "spec",
      message,
      ...(extra ?? {}),
    })
  );
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  diagnostics: Diagnostic[]
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `Unknown property "${key}" at ${path}.`, {
        details: { path, property: key },
      });
    }
  }
}

function parameterKey(param: BoundarySearchParameterSpec): string {
  return param.kind === "component" ? `component:${param.ref.toLowerCase()}` : param.kind;
}

function parameterRefExtra(
  param: BoundarySearchParameterSpec | undefined
): { readonly ref: string } | undefined {
  return param?.kind === "component" ? { ref: param.ref } : undefined;
}

function validateParameterSpec(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): BoundarySearchParameterSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
    return undefined;
  }
  if (raw.kind === "component") {
    checkAllowedKeys(raw, new Set(["kind", "ref"]), path, diagnostics);
    if (!isNonEmptyString(raw.ref) || hasLineBreak(raw.ref)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.ref must be a non-empty component designator.`);
      return undefined;
    }
    return { kind: "component", ref: raw.ref.trim() };
  }
  if (raw.kind === "temperature") {
    checkAllowedKeys(raw, new Set(["kind"]), path, diagnostics);
    return { kind: "temperature" };
  }
  if (raw.kind === "supplyScale") {
    checkAllowedKeys(raw, new Set(["kind"]), path, diagnostics);
    return { kind: "supplyScale" };
  }
  pushDiag(
    diagnostics,
    "INVALID_SPEC_SCHEMA",
    `${path}.kind must be "component", "temperature", or "supplyScale".`
  );
  return undefined;
}

function validateParameterValueDomain(
  param: BoundarySearchParameterSpec,
  value: number,
  valuePath: string,
  diagnostics: Diagnostic[]
): boolean {
  const refExtra = parameterRefExtra(param);
  if ((param.kind === "component" || param.kind === "supplyScale") && value <= 0) {
    pushDiag(
      diagnostics,
      "INVALID_SPEC_SEMANTICS",
      `${valuePath} (${value}) must be > 0 for ${param.kind} parameter.`,
      refExtra
    );
    return false;
  }
  if (param.kind === "temperature" && value <= ABSOLUTE_ZERO_C) {
    pushDiag(
      diagnostics,
      "INVALID_SPEC_SEMANTICS",
      `${valuePath} (${value}) must be > -273.15°C for temperature parameter.`
    );
    return false;
  }
  return true;
}

function validateBackgroundMode(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): JointBackgroundMode | undefined {
  if (typeof raw !== "string" || !JOINT_BACKGROUND_MODE_SET.has(raw)) {
    pushDiag(
      diagnostics,
      "INVALID_SPEC_SCHEMA",
      `${path} must be one of ${JOINT_BACKGROUND_MODES.join(", ")}.`
    );
    return undefined;
  }
  return raw as JointBackgroundMode;
}

function validateFixedConditions(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): JointFixedConditionsSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
    return undefined;
  }
  checkAllowedKeys(raw, new Set(["temperatureC", "supplyScale", "componentValues"]), path, diagnostics);
  const result: {
    temperatureC?: number;
    supplyScale?: number;
    componentValues?: Record<string, number>;
  } = {};

  if (raw.temperatureC !== undefined) {
    if (!isFiniteNumber(raw.temperatureC)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.temperatureC must be a finite number.`);
    } else if (raw.temperatureC <= ABSOLUTE_ZERO_C) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.temperatureC (${raw.temperatureC}) must be > -273.15°C.`
      );
    } else {
      result.temperatureC = raw.temperatureC;
    }
  }

  if (raw.supplyScale !== undefined) {
    if (!isFiniteNumber(raw.supplyScale)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.supplyScale must be a finite number.`);
    } else if (raw.supplyScale <= 0) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.supplyScale (${raw.supplyScale}) must be > 0.`
      );
    } else {
      result.supplyScale = raw.supplyScale;
    }
  }

  if (raw.componentValues !== undefined) {
    if (!isRecord(raw.componentValues)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${path}.componentValues must be an object mapping component refs to positive numbers.`
      );
    } else {
      const parsed = Object.create(null) as Record<string, number>;
      const seenRefs = new Set<string>();
      for (const [refKey, val] of Object.entries(raw.componentValues)) {
        const entryPath = `${path}.componentValues["${refKey}"]`;
        if (!isNonEmptyString(refKey) || hasLineBreak(refKey)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SCHEMA",
            `${entryPath} key must be a non-empty component designator.`
          );
          continue;
        }
        const cleanRef = refKey.trim();
        const lower = cleanRef.toLowerCase();
        if (seenRefs.has(lower)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `Duplicate componentValues entry for "${cleanRef}" at ${path}.componentValues.`,
            { ref: cleanRef }
          );
        }
        seenRefs.add(lower);
        if (!isFiniteNumber(val)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} must be a finite number.`, {
            ref: cleanRef,
          });
        } else if (val <= 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${entryPath} (${val}) must be > 0.`, {
            ref: cleanRef,
          });
        } else {
          parsed[cleanRef] = val;
        }
      }
      result.componentValues = parsed;
    }
  }

  return result;
}

function countDistinctFiniteNumbers(values: readonly number[]): number {
  const sorted = values
    .filter((v) => Number.isFinite(v))
    .map((v) => (v === 0 ? 0 : v))
    .sort((a, b) => a - b);
  let count = 0;
  let prev: number | undefined;
  for (const v of sorted) {
    if (prev === undefined || Math.abs(v - prev) > 1e-12 * Math.max(1, Math.abs(v), Math.abs(prev))) {
      count += 1;
      prev = v;
    }
  }
  return count;
}

function validateWorstCaseAxes(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): readonly JointWorstCaseAxisSpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an array.`);
    return undefined;
  }
  const axes: JointWorstCaseAxisSpec[] = [];
  const seenIds = new Set<string>();
  const seenParams = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const itemPath = `${path}[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set(["id", "parameter", "min", "max", "values", "relativeTolerance"]),
      itemPath,
      diagnostics
    );

    const { id, parameter, min, max, values, relativeTolerance } = item;

    let cleanId: string | undefined;
    if (id !== undefined) {
      if (!isNonEmptyString(id) || hasLineBreak(id)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.id must be a non-empty single-line string.`);
      } else {
        cleanId = id.trim();
        if (seenIds.has(cleanId)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate axis id "${cleanId}" at ${path}.`);
        }
        seenIds.add(cleanId);
      }
    }

    const parsedParam = validateParameterSpec(parameter, `${itemPath}.parameter`, diagnostics);
    const refExtra = parameterRefExtra(parsedParam);
    if (parsedParam) {
      const pKey = parameterKey(parsedParam);
      if (seenParams.has(pKey)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `Duplicate axis parameter "${pKey}" at ${itemPath}.`,
          refExtra
        );
      }
      seenParams.add(pKey);
    }

    const hasMin = min !== undefined;
    const hasMax = max !== undefined;
    const hasValues = values !== undefined;
    const hasRelTol = relativeTolerance !== undefined;

    if (hasValues && (hasMin || hasMax || hasRelTol)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${itemPath} cannot combine "values" with "min", "max", or "relativeTolerance".`,
        refExtra
      );
    }
    if (hasRelTol && (hasMin || hasMax)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${itemPath} cannot combine "relativeTolerance" with "min" or "max".`,
        refExtra
      );
    }
    if (hasMin !== hasMax) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${itemPath} must provide both "min" and "max" together.`,
        refExtra
      );
    }
    if (hasRelTol && parsedParam?.kind === "temperature") {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${itemPath}.relativeTolerance is not supported for temperature axes (use explicit "min"/"max" or "values").`
      );
    }
    if (
      parsedParam &&
      (parsedParam.kind === "temperature" || parsedParam.kind === "supplyScale") &&
      !hasValues &&
      !hasMin &&
      !hasMax &&
      !hasRelTol
    ) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${itemPath} (${parsedParam.kind}) must specify "values", "min"/"max"${
          parsedParam.kind === "supplyScale" ? ', or "relativeTolerance"' : ""
        }.`
      );
    }

    let cleanMin: number | undefined;
    let cleanMax: number | undefined;
    if (hasMin) {
      if (!isFiniteNumber(min)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.min must be a finite number.`, refExtra);
      } else {
        cleanMin = min;
      }
    }
    if (hasMax) {
      if (!isFiniteNumber(max)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.max must be a finite number.`, refExtra);
      } else {
        cleanMax = max;
      }
    }
    if (cleanMin !== undefined && cleanMax !== undefined) {
      if (cleanMin >= cleanMax) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${itemPath} requires min < max (got min=${cleanMin}, max=${cleanMax}).`,
          refExtra
        );
      }
      if (parsedParam) {
        validateParameterValueDomain(parsedParam, cleanMin, `${itemPath}.min`, diagnostics);
        validateParameterValueDomain(parsedParam, cleanMax, `${itemPath}.max`, diagnostics);
      }
    }

    let cleanValues: number[] | undefined;
    if (hasValues) {
      if (!Array.isArray(values)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.values must be an array of finite numbers.`, refExtra);
      } else if (values.length < 2 || values.length > 25) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${itemPath}.values must contain between 2 and 25 finite numbers (got ${values.length}).`,
          refExtra
        );
      } else {
        cleanValues = [];
        for (let j = 0; j < values.length; j++) {
          const val = values[j];
          if (!isFiniteNumber(val)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.values[${j}] must be a finite number.`, refExtra);
          } else if (!parsedParam || validateParameterValueDomain(parsedParam, val, `${itemPath}.values[${j}]`, diagnostics)) {
            cleanValues.push(val);
          }
        }
        if (cleanValues.length >= 2 && countDistinctFiniteNumbers(cleanValues) < 2) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `${itemPath}.values must contain at least 2 distinct finite numbers.`,
            refExtra
          );
        }
      }
    }

    let cleanRelTol: number | undefined;
    if (hasRelTol) {
      if (!isFiniteNumber(relativeTolerance)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SCHEMA",
          `${itemPath}.relativeTolerance must be a finite number.`,
          refExtra
        );
      } else if (relativeTolerance <= 0 || relativeTolerance >= 1) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${itemPath}.relativeTolerance must be in (0, 1) (got ${relativeTolerance}).`,
          refExtra
        );
      } else {
        cleanRelTol = relativeTolerance;
      }
    }

    if (!parsedParam) continue;
    const axis: {
      id?: string;
      parameter: BoundarySearchParameterSpec;
      min?: number;
      max?: number;
      values?: readonly number[];
      relativeTolerance?: number;
    } = { parameter: parsedParam };
    if (cleanId !== undefined) axis.id = cleanId;
    if (cleanMin !== undefined) axis.min = cleanMin;
    if (cleanMax !== undefined) axis.max = cleanMax;
    if (cleanValues !== undefined) axis.values = cleanValues;
    if (cleanRelTol !== undefined) axis.relativeTolerance = cleanRelTol;
    axes.push(axis);
  }

  return axes;
}

function validateWorstCaseSearch(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): JointWorstCaseSearchSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
    return undefined;
  }
  checkAllowedKeys(
    raw,
    new Set([
      "enabled",
      "includeEnvironment",
      "includeTemperature",
      "includeSupply",
      "includeLoad",
      "includeTolerances",
      "refs",
      "axes",
      "topK",
      "maxEvaluations",
      "findNearestFailure",
      "radiusRelativeTolerance",
      "radiusMaxEvaluations",
      "limitId",
    ]),
    path,
    diagnostics
  );

  const result: {
    enabled?: boolean;
    includeEnvironment?: boolean;
    includeTemperature?: boolean;
    includeSupply?: boolean;
    includeLoad?: boolean;
    includeTolerances?: boolean;
    refs?: readonly string[];
    axes?: readonly JointWorstCaseAxisSpec[];
    topK?: number;
    maxEvaluations?: number;
    findNearestFailure?: boolean;
    radiusRelativeTolerance?: number;
    radiusMaxEvaluations?: number;
    limitId?: string;
  } = {};

  const boolKeys = [
    "enabled",
    "includeEnvironment",
    "includeTemperature",
    "includeSupply",
    "includeLoad",
    "includeTolerances",
    "findNearestFailure",
  ] as const;

  for (const key of boolKeys) {
    const val = raw[key];
    if (val !== undefined) {
      if (typeof val !== "boolean") {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.${key} must be a boolean.`);
      } else {
        result[key] = val;
      }
    }
  }

  if (raw.refs !== undefined) {
    if (!Array.isArray(raw.refs)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.refs must be an array of component designators.`);
    } else {
      const refs: string[] = [];
      for (let i = 0; i < raw.refs.length; i++) {
        const entry = raw.refs[i];
        if (!isNonEmptyString(entry) || hasLineBreak(entry)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.refs[${i}] must be a non-empty component designator.`);
        } else {
          refs.push(entry.trim());
        }
      }
      result.refs = refs;
    }
  }

  if (raw.axes !== undefined) {
    const axes = validateWorstCaseAxes(raw.axes, `${path}.axes`, diagnostics);
    if (axes !== undefined) result.axes = axes;
  }

  if (raw.topK !== undefined) {
    if (!isFiniteNumber(raw.topK) || !Number.isInteger(raw.topK)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.topK must be an integer.`);
    } else if (raw.topK < 1 || raw.topK > 8) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.topK must be an integer in [1, 8] (got ${raw.topK}).`);
    } else {
      result.topK = raw.topK;
    }
  }

  if (raw.maxEvaluations !== undefined) {
    if (!isFiniteNumber(raw.maxEvaluations) || !Number.isInteger(raw.maxEvaluations)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.maxEvaluations must be an integer.`);
    } else if (raw.maxEvaluations < 1) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.maxEvaluations must be >= 1 (got ${raw.maxEvaluations}).`
      );
    } else {
      result.maxEvaluations = raw.maxEvaluations;
    }
  }

  if (raw.radiusRelativeTolerance !== undefined) {
    if (!isFiniteNumber(raw.radiusRelativeTolerance)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.radiusRelativeTolerance must be a finite number.`);
    } else if (raw.radiusRelativeTolerance <= 0 || raw.radiusRelativeTolerance > 0.5) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.radiusRelativeTolerance must be in (0, 0.5] (got ${raw.radiusRelativeTolerance}).`
      );
    } else {
      result.radiusRelativeTolerance = raw.radiusRelativeTolerance;
    }
  }

  if (raw.radiusMaxEvaluations !== undefined) {
    if (!isFiniteNumber(raw.radiusMaxEvaluations) || !Number.isInteger(raw.radiusMaxEvaluations)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.radiusMaxEvaluations must be an integer.`);
    } else if (raw.radiusMaxEvaluations < 1) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.radiusMaxEvaluations must be >= 1 (got ${raw.radiusMaxEvaluations}).`
      );
    } else {
      result.radiusMaxEvaluations = raw.radiusMaxEvaluations;
    }
  }

  if (raw.limitId !== undefined) {
    if (!isNonEmptyString(raw.limitId) || hasLineBreak(raw.limitId)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.limitId must be a non-empty single-line string.`);
    } else {
      result.limitId = raw.limitId.trim();
    }
  }

  return result;
}

function validateHeatmapAxis(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): JointHeatmapAxisSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
    return undefined;
  }
  checkAllowedKeys(raw, new Set(["parameter", "min", "max", "steps", "values", "label"]), path, diagnostics);
  const { parameter, min, max, steps, values, label } = raw;

  const parsedParam = validateParameterSpec(parameter, `${path}.parameter`, diagnostics);
  const refExtra = parameterRefExtra(parsedParam);

  let cleanLabel: string | undefined;
  if (label !== undefined) {
    if (!isNonEmptyString(label) || hasLineBreak(label)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.label must be a non-empty single-line string.`, refExtra);
    } else {
      cleanLabel = label.trim();
    }
  }

  let cleanValues: number[] | undefined;
  let cleanMin: number | undefined;
  let cleanMax: number | undefined;
  let cleanSteps: number | undefined;

  if (values !== undefined) {
    if (min !== undefined || max !== undefined || steps !== undefined) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path} cannot combine "values" with "min", "max", or "steps".`,
        refExtra
      );
    }
    if (!Array.isArray(values)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.values must be an array of finite numbers.`, refExtra);
    } else if (values.length < 2 || values.length > 25) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.values must contain between 2 and 25 finite numbers (got ${values.length}).`,
        refExtra
      );
    } else {
      cleanValues = [];
      for (let i = 0; i < values.length; i++) {
        const val = values[i];
        if (!isFiniteNumber(val)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.values[${i}] must be a finite number.`, refExtra);
        } else if (!parsedParam || validateParameterValueDomain(parsedParam, val, `${path}.values[${i}]`, diagnostics)) {
          cleanValues.push(val);
        }
      }
      if (cleanValues.length >= 2 && countDistinctFiniteNumbers(cleanValues) < 2) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path}.values must contain at least 2 distinct finite numbers.`,
          refExtra
        );
      }
    }
  } else {
    if (min === undefined && max === undefined) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${path} must specify either "values" or both "min" and "max".`,
        refExtra
      );
    } else {
      if (!isFiniteNumber(min)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.min must be a finite number.`, refExtra);
      } else {
        cleanMin = min;
      }
      if (!isFiniteNumber(max)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.max must be a finite number.`, refExtra);
      } else {
        cleanMax = max;
      }
      if (cleanMin !== undefined && cleanMax !== undefined) {
        if (cleanMin >= cleanMax) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `${path} requires min < max (got min=${cleanMin}, max=${cleanMax}).`,
            refExtra
          );
        }
        if (parsedParam) {
          validateParameterValueDomain(parsedParam, cleanMin, `${path}.min`, diagnostics);
          validateParameterValueDomain(parsedParam, cleanMax, `${path}.max`, diagnostics);
        }
      }
    }
    if (steps !== undefined) {
      if (!isFiniteNumber(steps) || !Number.isInteger(steps)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.steps must be an integer.`, refExtra);
      } else if (steps < 2 || steps > 25) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path}.steps must be an integer in [2, 25] (got ${steps}).`,
          refExtra
        );
      } else {
        cleanSteps = steps;
      }
    }
  }

  if (!parsedParam) return undefined;
  const axis: {
    parameter: BoundarySearchParameterSpec;
    min?: number;
    max?: number;
    steps?: number;
    values?: readonly number[];
    label?: string;
  } = { parameter: parsedParam };
  if (cleanMin !== undefined) axis.min = cleanMin;
  if (cleanMax !== undefined) axis.max = cleanMax;
  if (cleanSteps !== undefined) axis.steps = cleanSteps;
  if (cleanValues !== undefined) axis.values = cleanValues;
  if (cleanLabel !== undefined) axis.label = cleanLabel;
  return axis;
}

function validateHeatmaps(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): readonly JointHeatmapSpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an array.`);
    return undefined;
  }
  const heatmaps: JointHeatmapSpec[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const itemPath = `${path}[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set(["id", "title", "xAxis", "yAxis", "limitId", "backgroundMode", "fixed"]),
      itemPath,
      diagnostics
    );

    const { id, title, xAxis, yAxis, limitId, backgroundMode, fixed } = item;

    let cleanId: string | undefined;
    if (id !== undefined) {
      if (!isNonEmptyString(id) || hasLineBreak(id)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.id must be a non-empty single-line string.`);
      } else {
        cleanId = id.trim();
        if (seenIds.has(cleanId)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate heatmap id "${cleanId}" at ${path}.`);
        }
        seenIds.add(cleanId);
      }
    }

    let cleanTitle: string | undefined;
    if (title !== undefined) {
      if (!isNonEmptyString(title) || hasLineBreak(title)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.title must be a non-empty single-line string.`);
      } else {
        cleanTitle = title.trim();
      }
    }

    const parsedX = validateHeatmapAxis(xAxis, `${itemPath}.xAxis`, diagnostics);
    const parsedY = validateHeatmapAxis(yAxis, `${itemPath}.yAxis`, diagnostics);
    if (parsedX && parsedY && parameterKey(parsedX.parameter) === parameterKey(parsedY.parameter)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${itemPath} cannot use the same parameter ("${parameterKey(parsedX.parameter)}") for both xAxis and yAxis.`,
        parameterRefExtra(parsedX.parameter)
      );
    }

    let cleanLimitId: string | undefined;
    if (limitId !== undefined) {
      if (!isNonEmptyString(limitId) || hasLineBreak(limitId)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.limitId must be a non-empty single-line string.`);
      } else {
        cleanLimitId = limitId.trim();
      }
    }

    const cleanBg =
      backgroundMode !== undefined
        ? validateBackgroundMode(backgroundMode, `${itemPath}.backgroundMode`, diagnostics)
        : undefined;
    const cleanFixed =
      fixed !== undefined ? validateFixedConditions(fixed, `${itemPath}.fixed`, diagnostics) : undefined;

    if (!parsedX || !parsedY) continue;
    const entry: {
      id?: string;
      title?: string;
      xAxis: JointHeatmapAxisSpec;
      yAxis: JointHeatmapAxisSpec;
      limitId?: string;
      backgroundMode?: JointBackgroundMode;
      fixed?: JointFixedConditionsSpec;
    } = { xAxis: parsedX, yAxis: parsedY };
    if (cleanId !== undefined) entry.id = cleanId;
    if (cleanTitle !== undefined) entry.title = cleanTitle;
    if (cleanLimitId !== undefined) entry.limitId = cleanLimitId;
    if (cleanBg !== undefined) entry.backgroundMode = cleanBg;
    if (cleanFixed !== undefined) entry.fixed = cleanFixed;
    heatmaps.push(entry);
  }

  return heatmaps;
}

function validateConditionAxis(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): JointConditionAxisSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
    return undefined;
  }
  checkAllowedKeys(raw, new Set(["parameter", "values", "label"]), path, diagnostics);
  const { parameter, values, label } = raw;

  const parsedParam = validateParameterSpec(parameter, `${path}.parameter`, diagnostics);
  const refExtra = parameterRefExtra(parsedParam);

  let cleanLabel: string | undefined;
  if (label !== undefined) {
    if (!isNonEmptyString(label) || hasLineBreak(label)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.label must be a non-empty single-line string.`, refExtra);
    } else {
      cleanLabel = label.trim();
    }
  }

  let cleanValues: number[] | undefined;
  if (!Array.isArray(values)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.values must be a non-empty array of finite numbers.`, refExtra);
  } else if (values.length < 1 || values.length > 25) {
    pushDiag(
      diagnostics,
      "INVALID_SPEC_SEMANTICS",
      `${path}.values must contain between 1 and 25 finite numbers (got ${values.length}).`,
      refExtra
    );
  } else {
    cleanValues = [];
    for (let i = 0; i < values.length; i++) {
      const val = values[i];
      if (!isFiniteNumber(val)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.values[${i}] must be a finite number.`, refExtra);
      } else if (!parsedParam || validateParameterValueDomain(parsedParam, val, `${path}.values[${i}]`, diagnostics)) {
        cleanValues.push(val);
      }
    }
  }

  if (!parsedParam || !cleanValues) return undefined;
  const axis: {
    parameter: BoundarySearchParameterSpec;
    values: readonly number[];
    label?: string;
  } = { parameter: parsedParam, values: cleanValues };
  if (cleanLabel !== undefined) axis.label = cleanLabel;
  return axis;
}

function validateConditionalBoundaries(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): readonly JointConditionalBoundarySpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an array.`);
    return undefined;
  }
  const boundaries: JointConditionalBoundarySpec[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const itemPath = `${path}[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set([
        "id",
        "title",
        "conditionAxis",
        "searchParameter",
        "min",
        "max",
        "coarseSteps",
        "relativeTolerance",
        "maxEvaluations",
        "limitId",
        "backgroundMode",
        "fixed",
      ]),
      itemPath,
      diagnostics
    );

    const {
      id,
      title,
      conditionAxis,
      searchParameter,
      min,
      max,
      coarseSteps,
      relativeTolerance,
      maxEvaluations,
      limitId,
      backgroundMode,
      fixed,
    } = item;

    let cleanId: string | undefined;
    if (id !== undefined) {
      if (!isNonEmptyString(id) || hasLineBreak(id)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.id must be a non-empty single-line string.`);
      } else {
        cleanId = id.trim();
        if (seenIds.has(cleanId)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate conditionalBoundary id "${cleanId}" at ${path}.`);
        }
        seenIds.add(cleanId);
      }
    }

    let cleanTitle: string | undefined;
    if (title !== undefined) {
      if (!isNonEmptyString(title) || hasLineBreak(title)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.title must be a non-empty single-line string.`);
      } else {
        cleanTitle = title.trim();
      }
    }

    const parsedCond = validateConditionAxis(conditionAxis, `${itemPath}.conditionAxis`, diagnostics);
    const parsedSearch = validateParameterSpec(searchParameter, `${itemPath}.searchParameter`, diagnostics);
    const searchRefExtra = parameterRefExtra(parsedSearch);

    if (parsedCond && parsedSearch && parameterKey(parsedCond.parameter) === parameterKey(parsedSearch)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${itemPath} cannot use the same parameter ("${parameterKey(parsedSearch)}") for both conditionAxis and searchParameter.`,
        searchRefExtra
      );
    }

    if (!isFiniteNumber(min)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.min must be a finite number.`, searchRefExtra);
    }
    if (!isFiniteNumber(max)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.max must be a finite number.`, searchRefExtra);
    }
    if (isFiniteNumber(min) && isFiniteNumber(max)) {
      if (min >= max) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${itemPath} requires min < max (got min=${min}, max=${max}).`,
          searchRefExtra
        );
      }
      if (parsedSearch) {
        validateParameterValueDomain(parsedSearch, min, `${itemPath}.min`, diagnostics);
        validateParameterValueDomain(parsedSearch, max, `${itemPath}.max`, diagnostics);
      }
    }

    let cleanCoarseSteps: number | undefined;
    if (coarseSteps !== undefined) {
      if (!isFiniteNumber(coarseSteps) || !Number.isInteger(coarseSteps)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.coarseSteps must be an integer.`, searchRefExtra);
      } else if (coarseSteps < 2 || coarseSteps > 64) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${itemPath}.coarseSteps must be an integer in [2, 64] (got ${coarseSteps}).`,
          searchRefExtra
        );
      } else {
        cleanCoarseSteps = coarseSteps;
      }
    }

    let cleanRelTol: number | undefined;
    if (relativeTolerance !== undefined) {
      if (!isFiniteNumber(relativeTolerance)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SCHEMA",
          `${itemPath}.relativeTolerance must be a finite number.`,
          searchRefExtra
        );
      } else if (relativeTolerance <= 0 || relativeTolerance > 0.5) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${itemPath}.relativeTolerance must be in (0, 0.5] (got ${relativeTolerance}).`,
          searchRefExtra
        );
      } else {
        cleanRelTol = relativeTolerance;
      }
    }

    let cleanMaxEval: number | undefined;
    if (maxEvaluations !== undefined) {
      if (!isFiniteNumber(maxEvaluations) || !Number.isInteger(maxEvaluations)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.maxEvaluations must be an integer.`, searchRefExtra);
      } else if (maxEvaluations < 3) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${itemPath}.maxEvaluations must be >= 3 (got ${maxEvaluations}).`,
          searchRefExtra
        );
      } else {
        cleanMaxEval = maxEvaluations;
      }
    }

    let cleanLimitId: string | undefined;
    if (limitId !== undefined) {
      if (!isNonEmptyString(limitId) || hasLineBreak(limitId)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${itemPath}.limitId must be a non-empty single-line string.`, searchRefExtra);
      } else {
        cleanLimitId = limitId.trim();
      }
    }

    const cleanBg =
      backgroundMode !== undefined
        ? validateBackgroundMode(backgroundMode, `${itemPath}.backgroundMode`, diagnostics)
        : undefined;
    const cleanFixed =
      fixed !== undefined ? validateFixedConditions(fixed, `${itemPath}.fixed`, diagnostics) : undefined;

    if (!parsedCond || !parsedSearch || !isFiniteNumber(min) || !isFiniteNumber(max)) {
      continue;
    }

    const entry: {
      id?: string;
      title?: string;
      conditionAxis: JointConditionAxisSpec;
      searchParameter: BoundarySearchParameterSpec;
      min: number;
      max: number;
      coarseSteps?: number;
      relativeTolerance?: number;
      maxEvaluations?: number;
      limitId?: string;
      backgroundMode?: JointBackgroundMode;
      fixed?: JointFixedConditionsSpec;
    } = {
      conditionAxis: parsedCond,
      searchParameter: parsedSearch,
      min,
      max,
    };
    if (cleanId !== undefined) entry.id = cleanId;
    if (cleanTitle !== undefined) entry.title = cleanTitle;
    if (cleanCoarseSteps !== undefined) entry.coarseSteps = cleanCoarseSteps;
    if (cleanRelTol !== undefined) entry.relativeTolerance = cleanRelTol;
    if (cleanMaxEval !== undefined) entry.maxEvaluations = cleanMaxEval;
    if (cleanLimitId !== undefined) entry.limitId = cleanLimitId;
    if (cleanBg !== undefined) entry.backgroundMode = cleanBg;
    if (cleanFixed !== undefined) entry.fixed = cleanFixed;
    boundaries.push(entry);
  }

  return boundaries;
}

/**
 * Validates SimSpec.jointAnalysis structural and semantic constraints.
 */
export function validateJointAnalysisSpec(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): JointAnalysisSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
    return undefined;
  }
  checkAllowedKeys(raw, new Set(["worstCaseSearch", "heatmaps", "conditionalBoundaries"]), path, diagnostics);

  const result: {
    worstCaseSearch?: JointWorstCaseSearchSpec;
    heatmaps?: readonly JointHeatmapSpec[];
    conditionalBoundaries?: readonly JointConditionalBoundarySpec[];
  } = {};

  if (raw.worstCaseSearch !== undefined) {
    const worstCaseSearch = validateWorstCaseSearch(raw.worstCaseSearch, `${path}.worstCaseSearch`, diagnostics);
    if (worstCaseSearch !== undefined) result.worstCaseSearch = worstCaseSearch;
  }
  if (raw.heatmaps !== undefined) {
    const heatmaps = validateHeatmaps(raw.heatmaps, `${path}.heatmaps`, diagnostics);
    if (heatmaps !== undefined) result.heatmaps = heatmaps;
  }
  if (raw.conditionalBoundaries !== undefined) {
    const conditionalBoundaries = validateConditionalBoundaries(
      raw.conditionalBoundaries,
      `${path}.conditionalBoundaries`,
      diagnostics
    );
    if (conditionalBoundaries !== undefined) result.conditionalBoundaries = conditionalBoundaries;
  }

  return result;
}
