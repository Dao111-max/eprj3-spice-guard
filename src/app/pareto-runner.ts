import {
  canonicalJointPointKey,
  computeYieldStats,
  createNominalPlan,
  expandCornerPlans,
  normalizeZero,
  runJointWorstCaseSearch,
  type JointBatchEvaluator,
  type JointEvaluationOutcome,
  type JointEvaluationRequest,
  type JointNominalCondition,
  type JointSingleEvaluator,
} from "../analysis/index.js";
import {
  createDiagnostic,
  hasErrorDiagnostics,
  isParetoObjective,
  validateParetoOptimizationSpec,
  type CaseEvaluation,
  type CircuitIR,
  type ComponentIR,
  type CornerSummary,
  type Diagnostic,
  type FixCandidateEvaluation,
  type FixComponentBoundsSpec,
  type FixProposal,
  type FixSeries,
  type JointAnalysisResult,
  type JointAnalysisSpec,
  type JointWorstCaseSearchSpec,
  type MlccDielectric,
  type ParetoBaselineReference,
  type ParetoEvaluationMode,
  type ParetoObjective,
  type ParetoOptimizationSpec,
  type SamplePlan,
  type SensitivityRanking,
  type SimSpec,
  type ToleranceSpec,
} from "../core/index.js";
import {
  DEFAULT_PARETO_MAX_CHANGES,
  DEFAULT_PARETO_MAX_EVALUATIONS,
  DEFAULT_PARETO_MAX_NEIGHBORS,
  DEFAULT_PARETO_OBJECTIVE,
  bomRequirementsWithOverrides,
  buildChangeSet,
  canonicalParetoChoiceKey,
  compareCanonicalRef,
  computeParetoFrontier,
  createParetoCostBasis,
  estimateBomDeltaCost,
  extractFixableTargets,
  findNeighborSeriesValues,
  formatStandardValue,
  generateUpgradeAndMultiChangeCandidateSpecs,
  generateValueOnlyCandidateSpecs,
  type ComponentCostInput,
  type ComponentUpgradeComparisonInput,
  type CostableComponentKind,
  type EvaluatedParetoCandidate,
  type ParetoCandidateSpec,
  type ParetoComponentChoice,
  type ParetoComponentProfile,
  type StandardSeries,
} from "../fixer/index.js";
import { resolveCapacitorDielectric, resolveResistorTc1Ppm } from "../spice/models.js";
import { resolveWorstCaseAxes } from "./joint-runner.js";

const DEFAULT_JOINT_MAX_EVALS_PER_CANDIDATE = 64;
const PASSIVE_KINDS: ReadonlySet<string> = new Set(["resistor", "capacitor", "inductor"]);
const REL_EPS = 1e-9;

export interface PlanCompileOverrides {
  readonly componentTc1Overrides?: Readonly<Record<string, number>>;
  readonly componentDielectricOverrides?: Readonly<Record<string, MlccDielectric>>;
  readonly isolateDiagnostics?: boolean;
}

export interface ParetoRunnerParams {
  readonly sourceIr: CircuitIR;
  readonly circuitIr: CircuitIR;
  readonly effectiveSpec: SimSpec;
  readonly paretoSpec: ParetoOptimizationSpec;
  readonly nominalPlan: SamplePlan;
  readonly nominal: CaseEvaluation;
  readonly corners?: CornerSummary;
  readonly sensitivity?: readonly SensitivityRanking[];
  readonly jointAnalysis?: JointAnalysisResult;
  readonly effectiveJointSpec?: JointAnalysisSpec;
  readonly projectPath: string;
  readonly inputDigest: string;
  readonly resolvedLoadRef?: string;
  readonly baseComponentValueOverrides?: Readonly<Record<string, number>>;
  readonly allowedRefs?: readonly string[];
  readonly series?: FixSeries;
  readonly boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>;
  readonly maxNeighbors?: number;
  readonly maxChanges?: number;
  readonly maxEvaluations?: number;
  readonly maxCornerCases?: number;
  readonly runSingle: (
    plan: SamplePlan,
    overrides?: PlanCompileOverrides
  ) => Promise<CaseEvaluation>;
  readonly runBatch: (
    plans: readonly SamplePlan[],
    overrides?: PlanCompileOverrides
  ) => Promise<CaseEvaluation[]>;
  readonly diagnostics: Diagnostic[];
  readonly signal?: AbortSignal;
}

export interface ParetoOptionValidationInput {
  readonly pareto?: boolean | ParetoOptimizationSpec;
  readonly paretoObjective?: ParetoObjective;
  readonly paretoBudget?: number;
}

/**
 * Validates CLI/SDK Pareto options during preflight (zero solver calls).
 */
export function validateParetoOptions(
  input: ParetoOptionValidationInput,
  diagnostics: Diagnostic[]
): boolean | ParetoOptimizationSpec | undefined {
  if (input.paretoObjective !== undefined && !isParetoObjective(input.paretoObjective)) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "paretoObjective" must be one of balanced|min-cost|max-margin|min-changes|max-yield (got ${String(input.paretoObjective)}).`,
        suggestion: "Specify a valid Pareto objective such as balanced, min-cost, or max-margin.",
      })
    );
  }

  if (
    input.paretoBudget !== undefined &&
    (!Number.isInteger(input.paretoBudget) || input.paretoBudget < 1)
  ) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "paretoBudget" must be a positive integer >= 1 (got ${String(input.paretoBudget)}).`,
        suggestion: "Provide a positive integer >= 1 for paretoBudget.",
      })
    );
  }

  if (input.pareto === undefined || typeof input.pareto === "boolean") {
    return input.pareto;
  }

  const res = validateParetoOptimizationSpec(input.pareto, "options.pareto");
  diagnostics.push(...res.diagnostics);
  return res.ok ? res.spec : undefined;
}

/**
 * Resolves the effective `ParetoOptimizationSpec` from SimSpec + CLI/SDK options.
 * Returns `undefined` when Pareto optimization is disabled; flags orphan objective/budget
 * options when Pareto is not active.
 */
export function resolveEffectiveParetoSpec(
  spec: SimSpec,
  validatedParetoOption: boolean | ParetoOptimizationSpec | undefined,
  paretoObjective: ParetoObjective | undefined,
  paretoBudget: number | undefined,
  diagnostics?: Diagnostic[]
): ParetoOptimizationSpec | undefined {
  if (validatedParetoOption === false) {
    if ((paretoObjective !== undefined || paretoBudget !== undefined) && diagnostics) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "spec",
          message:
            'Options "paretoObjective"/"paretoBudget" cannot be used when Pareto optimization is explicitly disabled (pareto: false).',
          suggestion: "Enable pareto or omit paretoObjective/paretoBudget.",
        })
      );
    }
    return undefined;
  }

  const specPareto = spec.fix?.pareto;
  const optionIsObject =
    validatedParetoOption !== undefined && typeof validatedParetoOption === "object";
  const isEnabled = optionIsObject
    ? validatedParetoOption.enabled !== false
    : validatedParetoOption === true
      ? true
      : specPareto?.enabled === true;

  if (!isEnabled) {
    if ((paretoObjective !== undefined || paretoBudget !== undefined) && diagnostics) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "spec",
          message:
            'Options "paretoObjective"/"paretoBudget" were supplied, but Pareto optimization is not enabled.',
          suggestion: "Pass --pareto (or set fix.pareto.enabled = true in SimSpec) or omit Pareto-specific options.",
        })
      );
    }
    return undefined;
  }

  const merged: ParetoOptimizationSpec = {
    ...(specPareto ?? {}),
    ...(optionIsObject ? validatedParetoOption : {}),
    enabled: true,
    preferredObjective:
      paretoObjective ??
      (optionIsObject ? validatedParetoOption.preferredObjective : undefined) ??
      specPareto?.preferredObjective ??
      DEFAULT_PARETO_OBJECTIVE,
    ...(paretoBudget !== undefined
      ? { maxEvaluations: paretoBudget }
      : optionIsObject && validatedParetoOption.maxEvaluations !== undefined
        ? { maxEvaluations: validatedParetoOption.maxEvaluations }
        : specPareto?.maxEvaluations !== undefined
          ? { maxEvaluations: specPareto.maxEvaluations }
          : {}),
  };

  return merged;
}

/**
 * Preflight cross-reference validation for Pareto specs (`solverCalls: 0`, `exitCode: 2` on failure).
 */
