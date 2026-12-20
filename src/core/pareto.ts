import { isMlccDielectric, type MlccDielectric } from "./circuit-ir.js";
import {
  createDiagnostic,
  hasErrorDiagnostics,
  type Diagnostic,
  type DiagnosticCode,
} from "./diagnostic.js";
import type { ChangeSet } from "./result.js";

export const PARETO_OBJECTIVES = [
  "balanced",
  "min-cost",
  "max-margin",
  "min-changes",
  "max-yield",
] as const;
export type ParetoObjective = (typeof PARETO_OBJECTIVES)[number];

export const PARETO_EVALUATION_MODES = ["corners", "joint-worst-case"] as const;
export type ParetoEvaluationMode = (typeof PARETO_EVALUATION_MODES)[number];

export const PARETO_CANDIDATE_STATUSES = [
  "frontier",
  "dominated",
  "infeasible",
  "unknown",
] as const;
export type ParetoCandidateStatus = (typeof PARETO_CANDIDATE_STATUSES)[number];

export const PARETO_TC1_UPGRADE_SOURCES = [
  "explicit-tc1",
  "coupled-with-precision",
  "none",
] as const;
export type ParetoTc1UpgradeSource = (typeof PARETO_TC1_UPGRADE_SOURCES)[number];

const PARETO_OBJECTIVE_SET: ReadonlySet<string> = new Set(PARETO_OBJECTIVES);
const PARETO_EVALUATION_MODE_SET: ReadonlySet<string> = new Set(PARETO_EVALUATION_MODES);

export function isParetoObjective(value: unknown): value is ParetoObjective {
  return typeof value === "string" && PARETO_OBJECTIVE_SET.has(value);
}

export function isParetoEvaluationMode(value: unknown): value is ParetoEvaluationMode {
  return typeof value === "string" && PARETO_EVALUATION_MODE_SET.has(value);
}

export interface ParetoOptimizationSpec {
  readonly enabled?: boolean;
  readonly preferredObjective?: ParetoObjective;
  readonly evaluationMode?: ParetoEvaluationMode;
  readonly allowToleranceUpgrade?: boolean;
  readonly allowedTolerancesByRef?: Readonly<Record<string, readonly number[]>>;
  readonly allowDielectricUpgrade?: boolean;
  readonly allowedDielectricsByRef?: Readonly<Record<string, readonly MlccDielectric[]>>;
  readonly allowTc1Upgrade?: boolean;
  readonly allowedTc1ByRef?: Readonly<Record<string, readonly number[]>>;
  readonly lockedRefs?: readonly string[];
  readonly preserveFootprint?: boolean;
  readonly maxChanges?: number;
  readonly maxEvaluations?: number;
  readonly jointMaxEvaluationsPerCandidate?: number;
  readonly costOverrides?: Readonly<Record<string, number>>;
}