export function validateParetoCrossReferences(
  circuitIr: CircuitIR,
  spec: SimSpec,
  paretoSpec: ParetoOptimizationSpec | undefined,
  options: {
    readonly allowedRefs?: readonly string[];
    readonly resolvedLoadRef?: string;
  },
  diagnostics: Diagnostic[]
): void {
  if (!paretoSpec) return;

  const compByLower = new Map<string, ComponentIR>();
  for (const comp of circuitIr.components) {
    compByLower.set(comp.ref.trim().toLowerCase(), comp);
  }
  const availableRefs = circuitIr.components.map((c) => c.ref).join(", ") || "none";

  const requireComponent = (rawRef: string, section: string): ComponentIR | undefined => {
    const clean = rawRef.trim();
    const comp = clean ? compByLower.get(clean.toLowerCase()) : undefined;
    if (!comp) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: clean || rawRef,
          message: `${section} references unknown component "${rawRef}" not present in schematic.`,
          suggestion: `Use an existing schematic component designator (available: ${availableRefs}).`,
          details: { section, ref: rawRef },
        })
      );
      return undefined;
    }
    return comp;
  };

  for (let i = 0; i < (paretoSpec.lockedRefs ?? []).length; i++) {
    requireComponent(paretoSpec.lockedRefs![i]!, `fix.pareto.lockedRefs[${i}]`);
  }

  for (const ref of Object.keys(paretoSpec.allowedTolerancesByRef ?? {})) {
    const comp = requireComponent(ref, `fix.pareto.allowedTolerancesByRef["${ref}"]`);
    if (comp && !PASSIVE_KINDS.has(comp.kind)) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "preflight",
          ref: comp.ref,
          message: `fix.pareto.allowedTolerancesByRef["${ref}"] targets non-passive component "${comp.ref}" (kind="${comp.kind}").`,
        })
      );
    }
  }

  for (const ref of Object.keys(paretoSpec.allowedDielectricsByRef ?? {})) {
    const comp = requireComponent(ref, `fix.pareto.allowedDielectricsByRef["${ref}"]`);
    if (comp && comp.kind !== "capacitor") {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "preflight",
          ref: comp.ref,
          message: `fix.pareto.allowedDielectricsByRef["${ref}"] targets non-capacitor component "${comp.ref}" (kind="${comp.kind}").`,
        })
      );
    }
  }

  for (const ref of Object.keys(paretoSpec.allowedTc1ByRef ?? {})) {
    const comp = requireComponent(ref, `fix.pareto.allowedTc1ByRef["${ref}"]`);
    if (comp && comp.kind !== "resistor") {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "preflight",
          ref: comp.ref,
          message: `fix.pareto.allowedTc1ByRef["${ref}"] targets non-resistor component "${comp.ref}" (kind="${comp.kind}").`,
        })
      );
    }
  }

  if (hasErrorDiagnostics(diagnostics)) return;

  // Verify at least one unlocked tunable passive component remains
  const lockedLower = new Set(
    (paretoSpec.lockedRefs ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean)
  );
  const sweptLoadLower = spec.corners?.loadOhm?.length
    ? options.resolvedLoadRef?.trim().toLowerCase()
    : undefined;
  const targets = extractFixableTargets(circuitIr, undefined, spec);
  const targetRefLower = new Set(targets.map((t) => t.ref.trim().toLowerCase()));

  const baseAllowed = options.allowedRefs ?? spec.fix?.allowedRefs;
  const unlockedValueRefs = (
    baseAllowed !== undefined
      ? baseAllowed.map((r) => r.trim().toLowerCase())
      : targets.map((t) => t.ref.trim().toLowerCase()).filter((r) => r !== sweptLoadLower)
  ).filter((r) => targetRefLower.has(r) && !lockedLower.has(r));

  const explicitSpecRefs = [
    ...Object.keys(paretoSpec.allowedTolerancesByRef ?? {}),
    ...Object.keys(paretoSpec.allowedDielectricsByRef ?? {}),
    ...Object.keys(paretoSpec.allowedTc1ByRef ?? {}),
  ]
    .map((r) => r.trim().toLowerCase())
    .filter((r) => targetRefLower.has(r) && !lockedLower.has(r));

  if (unlockedValueRefs.length === 0 && explicitSpecRefs.length === 0) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "preflight",
        message:
          "Pareto optimization has zero unlocked tunable passive components after applying allowedRefs and lockedRefs.",
        suggestion: "Remove at least one passive component from lockedRefs or expand allowedRefs.",
      })
    );
  }
}


function isSameNum(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return Math.abs(a - b) <= REL_EPS * Math.max(1, Math.abs(a), Math.abs(b));
}

function resolveBaselineTolerance(comp: ComponentIR, spec: SimSpec): number {
  const refLower = comp.ref.trim().toLowerCase();
  const byRef = spec.tolerances?.find((t) => t.ref?.trim().toLowerCase() === refLower);
  if (byRef && Number.isFinite(byRef.relativeHalfWidth) && byRef.relativeHalfWidth > 0) {
    return byRef.relativeHalfWidth;
  }
  const byMc = spec.monteCarlo?.vary?.find((v) => v.ref.trim().toLowerCase() === refLower);
  if (byMc && Number.isFinite(byMc.relativeHalfWidth) && byMc.relativeHalfWidth > 0) {
    return byMc.relativeHalfWidth;
  }
  if (
    comp.tolerance?.value !== undefined &&
    Number.isFinite(comp.tolerance.value) &&
    comp.tolerance.value > 0
  ) {
    return comp.tolerance.value;
  }
  const byClass = spec.tolerances?.find((t) => t.ref === undefined && t.componentKind === comp.kind);
  if (byClass && Number.isFinite(byClass.relativeHalfWidth) && byClass.relativeHalfWidth > 0) {
    return byClass.relativeHalfWidth;
  }
  return comp.kind === "resistor" ? 0.01 : 0.1;
}

function buildComponentProfiles(
  circuitIr: CircuitIR,
  spec: SimSpec
): readonly ParetoComponentProfile[] {
  const targets = extractFixableTargets(circuitIr, undefined, spec);
  const compByLower = new Map<string, ComponentIR>();
  for (const comp of circuitIr.components) {
    compByLower.set(comp.ref.trim().toLowerCase(), comp);
  }

  const profiles: ParetoComponentProfile[] = [];
  for (const target of targets) {
    const comp = compByLower.get(target.ref.trim().toLowerCase());
    if (!comp || !PASSIVE_KINDS.has(comp.kind)) continue;
    const kind = comp.kind as CostableComponentKind;
    const originalTolerance = resolveBaselineTolerance(comp, spec);
    const originalTc1Ppm =
      kind === "resistor" ? resolveResistorTc1Ppm(comp, spec).value : undefined;
    const originalDielectric =
      kind === "capacitor" ? resolveCapacitorDielectric(comp, spec)?.value : undefined;

    profiles.push(
      Object.freeze({
        ref: comp.ref,
        component: comp,
        target,
        kind,
        originalValue: target.originalValue,
        originalTolerance,
        ...(originalTc1Ppm !== undefined ? { originalTc1Ppm } : {}),
        ...(originalDielectric !== undefined ? { originalDielectric } : {}),
        ...(comp.footprint !== undefined ? { footprint: comp.footprint } : {}),
      })
    );
  }
  return profiles.sort((a, b) => compareCanonicalRef(a.ref, b.ref));
}

function canonicalDriftBucketKey(overrides: PlanCompileOverrides): string {
  const parts: string[] = [];
  for (const [ref, tc1] of Object.entries(overrides.componentTc1Overrides ?? {}).sort(([a], [b]) =>
    compareCanonicalRef(a, b)
  )) {
    parts.push(`tc1:${ref.trim().toUpperCase()}=${Number(tc1.toPrecision(6))}`);
  }
  for (const [ref, diel] of Object.entries(overrides.componentDielectricOverrides ?? {}).sort(
    ([a], [b]) => compareCanonicalRef(a, b)
  )) {
    parts.push(`diel:${ref.trim().toUpperCase()}=${diel}`);
  }
  return parts.join("|");
}

function buildCandidateCompileOverrides(
  choices: readonly ParetoComponentChoice[],
  profileByLower: ReadonlyMap<string, ParetoComponentProfile>
): PlanCompileOverrides {
  const tc1: Record<string, number> = {};
  const diel: Record<string, MlccDielectric> = {};

  for (const choice of choices) {
    const prof = profileByLower.get(choice.ref.trim().toLowerCase());
    if (!prof) continue;
    if (
      prof.kind === "resistor" &&
      choice.tc1Ppm !== undefined &&
      !isSameNum(choice.tc1Ppm, prof.originalTc1Ppm ?? 100)
    ) {
      tc1[prof.ref] = choice.tc1Ppm;
    }
    if (
      prof.kind === "capacitor" &&
      choice.dielectric !== undefined &&
      choice.dielectric !== prof.originalDielectric
    ) {
      diel[prof.ref] = choice.dielectric;
    }
  }

  return {
    ...(Object.keys(tc1).length > 0 ? { componentTc1Overrides: tc1 } : {}),
    ...(Object.keys(diel).length > 0 ? { componentDielectricOverrides: diel } : {}),
    isolateDiagnostics: true,
  };
}

function buildCandidateSimSpec(
  baseSpec: SimSpec,
  choices: readonly ParetoComponentChoice[],
  profileByLower: ReadonlyMap<string, ParetoComponentProfile>,
  mode: ParetoEvaluationMode,
  resolvedLoadRef?: string
): SimSpec {
  const choiceByLower = new Map<string, ParetoComponentChoice>();
  for (const c of choices) {
    choiceByLower.set(c.ref.trim().toLowerCase(), c);
  }

  // Update tolerances
  const nextTolerances: ToleranceSpec[] = [];
  const seenTolRefs = new Set<string>();
  for (const tol of baseSpec.tolerances ?? []) {
    if (tol.ref !== undefined) {
      const lower = tol.ref.trim().toLowerCase();
      seenTolRefs.add(lower);
      const matched = choiceByLower.get(lower);
      if (matched) {
        nextTolerances.push({
          ...tol,
          relativeHalfWidth: matched.tolerance,
          source: "spec",
        });
        continue;
      }
    }
    nextTolerances.push(tol);
  }
  for (const choice of choices) {
    const lower = choice.ref.trim().toLowerCase();
    if (!seenTolRefs.has(lower)) {
      nextTolerances.push({
        ref: choice.ref,
        distribution: "uniform",
        relativeHalfWidth: choice.tolerance,
        source: "spec",
      });
    }
  }

  // Update temperatureDrift.components
  const nextDriftComps = [...(baseSpec.temperatureDrift?.components ?? [])];
  for (const choice of choices) {
    const lower = choice.ref.trim().toLowerCase();
    const prof = profileByLower.get(lower);
    if (!prof) continue;
    const idx = nextDriftComps.findIndex((c) => c.ref.trim().toLowerCase() === lower);
    if (prof.kind === "resistor" && choice.tc1Ppm !== undefined) {
      const updated = { ref: prof.ref, tc1Ppm: choice.tc1Ppm, source: "spec" as const };
      if (idx >= 0) nextDriftComps[idx] = updated;
      else nextDriftComps.push(updated);
    } else if (prof.kind === "capacitor" && choice.dielectric !== undefined) {
      const updated = { ref: prof.ref, dielectric: choice.dielectric, source: "spec" as const };
      if (idx >= 0) nextDriftComps[idx] = updated;
      else nextDriftComps.push(updated);
    }
  }

  // Update corners.componentExtrema when running in corners mode so hardcoded extrema reflect new center + tolerance
  let nextCorners = baseSpec.corners;
  if (mode === "corners" && baseSpec.corners !== undefined) {
    const loadLower = resolvedLoadRef?.trim().toLowerCase();
    const nextExtrema = [...(baseSpec.corners.componentExtrema ?? [])];
    for (const choice of choices) {
      const lower = choice.ref.trim().toLowerCase();
      const prof = profileByLower.get(lower);
      if (!prof || lower === loadLower) continue;
      const idx = nextExtrema.findIndex((e) => e.ref.trim().toLowerCase() === lower);
      const tolChanged = !isSameNum(choice.tolerance, prof.originalTolerance);
      if (idx >= 0) {
        nextExtrema[idx] = {
          ref: prof.ref,
          relativeHalfWidth: choice.tolerance,
        };
      } else if (tolChanged) {
        nextExtrema.push({
          ref: prof.ref,
          relativeHalfWidth: choice.tolerance,
        });
      }
    }
    nextCorners = {
      ...baseSpec.corners,
      ...(nextExtrema.length > 0 ? { componentExtrema: nextExtrema } : {}),
    };
  }

  return {
    ...baseSpec,
    tolerances: nextTolerances,
    temperatureDrift: {
      ...(baseSpec.temperatureDrift ?? {}),
      components: nextDriftComps,
    },
    ...(nextCorners !== undefined ? { corners: nextCorners } : {}),
  };
}

function caseEvalToOutcome(caseEval: CaseEvaluation): JointEvaluationOutcome {
  const worstLim = caseEval.limits.find(
    (lim) => lim.margin !== undefined && lim.margin === caseEval.worstMargin
  );
  return {
    caseId: caseEval.id,
    status: caseEval.status,
    limitEvaluations: caseEval.limits,
    ...(caseEval.worstMargin !== undefined ? { worstMargin: caseEval.worstMargin } : {}),
    ...(worstLim !== undefined ? { worstLimitId: worstLim.limitId } : {}),
    ...(caseEval.errorMessage !== undefined ? { errorMessage: caseEval.errorMessage } : {}),
  };
}