export interface ParetoOptimizationSpecValidationResult {
  readonly ok: boolean;
  readonly spec?: ParetoOptimizationSpec;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ParetoCostBasis {
  readonly model: "offline-reference-estimate-v1";
  readonly currency: "USD";
  readonly disclaimer: string;
  readonly customOverridesApplied: boolean;
}

export interface ParetoComponentUpgradeDetail {
  readonly ref: string;
  readonly valueChanged: boolean;
  readonly toleranceUpgraded: boolean;
  readonly dielectricUpgraded: boolean;
  readonly tc1Upgraded: boolean;
  readonly tc1UpgradeSource: ParetoTc1UpgradeSource;
  readonly originalTolerance?: number;
  readonly candidateTolerance?: number;
  readonly originalDielectric?: MlccDielectric;
  readonly candidateDielectric?: MlccDielectric;
  readonly originalTc1Ppm?: number;
  readonly candidateTc1Ppm?: number;
  readonly originalEstimatedUnitUsd: number;
  readonly candidateEstimatedUnitUsd: number;
  readonly deltaUnitUsd: number;
}

export interface ParetoSolution {
  readonly id: string;
  readonly label: string;
  readonly objectiveTags: readonly ParetoObjective[];
  readonly passesAll: boolean;
  readonly passRate: number;
  readonly passedCases?: number;
  readonly totalCases?: number;
  readonly worstMargin: number;
  readonly normalizedWorstMargin?: number;
  readonly worstLimitId?: string;
  readonly safetyRadiusAlpha?: number;
  readonly changeCount: number;
  readonly precisionUpgradeCount: number;
  readonly dielectricUpgradeCount: number;
  readonly tc1UpgradeCount: number;
  readonly totalRelativeChange: number;
  readonly estimatedBomDeltaUsd: number;
  readonly relativeCostIndex: number;
  readonly tradeoffNotes: readonly string[];
  readonly upgrades: readonly ParetoComponentUpgradeDetail[];
  readonly changeSet: ChangeSet;
  readonly evaluationsUsed?: number;
}

export interface ParetoCandidatePoint {
  readonly id: string;
  readonly status: ParetoCandidateStatus;
  readonly dominatedBy?: string;
  readonly label?: string;
  readonly summary: string;
  readonly objectiveTags?: readonly ParetoObjective[];
  readonly passesAll: boolean;
  readonly passRate: number;
  readonly worstMargin?: number;
  readonly safetyRadiusAlpha?: number;
  readonly changeCount: number;
  readonly precisionUpgradeCount: number;
  readonly dielectricUpgradeCount: number;
  readonly tc1UpgradeCount: number;
  readonly estimatedBomDeltaUsd: number;
  readonly relativeCostIndex: number;
  readonly valueOnly: boolean;
  readonly rejectionReason?: string;
}

export interface ParetoBaselineReference {
  readonly passesAll: boolean;
  readonly passRate: number;
  readonly worstMargin: number;
  readonly safetyRadiusAlpha?: number;
  readonly estimatedBomDeltaUsd: 0;
  readonly relativeCostIndex: 1;
  readonly baselineComponentGroupUsd: number;
}

export interface ParetoValueOnlyDiagnosis {
  readonly evaluatedValueOnlyCount: number;
  readonly feasibleValueOnlyCount: number;
  readonly bestValueOnlyPassRate?: number;
  readonly bestValueOnlyWorstMargin?: number;
  readonly bestValueOnlySummary?: string;
  readonly requiresSpecUpgradeOrMultiChange: boolean;
  readonly summary: string;
}

export interface ParetoOptimizationResult {
  readonly schemaVersion: 1;
  readonly evaluationMode: ParetoEvaluationMode;
  readonly preferredObjective: ParetoObjective;
  readonly costBasis: ParetoCostBasis;
  readonly evaluatedCandidates: number;
  readonly feasibleCount: number;
  readonly dominatedCount: number;
  readonly infeasibleCount: number;
  readonly unknownRejectedCount: number;
  readonly budgetExhausted: boolean;
  readonly frontier: readonly ParetoSolution[];
  readonly allCandidates: readonly ParetoCandidatePoint[];
  readonly recommendedByObjective: Readonly<Partial<Record<ParetoObjective, string>>>;
  readonly selectedSolutionId?: string;
  readonly baselineReference: ParetoBaselineReference;
  readonly valueOnlyDiagnosis?: ParetoValueOnlyDiagnosis;
  readonly closestInfeasible?: ParetoSolution;
  readonly failureReason?: string;
}

const ALLOWED_PARETO_SPEC_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "preferredObjective",
  "evaluationMode",
  "allowToleranceUpgrade",
  "allowedTolerancesByRef",
  "allowDielectricUpgrade",
  "allowedDielectricsByRef",
  "allowTc1Upgrade",
  "allowedTc1ByRef",
  "lockedRefs",
  "preserveFootprint",
  "maxChanges",
  "maxEvaluations",
  "jointMaxEvaluationsPerCandidate",
  "costOverrides",
]);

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

function defineSafeProp<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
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

function validateBooleanField(
  raw: Record<string, unknown>,
  field: string,
  path: string,
  diagnostics: Diagnostic[]
): boolean | undefined {
  const val = raw[field];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.${field} must be a boolean.`);
    return undefined;
  }
  return val;
}

function validatePositiveIntField(
  raw: Record<string, unknown>,
  field: string,
  path: string,
  diagnostics: Diagnostic[]
): number | undefined {
  const val = raw[field];
  if (val === undefined) return undefined;
  if (!isFiniteNumber(val) || !Number.isInteger(val)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.${field} must be an integer.`);
    return undefined;
  }
  if (val < 1) {
    pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.${field} must be >= 1 (got ${val}).`);
    return undefined;
  }
  return val;
}

/**
 * Validates `SimSpec.fix.pareto` (or SDK `options.pareto`) structural and semantic rules.
 */
export function validateParetoOptimizationSpec(
  raw: unknown,
  pathPrefix = "fix.pareto"
): ParetoOptimizationSpecValidationResult {
  const diagnostics: Diagnostic[] = [];

  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${pathPrefix} must be an object.`);
    return { ok: false, diagnostics };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PARETO_SPEC_KEYS.has(key)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `Unknown property "${key}" at ${pathPrefix}.`, {
        details: { path: pathPrefix, property: key },
      });
    }
  }

  const result: {
    enabled?: boolean;
    preferredObjective?: ParetoObjective;
    evaluationMode?: ParetoEvaluationMode;
    allowToleranceUpgrade?: boolean;
    allowedTolerancesByRef?: Record<string, readonly number[]>;
    allowDielectricUpgrade?: boolean;
    allowedDielectricsByRef?: Record<string, readonly MlccDielectric[]>;
    allowTc1Upgrade?: boolean;
    allowedTc1ByRef?: Record<string, readonly number[]>;
    lockedRefs?: readonly string[];
    preserveFootprint?: boolean;
    maxChanges?: number;
    maxEvaluations?: number;
    jointMaxEvaluationsPerCandidate?: number;
    costOverrides?: Record<string, number>;
  } = {};

  const enabled = validateBooleanField(raw, "enabled", pathPrefix, diagnostics);
  if (enabled !== undefined) result.enabled = enabled;

  if (raw.preferredObjective !== undefined) {
    if (!isParetoObjective(raw.preferredObjective)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${pathPrefix}.preferredObjective must be one of ${PARETO_OBJECTIVES.join(", ")}.`
      );
    } else {
      result.preferredObjective = raw.preferredObjective;
    }
  }

  if (raw.evaluationMode !== undefined) {
    if (!isParetoEvaluationMode(raw.evaluationMode)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${pathPrefix}.evaluationMode must be one of ${PARETO_EVALUATION_MODES.join(", ")}.`
      );
    } else {
      result.evaluationMode = raw.evaluationMode;
    }
  }

  const allowToleranceUpgrade = validateBooleanField(raw, "allowToleranceUpgrade", pathPrefix, diagnostics);
  if (allowToleranceUpgrade !== undefined) result.allowToleranceUpgrade = allowToleranceUpgrade;

  if (raw.allowedTolerancesByRef !== undefined) {
    const fieldPath = `${pathPrefix}.allowedTolerancesByRef`;
    if (!isRecord(raw.allowedTolerancesByRef)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${fieldPath} must be an object mapping component refs to tolerance arrays.`);
    } else {
      const parsed: Record<string, readonly number[]> = {};
      const seenRefs = new Set<string>();
      for (const [refKey, rawVals] of Object.entries(raw.allowedTolerancesByRef)) {
        const entryPath = `${fieldPath}["${refKey}"]`;
        if (!isNonEmptyString(refKey) || hasLineBreak(refKey)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} key must be a non-empty single-line component designator.`);
          continue;
        }
        const cleanRef = refKey.trim();
        const lower = cleanRef.toLowerCase();
        if (seenRefs.has(lower)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate ${fieldPath} entry for "${cleanRef}".`, { ref: cleanRef });
        }
        seenRefs.add(lower);

        if (!Array.isArray(rawVals) || rawVals.length === 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} must be a non-empty array of tolerances in (0, 0.5].`, {
            ref: cleanRef,
          });
          continue;
        }
        const cleanVals: number[] = [];
        for (let i = 0; i < rawVals.length; i++) {
          const val = rawVals[i];
          if (!isFiniteNumber(val)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath}[${i}] must be a finite number.`, { ref: cleanRef });
          } else if (val <= 0 || val > 0.5) {
            pushDiag(
              diagnostics,
              "INVALID_SPEC_SEMANTICS",
              `${entryPath}[${i}] (${val}) must be in (0, 0.5].`,
              { ref: cleanRef }
            );
          } else {
            cleanVals.push(val);
          }
        }
        defineSafeProp(parsed, cleanRef, cleanVals);
      }
      result.allowedTolerancesByRef = parsed;
    }
  }

  const allowDielectricUpgrade = validateBooleanField(raw, "allowDielectricUpgrade", pathPrefix, diagnostics);
  if (allowDielectricUpgrade !== undefined) result.allowDielectricUpgrade = allowDielectricUpgrade;

  if (raw.allowedDielectricsByRef !== undefined) {
    const fieldPath = `${pathPrefix}.allowedDielectricsByRef`;
    if (!isRecord(raw.allowedDielectricsByRef)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${fieldPath} must be an object mapping component refs to MLCC dielectric arrays.`);
    } else {
      const parsed: Record<string, readonly MlccDielectric[]> = {};
      const seenRefs = new Set<string>();
      for (const [refKey, rawVals] of Object.entries(raw.allowedDielectricsByRef)) {
        const entryPath = `${fieldPath}["${refKey}"]`;
        if (!isNonEmptyString(refKey) || hasLineBreak(refKey)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} key must be a non-empty single-line component designator.`);
          continue;
        }
        const cleanRef = refKey.trim();
        const lower = cleanRef.toLowerCase();
        if (seenRefs.has(lower)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate ${fieldPath} entry for "${cleanRef}".`, { ref: cleanRef });
        }
        seenRefs.add(lower);

        if (!Array.isArray(rawVals) || rawVals.length === 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} must be a non-empty array of MLCC dielectrics.`, {
            ref: cleanRef,
          });
          continue;
        }
        const cleanVals: MlccDielectric[] = [];
        for (let i = 0; i < rawVals.length; i++) {
          const val = rawVals[i];
          if (!isMlccDielectric(val)) {
            pushDiag(
              diagnostics,
              "INVALID_SPEC_SCHEMA",
              `${entryPath}[${i}] must be one of C0G, NP0, X7R, X5R, or Y5V.`,
              { ref: cleanRef }
            );
          } else {
            cleanVals.push(val);
          }
        }
        defineSafeProp(parsed, cleanRef, cleanVals);
      }
      result.allowedDielectricsByRef = parsed;
    }
  }

  const allowTc1Upgrade = validateBooleanField(raw, "allowTc1Upgrade", pathPrefix, diagnostics);
  if (allowTc1Upgrade !== undefined) result.allowTc1Upgrade = allowTc1Upgrade;

  if (raw.allowedTc1ByRef !== undefined) {
    const fieldPath = `${pathPrefix}.allowedTc1ByRef`;
    if (!isRecord(raw.allowedTc1ByRef)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${fieldPath} must be an object mapping component refs to tc1Ppm arrays.`);
    } else {
      const parsed: Record<string, readonly number[]> = {};
      const seenRefs = new Set<string>();
      for (const [refKey, rawVals] of Object.entries(raw.allowedTc1ByRef)) {
        const entryPath = `${fieldPath}["${refKey}"]`;
        if (!isNonEmptyString(refKey) || hasLineBreak(refKey)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} key must be a non-empty single-line component designator.`);
          continue;
        }
        const cleanRef = refKey.trim();
        const lower = cleanRef.toLowerCase();
        if (seenRefs.has(lower)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate ${fieldPath} entry for "${cleanRef}".`, { ref: cleanRef });
        }
        seenRefs.add(lower);

        if (!Array.isArray(rawVals) || rawVals.length === 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} must be a non-empty array of tc1Ppm values in [0, 5000].`, {
            ref: cleanRef,
          });
          continue;
        }
        const cleanVals: number[] = [];
        for (let i = 0; i < rawVals.length; i++) {
          const val = rawVals[i];
          if (!isFiniteNumber(val)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath}[${i}] must be a finite number.`, { ref: cleanRef });
          } else if (val < 0 || val > 5000) {
            pushDiag(
              diagnostics,
              "INVALID_SPEC_SEMANTICS",
              `${entryPath}[${i}] (${val}) must be in [0, 5000] ppm/°C.`,
              { ref: cleanRef }
            );
          } else {
            cleanVals.push(val);
          }
        }
        defineSafeProp(parsed, cleanRef, cleanVals);
      }
      result.allowedTc1ByRef = parsed;
    }
  }

  if (raw.lockedRefs !== undefined) {
    const fieldPath = `${pathPrefix}.lockedRefs`;
    if (!Array.isArray(raw.lockedRefs)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${fieldPath} must be an array of component designators.`);
    } else {
      const locked: string[] = [];
      const seenRefs = new Set<string>();
      for (let i = 0; i < raw.lockedRefs.length; i++) {
        const entry = raw.lockedRefs[i];
        if (!isNonEmptyString(entry) || hasLineBreak(entry)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SCHEMA",
            `${fieldPath}[${i}] must be a non-empty single-line component designator.`
          );
          continue;
        }
        const cleanRef = entry.trim();
        const lower = cleanRef.toLowerCase();
        if (seenRefs.has(lower)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate lockedRef "${cleanRef}" at ${fieldPath}.`, {
            ref: cleanRef,
          });
        } else {
          seenRefs.add(lower);
          locked.push(cleanRef);
        }
      }
      result.lockedRefs = locked;
    }
  }

  const preserveFootprint = validateBooleanField(raw, "preserveFootprint", pathPrefix, diagnostics);
  if (preserveFootprint !== undefined) result.preserveFootprint = preserveFootprint;

  const maxChanges = validatePositiveIntField(raw, "maxChanges", pathPrefix, diagnostics);
  if (maxChanges !== undefined) result.maxChanges = maxChanges;

  const maxEvaluations = validatePositiveIntField(raw, "maxEvaluations", pathPrefix, diagnostics);
  if (maxEvaluations !== undefined) result.maxEvaluations = maxEvaluations;

  const jointMaxEvaluationsPerCandidate = validatePositiveIntField(
    raw,
    "jointMaxEvaluationsPerCandidate",
    pathPrefix,
    diagnostics
  );
  if (jointMaxEvaluationsPerCandidate !== undefined) {
    result.jointMaxEvaluationsPerCandidate = jointMaxEvaluationsPerCandidate;
  }

  if (raw.costOverrides !== undefined) {
    const fieldPath = `${pathPrefix}.costOverrides`;
    if (!isRecord(raw.costOverrides)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${fieldPath} must be an object mapping cost keys to non-negative finite numbers.`);
    } else {
      const parsed: Record<string, number> = {};
      const seenKeys = new Set<string>();
      for (const [rawKey, val] of Object.entries(raw.costOverrides)) {
        const entryPath = `${fieldPath}["${rawKey}"]`;
        if (!isNonEmptyString(rawKey) || hasLineBreak(rawKey)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} key must be a non-empty single-line string.`);
          continue;
        }
        const cleanKey = rawKey.trim();
        const lower = cleanKey.toLowerCase();
        if (seenKeys.has(lower)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate ${fieldPath} entry for "${cleanKey}".`);
        }
        seenKeys.add(lower);
        if (!isFiniteNumber(val)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${entryPath} must be a finite number.`);
        } else if (val < 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${entryPath} (${val}) must be >= 0.`);
        } else {
          defineSafeProp(parsed, cleanKey, val);
        }
      }
      result.costOverrides = parsed;
    }
  }

  if (hasErrorDiagnostics(diagnostics)) {
    return { ok: false, diagnostics };
  }

  return { ok: true, spec: result, diagnostics };
}