function makeAbortError(message = "Pareto optimization cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

interface CandidateEvalStats {
  readonly isUnknown: boolean;
  readonly passesAll: boolean;
  readonly passRate: number;
  readonly passedCases?: number;
  readonly totalCases?: number;
  readonly worstMargin?: number;
  readonly normalizedWorstMargin?: number;
  readonly worstLimitId?: string;
  readonly safetyRadiusAlpha?: number;
  readonly evaluationsUsed: number;
  readonly rejectionReason?: string;
}

async function evaluateCandidateJoint(
  params: ParetoRunnerParams,
  candidateId: string,
  candidateSpec: SimSpec,
  mergedOverrides: Readonly<Record<string, number>>,
  compileOverrides: PlanCompileOverrides,
  scopedJointRefs: readonly string[] | undefined,
  bucketCache: Map<string, JointEvaluationOutcome>
): Promise<CandidateEvalStats> {
  const { circuitIr, resolvedLoadRef, paretoSpec, signal } = params;
  const candidateNominalPlan = createNominalPlan(circuitIr, candidateSpec, {
    ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
    componentValues: mergedOverrides,
  });

  const baseWcs = params.effectiveJointSpec?.worstCaseSearch;
  const worstCaseSpec: JointWorstCaseSearchSpec = {
    enabled: true,
    includeEnvironment: baseWcs?.includeEnvironment ?? true,
    includeTemperature: baseWcs?.includeTemperature ?? true,
    includeSupply: baseWcs?.includeSupply ?? true,
    includeLoad: baseWcs?.includeLoad ?? true,
    includeTolerances: baseWcs?.includeTolerances ?? true,
    ...(scopedJointRefs !== undefined && scopedJointRefs.length > 0
      ? { refs: scopedJointRefs }
      : {}),
    ...(baseWcs?.axes !== undefined ? { axes: baseWcs.axes } : {}),
    ...(baseWcs?.limitId !== undefined ? { limitId: baseWcs.limitId } : {}),
    ...(baseWcs?.topK !== undefined ? { topK: baseWcs.topK } : {}),
    maxEvaluations:
      paretoSpec.jointMaxEvaluationsPerCandidate ??
      baseWcs?.maxEvaluations ??
      DEFAULT_JOINT_MAX_EVALS_PER_CANDIDATE,
    findNearestFailure: true,
    radiusMaxEvaluations: 8,
  };

  const axes = resolveWorstCaseAxes({
    circuitIr,
    spec: candidateSpec,
    worstCaseSpec,
    nominalPlan: candidateNominalPlan,
    ...(resolvedLoadRef !== undefined ? { resolvedLoadRef } : {}),
    baseComponentValueOverrides: mergedOverrides,
  });

  if (axes.length === 0) {
    return {
      isUnknown: true,
      passesAll: false,
      passRate: 0,
      evaluationsUsed: 0,
      rejectionReason: "联合搜索未解析到任何有效环境或容差轴。",
    };
  }

  const nominalCondition: JointNominalCondition = {
    temperatureC: normalizeZero(candidateNominalPlan.temperatureC),
    supplyScale: normalizeZero(candidateNominalPlan.supplyScale),
    componentValues: { ...candidateNominalPlan.componentValues },
  };

  let seq = 0;
  const toPlan = (req: JointEvaluationRequest): SamplePlan => {
    seq += 1;
    const loadVal =
      resolvedLoadRef !== undefined
        ? req.componentValues[resolvedLoadRef] ?? candidateNominalPlan.loadOhm
        : undefined;
    return {
      id: `${candidateId}-j-${String(seq).padStart(3, "0")}`,
      kind: "joint",
      index: seq - 1,
      temperatureC: req.temperatureC,
      supplyScale: req.supplyScale,
      ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
      ...(loadVal !== undefined ? { loadOhm: loadVal } : {}),
      componentValues: req.componentValues,
    };
  };

  const evaluateSingle: JointSingleEvaluator = async (req) => {
    if (signal?.aborted) throw makeAbortError();
    const key = canonicalJointPointKey(req.temperatureC, req.supplyScale, req.componentValues);
    const cached = bucketCache.get(key);
    if (cached) return cached;
    const evalRes = await params.runSingle(toPlan(req), compileOverrides);
    if (evalRes.solverErrorCode === "CANCELLED" || signal?.aborted) {
      throw makeAbortError(evalRes.errorMessage);
    }
    const outcome = caseEvalToOutcome(evalRes);
    if (outcome.status !== "unknown") {
      bucketCache.set(key, outcome);
    }
    return outcome;
  };

  const evaluateBatch: JointBatchEvaluator = async (reqs) => {
    if (signal?.aborted) throw makeAbortError();
    const outcomes = new Array<JointEvaluationOutcome | undefined>(reqs.length);
    const missIdx: number[] = [];
    const missKeys: string[] = [];
    const missPlans: SamplePlan[] = [];

    for (let i = 0; i < reqs.length; i++) {
      const req = reqs[i]!;
      const key = canonicalJointPointKey(req.temperatureC, req.supplyScale, req.componentValues);
      const cached = bucketCache.get(key);
      if (cached) {
        outcomes[i] = cached;
      } else {
        missIdx.push(i);
        missKeys.push(key);
        missPlans.push(toPlan(req));
      }
    }

    if (missPlans.length > 0) {
      const evals = await params.runBatch(missPlans, compileOverrides);
      for (let m = 0; m < evals.length; m++) {
        const ev = evals[m]!;
        if (ev.solverErrorCode === "CANCELLED" || signal?.aborted) {
          throw makeAbortError(ev.errorMessage);
        }
        const outcome = caseEvalToOutcome(ev);
        if (outcome.status !== "unknown") {
          bucketCache.set(missKeys[m]!, outcome);
        }
        outcomes[missIdx[m]!] = outcome;
      }
    }

    return outcomes.map((o) => o!);
  };

  const res = await runJointWorstCaseSearch({
    axes,
    limits: candidateSpec.limits,
    nominalCondition,
    ...(worstCaseSpec.topK !== undefined ? { topK: worstCaseSpec.topK } : {}),
    ...(worstCaseSpec.maxEvaluations !== undefined
      ? { maxEvaluations: worstCaseSpec.maxEvaluations }
      : {}),
    findNearestFailure: true,
    radiusMaxEvaluations: 8,
    ...(worstCaseSpec.limitId !== undefined ? { limitId: worstCaseSpec.limitId } : {}),
    caseIdPrefix: candidateId,
    seedCache: bucketCache,
    evaluateSingle,
    evaluateBatch,
    ...(signal !== undefined ? { signal } : {}),
  });

  const wc = res.worstCase;
  const alpha =
    res.safetyRadius.status === "safe-in-box"
      ? 1
      : res.safetyRadius.alpha !== undefined && Number.isFinite(res.safetyRadius.alpha)
        ? res.safetyRadius.alpha
        : undefined;

  if (
    signal?.aborted ||
    res.status === "cancelled" ||
    res.status === "solver-failed" ||
    wc.status === "unknown" ||
    wc.worstMargin === undefined ||
    !Number.isFinite(wc.worstMargin)
  ) {
    return {
      isUnknown: true,
      passesAll: false,
      passRate: 0,
      evaluationsUsed: res.evaluationsUsed,
      rejectionReason: `联合最差角搜索结果不可判定（status=${res.status}, worstCase=${wc.status}）。`,
    };
  }

  // Strict unknown guard: an unconverged PASS cannot enter the Pareto frontier
  if (wc.status === "pass" && (!res.converged || res.status !== "converged")) {
    return {
      isUnknown: true,
      passesAll: false,
      passRate: 0,
      worstMargin: wc.worstMargin,
      ...(wc.normalizedMargin !== undefined ? { normalizedWorstMargin: wc.normalizedMargin } : {}),
      ...(wc.worstLimitId !== undefined ? { worstLimitId: wc.worstLimitId } : {}),
      ...(alpha !== undefined ? { safetyRadiusAlpha: alpha } : {}),
      evaluationsUsed: res.evaluationsUsed,
      rejectionReason: `联合搜索预算耗尽未收敛（status=${res.status}），严格拒绝作为可行方案进入前沿。`,
    };
  }

  const passesAll = wc.status === "pass" && res.converged && res.status === "converged";
  const passRate = passesAll
    ? 1
    : alpha !== undefined
      ? Math.max(0, Math.min(0.99, alpha))
      : res.nominalPoint.status === "pass"
        ? 0.5
        : 0;

  return {
    isUnknown: false,
    passesAll,
    passRate,
    worstMargin: wc.worstMargin,
    ...(wc.normalizedMargin !== undefined ? { normalizedWorstMargin: wc.normalizedMargin } : {}),
    ...(wc.worstLimitId !== undefined ? { worstLimitId: wc.worstLimitId } : {}),
    ...(alpha !== undefined ? { safetyRadiusAlpha: alpha } : {}),
    evaluationsUsed: res.evaluationsUsed,
    ...(!passesAll
      ? {
          rejectionReason: `联合最差角越限（${wc.worstLimitId ?? "limit"} 裕量 ${Number(wc.worstMargin.toPrecision(4))}${alpha !== undefined ? `，α*=${Number(alpha.toFixed(3))}` : ""}）。`,
        }
      : {}),
  };
}

async function evaluateCandidateCorners(
  params: ParetoRunnerParams,
  candidateSpec: SimSpec,
  mergedOverrides: Readonly<Record<string, number>>,
  compileOverrides: PlanCompileOverrides
): Promise<CandidateEvalStats> {
  const { sourceIr, circuitIr, resolvedLoadRef, maxCornerCases, signal } = params;
  if (signal?.aborted) {
    return {
      isUnknown: true,
      passesAll: false,
      passRate: 0,
      evaluationsUsed: 0,
      rejectionReason: "优化已通过 AbortSignal 取消。",
    };
  }

  let plans: readonly SamplePlan[];
  if (candidateSpec.corners !== undefined) {
    const expanded = expandCornerPlans(sourceIr, candidateSpec, {
      nominalOverrides: mergedOverrides,
      ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
      ...(maxCornerCases !== undefined ? { maxCases: maxCornerCases } : {}),
    });
    if (!expanded.ok) {
      return {
        isUnknown: true,
        passesAll: false,
        passRate: 0,
        evaluationsUsed: 0,
        rejectionReason: expanded.diagnostic.message,
      };
    }
    plans = expanded.plans;
  } else {
    plans = [
      createNominalPlan(circuitIr, candidateSpec, {
        ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
        componentValues: mergedOverrides,
      }),
    ];
  }

  const cases = await params.runBatch(plans, compileOverrides);
  if (signal?.aborted || cases.some((c) => c.status === "unknown")) {
    return {
      isUnknown: true,
      passesAll: false,
      passRate: 0,
      evaluationsUsed: cases.length,
      rejectionReason: "角点评估包含 unknown/求解失败/取消，拒绝进入前沿。",
    };
  }

  let worstMargin = Infinity;
  let worstLimitId: string | undefined;
  let passedCases = 0;
  for (const c of cases) {
    if (c.status === "pass") passedCases += 1;
    if (c.worstMargin !== undefined && Number.isFinite(c.worstMargin) && c.worstMargin < worstMargin) {
      worstMargin = c.worstMargin;
      worstLimitId = c.limits.find((l) => l.margin === c.worstMargin)?.limitId;
    }
  }

  const totalCases = cases.length;
  const passesAll = totalCases > 0 && passedCases === totalCases && worstMargin >= -1e-12;
  const passRate = totalCases > 0 ? passedCases / totalCases : 0;

  return {
    isUnknown: !Number.isFinite(worstMargin),
    passesAll,
    passRate,
    passedCases,
    totalCases,
    ...(Number.isFinite(worstMargin) ? { worstMargin } : {}),
    ...(worstLimitId !== undefined ? { worstLimitId } : {}),
    evaluationsUsed: totalCases,
    ...(!passesAll
      ? {
          rejectionReason: `角点通过率 ${passedCases}/${totalCases}，最差裕量 ${Number(worstMargin.toPrecision(4))}。`,
        }
      : {}),
  };
}


function deriveSensitivityGuidance(
  params: ParetoRunnerParams
): {
  readonly priorityRefs: readonly string[];
  readonly preferredDirectionByRef: Readonly<Record<string, 1 | -1>>;
} {
  const rankings = params.sensitivity ?? [];
  if (rankings.length === 0) {
    return { priorityRefs: [], preferredDirectionByRef: {} };
  }

  // Identify worst baseline limit + whether we need metric to increase (+1) or decrease (-1)
  let worstLimitId: string | undefined;
  let desiredMetricSign: 1 | -1 | undefined;

  const inspectCase = (caseEval: CaseEvaluation | undefined): void => {
    if (!caseEval) return;
    let worstMargin = Infinity;
    for (const lim of caseEval.limits) {
      if (lim.margin !== undefined && Number.isFinite(lim.margin) && lim.margin < worstMargin) {
        worstMargin = lim.margin;
        worstLimitId = lim.limitId;
        if (lim.measuredValue !== undefined) {
          if (lim.max !== undefined && lim.measuredValue > lim.max) {
            desiredMetricSign = -1;
          } else if (lim.min !== undefined && lim.measuredValue < lim.min) {
            desiredMetricSign = 1;
          } else if (lim.min !== undefined && lim.max !== undefined) {
            const mid = (lim.min + lim.max) / 2;
            desiredMetricSign = lim.measuredValue > mid ? -1 : 1;
          }
        }
      }
    }
  };

  if (params.jointAnalysis?.worstCaseSearch?.worstCase.worstLimitId !== undefined) {
    const wc = params.jointAnalysis.worstCaseSearch.worstCase;
    worstLimitId = wc.worstLimitId;
    const limSpec = params.effectiveSpec.limits.find((l) => l.id === worstLimitId);
    if (limSpec && wc.measuredValue !== undefined) {
      if (limSpec.max !== undefined && wc.measuredValue > limSpec.max) desiredMetricSign = -1;
      else if (limSpec.min !== undefined && wc.measuredValue < limSpec.min) desiredMetricSign = 1;
      else if (limSpec.min !== undefined && limSpec.max !== undefined) {
        desiredMetricSign = wc.measuredValue > (limSpec.min + limSpec.max) / 2 ? -1 : 1;
      }
    }
  } else if (params.corners && params.corners.cases.length > 0) {
    let worstCase: CaseEvaluation | undefined;
    for (const c of params.corners.cases) {
      if (
        c.worstMargin !== undefined &&
        (worstCase?.worstMargin === undefined || c.worstMargin < worstCase.worstMargin)
      ) {
        worstCase = c;
      }
    }
    inspectCase(worstCase);
  } else {
    inspectCase(params.nominal);
  }

  const targetRanking =
    (worstLimitId !== undefined ? rankings.find((r) => r.limitId === worstLimitId) : undefined) ??
    rankings[0]!;

  const sortedEntries = [...targetRanking.entries].sort((a, b) => {
    const sa = a.combinedScore ?? Math.abs(a.oatNormalized ?? 0);
    const sb = b.combinedScore ?? Math.abs(b.oatNormalized ?? 0);
    if (sb !== sa) return sb - sa;
    return compareCanonicalRef(a.ref, b.ref);
  });

  const priorityRefs = sortedEntries.map((e) => e.ref);
  const preferredDirectionByRef: Record<string, 1 | -1> = {};
  if (desiredMetricSign !== undefined) {
    for (const entry of sortedEntries) {
      const dir = entry.oatDirection ?? entry.spearmanDirection;
      if (dir === "positive") {
        preferredDirectionByRef[entry.ref] = desiredMetricSign;
      } else if (dir === "negative") {
        preferredDirectionByRef[entry.ref] = desiredMetricSign === 1 ? -1 : 1;
      }
    }
  }

  return { priorityRefs, preferredDirectionByRef };
}

function toBaselineCostInputs(
  groupProfiles: readonly ParetoComponentProfile[]
): readonly ComponentCostInput[] {
  return groupProfiles.map((prof) => ({
    ref: prof.ref,
    kind: prof.kind,
    value: prof.originalValue,
    tolerance: prof.originalTolerance,
    ...(prof.originalTc1Ppm !== undefined ? { tc1Ppm: prof.originalTc1Ppm } : {}),
    ...(prof.originalDielectric !== undefined ? { dielectric: prof.originalDielectric } : {}),
    ...(prof.footprint !== undefined ? { footprint: prof.footprint } : {}),
  }));
}

function buildEvaluatedParetoRecord(
  params: ParetoRunnerParams,
  _candidateId: string,
  candSpec: ParetoCandidateSpec,
  evalStats: CandidateEvalStats,
  baselineCostGroup: readonly ComponentCostInput[],
  profileByLower: ReadonlyMap<string, ParetoComponentProfile>,
  series: StandardSeries
): EvaluatedParetoCandidate {
  const modifiedComparisons: ComponentUpgradeComparisonInput[] = candSpec.choices.map((choice) => {
    const prof = profileByLower.get(choice.ref.trim().toLowerCase())!;
    return {
      ref: prof.ref,
      kind: prof.kind,
      originalValue: prof.originalValue,
      candidateValue: choice.candidateValue,
      originalTolerance: prof.originalTolerance,
      candidateTolerance: choice.tolerance,
      ...(prof.originalTc1Ppm !== undefined ? { originalTc1Ppm: prof.originalTc1Ppm } : {}),
      ...(choice.tc1Ppm !== undefined
        ? { candidateTc1Ppm: choice.tc1Ppm }
        : prof.originalTc1Ppm !== undefined
          ? { candidateTc1Ppm: prof.originalTc1Ppm }
          : {}),
      tc1UpgradeSource: choice.tc1UpgradeSource,
      ...(prof.originalDielectric !== undefined
        ? { originalDielectric: prof.originalDielectric }
        : {}),
      ...(choice.dielectric !== undefined
        ? { candidateDielectric: choice.dielectric }
        : prof.originalDielectric !== undefined
          ? { candidateDielectric: prof.originalDielectric }
          : {}),
      ...(prof.footprint !== undefined ? { originalFootprint: prof.footprint } : {}),
      ...(choice.footprint !== undefined
        ? { candidateFootprint: choice.footprint }
        : prof.footprint !== undefined
          ? { candidateFootprint: prof.footprint }
          : {}),
    };
  });

  const costEstimate = estimateBomDeltaCost(
    baselineCostGroup,
    modifiedComparisons,
    params.paretoSpec.costOverrides
  );

  const activeUpgrades = costEstimate.upgrades;

  let precisionUpgradeCount = 0;
  let dielectricUpgradeCount = 0;
  let tc1UpgradeCount = 0;
  let totalRelativeChange = 0;

  for (const u of activeUpgrades) {
    if (u.toleranceUpgraded) precisionUpgradeCount += 1;
    if (u.dielectricUpgraded) dielectricUpgradeCount += 1;
    if (u.tc1Upgraded) tc1UpgradeCount += 1;
  }

  const changeSetItems = candSpec.choices.map((choice) => {
    const prof = profileByLower.get(choice.ref.trim().toLowerCase())!;
    totalRelativeChange += Math.abs(choice.candidateValue - prof.originalValue) / prof.originalValue;
    const specUpgraded =
      !isSameNum(choice.tolerance, prof.originalTolerance) ||
      (prof.kind === "capacitor" &&
        choice.dielectric !== undefined &&
        choice.dielectric !== prof.originalDielectric) ||
      (prof.kind === "resistor" &&
        choice.tc1Ppm !== undefined &&
        !isSameNum(choice.tc1Ppm, prof.originalTc1Ppm ?? 100));

    const bomReq = bomRequirementsWithOverrides(prof.component, params.effectiveSpec, {
      recommendedTolerance: choice.tolerance,
      ...(choice.tc1Ppm !== undefined ? { tc1Ppm: choice.tc1Ppm } : {}),
      ...(choice.dielectric !== undefined ? { dielectric: choice.dielectric } : {}),
      ...(choice.footprint !== undefined ? { footprint: choice.footprint } : {}),
      forceInclude: specUpgraded,
    });

    return {
      target: prof.target,
      candidateValue: choice.candidateValue,
      ...(bomReq !== undefined ? { bomRequirementsOverride: bomReq } : {}),
      specSignature: canonicalParetoChoiceKey([choice]),
    };
  });

  const changeSet = buildChangeSet({
    projectPath: params.projectPath,
    inputDigest: params.inputDigest,
    series,
    changes: changeSetItems,
  });

  return Object.freeze({
    id: changeSet.id,
    summary: candSpec.summary,
    valueOnly: candSpec.valueOnly,
    isUnknown: evalStats.isUnknown,
    passesAll: evalStats.passesAll,
    passRate: evalStats.passRate,
    ...(evalStats.passedCases !== undefined ? { passedCases: evalStats.passedCases } : {}),
    ...(evalStats.totalCases !== undefined ? { totalCases: evalStats.totalCases } : {}),
    ...(evalStats.worstMargin !== undefined ? { worstMargin: evalStats.worstMargin } : {}),
    ...(evalStats.normalizedWorstMargin !== undefined
      ? { normalizedWorstMargin: evalStats.normalizedWorstMargin }
      : {}),
    ...(evalStats.worstLimitId !== undefined ? { worstLimitId: evalStats.worstLimitId } : {}),
    ...(evalStats.safetyRadiusAlpha !== undefined
      ? { safetyRadiusAlpha: evalStats.safetyRadiusAlpha }
      : {}),
    changeCount: candSpec.choices.length,
    precisionUpgradeCount,
    dielectricUpgradeCount,
    tc1UpgradeCount,
    totalRelativeChange: Number(totalRelativeChange.toFixed(9)),
    estimatedBomDeltaUsd: costEstimate.estimatedBomDeltaUsd,
    relativeCostIndex: costEstimate.relativeCostIndex,
    upgrades: activeUpgrades,
    changeSet,
    evaluationsUsed: evalStats.evaluationsUsed,
    ...(evalStats.rejectionReason !== undefined
      ? { rejectionReason: evalStats.rejectionReason }
      : {}),
  });
}

function compareLayer1Score(a: EvaluatedParetoCandidate, b: EvaluatedParetoCandidate): number {
  if (a.isUnknown !== b.isUnknown) return a.isUnknown ? 1 : -1;
  if (a.passesAll !== b.passesAll) return a.passesAll ? -1 : 1;
  if (Math.abs(b.passRate - a.passRate) > 1e-12) return b.passRate - a.passRate;
  const ma = a.worstMargin ?? -Infinity;
  const mb = b.worstMargin ?? -Infinity;
  if (Math.abs(mb - ma) > 1e-12) return mb - ma;
  return a.totalRelativeChange - b.totalRelativeChange;
}

/**
 * Orchestrates two-stage reactive Pareto multi-objective optimization using real SPICE
 * evaluations (either joint worst-case search with drift-partitioned cache isolation or
 * corners mode), returning a backward-compatible `FixProposal` with `pareto` populated.
 */
export async function runParetoOptimization(
  params: ParetoRunnerParams
): Promise<FixProposal> {
  const { circuitIr, effectiveSpec, paretoSpec, resolvedLoadRef, signal } = params;
  const profiles = buildComponentProfiles(circuitIr, effectiveSpec);
  const profileByLower = new Map<string, ParetoComponentProfile>();
  for (const p of profiles) {
    profileByLower.set(p.ref.trim().toLowerCase(), p);
  }

  const fixSpec = effectiveSpec.fix;
  const series: StandardSeries = params.series ?? fixSpec?.series ?? "E24";
  const maxNeighbors = params.maxNeighbors ?? fixSpec?.maxNeighbors ?? DEFAULT_PARETO_MAX_NEIGHBORS;
  const maxChanges =
    paretoSpec.maxChanges ?? params.maxChanges ?? DEFAULT_PARETO_MAX_CHANGES;
  const maxEvaluations =
    paretoSpec.maxEvaluations ?? params.maxEvaluations ?? DEFAULT_PARETO_MAX_EVALUATIONS;
  const boundsByRef = params.boundsByRef ?? fixSpec?.boundsByRef;
  const preferredObjective = paretoSpec.preferredObjective ?? DEFAULT_PARETO_OBJECTIVE;

  const evaluationMode: ParetoEvaluationMode =
    paretoSpec.evaluationMode ??
    (params.effectiveJointSpec?.worstCaseSearch !== undefined &&
    params.effectiveJointSpec.worstCaseSearch.enabled !== false
      ? "joint-worst-case"
      : (effectiveSpec.tolerances?.length ?? 0) > 0 && effectiveSpec.corners !== undefined
        ? "joint-worst-case"
        : "corners");

  const sweptLoadLower = effectiveSpec.corners?.loadOhm?.length
    ? resolvedLoadRef?.trim().toLowerCase()
    : undefined;
  const lockedLower = new Set(
    (paretoSpec.lockedRefs ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean)
  );

  const rawAllowed =
    params.allowedRefs ??
    fixSpec?.allowedRefs ??
    profiles.map((p) => p.ref).filter((r) => r.trim().toLowerCase() !== sweptLoadLower);

  const valueEditableRefs = rawAllowed.filter((r) => {
    const low = r.trim().toLowerCase();
    return profileByLower.has(low) && !lockedLower.has(low);
  });

  const { priorityRefs, preferredDirectionByRef } = deriveSensitivityGuidance(params);
  const priorityOrder = new Map<string, number>();
  priorityRefs.forEach((r, i) => priorityOrder.set(r.trim().toLowerCase(), i));

  // Build specUpgradeRefs: valueEditableRefs + explicit allowed*ByRef + top sensitive active tolerance passive refs
  const specUpgradeSet = new Set<string>(valueEditableRefs.map((r) => r.trim().toLowerCase()));
  for (const ref of [
    ...Object.keys(paretoSpec.allowedTolerancesByRef ?? {}),
    ...Object.keys(paretoSpec.allowedDielectricsByRef ?? {}),
    ...Object.keys(paretoSpec.allowedTc1ByRef ?? {}),
  ]) {
    const low = ref.trim().toLowerCase();
    if (profileByLower.has(low) && !lockedLower.has(low)) specUpgradeSet.add(low);
  }

  const autoTolExtras = (effectiveSpec.tolerances ?? [])
    .map((t) => t.ref?.trim())
    .filter((r): r is string => Boolean(r))
    .map((r) => r.toLowerCase())
    .filter(
      (low) =>
        profileByLower.has(low) &&
        !lockedLower.has(low) &&
        low !== sweptLoadLower &&
        !specUpgradeSet.has(low)
    )
    .sort((a, b) => {
      const pa = priorityOrder.get(a);
      const pb = priorityOrder.get(b);
      if (pa !== undefined || pb !== undefined) {
        return (pa ?? Number.MAX_SAFE_INTEGER) - (pb ?? Number.MAX_SAFE_INTEGER);
      }
      // Without sensitivity, prioritize capacitors (dielectric upgrades) before other resistors
      const ka = profileByLower.get(a)?.kind === "capacitor" ? 0 : 1;
      const kb = profileByLower.get(b)?.kind === "capacitor" ? 0 : 1;
      if (ka !== kb) return ka - kb;
      return compareCanonicalRef(a, b);
    });

  // Cap auto-added non-editable tolerance refs to top 2 so budget stays focused on active bottlenecks
  for (const low of autoTolExtras.slice(0, 2)) {
    specUpgradeSet.add(low);
  }
  const specUpgradeRefs = [...specUpgradeSet]
    .map((low) => profileByLower.get(low)!.ref)
    .sort((a, b) => {
      const aEditable = valueEditableRefs.some((r) => r.toLowerCase() === a.toLowerCase()) ? 0 : 1;
      const bEditable = valueEditableRefs.some((r) => r.toLowerCase() === b.toLowerCase()) ? 0 : 1;
      if (aEditable !== bEditable) return aEditable - bEditable;
      const pa = priorityOrder.get(a.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      const pb = priorityOrder.get(b.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return compareCanonicalRef(a, b);
    });

  // Subcircuit-scoped joint tolerance refs (prevents unrelated subcircuits in multi-stage schematics)
  const scopedJointSet = new Set<string>();
  const explicitJointRefs = params.effectiveJointSpec?.worstCaseSearch?.refs;
  if (explicitJointRefs !== undefined && explicitJointRefs.length > 0) {
    for (const r of explicitJointRefs) scopedJointSet.add(r.trim().toLowerCase());
  } else {
    for (const tol of effectiveSpec.tolerances ?? []) {
      if (tol.ref !== undefined) {
        const low = tol.ref.trim().toLowerCase();
        if (profileByLower.has(low) && low !== sweptLoadLower) scopedJointSet.add(low);
      }
    }
  }
  for (const r of specUpgradeRefs) {
    const low = r.trim().toLowerCase();
    if (low !== sweptLoadLower) scopedJointSet.add(low);
  }
  const scopedJointRefs =
    scopedJointSet.size > 0
      ? [...scopedJointSet]
          .map((low) => profileByLower.get(low)?.ref ?? low)
          .sort(compareCanonicalRef)
      : undefined;

  // Active component group for consistent baseline cost denominator
  const groupRefSet = new Set<string>([
    ...(scopedJointRefs ?? []).map((r) => r.trim().toLowerCase()),
    ...specUpgradeRefs.map((r) => r.trim().toLowerCase()),
  ]);
  const groupProfiles =
    groupRefSet.size > 0
      ? profiles.filter((p) => groupRefSet.has(p.ref.trim().toLowerCase()))
      : profiles;

  const baselineCostGroup = toBaselineCostInputs(groupProfiles);
  const baselineCost = estimateBomDeltaCost(
    baselineCostGroup,
    [],
    paretoSpec.costOverrides
  );
  const costBasis = createParetoCostBasis(paretoSpec.costOverrides);

  // Drift-partitioned cache map: isolates caches whenever tc1Ppm or dielectric overrides differ
  const driftBucketCaches = new Map<string, Map<string, JointEvaluationOutcome>>();
  const getBucketCache = (driftKey: string): Map<string, JointEvaluationOutcome> => {
    let bucket = driftBucketCaches.get(driftKey);
    if (!bucket) {
      bucket = new Map<string, JointEvaluationOutcome>();
      if (driftKey === "") {
        const seedCase = (c: CaseEvaluation): void => {
          if (c.status === "unknown") return;
          const key = canonicalJointPointKey(
            c.parameters.temperatureC,
            c.parameters.supplyScale,
            c.parameters.componentValues
          );
          if (!bucket!.has(key)) bucket!.set(key, caseEvalToOutcome(c));
        };
        seedCase(params.nominal);
        for (const c of params.corners?.cases ?? []) seedCase(c);
      }
      driftBucketCaches.set(driftKey, bucket);
    }
    return bucket;
  };

  // Baseline reference evaluation
  let baselineReference: ParetoBaselineReference;
  if (evaluationMode === "joint-worst-case") {
    const existingWcs = params.jointAnalysis?.worstCaseSearch;
    if (
      existingWcs !== undefined &&
      existingWcs.worstCase.worstMargin !== undefined &&
      Number.isFinite(existingWcs.worstCase.worstMargin)
    ) {
      const alpha =
        existingWcs.safetyRadius.status === "safe-in-box"
          ? 1
          : existingWcs.safetyRadius.alpha;
      const passesAll = existingWcs.converged && existingWcs.worstCase.status === "pass";
      baselineReference = Object.freeze({
        passesAll,
        passRate: passesAll ? 1 : alpha !== undefined ? Math.max(0, Math.min(0.99, alpha)) : 0,
        worstMargin: existingWcs.worstCase.worstMargin,
        ...(alpha !== undefined && Number.isFinite(alpha) ? { safetyRadiusAlpha: alpha } : {}),
        estimatedBomDeltaUsd: 0 as const,
        relativeCostIndex: 1 as const,
        baselineComponentGroupUsd: baselineCost.baselineComponentGroupUsd,
      });
    } else {
      const baseStats = await evaluateCandidateJoint(
        params,
        "pareto-baseline",
        effectiveSpec,
        params.baseComponentValueOverrides ?? {},
        { isolateDiagnostics: true },
        scopedJointRefs,
        getBucketCache("")
      );
      baselineReference = Object.freeze({
        passesAll: baseStats.passesAll,
        passRate: baseStats.passRate,
        worstMargin: baseStats.worstMargin ?? Number.NEGATIVE_INFINITY,
        ...(baseStats.safetyRadiusAlpha !== undefined
          ? { safetyRadiusAlpha: baseStats.safetyRadiusAlpha }
          : {}),
        estimatedBomDeltaUsd: 0 as const,
        relativeCostIndex: 1 as const,
        baselineComponentGroupUsd: baselineCost.baselineComponentGroupUsd,
      });
    }
  } else {
    const cornerCases = params.corners?.cases ?? [params.nominal];
    const passed = cornerCases.filter((c) => c.status === "pass").length;
    let worstMargin = Infinity;
    for (const c of cornerCases) {
      if (c.worstMargin !== undefined && Number.isFinite(c.worstMargin) && c.worstMargin < worstMargin) {
        worstMargin = c.worstMargin;
      }
    }
    baselineReference = Object.freeze({
      passesAll: cornerCases.length > 0 && passed === cornerCases.length,
      passRate: cornerCases.length > 0 ? passed / cornerCases.length : 0,
      worstMargin: Number.isFinite(worstMargin) ? worstMargin : 0,
      estimatedBomDeltaUsd: 0 as const,
      relativeCostIndex: 1 as const,
      baselineComponentGroupUsd: baselineCost.baselineComponentGroupUsd,
    });
  }

  // Two-stage reactive evaluation loop
  const evaluated: EvaluatedParetoCandidate[] = [];
  const evaluatedKeys = new Set<string>();
  const layer1ByRef = new Map<string, Array<{ val: number; cand: EvaluatedParetoCandidate }>>();
  let evalIndex = 0;

  const evaluateOneSpec = async (candSpec: ParetoCandidateSpec): Promise<EvaluatedParetoCandidate | undefined> => {
    if (signal?.aborted || evaluated.length >= maxEvaluations) return undefined;
    if (evaluatedKeys.has(candSpec.key)) return undefined;
    evaluatedKeys.add(candSpec.key);
    evalIndex += 1;

    const mergedOverrides: Record<string, number> = {
      ...(params.baseComponentValueOverrides ?? {}),
    };
    for (const choice of candSpec.choices) {
      mergedOverrides[choice.ref] = choice.candidateValue;
    }

    const compileOverrides = buildCandidateCompileOverrides(candSpec.choices, profileByLower);
    const candidateSpec = buildCandidateSimSpec(
      effectiveSpec,
      candSpec.choices,
      profileByLower,
      evaluationMode,
      resolvedLoadRef
    );

    const candidateId = `pareto-c${String(evalIndex).padStart(3, "0")}`;
    let stats: CandidateEvalStats;
    try {
      stats =
        evaluationMode === "joint-worst-case"
          ? await evaluateCandidateJoint(
              params,
              candidateId,
              candidateSpec,
              mergedOverrides,
              compileOverrides,
              scopedJointRefs,
              getBucketCache(canonicalDriftBucketKey(compileOverrides))
            )
          : await evaluateCandidateCorners(
              params,
              candidateSpec,
              mergedOverrides,
              compileOverrides
            );
    } catch (error: unknown) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        return undefined;
      }
      stats = {
        isUnknown: true,
        passesAll: false,
        passRate: 0,
        evaluationsUsed: 0,
        rejectionReason: error instanceof Error ? error.message : String(error),
      };
    }

    const record = buildEvaluatedParetoRecord(
      params,
      candidateId,
      candSpec,
      stats,
      baselineCostGroup,
      profileByLower,
      series
    );
    evaluated.push(record);
    return record;
  };

  const hasStage2Space =
    paretoSpec.allowToleranceUpgrade !== false ||
    paretoSpec.allowDielectricUpgrade !== false ||
    paretoSpec.allowTc1Upgrade === true ||
    paretoSpec.allowedTolerancesByRef !== undefined ||
    paretoSpec.allowedDielectricsByRef !== undefined ||
    paretoSpec.allowedTc1ByRef !== undefined ||
    maxChanges >= 2;

  // Stage 1: Layer 1 (value-only) candidates
  const stage1Limit = hasStage2Space
    ? Math.max(2, Math.min(8, Math.floor(maxEvaluations * 0.4)))
    : maxEvaluations;

  const layer1Specs = generateValueOnlyCandidateSpecs({
    profiles,
    allowedRefs: valueEditableRefs,
    series,
    ...(boundsByRef !== undefined ? { boundsByRef } : {}),
    maxNeighbors,
    paretoSpec: { ...paretoSpec, maxChanges },
    priorityRefs,
    preferredDirectionByRef,
    maxCandidates: stage1Limit,
  });

  for (const candSpec of layer1Specs) {
    if (signal?.aborted || evaluated.length >= stage1Limit || evaluated.length >= maxEvaluations) {
      break;
    }
    const rec = await evaluateOneSpec(candSpec);
    if (rec && candSpec.choices.length === 1) {
      const ch = candSpec.choices[0]!;
      const low = ch.ref.trim().toLowerCase();
      const arr = layer1ByRef.get(low) ?? [];
      arr.push({ val: ch.candidateValue, cand: rec });
      layer1ByRef.set(low, arr);
    }
  }

  // Stage 1b: Immediate ±1 local refinement around the best Stage-1 anchor of primary editable ref
  if (!signal?.aborted && evaluated.length < maxEvaluations && valueEditableRefs.length > 0) {
    const primaryRefLow = valueEditableRefs[0]!.trim().toLowerCase();
    const primaryProf = profileByLower.get(primaryRefLow);
    const primaryHits = [...(layer1ByRef.get(primaryRefLow) ?? [])].sort((a, b) =>
      compareLayer1Score(a.cand, b.cand)
    );
    const bestHit = primaryHits[0];
    if (primaryProf && bestHit && !bestHit.cand.isUnknown) {
      const bounds =
        boundsByRef !== undefined
          ? Object.entries(boundsByRef).find(
              ([k]) => k.trim().toLowerCase() === primaryRefLow
            )?.[1]
          : undefined;
      const localNeighbors = findNeighborSeriesValues(bestHit.val, series, {
        maxPerSide: 1,
        includeNominal: false,
        ...(bounds?.min !== undefined ? { min: bounds.min } : {}),
        ...(bounds?.max !== undefined ? { max: bounds.max } : {}),
      });
      for (const nv of localNeighbors) {
        if (signal?.aborted || evaluated.length >= maxEvaluations) break;
        if (isSameNum(nv, primaryProf.originalValue)) continue;
        const choice: ParetoComponentChoice = {
          ref: primaryProf.ref,
          candidateValue: nv,
          series,
          tolerance: primaryProf.originalTolerance,
          ...(primaryProf.originalTc1Ppm !== undefined
            ? { tc1Ppm: primaryProf.originalTc1Ppm }
            : {}),
          ...(primaryProf.originalDielectric !== undefined
            ? { dielectric: primaryProf.originalDielectric }
            : {}),
          ...(primaryProf.footprint !== undefined ? { footprint: primaryProf.footprint } : {}),
          tc1UpgradeSource: "none",
        };
        const key = canonicalParetoChoiceKey([choice]);
        if (evaluatedKeys.has(key)) continue;
        const refineSpec: ParetoCandidateSpec = Object.freeze({
          key,
          layer: 1 as const,
          valueOnly: true,
          choices: Object.freeze([choice]),
          summary: `${primaryProf.ref}: ${formatStandardValue(primaryProf.originalValue, primaryProf.target.unit)} -> ${formatStandardValue(nv, primaryProf.target.unit)}`,
        });
        const rec = await evaluateOneSpec(refineSpec);
        if (rec) {
          const arr = layer1ByRef.get(primaryRefLow) ?? [];
          arr.push({ val: nv, cand: rec });
          layer1ByRef.set(primaryRefLow, arr);
        }
      }
    }
  }

  // Extract top Stage-1 anchor nominal values per editable ref
  const anchorValuesByRef: Record<string, readonly number[]> = {};
  for (const [low, hits] of layer1ByRef.entries()) {
    const prof = profileByLower.get(low);
    if (!prof) continue;
    const sorted = [...hits].sort((a, b) => compareLayer1Score(a.cand, b.cand));
    const vals: number[] = [];
    for (const h of sorted) {
      if (!h.cand.isUnknown && !vals.some((v) => isSameNum(v, h.val))) {
        vals.push(h.val);
        if (vals.length >= 2) break;
      }
    }
    if (vals.length > 0) {
      anchorValuesByRef[prof.ref] = vals;
    }
  }

  // Stage 2: Layers 2, 3, 4 (precision/tc1 upgrades, dielectric/tol upgrades, multi-component combinations)
  const stage2Candidates =
    hasStage2Space && !signal?.aborted
      ? generateUpgradeAndMultiChangeCandidateSpecs(
          {
            profiles,
            allowedRefs: valueEditableRefs,
            specUpgradeRefs,
            series,
            ...(boundsByRef !== undefined ? { boundsByRef } : {}),
            maxNeighbors,
            paretoSpec: { ...paretoSpec, maxChanges },
            priorityRefs,
            anchorValuesByRef,
            maxCandidates: Math.max(0, maxEvaluations - evaluated.length) + 8,
          },
          evaluatedKeys
        )
      : [];

  let unEvaluatedRemaining = 0;
  for (let i = 0; i < stage2Candidates.length; i++) {
    if (signal?.aborted || evaluated.length >= maxEvaluations) {
      unEvaluatedRemaining = stage2Candidates.length - i;
      break;
    }
    await evaluateOneSpec(stage2Candidates[i]!);
  }

  const budgetExhausted =
    evaluated.length >= maxEvaluations && (unEvaluatedRemaining > 0 || layer1Specs.length >= stage1Limit);

  const paretoResult = computeParetoFrontier(evaluated, {
    evaluationMode,
    preferredObjective,
    costBasis,
    baselineReference,
    budgetExhausted,
    evaluatedCandidates: evaluated.length,
  });

  // Map Pareto frontier to backward-compatible FixProposal
  const mapSolutionToFixCandidate = (
    sol: (typeof paretoResult.frontier)[number],
    rank: number
  ): FixCandidateEvaluation => {
    const passCount = sol.passedCases ?? (sol.passesAll ? 1 : 0);
    const totalCount = sol.totalCases ?? 1;
    const statuses = Array.from({ length: totalCount }, (_, i) =>
      i < passCount ? ("pass" as const) : ("fail" as const)
    );
    const maxRelativeChange = sol.changeSet.changes.reduce(
      (max, entry) => Math.max(max, Math.abs(entry.relativeChange)),
      0
    );
    return Object.freeze({
      rank,
      passesAllCorners: sol.passesAll,
      changeCount: sol.changeCount,
      maxRelativeChange: Number(maxRelativeChange.toFixed(9)),
      totalRelativeChange: sol.totalRelativeChange,
      worstMargin: sol.worstMargin,
      cornerYield: computeYieldStats(statuses),
      failedCornerIds: sol.passesAll ? [] : [sol.worstLimitId ?? "joint-worst-case"],
      changeSet: sol.changeSet,
    });
  };

  const mappedCandidates = paretoResult.frontier.map((sol, idx) =>
    mapSolutionToFixCandidate(sol, idx + 1)
  );
  const selectedIdx = paretoResult.selectedSolutionId
    ? paretoResult.frontier.findIndex((s) => s.id === paretoResult.selectedSolutionId)
    : 0;
  const bestCandidate =
    mappedCandidates.length > 0
      ? mappedCandidates[selectedIdx >= 0 ? selectedIdx : 0]
      : undefined;

  const feasible = paretoResult.frontier.length > 0;
  if (!feasible) {
    params.diagnostics.push(
      createDiagnostic({
        code: "NO_FEASIBLE_FIX",
        severity: "warning",
        stage: "fix",
        message:
          paretoResult.failureReason ??
          "Pareto multi-objective optimization found no feasible solution passing all constraints.",
        suggestion:
          "Increase paretoBudget / maxChanges, allow precision/dielectric upgrades, or relax lockedRefs / boundsByRef.",
        details: {
          series,
          evaluatedCandidates: paretoResult.evaluatedCandidates,
          unknownRejectedCount: paretoResult.unknownRejectedCount,
          allowedRefs: valueEditableRefs,
        },
      })
    );
  }

  return Object.freeze({
    feasible,
    series,
    allowedRefs: Object.freeze([...valueEditableRefs]),
    evaluatedCandidates: paretoResult.evaluatedCandidates,
    ...(bestCandidate !== undefined ? { bestCandidate } : {}),
    candidates: Object.freeze(mappedCandidates),
    readOnlyGuaranteed: true as const,
    ...(paretoResult.failureReason !== undefined ? { failureReason: paretoResult.failureReason } : {}),
    pareto: paretoResult,
  });
}
