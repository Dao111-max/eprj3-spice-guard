import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  DEFAULT_OAT_PERTURBATION_RATIO,
  computeOatSensitivity,
  confirmTopSensitivityReplay,
  createFailedCaseEvaluation,
  createNominalPlan,
  evaluateCase,
  expandCornerPlans,
  generateMonteCarloPlans,
  rankSensitivity,
  resolveLoadResistorRef,
  searchParameterBoundary,
  summarizeCasesToCornerSummary,
  summarizeCasesToMonteCarloSummary,
  type CornerPlanExpansionResult,
  type MonteCarloMetricSample,
  type MonteCarloPlanResult,
  type SensitivityComponentMeta,
} from "../analysis/index.js";
import {
  countDiagnosticsBySeverity,
  createDiagnostic,
  hasErrorDiagnostics,
  validateSimSpec,
  type AnalysisExitCode,
  type AnalysisResult,
  type AnalysisStatus,
  type BoundarySearchResult,
  type BoundarySearchSpec,
  type CaseEvaluation,
  type CircuitIR,
  type ComponentIR,
  type CornerSummary,
  type Diagnostic,
  type FixComponentBoundsSpec,
  type FixProposal,
  type FixSeries,
  type JointAnalysisResult,
  type JointAnalysisSpec,
  type LimitMetric,
  type MissingModelTemplate,
  type MonteCarloSummary,
  type ParetoObjective,
  type ParetoOptimizationSpec,
  type ParsedQuantity,
  type ProbeWaveformBundle,
  type QuantityUnit,
  type ReportComponentMeta,
  type ReproducibleNetlist,
  type RunManifest,
  type RunManifestModelProvenance,
  type RunManifestNetlistRecord,
  type SamplePlan,
  type SensitivityRanking,
  type SimSpec,
  type ValidationSummary,
} from "../core/index.js";
import { compareCanonicalRef } from "../fixer/index.js";
import { decideAnalysis } from "./analysis-status.js";
import { runFixProposalSearch } from "./fix-evaluator.js";
import {
  resolveEffectiveJointSpec,
  runJointAnalysisStage,
  validateJointAnalysisCrossReferences,
  validateJointAnalysisOptions,
} from "./joint-runner.js";
import {
  resolveEffectiveParetoSpec,
  runParetoOptimization,
  validateParetoCrossReferences,
  validateParetoOptions,
  type PlanCompileOverrides,
} from "./pareto-runner.js";
import {
  loadEprj3Manifest,
  parseEprj3Project,
  type LoadedManifest,
} from "../parser/index.js";
import { compileToNetlist, type CompileResult } from "../spice/compile.js";
import {
  SpiceSimulationError,
  type SpiceSimulationResult,
  type SpiceSolver,
} from "../spice/types.js";
import {
  preflightValidate,
  type PreflightValidationResult,
} from "../spice/validate.js";
import { createWasmSpiceSolver } from "../spice/wasm-solver.js";
import {
  AnalysisWaveformCollector,
  renderHtmlReport,
  writeHtmlReport,
} from "../render/index.js";

const DEFAULT_MAX_EXPORTED_FAILED_NETLISTS = 25;
const DEFAULT_ENGINE_LABEL = "eecircuit-engine (ngspice WASM)";

export interface AnalyzeProjectOptions {
  readonly specPath?: string;
  readonly spec?: SimSpec;
  readonly outDir?: string;
  readonly htmlPath?: string;
  readonly captureWaveforms?: boolean;
  readonly mcSamples?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly maxCornerCases?: number;
  readonly maxMonteCarloSamples?: number;
  readonly loadRef?: string;
  readonly componentValueOverrides?: Readonly<Record<string, number>>;
  readonly boundarySearches?: readonly BoundarySearchSpec[];
  readonly jointAnalysis?: boolean | JointAnalysisSpec;
  readonly jointBudget?: number;
  readonly runSensitivity?: boolean;
  readonly oatPerturbationRatio?: number;
  readonly proposeFixes?: boolean;
  readonly allowedRefs?: readonly string[];
  readonly fixSeries?: FixSeries;
  readonly fixMaxNeighbors?: number;
  readonly fixMaxChanges?: number;
  readonly fixMaxEvaluations?: number;
  readonly pareto?: boolean | ParetoOptimizationSpec;
  readonly paretoObjective?: ParetoObjective;
  readonly paretoBudget?: number;
  readonly signal?: AbortSignal;
  readonly solverFactory?: () => SpiceSolver;
}

export interface ProposeFixesOptions {
  readonly specPath?: string;
  readonly spec?: SimSpec;
  readonly allowedRefs?: readonly string[];
  readonly series?: FixSeries;
  readonly boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>;
  readonly maxNeighbors?: number;
  readonly maxChanges?: number;
  readonly maxEvaluations?: number;
  readonly maxCornerCases?: number;
  readonly loadRef?: string;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly solverFactory?: () => SpiceSolver;
}

export interface ProposeFixesResult {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly status: AnalysisStatus;
  readonly exitCode: AnalysisExitCode;
  readonly solverCalls: number;
  readonly projectPath: string;
  readonly specPath?: string;
  readonly inputDigest?: string;
  readonly validation: ValidationSummary;
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly baselineNominal?: CaseEvaluation;
  readonly baselineCorners?: CornerSummary;
  readonly fixProposal?: FixProposal;
  readonly diagnostics: readonly Diagnostic[];
}

function getToolVersion(): string {
  const candidateUrls = [
    new URL("../../package.json", import.meta.url),
    new URL("../package.json", import.meta.url),
  ];
  for (const url of candidateUrls) {
    try {
      const parsed = JSON.parse(readFileSync(url, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // Try next relative path
    }
  }
  return "0.1.0";
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function canonicalizeForJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForJson(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const val = record[key];
      if (val !== undefined) {
        out[key] = canonicalizeForJson(val);
      }
    }
    return out;
  }
  return value;
}

function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeForJson(value));
}

export async function hashProjectFiles(
  manifest: LoadedManifest
): Promise<Readonly<Record<string, string>>> {
  const entries = new Map<string, string>();
  entries.set(manifest.manifestRelativePath, manifest.manifestPath);
  for (const cfg of manifest.configs) {
    entries.set(cfg.relativePath, cfg.absolutePath);
  }
  for (const sheet of manifest.sheets) {
    entries.set(sheet.relativePath, sheet.absolutePath);
  }

  const sortedPaths = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const projectFiles: Record<string, string> = {};
  for (const relPath of sortedPaths) {
    const absPath = entries.get(relPath)!;
    const content = await readFile(absPath);
    projectFiles[relPath] = sha256Hex(content);
  }
  return projectFiles;
}

export async function computeProjectDigests(
  manifest: LoadedManifest,
  effectiveSpec: SimSpec,
  componentValueOverrides?: Readonly<Record<string, number>>
): Promise<{
  readonly projectFiles: Readonly<Record<string, string>>;
  readonly specDigest: string;
  readonly inputDigest: string;
}> {
  const projectFiles = await hashProjectFiles(manifest);
  const specDigest = sha256Hex(canonicalJsonStringify(effectiveSpec));
  const hasOverrides =
    componentValueOverrides !== undefined && Object.keys(componentValueOverrides).length > 0;
  const inputDigest = sha256Hex(
    canonicalJsonStringify(
      hasOverrides
        ? { projectFiles, specDigest, componentValueOverrides }
        : { projectFiles, specDigest }
    )
  );
  return { projectFiles, specDigest, inputDigest };
}

function attachSpecLocation(
  diagnostics: readonly Diagnostic[],
  specFile: string
): Diagnostic[] {
  return diagnostics.map((diag) =>
    diag.location !== undefined
      ? diag
      : createDiagnostic({
          code: diag.code,
          severity: diag.severity,
          stage: diag.stage,
          message: diag.message,
          location: { file: specFile },
          ...(diag.suggestion !== undefined ? { suggestion: diag.suggestion } : {}),
          ...(diag.ref !== undefined ? { ref: diag.ref } : {}),
          ...(diag.net !== undefined ? { net: diag.net } : {}),
          ...(diag.caseId !== undefined ? { caseId: diag.caseId } : {}),
          ...(diag.details !== undefined ? { details: diag.details } : {}),
        })
  );
}

function buildValidationSummary(
  circuitIr: CircuitIR | undefined,
  diagnostics: readonly Diagnostic[],
  missingModelTemplates: readonly MissingModelTemplate[],
  specValidated: boolean,
  netlistCompiled: boolean
): ValidationSummary {
  const counts = countDiagnosticsBySeverity(diagnostics);
  return {
    sheetCount: circuitIr?.project.sheets.length ?? 0,
    componentCount: circuitIr?.components.length ?? 0,
    netCount: circuitIr?.nets.length ?? 0,
    unconnectedPinCount: circuitIr?.unconnectedPins.length ?? 0,
    errorCount: counts.error,
    warningCount: counts.warning,
    infoCount: counts.info,
    missingModelCount: missingModelTemplates.length,
    specValidated,
    netlistCompiled,
  };
}

interface PreflightGateInput {
  readonly projectPath: string;
  readonly spec?: SimSpec;
  readonly specPath?: string;
  readonly mcSamples?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly maxCornerCases?: number;
  readonly maxMonteCarloSamples?: number;
  readonly loadRef?: string;
  readonly componentValueOverrides?: Readonly<Record<string, number>>;
  readonly boundarySearches?: readonly BoundarySearchSpec[];
  readonly jointAnalysis?: boolean | JointAnalysisSpec;
  readonly jointBudget?: number;
  readonly allowedRefs?: readonly string[];
  readonly boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>;
  readonly fixMaxNeighbors?: number;
  readonly fixMaxChanges?: number;
  readonly fixMaxEvaluations?: number;
  readonly pareto?: boolean | ParetoOptimizationSpec;
  readonly paretoObjective?: ParetoObjective;
  readonly paretoBudget?: number;
  readonly oatPerturbationRatio?: number;
  readonly expandMonteCarlo: boolean;
}

type PreflightGateResult =
  | {
      readonly ok: false;
      readonly projectName?: string;
      readonly validation: ValidationSummary;
      readonly missingModelTemplates: readonly MissingModelTemplate[];
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: true;
      readonly sourceIr: CircuitIR;
      readonly circuitIr: CircuitIR;
      readonly effectiveSpec: SimSpec;
      readonly preflight: PreflightValidationResult;
      readonly dryRunCompile: CompileResult;
      readonly validation: ValidationSummary;
      readonly missingModelTemplates: readonly MissingModelTemplate[];
      readonly diagnostics: Diagnostic[];
      readonly resolvedLoadRef?: string;
      readonly componentValueOverrides?: Readonly<Record<string, number>>;
      readonly cornerExpansion?: Extract<CornerPlanExpansionResult, { ok: true }>;
      readonly mcPlanResult?: Extract<MonteCarloPlanResult, { ok: true }>;
      readonly effectiveJointSpec?: JointAnalysisSpec;
      readonly effectiveParetoSpec?: ParetoOptimizationSpec;
      readonly concurrency: number;
    };

function validatePositiveIntegerOption(
  value: number | undefined,
  name: string,
  diagnostics: Diagnostic[]
): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "${name}" must be a positive integer >= 1 (got ${String(value)}).`,
        suggestion: `Provide an integer >= 1 for ${name}.`,
      })
    );
  }
}

function validateExtraBoundarySearches(
  searches: readonly BoundarySearchSpec[] | undefined,
  diagnostics: Diagnostic[]
): void {
  if (!searches) return;
  for (let i = 0; i < searches.length; i++) {
    const item = searches[i];
    if (!item) continue;
    const prefix = `options.boundarySearches[${i}]`;
    if (item.parameter.kind === "component" && item.parameter.ref.trim().length === 0) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SCHEMA",
          severity: "error",
          stage: "spec",
          message: `${prefix}.parameter.ref must be a non-empty component designator.`,
        })
      );
    }
    if (!Number.isFinite(item.min) || !Number.isFinite(item.max) || item.min >= item.max) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "spec",
          message: `${prefix} requires finite min < max (got min=${String(item.min)}, max=${String(item.max)}).`,
        })
      );
    }
    if (
      item.coarseSteps !== undefined &&
      (!Number.isInteger(item.coarseSteps) || item.coarseSteps < 1)
    ) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "spec",
          message: `${prefix}.coarseSteps must be an integer >= 1 (got ${String(item.coarseSteps)}).`,
        })
      );
    }
    if (
      item.relativeTolerance !== undefined &&
      (!Number.isFinite(item.relativeTolerance) ||
        item.relativeTolerance <= 0 ||
        item.relativeTolerance >= 1)
    ) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "spec",
          message: `${prefix}.relativeTolerance must be finite and in (0, 1) (got ${String(item.relativeTolerance)}).`,
        })
      );
    }
    if (
      item.maxEvaluations !== undefined &&
      (!Number.isInteger(item.maxEvaluations) || item.maxEvaluations < 2)
    ) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "spec",
          message: `${prefix}.maxEvaluations must be an integer >= 2 (got ${String(item.maxEvaluations)}).`,
        })
      );
    }
  }
}

function validateW3CrossReferences(
  circuitIr: CircuitIR,
  spec: SimSpec | undefined,
  input: PreflightGateInput,
  diagnostics: Diagnostic[]
): void {
  const componentByRefLower = new Map<string, ComponentIR>();
  for (const comp of circuitIr.components) {
    componentByRefLower.set(comp.ref.trim().toLowerCase(), comp);
  }

  const requireComponent = (rawRef: string, section: string): void => {
    const clean = rawRef.trim();
    if (!clean || !componentByRefLower.has(clean.toLowerCase())) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: clean || rawRef,
          message: `${section} references unknown component "${rawRef}" not present in schematic.`,
          suggestion: `Use an existing schematic component designator (available: ${
            circuitIr.components.map((c) => c.ref).join(", ") || "none"
          }).`,
          details: { section, ref: rawRef },
        })
      );
    }
  };

  let explicitLoadRefMissing = false;
  if (input.loadRef !== undefined) {
    const clean = input.loadRef.trim();
    if (!clean || !componentByRefLower.has(clean.toLowerCase())) {
      explicitLoadRefMissing = true;
      requireComponent(input.loadRef, "options.loadRef");
    }
  }
  if (spec?.corners?.loadRef !== undefined) {
    const clean = spec.corners.loadRef.trim();
    if (!clean || !componentByRefLower.has(clean.toLowerCase())) {
      explicitLoadRefMissing = true;
      requireComponent(spec.corners.loadRef, "corners.loadRef");
    }
  }

  if (
    spec !== undefined &&
    spec.corners?.loadOhm !== undefined &&
    spec.corners.loadOhm.length > 0 &&
    !explicitLoadRefMissing
  ) {
    const resolvedLoad = resolveLoadResistorRef(circuitIr, spec, input.loadRef);
    if (resolvedLoad === undefined) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          message:
            "corners.loadOhm sweep is configured, but no load resistor could be resolved in the schematic.",
          suggestion: "Specify corners.loadRef explicitly with a valid schematic resistor designator.",
          details: { section: "corners.loadOhm" },
        })
      );
    }
  }

  for (const entry of spec?.corners?.componentExtrema ?? []) {
    requireComponent(entry.ref, "corners.componentExtrema");
  }

  for (const bs of spec?.boundarySearch ?? []) {
    if (bs.parameter.kind === "component") {
      requireComponent(bs.parameter.ref, "boundarySearch.parameter.ref");
    }
  }
  for (const bs of input.boundarySearches ?? []) {
    if (bs.parameter.kind === "component") {
      requireComponent(bs.parameter.ref, "options.boundarySearches.parameter.ref");
    }
  }

  for (const ref of spec?.fix?.allowedRefs ?? []) {
    requireComponent(ref, "fix.allowedRefs");
  }
  for (const ref of input.allowedRefs ?? []) {
    requireComponent(ref, "options.allowedRefs");
  }

  for (const ref of Object.keys(spec?.fix?.recommendedToleranceByRef ?? {})) {
    requireComponent(ref, "fix.recommendedToleranceByRef");
  }
  if (spec?.fix?.boundsByRef) {
    for (const ref of Object.keys(spec.fix.boundsByRef)) {
      requireComponent(ref, "fix.boundsByRef");
    }
  }
  if (input.boundsByRef) {
    for (const ref of Object.keys(input.boundsByRef)) {
      requireComponent(ref, "options.boundsByRef");
    }
  }
  if (input.componentValueOverrides) {
    for (const ref of Object.keys(input.componentValueOverrides)) {
      requireComponent(ref, "options.componentValueOverrides");
    }
  }
}

function validateComponentValueOverridesOptions(
  overrides: Readonly<Record<string, number>> | undefined,
  diagnostics: Diagnostic[]
): void {
  if (!overrides) return;
  const seenLower = new Map<string, string>();
  for (const [rawRef, val] of Object.entries(overrides)) {
    const cleanRef = rawRef.trim();
    const lower = cleanRef.toLowerCase();
    if (lower.length > 0) {
      const existing = seenLower.get(lower);
      if (existing !== undefined) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "spec",
            ref: cleanRef,
            message: `options.componentValueOverrides contains duplicate component reference "${rawRef}" (conflicts with "${existing}").`,
            suggestion: "Specify each component designator at most once in options.componentValueOverrides.",
          })
        );
      } else {
        seenLower.set(lower, rawRef);
      }
    }
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "spec",
          ref: cleanRef || rawRef,
          message: `options.componentValueOverrides["${rawRef}"] must be a finite positive number > 0 (got ${String(val)}).`,
          suggestion: `Provide a finite positive numeric value (in base SI units) for "${rawRef}".`,
        })
      );
    }
  }
}

function normalizeComponentValueOverrides(
  circuitIr: CircuitIR,
  overrides: Readonly<Record<string, number>> | undefined
): Readonly<Record<string, number>> | undefined {
  if (!overrides) {
    return undefined;
  }
  const componentByRefLower = new Map<string, ComponentIR>();
  for (const comp of circuitIr.components) {
    componentByRefLower.set(comp.ref.trim().toLowerCase(), comp);
  }
  const entries: Array<readonly [string, number]> = [];
  const seenLower = new Set<string>();
  for (const [rawRef, val] of Object.entries(overrides)) {
    const lower = rawRef.trim().toLowerCase();
    if (!lower || seenLower.has(lower)) {
      continue;
    }
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
      continue;
    }
    const comp = componentByRefLower.get(lower);
    if (!comp) {
      continue;
    }
    seenLower.add(lower);
    entries.push([comp.ref, val] as const);
  }
  if (entries.length === 0) {
    return undefined;
  }
  entries.sort((a, b) => compareCanonicalRef(a[0], b[0]));
  const out: Record<string, number> = {};
  for (const [ref, val] of entries) {
    out[ref] = val;
  }
  return out;
}

function applyComponentValueOverridesToCircuitIr(
  ir: CircuitIR,
  overrides: Readonly<Record<string, number>>
): CircuitIR {
  const overrideByLower = new Map<string, number>();
  for (const [ref, val] of Object.entries(overrides)) {
    const key = ref.trim().toLowerCase();
    if (key && Number.isFinite(val) && val > 0) {
      overrideByLower.set(key, val);
    }
  }
  if (overrideByLower.size === 0) {
    return ir;
  }

  let changed = false;
  const components = ir.components.map((comp) => {
    const overrideVal = overrideByLower.get(comp.ref.trim().toLowerCase());
    if (overrideVal === undefined) {
      return comp;
    }
    changed = true;
    const unit: QuantityUnit =
      comp.parsedValue?.unit ??
      (comp.kind === "resistor"
        ? "ohm"
        : comp.kind === "capacitor"
          ? "F"
          : comp.kind === "inductor"
            ? "H"
            : comp.kind === "source"
              ? "V"
              : "dimensionless");
    const parsedValue: ParsedQuantity = {
      value: overrideVal,
      unit,
      syntax: comp.parsedValue?.syntax ?? "eda",
      raw: comp.parsedValue?.raw ?? comp.valueRaw,
    };
    return {
      ...comp,
      parsedValue,
    };
  });

  return changed ? { ...ir, components } : ir;
}

function mergeComponentValueOverrides(
  base: Readonly<Record<string, number>> | undefined,
  planOverrides: Readonly<Record<string, number>>
): Readonly<Record<string, number>> {
  if (base === undefined) {
    return planOverrides;
  }
  const planLower = new Set(
    Object.keys(planOverrides).map((key) => key.trim().toLowerCase())
  );
  const merged: Record<string, number> = {};
  for (const [ref, value] of Object.entries(base)) {
    if (!planLower.has(ref.trim().toLowerCase()) && Number.isFinite(value)) {
      merged[ref] = value;
    }
  }
  for (const [ref, value] of Object.entries(planOverrides)) {
    if (Number.isFinite(value)) {
      merged[ref] = value;
    }
  }
  return merged;
}

async function runPreflightGate(input: PreflightGateInput): Promise<PreflightGateResult> {
  const diagnostics: Diagnostic[] = [];
  let circuitIr: CircuitIR | undefined;
  let missingModelTemplates: readonly MissingModelTemplate[] = [];
  let validatedSpec: SimSpec | undefined;
  let effectiveSpec: SimSpec | undefined;
  let specValidated = false;
  let netlistCompiled = false;

  // 0. Validate caller options before touching anything else
  validatePositiveIntegerOption(input.concurrency, "concurrency", diagnostics);
  validatePositiveIntegerOption(input.mcSamples, "mcSamples", diagnostics);
  validatePositiveIntegerOption(input.maxCornerCases, "maxCornerCases", diagnostics);
  validatePositiveIntegerOption(input.maxMonteCarloSamples, "maxMonteCarloSamples", diagnostics);
  validatePositiveIntegerOption(input.fixMaxNeighbors, "fixMaxNeighbors", diagnostics);
  validatePositiveIntegerOption(input.fixMaxChanges, "fixMaxChanges", diagnostics);
  validatePositiveIntegerOption(input.fixMaxEvaluations, "fixMaxEvaluations", diagnostics);
  validatePositiveIntegerOption(input.jointBudget, "jointBudget", diagnostics);
  const validatedJointOption = validateJointAnalysisOptions(input.jointAnalysis, diagnostics);
  const validatedParetoOption = validateParetoOptions(
    {
      ...(input.pareto !== undefined ? { pareto: input.pareto } : {}),
      ...(input.paretoObjective !== undefined ? { paretoObjective: input.paretoObjective } : {}),
      ...(input.paretoBudget !== undefined ? { paretoBudget: input.paretoBudget } : {}),
    },
    diagnostics
  );

  if (
    input.timeoutMs !== undefined &&
    (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)
  ) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "timeoutMs" must be a finite number > 0 (got ${String(input.timeoutMs)}).`,
      })
    );
  }
  if (
    input.oatPerturbationRatio !== undefined &&
    (!Number.isFinite(input.oatPerturbationRatio) ||
      input.oatPerturbationRatio <= 0 ||
      input.oatPerturbationRatio >= 1)
  ) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "oatPerturbationRatio" must be finite and strictly in (0, 1) (got ${String(input.oatPerturbationRatio)}).`,
      })
    );
  }
  validateExtraBoundarySearches(input.boundarySearches, diagnostics);
  validateComponentValueOverridesOptions(input.componentValueOverrides, diagnostics);

  if (input.boundsByRef) {
    for (const [ref, bounds] of Object.entries(input.boundsByRef)) {
      if (bounds.min !== undefined && (!Number.isFinite(bounds.min) || bounds.min <= 0)) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "spec",
            ref,
            message: `options.boundsByRef["${ref}"].min must be a finite positive number (got ${String(bounds.min)}).`,
          })
        );
      }
      if (bounds.max !== undefined && (!Number.isFinite(bounds.max) || bounds.max <= 0)) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "spec",
            ref,
            message: `options.boundsByRef["${ref}"].max must be a finite positive number (got ${String(bounds.max)}).`,
          })
        );
      }
      if (
        bounds.min !== undefined &&
        bounds.max !== undefined &&
        Number.isFinite(bounds.min) &&
        Number.isFinite(bounds.max) &&
        bounds.min > bounds.max
      ) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "spec",
            ref,
            message: `options.boundsByRef["${ref}"] requires min <= max (got min=${bounds.min}, max=${bounds.max}).`,
          })
        );
      }
    }
  }

  // 1. Parse .eprj3 project manifest, schematic streams, and topology
  const parseResult = await parseEprj3Project(input.projectPath);
  diagnostics.push(...parseResult.diagnostics);
  if (parseResult.circuitIr !== undefined) {
    circuitIr = parseResult.circuitIr;
  }

  // 2. Load and validate required SimSpec
  if (input.spec !== undefined) {
    const specResult = validateSimSpec(input.spec);
    diagnostics.push(...specResult.diagnostics);
    if (specResult.ok && specResult.spec !== undefined) {
      validatedSpec = specResult.spec;
      specValidated = true;
    }
  } else if (input.specPath !== undefined) {
    const resolvedSpecPath = resolve(input.specPath);
    let rawText: string | undefined;
    try {
      rawText = await readFile(resolvedSpecPath, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SCHEMA",
          severity: "error",
          stage: "spec",
          location: { file: input.specPath },
          message: `Failed to read SimSpec file "${input.specPath}": ${message}`,
          suggestion: "Check that the --spec file path exists and is readable.",
        })
      );
    }

    if (rawText !== undefined) {
      let parsedJson: unknown;
      let jsonOk = false;
      try {
        parsedJson = JSON.parse(rawText.replace(/^\uFEFF/, ""));
        jsonOk = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SCHEMA",
            severity: "error",
            stage: "spec",
            location: { file: input.specPath },
            message: `Invalid JSON in SimSpec file "${input.specPath}": ${message}`,
            suggestion: "Fix JSON syntax errors in the SimSpec file and re-run analyze.",
          })
        );
      }

      if (jsonOk) {
        const specResult = validateSimSpec(parsedJson);
        diagnostics.push(...attachSpecLocation(specResult.diagnostics, input.specPath));
        if (specResult.ok && specResult.spec !== undefined) {
          validatedSpec = specResult.spec;
          specValidated = true;
        }
      }
    }
  } else {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SCHEMA",
        severity: "error",
        stage: "spec",
        message: "Missing required SimSpec: provide options.spec or --spec <json>.",
        suggestion: "Pass --spec <path-to-sim-spec.json> when running analyze.",
      })
    );
  }

  // Apply mcSamples override when valid
  if (validatedSpec !== undefined) {
    if (input.mcSamples !== undefined) {
      if (Number.isInteger(input.mcSamples) && input.mcSamples >= 1) {
        if (validatedSpec.monteCarlo === undefined) {
          diagnostics.push(
            createDiagnostic({
              code: "INVALID_SPEC_SEMANTICS",
              severity: "error",
              stage: "spec",
              message:
                "Option \"mcSamples\" was provided, but SimSpec.monteCarlo is not configured.",
              suggestion: "Configure monteCarlo in SimSpec or omit --mc-samples.",
            })
          );
        } else {
          const overridden: SimSpec = {
            ...validatedSpec,
            monteCarlo: {
              ...validatedSpec.monteCarlo,
              samples: input.mcSamples,
            },
          };
          const recheck = validateSimSpec(overridden);
          diagnostics.push(
            ...(input.specPath !== undefined
              ? attachSpecLocation(recheck.diagnostics, input.specPath)
              : recheck.diagnostics)
          );
          if (recheck.ok && recheck.spec !== undefined) {
            effectiveSpec = recheck.spec;
          }
        }
      }
    } else {
      effectiveSpec = validatedSpec;
    }
  }

  // 3. Preflight validation + W3 cross-references + dry-run netlist compile + plan pre-expansion
  let effectiveCircuitIr: CircuitIR | undefined;
  let normalizedOverrides: Readonly<Record<string, number>> | undefined;
  let preflight: PreflightValidationResult | undefined;
  let dryRunCompile: CompileResult | undefined;
  let resolvedLoadRef: string | undefined;
  let cornerExpansion: Extract<CornerPlanExpansionResult, { ok: true }> | undefined;
  let mcPlanResult: Extract<MonteCarloPlanResult, { ok: true }> | undefined;
  let effectiveJointSpec: JointAnalysisSpec | undefined;
  let effectiveParetoSpec: ParetoOptimizationSpec | undefined;

  if (circuitIr !== undefined) {
    normalizedOverrides = normalizeComponentValueOverrides(
      circuitIr,
      input.componentValueOverrides
    );
    effectiveCircuitIr =
      normalizedOverrides !== undefined
        ? applyComponentValueOverridesToCircuitIr(circuitIr, normalizedOverrides)
        : circuitIr;

    preflight = preflightValidate(effectiveCircuitIr, effectiveSpec);
    diagnostics.push(...preflight.diagnostics);
    missingModelTemplates = preflight.missingModelTemplates;

    validateW3CrossReferences(effectiveCircuitIr, effectiveSpec, input, diagnostics);
    const preLoadRef =
      effectiveSpec !== undefined
        ? resolveLoadResistorRef(effectiveCircuitIr, effectiveSpec, input.loadRef)
        : undefined;
    if (effectiveSpec !== undefined && (typeof input.jointAnalysis !== "object" || validatedJointOption !== undefined)) {
      effectiveJointSpec = resolveEffectiveJointSpec(effectiveSpec, validatedJointOption, effectiveCircuitIr, preLoadRef, input.jointBudget);
      validateJointAnalysisCrossReferences(effectiveCircuitIr, effectiveSpec, effectiveJointSpec, diagnostics, normalizedOverrides);
    }
    if (effectiveSpec !== undefined && (typeof input.pareto !== "object" || validatedParetoOption !== undefined)) {
      effectiveParetoSpec = resolveEffectiveParetoSpec(
        effectiveSpec,
        validatedParetoOption,
        input.paretoObjective,
        input.paretoBudget,
        diagnostics
      );
      validateParetoCrossReferences(
        effectiveCircuitIr,
        effectiveSpec,
        effectiveParetoSpec,
        {
          ...(input.allowedRefs !== undefined ? { allowedRefs: input.allowedRefs } : {}),
          ...(preLoadRef !== undefined ? { resolvedLoadRef: preLoadRef } : {}),
        },
        diagnostics
      );
    }

    if (effectiveSpec !== undefined && !hasErrorDiagnostics(diagnostics)) {
      dryRunCompile = compileToNetlist(effectiveCircuitIr, effectiveSpec, {
        preflightResult: preflight,
        ...(normalizedOverrides !== undefined
          ? { componentValueOverrides: normalizedOverrides }
          : {}),
      });
      const newCompileDiagnostics = dryRunCompile.diagnostics.slice(preflight.diagnostics.length);
      diagnostics.push(...newCompileDiagnostics);
      netlistCompiled = dryRunCompile.ok && dryRunCompile.netlist !== undefined;
    }

    if (effectiveSpec !== undefined && !hasErrorDiagnostics(diagnostics)) {
      resolvedLoadRef = resolveLoadResistorRef(effectiveCircuitIr, effectiveSpec, input.loadRef);

      if (effectiveSpec.corners !== undefined) {
        const expanded = expandCornerPlans(circuitIr, effectiveSpec, {
          ...(input.maxCornerCases !== undefined ? { maxCases: input.maxCornerCases } : {}),
          ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
          ...(normalizedOverrides !== undefined ? { nominalOverrides: normalizedOverrides } : {}),
        });
        if (!expanded.ok) {
          diagnostics.push(expanded.diagnostic);
        } else {
          cornerExpansion = expanded;
        }
      }

      if (input.expandMonteCarlo && effectiveSpec.monteCarlo !== undefined) {
        const generated = generateMonteCarloPlans(effectiveCircuitIr, effectiveSpec.monteCarlo, {
          ...(input.maxMonteCarloSamples !== undefined
            ? { maxSamples: input.maxMonteCarloSamples }
            : {}),
          ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
          ...(normalizedOverrides !== undefined ? { nominalOverrides: normalizedOverrides } : {}),
        });
        if (!generated.ok) {
          diagnostics.push(generated.diagnostic);
        } else {
          mcPlanResult = generated;
        }
      }
    }
  }

  const validation = buildValidationSummary(
    effectiveCircuitIr ?? circuitIr,
    diagnostics,
    missingModelTemplates,
    specValidated,
    netlistCompiled
  );

  if (
    hasErrorDiagnostics(diagnostics) ||
    circuitIr === undefined ||
    effectiveCircuitIr === undefined ||
    effectiveSpec === undefined ||
    preflight === undefined ||
    dryRunCompile === undefined ||
    !dryRunCompile.ok
  ) {
    const parsedProjectName = (effectiveCircuitIr ?? circuitIr)?.project.name;
    return {
      ok: false,
      ...(parsedProjectName !== undefined ? { projectName: parsedProjectName } : {}),
      validation,
      missingModelTemplates,
      diagnostics,
    };
  }

  return {
    ok: true,
    sourceIr: circuitIr,
    circuitIr: effectiveCircuitIr,
    effectiveSpec,
    preflight,
    dryRunCompile,
    validation,
    missingModelTemplates,
    diagnostics,
    ...(resolvedLoadRef !== undefined ? { resolvedLoadRef } : {}),
    ...(normalizedOverrides !== undefined ? { componentValueOverrides: normalizedOverrides } : {}),
    ...(cornerExpansion !== undefined ? { cornerExpansion } : {}),
    ...(mcPlanResult !== undefined ? { mcPlanResult } : {}),
    ...(effectiveJointSpec !== undefined ? { effectiveJointSpec } : {}),
    ...(effectiveParetoSpec !== undefined ? { effectiveParetoSpec } : {}),
    concurrency: input.concurrency ?? 1,
  };
}

class SolverPool {
  private readonly concurrency: number;
  private readonly solverFactory: () => SpiceSolver;
  private readonly solvers: SpiceSolver[] = [];
  private readonly idle: SpiceSolver[] = [];
  private readonly waiters: Array<(solver: SpiceSolver) => void> = [];
  private disposed = false;

  public constructor(concurrency: number, solverFactory: () => SpiceSolver) {
    this.concurrency = Math.max(1, Math.floor(concurrency));
    this.solverFactory = solverFactory;
  }

  public async acquire(): Promise<SpiceSolver> {
    if (this.disposed) {
      throw new Error("SolverPool has already been disposed.");
    }
    const available = this.idle.pop();
    if (available !== undefined) {
      return available;
    }
    if (this.solvers.length < this.concurrency) {
      const created = this.solverFactory();
      this.solvers.push(created);
      return created;
    }
    return new Promise<SpiceSolver>((resolveWaiter) => {
      this.waiters.push(resolveWaiter);
    });
  }

  public release(solver: SpiceSolver): void {
    if (this.disposed) {
      return;
    }
    const nextWaiter = this.waiters.shift();
    if (nextWaiter !== undefined) {
      nextWaiter(solver);
    } else {
      this.idle.push(solver);
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    const toDispose = [...this.solvers];
    this.solvers.length = 0;
    this.idle.length = 0;
    this.waiters.length = 0;
    await Promise.allSettled(toDispose.map((solver) => solver.dispose()));
  }
}

interface ExecutionContext {
  readonly circuitIr: CircuitIR;
  readonly effectiveSpec: SimSpec;
  readonly preflight: PreflightValidationResult;
  readonly baseComponentValueOverrides?: Readonly<Record<string, number>>;
  readonly pool: SolverPool;
  readonly concurrency: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly diagnostics: Diagnostic[];
  readonly onCaseSolved?: (
    caseEval: CaseEvaluation,
    simResult: SpiceSimulationResult,
    compiled: CompileResult
  ) => void;
  solverCalls: number;
  peakMemoryBytes: number;
  cancelled: boolean;
  cancelDiagEmitted: boolean;
  hadTimeout: boolean;
}

function trackMemory(ctx: ExecutionContext): void {
  const rss = process.memoryUsage().rss;
  if (rss > ctx.peakMemoryBytes) {
    ctx.peakMemoryBytes = rss;
  }
}

function isRunCancelled(ctx: ExecutionContext): boolean {
  return ctx.cancelled || ctx.signal?.aborted === true;
}

function recordCancellation(ctx: ExecutionContext, caseId?: string, detail?: string): void {
  ctx.cancelled = true;
  if (!ctx.cancelDiagEmitted) {
    ctx.cancelDiagEmitted = true;
    ctx.diagnostics.push(
      createDiagnostic({
        code: "ANALYSIS_CANCELLED",
        severity: "error",
        stage: "solve",
        ...(caseId !== undefined ? { caseId } : {}),
        message: detail ?? "Analysis was cancelled via AbortSignal.",
      })
    );
  }
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function executeSinglePlan(
  ctx: ExecutionContext,
  plan: SamplePlan,
  compileOverrides?: PlanCompileOverrides
): Promise<CaseEvaluation> {
  const isolateDiags = compileOverrides?.isolateDiagnostics === true;
  const diagSink = isolateDiags ? [] : ctx.diagnostics;

  if (isRunCancelled(ctx)) {
    recordCancellation(ctx, plan.id);
    return createFailedCaseEvaluation(plan, ctx.effectiveSpec.limits, {
      code: "CANCELLED",
      message: "Analysis cancelled before case execution.",
    });
  }

  const compiled = compileToNetlist(ctx.circuitIr, ctx.effectiveSpec, {
    preflightResult: ctx.preflight,
    temperatureC: plan.temperatureC,
    supplyScale: plan.supplyScale,
    componentValueOverrides: mergeComponentValueOverrides(
      ctx.baseComponentValueOverrides,
      plan.componentValues
    ),
    ...(compileOverrides?.componentTc1Overrides !== undefined
      ? { componentTc1Overrides: compileOverrides.componentTc1Overrides }
      : {}),
    ...(compileOverrides?.componentDielectricOverrides !== undefined
      ? { componentDielectricOverrides: compileOverrides.componentDielectricOverrides }
      : {}),
    title: `${ctx.circuitIr.project.name} [${plan.id}]`,
  });

  if (!compiled.ok || compiled.netlist === undefined) {
    const newDiags = compiled.diagnostics.slice(ctx.preflight.diagnostics.length);
    for (const diag of newDiags) {
      diagSink.push(
        createDiagnostic({
          code: diag.code,
          severity: diag.severity,
          stage: diag.stage,
          caseId: plan.id,
          message: diag.message,
          ...(diag.suggestion !== undefined ? { suggestion: diag.suggestion } : {}),
          ...(diag.location !== undefined ? { location: diag.location } : {}),
          ...(diag.ref !== undefined ? { ref: diag.ref } : {}),
          ...(diag.net !== undefined ? { net: diag.net } : {}),
          ...(diag.details !== undefined ? { details: diag.details } : {}),
        })
      );
    }
    const reason =
      newDiags.map((d) => d.message).join(" ") ||
      `Failed to compile SPICE netlist for case "${plan.id}".`;
    return createFailedCaseEvaluation(plan, ctx.effectiveSpec.limits, {
      code: "COMPILE_ERROR",
      message: reason,
    });
  }

  const solver = await ctx.pool.acquire();
  try {
    if (isRunCancelled(ctx)) {
      recordCancellation(ctx, plan.id);
      return createFailedCaseEvaluation(plan, ctx.effectiveSpec.limits, {
        code: "CANCELLED",
        message: "Analysis cancelled before solver execution.",
      });
    }

    ctx.solverCalls += 1;
    const t0 = performance.now();
    const simResult = await solver.run(compiled.netlist, {
      ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    const durationMs = Math.max(0, performance.now() - t0);
    trackMemory(ctx);

    const evaluated = evaluateCase(plan, simResult, ctx.effectiveSpec.limits, {
      nodeMap: compiled.nodeMap,
      durationMs,
    });

    for (const lim of evaluated.limits) {
      if (lim.status === "unknown") {
        diagSink.push(
          createDiagnostic({
            code: "METRIC_EXTRACTION_FAILED",
            severity: "error",
            stage: "analysis",
            caseId: plan.id,
            message: `Metric extraction failed for limit "${lim.limitId}" (${lim.probe}): ${
              lim.reason ?? "unknown metric error"
            }`,
            details: { limitId: lim.limitId, probe: lim.probe, metric: lim.metric },
          })
        );
      }
    }

    if (!isolateDiags) {
      ctx.onCaseSolved?.(evaluated, simResult, compiled);
    }
    return evaluated;
  } catch (error: unknown) {
    trackMemory(ctx);
    const message = error instanceof Error ? error.message : String(error);

    if (error instanceof SpiceSimulationError) {
      if (error.code === "CANCELLED" || ctx.signal?.aborted) {
        recordCancellation(ctx, plan.id, message);
      } else if (error.code === "INIT_TIMEOUT" || error.code === "RUN_TIMEOUT") {
        if (!isolateDiags) ctx.hadTimeout = true;
        diagSink.push(
          createDiagnostic({
            code: "SOLVER_TIMEOUT",
            severity: "error",
            stage: "solve",
            caseId: plan.id,
            message,
            details: { solverErrorCode: error.code },
          })
        );
      } else {
        diagSink.push(
          createDiagnostic({
            code: "SOLVER_ERROR",
            severity: "error",
            stage: "solve",
            caseId: plan.id,
            message,
            details: {
              solverErrorCode: error.code,
              ...(error.errors.length > 0 ? { errors: error.errors } : {}),
            },
          })
        );
      }

      return createFailedCaseEvaluation(plan, ctx.effectiveSpec.limits, {
        code: error.code,
        message,
      });
    }

    if (ctx.signal?.aborted || isAbortLikeError(error)) {
      recordCancellation(ctx, plan.id, message);
      return createFailedCaseEvaluation(plan, ctx.effectiveSpec.limits, {
        code: "CANCELLED",
        message,
      });
    }

    diagSink.push(
      createDiagnostic({
        code: "SOLVER_ERROR",
        severity: "error",
        stage: "solve",
        caseId: plan.id,
        message,
      })
    );
    return createFailedCaseEvaluation(plan, ctx.effectiveSpec.limits, {
      code: "SOLVER_ERROR",
      message,
    });
  } finally {
    ctx.pool.release(solver);
  }
}

async function runPlansBatch(
  ctx: ExecutionContext,
  plans: readonly SamplePlan[],
  compileOverrides?: PlanCompileOverrides
): Promise<CaseEvaluation[]> {
  const results = new Array<CaseEvaluation | undefined>(plans.length);
  if (plans.length === 0) {
    return [];
  }

  const workerCount = Math.min(ctx.concurrency, plans.length);
  let cursor = 0;

  const workerLoop = async (): Promise<void> => {
    while (true) {
      if (isRunCancelled(ctx)) {
        break;
      }
      const index = cursor++;
      if (index >= plans.length) {
        break;
      }
      const plan = plans[index]!;
      results[index] = await executeSinglePlan(ctx, plan, compileOverrides);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

  return plans.map((plan, index) => {
    const existing = results[index];
    if (existing !== undefined) {
      return existing;
    }
    recordCancellation(ctx, plan.id);
    return createFailedCaseEvaluation(plan, ctx.effectiveSpec.limits, {
      code: "CANCELLED",
      message: "Analysis cancelled before case execution.",
    });
  });
}

function collectComponentNets(ir: CircuitIR, comp: ComponentIR): readonly string[] {
  const netSet = new Set<string>();
  for (const pin of comp.pins) {
    if (pin.connection === "connected" && pin.netName?.trim()) {
      netSet.add(pin.netName.trim());
    }
  }
  const compRefLower = comp.ref.trim().toLowerCase();
  for (const net of ir.nets) {
    const attached = net.pins.some(
      (p) => p.uniqueId === comp.uniqueId || p.ref.trim().toLowerCase() === compRefLower
    );
    if (attached && net.name.trim()) {
      netSet.add(net.name.trim());
    }
  }
  return [...netSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function collectSensitivityComponents(ir: CircuitIR): SensitivityComponentMeta[] {
  const metas: SensitivityComponentMeta[] = [];
  for (const comp of ir.components) {
    if (
      comp.kind !== "resistor" &&
      comp.kind !== "capacitor" &&
      comp.kind !== "inductor"
    ) {
      continue;
    }
    const nominalValue = comp.parsedValue?.value;
    if (nominalValue === undefined || !Number.isFinite(nominalValue) || nominalValue <= 0) {
      continue;
    }
    metas.push({
      ref: comp.ref,
      uniqueId: comp.uniqueId,
      nominalValue,
      nets: collectComponentNets(ir, comp),
    });
  }
  metas.sort((a, b) => compareCanonicalRef(a.ref, b.ref));
  return metas;
}

function collectModelProvenance(dryRunCompile: CompileResult): readonly RunManifestModelProvenance[] {
  const seenRefs = new Set<string>();
  const items: RunManifestModelProvenance[] = [];

  for (const entry of Object.values(dryRunCompile.elementMap)) {
    if (entry.uniqueId.startsWith("spec:source:")) {
      continue;
    }
    const key = entry.ref.trim().toLowerCase();
    if (!key || seenRefs.has(key)) {
      continue;
    }
    seenRefs.add(key);

    const record: {
      ref: string;
      modelId?: string;
      tc1Ppm?: number;
      tc1Source?: RunManifestModelProvenance["tc1Source"];
      dielectric?: RunManifestModelProvenance["dielectric"];
      dielectricSource?: RunManifestModelProvenance["dielectricSource"];
    } = {
      ref: entry.ref,
    };
    if (entry.modelId !== undefined) record.modelId = entry.modelId;
    if (entry.tc1Ppm !== undefined) record.tc1Ppm = entry.tc1Ppm;
    if (entry.tc1Source !== undefined) record.tc1Source = entry.tc1Source;
    if (entry.dielectric !== undefined) record.dielectric = entry.dielectric;
    if (entry.dielectricSource !== undefined) record.dielectricSource = entry.dielectricSource;
    items.push(record);
  }

  items.sort((a, b) => compareCanonicalRef(a.ref, b.ref));
  return items;
}

function inferBoundaryUnit(
  spec: BoundarySearchSpec,
  component: ComponentIR | undefined
): string | undefined {
  if (spec.parameter.kind === "temperature") {
    return "°C";
  }
  if (spec.parameter.kind === "supplyScale") {
    return "x";
  }
  const unit = component?.parsedValue?.unit;
  if (unit === "ohm") return "Ω";
  if (unit === "F") return "F";
  if (unit === "H") return "H";
  if (component?.kind === "resistor") return "Ω";
  if (component?.kind === "capacitor") return "F";
  if (component?.kind === "inductor") return "H";
  return undefined;
}


function sanitizeCaseFileName(caseId: string): string {
  const cleaned = caseId.replace(/[^A-Za-z0-9_.-]+/g, "_");
  return cleaned.length > 0 ? cleaned : "case";
}

function annotateCaseWithNetlist(
  caseEval: CaseEvaluation,
  netlistByCaseId: ReadonlyMap<string, string>
): CaseEvaluation {
  const netlistFile = netlistByCaseId.get(caseEval.id);
  if (netlistFile === undefined) {
    return caseEval;
  }
  return {
    ...caseEval,
    netlistFile,
  };
}

function findAttributeCaseInsensitive(
  attrs: Readonly<Record<string, string>>,
  candidates: readonly string[]
): string | undefined {
  const byLower = new Map<string, string>();
  for (const [key, val] of Object.entries(attrs)) {
    const trimmed = val.trim();
    if (trimmed.length > 0) {
      byLower.set(key.trim().toLowerCase(), trimmed);
    }
  }
  for (const candidate of candidates) {
    const hit = byLower.get(candidate.toLowerCase());
    if (hit !== undefined) {
      return hit;
    }
  }
  return undefined;
}

function extractComponentMetaByRef(
  ir: CircuitIR
): Readonly<Record<string, ReportComponentMeta>> | undefined {
  const entries: Array<readonly [string, ReportComponentMeta]> = [];
  for (const comp of ir.components) {
    const lcscPart = findAttributeCaseInsensitive(comp.attributes, [
      "Supplier Part",
      "LCSC Part",
      "LCSC",
    ]);
    const deviceName = comp.deviceName?.trim() || undefined;
    const footprint = comp.footprint?.trim() || undefined;
    if (lcscPart === undefined && deviceName === undefined && footprint === undefined) {
      continue;
    }
    entries.push([
      comp.ref,
      {
        ...(lcscPart !== undefined ? { lcscPart } : {}),
        ...(deviceName !== undefined ? { deviceName } : {}),
        ...(footprint !== undefined ? { footprint } : {}),
      },
    ]);
  }
  if (entries.length === 0) {
    return undefined;
  }
  entries.sort((a, b) => compareCanonicalRef(a[0], b[0]));
  const out: Record<string, ReportComponentMeta> = {};
  for (const [ref, meta] of entries) {
    out[ref] = meta;
  }
  return out;
}

function selectOverallWorstCase(
  corners: CornerSummary | undefined,
  monteCarlo: MonteCarloSummary | undefined
): CaseEvaluation | undefined {
  const sweepCases: CaseEvaluation[] = [
    ...(corners?.cases ?? []),
    ...(monteCarlo?.cases ?? []),
  ];
  let worstCase: CaseEvaluation | undefined;
  for (const c of sweepCases) {
    if (c.worstMargin !== undefined && Number.isFinite(c.worstMargin)) {
      if (
        worstCase === undefined ||
        c.worstMargin < (worstCase.worstMargin ?? Number.POSITIVE_INFINITY)
      ) {
        worstCase = c;
      }
    }
  }
  return worstCase;
}

function collectRepresentativeNetlists(
  circuitIr: CircuitIR,
  effectiveSpec: SimSpec,
  preflight: PreflightValidationResult,
  nominal: CaseEvaluation | undefined,
  corners: CornerSummary | undefined,
  monteCarlo: MonteCarloSummary | undefined,
  baseComponentValueOverrides?: Readonly<Record<string, number>>
): readonly ReproducibleNetlist[] {
  const selected: Array<{
    readonly caseEval: CaseEvaluation;
    readonly role: ReproducibleNetlist["role"];
  }> = [];
  const seen = new Set<string>();
  const add = (caseEval: CaseEvaluation | undefined, role: ReproducibleNetlist["role"]): void => {
    if (!caseEval || seen.has(caseEval.id)) return;
    seen.add(caseEval.id);
    selected.push({ caseEval, role });
  };

  add(nominal, "nominal");
  add(selectOverallWorstCase(corners, monteCarlo), "worst");

  const netlists: ReproducibleNetlist[] = [];
  for (const entry of selected) {
    const plan = entry.caseEval.parameters;
    const compiled = compileToNetlist(circuitIr, effectiveSpec, {
      preflightResult: preflight,
      temperatureC: plan.temperatureC,
      supplyScale: plan.supplyScale,
      componentValueOverrides: mergeComponentValueOverrides(
        baseComponentValueOverrides,
        plan.componentValues
      ),
      title: `${circuitIr.project.name} [${plan.id}]`,
    });
    if (!compiled.ok || compiled.netlist === undefined) {
      continue;
    }
    netlists.push({
      caseId: plan.id,
      role: entry.role,
      content: `${compiled.netlist}\n`,
    });
  }
  return netlists;
}

async function exportReproducibilityNetlists(
  outDir: string,
  circuitIr: CircuitIR,
  effectiveSpec: SimSpec,
  preflight: PreflightValidationResult,
  nominal: CaseEvaluation | undefined,
  corners: CornerSummary | undefined,
  monteCarlo: MonteCarloSummary | undefined,
  baseComponentValueOverrides?: Readonly<Record<string, number>>
): Promise<{
  readonly exportedNetlists: readonly RunManifestNetlistRecord[];
  readonly netlistByCaseId: ReadonlyMap<string, string>;
  readonly reproducibleNetlists: readonly ReproducibleNetlist[];
}> {
  const netlistsDir = join(outDir, "netlists");
  await mkdir(netlistsDir, { recursive: true });

  const selected: Array<{
    readonly caseEval: CaseEvaluation;
    readonly role: RunManifestNetlistRecord["role"];
  }> = [];
  const selectedIds = new Set<string>();

  const addSelection = (
    caseEval: CaseEvaluation | undefined,
    role: RunManifestNetlistRecord["role"]
  ): void => {
    if (!caseEval || selectedIds.has(caseEval.id)) {
      return;
    }
    selectedIds.add(caseEval.id);
    selected.push({ caseEval, role });
  };

  // 1. Always export nominal
  addSelection(nominal, "nominal");

  // 2. Always export overall worst case from corners & Monte Carlo
  const sweepCases: CaseEvaluation[] = [
    ...(corners?.cases ?? []),
    ...(monteCarlo?.cases ?? []),
  ];
  addSelection(selectOverallWorstCase(corners, monteCarlo), "worst");

  // 3. Export failed / unknown cases (capped at 25 additional to keep bundle compact)
  let failedExports = 0;
  for (const c of sweepCases) {
    if (c.status !== "pass" && !selectedIds.has(c.id)) {
      if (failedExports >= DEFAULT_MAX_EXPORTED_FAILED_NETLISTS) {
        break;
      }
      addSelection(c, "failed");
      failedExports += 1;
    }
  }

  const exportedNetlists: RunManifestNetlistRecord[] = [];
  const netlistByCaseId = new Map<string, string>();
  const reproducibleNetlists: ReproducibleNetlist[] = [];

  for (const entry of selected) {
    const plan = entry.caseEval.parameters;
    const compiled = compileToNetlist(circuitIr, effectiveSpec, {
      preflightResult: preflight,
      temperatureC: plan.temperatureC,
      supplyScale: plan.supplyScale,
      componentValueOverrides: mergeComponentValueOverrides(
        baseComponentValueOverrides,
        plan.componentValues
      ),
      title: `${circuitIr.project.name} [${plan.id}]`,
    });
    if (!compiled.ok || compiled.netlist === undefined) {
      continue;
    }
    const fileName = `${sanitizeCaseFileName(plan.id)}.cir`;
    const relativePath = `netlists/${fileName}`;
    const content = `${compiled.netlist}\n`;
    await writeFile(join(netlistsDir, fileName), content, "utf8");
    exportedNetlists.push({
      caseId: plan.id,
      role: entry.role,
      relativePath,
    });
    netlistByCaseId.set(plan.id, relativePath);
    if (entry.role === "nominal" || entry.role === "worst") {
      reproducibleNetlists.push({
        caseId: plan.id,
        role: entry.role,
        relativePath,
        content,
      });
    }
  }

  return { exportedNetlists, netlistByCaseId, reproducibleNetlists };
}

/**
 * Runs the full SpiceGuard analysis pipeline on an EasyEDA Pro `.eprj3` project:
 * zero-solver preflight gate -> nominal -> corners -> Monte Carlo -> boundary searches ->
 * OAT/Spearman sensitivity with Top-1 replay -> optional read-only E24/E96 fix proposals ->
 * optional reproducibility bundle (`outDir`).
 */
export async function analyzeProject(
  projectPath: string,
  options: AnalyzeProjectOptions = {}
): Promise<AnalysisResult> {
  const startMs = performance.now();

  const gate = await runPreflightGate({
    projectPath,
    ...(options.spec !== undefined ? { spec: options.spec } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    ...(options.mcSamples !== undefined ? { mcSamples: options.mcSamples } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxCornerCases !== undefined ? { maxCornerCases: options.maxCornerCases } : {}),
    ...(options.maxMonteCarloSamples !== undefined
      ? { maxMonteCarloSamples: options.maxMonteCarloSamples }
      : {}),
    ...(options.loadRef !== undefined ? { loadRef: options.loadRef } : {}),
    ...(options.componentValueOverrides !== undefined
      ? { componentValueOverrides: options.componentValueOverrides }
      : {}),
    ...(options.boundarySearches !== undefined
      ? { boundarySearches: options.boundarySearches }
      : {}),
    ...(options.jointAnalysis !== undefined ? { jointAnalysis: options.jointAnalysis } : {}),
    ...(options.jointBudget !== undefined ? { jointBudget: options.jointBudget } : {}),
    ...(options.allowedRefs !== undefined ? { allowedRefs: options.allowedRefs } : {}),
    ...(options.fixMaxNeighbors !== undefined
      ? { fixMaxNeighbors: options.fixMaxNeighbors }
      : {}),
    ...(options.fixMaxChanges !== undefined ? { fixMaxChanges: options.fixMaxChanges } : {}),
    ...(options.fixMaxEvaluations !== undefined
      ? { fixMaxEvaluations: options.fixMaxEvaluations }
      : {}),
    ...(options.pareto !== undefined ? { pareto: options.pareto } : {}),
    ...(options.paretoObjective !== undefined ? { paretoObjective: options.paretoObjective } : {}),
    ...(options.paretoBudget !== undefined ? { paretoBudget: options.paretoBudget } : {}),
    ...(options.oatPerturbationRatio !== undefined
      ? { oatPerturbationRatio: options.oatPerturbationRatio }
      : {}),
    expandMonteCarlo: true,
  });

  if (!gate.ok) {
    const invalidResult: AnalysisResult = {
      specStatus: "unknown",
      completeness: "incomplete",
      incompleteReasons: ["Preflight failed."],
      schemaVersion: 1,
      ok: false,
      status: "invalid",
      exitCode: 2,
      solverCalls: 0,
      projectPath,
      ...(gate.projectName !== undefined ? { projectName: gate.projectName } : {}),
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      validation: gate.validation,
      missingModelTemplates: gate.missingModelTemplates,
      boundarySearches: [],
      sensitivity: [],
      diagnostics: gate.diagnostics,
    };
    if (options.htmlPath !== undefined) {
      const html = renderHtmlReport(invalidResult);
      const writtenHtmlPath = await writeHtmlReport(options.htmlPath, html);
      return {
        ...invalidResult,
        htmlReportPath: writtenHtmlPath,
      };
    }
    return invalidResult;
  }

  const {
    circuitIr,
    effectiveSpec,
    preflight,
    dryRunCompile,
    validation,
    missingModelTemplates,
    diagnostics,
    resolvedLoadRef,
    componentValueOverrides: normalizedOverrides,
    cornerExpansion,
    mcPlanResult,
    effectiveJointSpec,
    effectiveParetoSpec,
    concurrency,
  } = gate;

  // Compute deterministic read-only SHA-256 digests over project files & canonical SimSpec
  const loadedManifest = await loadEprj3Manifest(projectPath);
  const digests =
    loadedManifest.ok && loadedManifest.manifest !== undefined
      ? await computeProjectDigests(loadedManifest.manifest, effectiveSpec, normalizedOverrides)
      : {
          projectFiles: {} as Readonly<Record<string, string>>,
          specDigest: sha256Hex(canonicalJsonStringify(effectiveSpec)),
          inputDigest: sha256Hex(
            canonicalJsonStringify(
              normalizedOverrides !== undefined
                ? { projectPath, effectiveSpec, componentValueOverrides: normalizedOverrides }
                : { projectPath, effectiveSpec }
            )
          ),
        };

  const solverFactory =
    options.solverFactory ??
    (() =>
      createWasmSpiceSolver(
        options.timeoutMs !== undefined ? { defaultTimeoutMs: options.timeoutMs } : undefined
      ));
  const pool = new SolverPool(concurrency, solverFactory);

  const waveformCollector =
    options.captureWaveforms === false
      ? undefined
      : new AnalysisWaveformCollector(effectiveSpec.limits);
  let captureBaselineWaveforms = waveformCollector !== undefined;

  const ctx: ExecutionContext = {
    circuitIr,
    effectiveSpec,
    preflight,
    ...(normalizedOverrides !== undefined
      ? { baseComponentValueOverrides: normalizedOverrides }
      : {}),
    pool,
    concurrency,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    diagnostics,
    ...(waveformCollector !== undefined
      ? {
          onCaseSolved: (caseEval, simResult, compiled) => {
            if (!captureBaselineWaveforms) {
              return;
            }
            if (caseEval.kind === "nominal") {
              waveformCollector.recordNominal(caseEval, simResult, compiled.nodeMap);
            } else if (caseEval.kind === "corner") {
              waveformCollector.recordCorner(caseEval, simResult, compiled.nodeMap);
            }
          },
        }
      : {}),
    solverCalls: 0,
    peakMemoryBytes: process.memoryUsage().rss,
    cancelled: false,
    cancelDiagEmitted: false,
    hadTimeout: false,
  };

  const nominalPlan = createNominalPlan(circuitIr, effectiveSpec, {
    ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
    ...(normalizedOverrides !== undefined ? { componentValues: normalizedOverrides } : {}),
  });

  let nominal: CaseEvaluation | undefined;
  let corners: CornerSummary | undefined;
  let monteCarlo: MonteCarloSummary | undefined;
  const boundarySearches: BoundarySearchResult[] = [];
  const sensitivity: SensitivityRanking[] = [];
  let jointAnalysis: JointAnalysisResult | undefined;
  let fixProposal: FixProposal | undefined;

  const componentByRefLower = new Map<string, ComponentIR>();
  for (const comp of circuitIr.components) {
    componentByRefLower.set(comp.ref.trim().toLowerCase(), comp);
  }

  try {
    // 1. Nominal evaluation
    nominal = await executeSinglePlan(ctx, nominalPlan);

    // 2. Corner sweep
    if (cornerExpansion !== undefined && !isRunCancelled(ctx)) {
      const cornerCases = await runPlansBatch(ctx, cornerExpansion.plans);
      corners = summarizeCasesToCornerSummary(
        cornerExpansion.planned,
        cornerCases,
        effectiveSpec.limits
      );
    }

    // Stop baseline waveform capture before MC / boundary / sensitivity / fix-candidate sweeps
    captureBaselineWaveforms = false;

    // 3. Monte Carlo batch
    if (mcPlanResult !== undefined && !isRunCancelled(ctx)) {
      const mcCases = await runPlansBatch(ctx, mcPlanResult.plans);
      monteCarlo = summarizeCasesToMonteCarloSummary(
        {
          seed: mcPlanResult.seed,
          algorithmVersion: mcPlanResult.algorithmVersion,
          temperatureC: mcPlanResult.temperatureC,
          varyRefs: mcPlanResult.varyRefs,
        },
        mcCases,
        effectiveSpec.limits
      );
    }

    // 4. Boundary searches
    const combinedBoundarySpecs: readonly BoundarySearchSpec[] = [
      ...(effectiveSpec.boundarySearch ?? []),
      ...(options.boundarySearches ?? []),
    ];

    for (let idx = 0; idx < combinedBoundarySpecs.length; idx++) {
      const bs = combinedBoundarySpecs[idx]!;
      const comp =
        bs.parameter.kind === "component"
          ? componentByRefLower.get(bs.parameter.ref.trim().toLowerCase())
          : undefined;
      const canonicalRef =
        bs.parameter.kind === "component" ? (comp?.ref ?? bs.parameter.ref.trim()) : undefined;
      const id =
        bs.id?.trim() ||
        (bs.parameter.kind === "component"
          ? `boundary-${canonicalRef ?? bs.parameter.ref}-${idx + 1}`
          : `boundary-${bs.parameter.kind}-${idx + 1}`);
      const parameterLabel =
        bs.parameter.kind === "component"
          ? (canonicalRef ?? bs.parameter.ref.trim())
          : bs.parameter.kind === "temperature"
            ? "temperatureC"
            : "supplyScale";
      const unit = inferBoundaryUnit(bs, comp);
      let evalSeq = 0;

      const bsResult = await searchParameterBoundary(
        {
          id,
          parameterLabel,
          parameterKind: bs.parameter.kind,
          ...(canonicalRef !== undefined ? { ref: canonicalRef } : {}),
          ...(unit !== undefined ? { unit } : {}),
          ...(bs.limitId !== undefined ? { limitId: bs.limitId } : {}),
          min: bs.min,
          max: bs.max,
          ...(bs.coarseSteps !== undefined ? { coarseSteps: bs.coarseSteps } : {}),
          ...(bs.relativeTolerance !== undefined
            ? { relativeTolerance: bs.relativeTolerance }
            : {}),
          ...(bs.maxEvaluations !== undefined ? { maxEvaluations: bs.maxEvaluations } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        },
        async (value) => {
          evalSeq += 1;
          const compValues: Record<string, number> = { ...nominalPlan.componentValues };
          if (bs.parameter.kind === "component" && canonicalRef !== undefined) {
            compValues[canonicalRef] = value;
          }
          const plan: SamplePlan = {
            id: `${id}-eval-${String(evalSeq).padStart(3, "0")}`,
            kind: "boundary",
            index: evalSeq - 1,
            temperatureC:
              bs.parameter.kind === "temperature" ? value : nominalPlan.temperatureC,
            supplyScale:
              bs.parameter.kind === "supplyScale" ? value : nominalPlan.supplyScale,
            ...(nominalPlan.loadRef !== undefined ? { loadRef: nominalPlan.loadRef } : {}),
            ...(bs.parameter.kind === "component" &&
            canonicalRef !== undefined &&
            nominalPlan.loadRef !== undefined &&
            canonicalRef.toLowerCase() === nominalPlan.loadRef.toLowerCase()
              ? { loadOhm: value }
              : nominalPlan.loadOhm !== undefined
                ? { loadOhm: nominalPlan.loadOhm }
                : {}),
            componentValues: compValues,
          };

          const evalRes = await executeSinglePlan(ctx, plan);
          if (evalRes.solverErrorCode === "CANCELLED" && !options.signal?.aborted) {
            const abortErr = new Error(evalRes.errorMessage ?? "Boundary evaluation cancelled.");
            abortErr.name = "AbortError";
            throw abortErr;
          }

          if (bs.limitId !== undefined) {
            const matched = evalRes.limits.find((lim) => lim.limitId === bs.limitId);
            if (!matched) {
              return {
                status: "unknown",
                caseId: evalRes.id,
                errorMessage: `Limit "${bs.limitId}" not found in case evaluation.`,
              };
            }
            return {
              status: matched.status,
              caseId: evalRes.id,
              ...(matched.margin !== undefined ? { margin: matched.margin } : {}),
              ...(matched.reason !== undefined ? { errorMessage: matched.reason } : {}),
            };
          }

          return {
            status: evalRes.status,
            caseId: evalRes.id,
            ...(evalRes.worstMargin !== undefined ? { margin: evalRes.worstMargin } : {}),
            ...(evalRes.errorMessage !== undefined ? { errorMessage: evalRes.errorMessage } : {}),
          };
        }
      );

      boundarySearches.push(bsResult);
    }

    // 5. OAT + Spearman sensitivity attribution with Top-1 replay confirmation
    const sensitivityComponents = collectSensitivityComponents(circuitIr);
    if (
      options.runSensitivity !== false &&
      sensitivityComponents.length > 0 &&
      effectiveSpec.limits.length > 0 &&
      !isRunCancelled(ctx)
    ) {
      const oatRatio = options.oatPerturbationRatio ?? DEFAULT_OAT_PERTURBATION_RATIO;
      const oatPlans: SamplePlan[] = [];
      const oatPlanKeys: string[] = [];

      for (let cIdx = 0; cIdx < sensitivityComponents.length; cIdx++) {
        const comp = sensitivityComponents[cIdx]!;
        const plusValue = comp.nominalValue * (1 + oatRatio);
        const minusValue = comp.nominalValue * (1 - oatRatio);

        oatPlans.push({
          id: `sens-oat-${comp.ref}-plus`,
          kind: "sensitivity",
          index: cIdx * 2,
          temperatureC: nominalPlan.temperatureC,
          supplyScale: nominalPlan.supplyScale,
          componentValues: { ...nominalPlan.componentValues, [comp.ref]: plusValue },
        });
        oatPlanKeys.push(`${comp.ref}::${plusValue}`);

        oatPlans.push({
          id: `sens-oat-${comp.ref}-minus`,
          kind: "sensitivity",
          index: cIdx * 2 + 1,
          temperatureC: nominalPlan.temperatureC,
          supplyScale: nominalPlan.supplyScale,
          componentValues: { ...nominalPlan.componentValues, [comp.ref]: minusValue },
        });
        oatPlanKeys.push(`${comp.ref}::${minusValue}`);
      }

      const oatCaseEvals = await runPlansBatch(ctx, oatPlans);
      const oatCaseByKey = new Map<string, CaseEvaluation>();
      for (let i = 0; i < oatCaseEvals.length; i++) {
        const key = oatPlanKeys[i];
        const caseEval = oatCaseEvals[i];
        if (key !== undefined && caseEval !== undefined) {
          oatCaseByKey.set(key, caseEval);
        }
      }

      const canonicalRefByLower = new Map<string, string>();
      for (const comp of sensitivityComponents) {
        canonicalRefByLower.set(comp.ref.trim().toLowerCase(), comp.ref);
      }

      for (let limIdx = 0; limIdx < effectiveSpec.limits.length; limIdx++) {
        const limitSpec = effectiveSpec.limits[limIdx]!;
        const nominalLimEval = nominal.limits[limIdx];
        const metric: LimitMetric =
          nominalLimEval?.metric ??
          limitSpec.metric ??
          (effectiveSpec.analysis.kind === "ac" ? "magnitude" : "value");
        const limitId =
          nominalLimEval?.limitId ?? limitSpec.id?.trim() ?? `${limitSpec.probe}:${metric}`;

        const oatSamples = await computeOatSensitivity(
          sensitivityComponents,
          (ref, perturbedValue) => {
            const caseEval = oatCaseByKey.get(`${ref}::${perturbedValue}`);
            if (!caseEval) {
              return { reason: `Missing OAT case evaluation for "${ref}".` };
            }
            const limEval = caseEval.limits[limIdx];
            return {
              ...(limEval?.measuredValue !== undefined ? { value: limEval.measuredValue } : {}),
              caseId: caseEval.id,
              ...(limEval?.reason !== undefined
                ? { reason: limEval.reason }
                : caseEval.errorMessage !== undefined
                  ? { reason: caseEval.errorMessage }
                  : {}),
            };
          },
          {
            perturbationRatio: oatRatio,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          }
        );

        let mcSamples: MonteCarloMetricSample[] | undefined;
        if (monteCarlo !== undefined && monteCarlo.cases.length > 0) {
          mcSamples = monteCarlo.cases.map((mcCase) => {
            const normalizedParams: Record<string, number> = {};
            for (const [rawRef, val] of Object.entries(mcCase.parameters.componentValues)) {
              const canon = canonicalRefByLower.get(rawRef.trim().toLowerCase()) ?? rawRef;
              normalizedParams[canon] = val;
            }
            const limEval = mcCase.limits[limIdx];
            return {
              parameters: normalizedParams,
              ...(limEval?.measuredValue !== undefined
                ? { metricValue: limEval.measuredValue }
                : {}),
            };
          });
        }

        const ranking = rankSensitivity({
          limitId,
          probe: limitSpec.probe,
          metric,
          components: sensitivityComponents,
          oatPerturbationRatio: oatRatio,
          oatSamples,
          ...(mcSamples !== undefined ? { mcSamples } : {}),
        });

        let replayConfirmation = undefined;
        if (!isRunCancelled(ctx)) {
          let replayStep = 0;
          replayConfirmation = await confirmTopSensitivityReplay(
            ranking,
            sensitivityComponents,
            async (ref, perturbedValue) => {
              replayStep += 1;
              const replayPlan: SamplePlan = {
                id: `sens-replay-${limIdx + 1}-${ref}-${replayStep}`,
                kind: "sensitivity",
                index: replayStep - 1,
                temperatureC: nominalPlan.temperatureC,
                supplyScale: nominalPlan.supplyScale,
                componentValues: { ...nominalPlan.componentValues, [ref]: perturbedValue },
              };
              const replayEval = await executeSinglePlan(ctx, replayPlan);
              const limEval = replayEval.limits[limIdx];
              return {
                ...(limEval?.measuredValue !== undefined ? { value: limEval.measuredValue } : {}),
                caseId: replayEval.id,
                ...(limEval?.reason !== undefined
                  ? { reason: limEval.reason }
                  : replayEval.errorMessage !== undefined
                    ? { reason: replayEval.errorMessage }
                    : {}),
              };
            },
            {
              perturbationRatio: oatRatio,
              ...(nominalLimEval?.measuredValue !== undefined
                ? { baselineMetricValue: nominalLimEval.measuredValue }
                : {}),
              ...(options.signal !== undefined ? { signal: options.signal } : {}),
            }
          );
        }

        sensitivity.push(
          replayConfirmation !== undefined
            ? { ...ranking, topReplayConfirmation: replayConfirmation }
            : ranking
        );
      }
    }

    // 5b. Multi-dimensional joint analysis (worst-case search, heatmaps, conditional boundaries)
    if (effectiveJointSpec !== undefined && !isRunCancelled(ctx)) {
      jointAnalysis = await runJointAnalysisStage({
        circuitIr, effectiveSpec, jointSpec: effectiveJointSpec, nominalPlan, nominal, corners,
        ...(resolvedLoadRef !== undefined ? { resolvedLoadRef } : {}),
        ...(normalizedOverrides !== undefined ? { baseComponentValueOverrides: normalizedOverrides } : {}),
        runSingle: (plan) => executeSinglePlan(ctx, plan),
        runBatch: (plans) => runPlansBatch(ctx, plans),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    }

    // 6. Optional read-only Pareto multi-objective optimization or E24/E96 fix proposals
    if (effectiveParetoSpec !== undefined && !isRunCancelled(ctx)) {
      fixProposal = await runParetoOptimization({
        sourceIr: gate.sourceIr,
        circuitIr,
        effectiveSpec,
        paretoSpec: effectiveParetoSpec,
        nominalPlan,
        nominal,
        ...(corners !== undefined ? { corners } : {}),
        ...(sensitivity.length > 0 ? { sensitivity } : {}),
        ...(jointAnalysis !== undefined ? { jointAnalysis } : {}),
        ...(effectiveJointSpec !== undefined ? { effectiveJointSpec } : {}),
        projectPath,
        inputDigest: digests.inputDigest,
        ...(resolvedLoadRef !== undefined ? { resolvedLoadRef } : {}),
        ...(normalizedOverrides !== undefined
          ? { baseComponentValueOverrides: normalizedOverrides }
          : {}),
        ...(options.allowedRefs !== undefined ? { allowedRefs: options.allowedRefs } : {}),
        ...(options.fixSeries !== undefined ? { series: options.fixSeries } : {}),
        ...(options.fixMaxNeighbors !== undefined
          ? { maxNeighbors: options.fixMaxNeighbors }
          : {}),
        ...(options.fixMaxChanges !== undefined ? { maxChanges: options.fixMaxChanges } : {}),
        ...(options.fixMaxEvaluations !== undefined
          ? { maxEvaluations: options.fixMaxEvaluations }
          : {}),
        ...(options.maxCornerCases !== undefined
          ? { maxCornerCases: options.maxCornerCases }
          : {}),
        runSingle: (plan, overrides) => executeSinglePlan(ctx, plan, overrides),
        runBatch: (plans, overrides) => runPlansBatch(ctx, plans, overrides),
        diagnostics,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } else if (options.proposeFixes === true && !isRunCancelled(ctx)) {
      const baselineFailedCornerIds =
        corners !== undefined
          ? corners.cases.filter((c) => c.status !== "pass").map((c) => c.id)
          : nominal.status !== "pass"
            ? [nominal.id]
            : [];

      fixProposal = await runFixProposalSearch({
        ctx,
        sourceIr: gate.sourceIr,
        runPlans: plans => runPlansBatch(ctx, plans),
        projectPath,
        inputDigest: digests.inputDigest,
        ...(resolvedLoadRef !== undefined ? { resolvedLoadRef } : {}),
        ...(options.allowedRefs !== undefined ? { allowedRefs: options.allowedRefs } : {}),
        ...(options.fixSeries !== undefined ? { series: options.fixSeries } : {}),
        ...(options.fixMaxNeighbors !== undefined
          ? { maxNeighbors: options.fixMaxNeighbors }
          : {}),
        ...(options.fixMaxChanges !== undefined ? { maxChanges: options.fixMaxChanges } : {}),
        ...(options.fixMaxEvaluations !== undefined
          ? { maxEvaluations: options.fixMaxEvaluations }
          : {}),
        ...(options.maxCornerCases !== undefined
          ? { maxCornerCases: options.maxCornerCases }
          : {}),
        baselineFailedCornerIds,
      });
    }
  } finally {
    await pool.dispose();
  }

  trackMemory(ctx);

  // Determine overall status & exit code
  const primaryCases: CaseEvaluation[] = [];
  if (nominal !== undefined) primaryCases.push(nominal);
  if (corners !== undefined) primaryCases.push(...corners.cases);
  if (monteCarlo !== undefined) primaryCases.push(...monteCarlo.cases);

  const decision = decideAnalysis(primaryCases, boundarySearches, diagnostics, isRunCancelled(ctx), ctx.hadTimeout, jointAnalysis);

  // Export reproducibility bundle when outDir is requested
  let exportedNetlists: readonly RunManifestNetlistRecord[] = [];
  let reproducibleNetlists: readonly ReproducibleNetlist[] = [];
  let annotatedNominal = nominal;
  let annotatedCorners = corners;
  let annotatedMonteCarlo = monteCarlo;

  if (options.outDir !== undefined) {
    const resolvedOutDir = resolve(options.outDir);
    await mkdir(resolvedOutDir, { recursive: true });
    const exported = await exportReproducibilityNetlists(
      resolvedOutDir,
      circuitIr,
      effectiveSpec,
      preflight,
      nominal,
      corners,
      monteCarlo,
      normalizedOverrides
    );
    exportedNetlists = exported.exportedNetlists;
    reproducibleNetlists = exported.reproducibleNetlists;
    if (nominal !== undefined) {
      annotatedNominal = annotateCaseWithNetlist(nominal, exported.netlistByCaseId);
    }
    if (corners !== undefined) {
      annotatedCorners = {
        ...corners,
        cases: corners.cases.map((c) => annotateCaseWithNetlist(c, exported.netlistByCaseId)),
      };
    }
    if (monteCarlo !== undefined) {
      annotatedMonteCarlo = {
        ...monteCarlo,
        cases: monteCarlo.cases.map((c) => annotateCaseWithNetlist(c, exported.netlistByCaseId)),
      };
    }
  } else {
    reproducibleNetlists = collectRepresentativeNetlists(
      circuitIr,
      effectiveSpec,
      preflight,
      nominal,
      corners,
      monteCarlo,
      normalizedOverrides
    );
  }

  const capturedWaveforms: readonly ProbeWaveformBundle[] | undefined =
    waveformCollector !== undefined ? waveformCollector.finalize() : undefined;
  const componentMetaByRef = extractComponentMetaByRef(circuitIr);
  const resolvedOutDir = options.outDir !== undefined ? resolve(options.outDir) : undefined;
  const outDirHtmlPath = resolvedOutDir !== undefined ? join(resolvedOutDir, "report.html") : undefined;
  const explicitHtmlPath = options.htmlPath !== undefined ? resolve(options.htmlPath) : undefined;
  const finalHtmlReportPath = explicitHtmlPath ?? outDirHtmlPath;

  const createdAt = new Date().toISOString();
  const totalDurationMs = Math.max(0, Number((performance.now() - startMs).toFixed(3)));
  const manifest: RunManifest = {
    schemaVersion: 1,
    runId: `run-${digests.inputDigest.slice(0, 12)}`,
    createdAt,
    toolVersion: getToolVersion(),
    nodeVersion: process.version,
    engine: DEFAULT_ENGINE_LABEL,
    projectPath,
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    inputDigest: digests.inputDigest,
    projectFiles: digests.projectFiles,
    specDigest: digests.specDigest,
    modelProvenance: collectModelProvenance(dryRunCompile),
    ...(mcPlanResult !== undefined
      ? {
          samplingAlgorithmVersion: mcPlanResult.algorithmVersion,
          monteCarloSeed: mcPlanResult.seed,
        }
      : {}),
    concurrency,
    totalSolverCalls: ctx.solverCalls,
    totalDurationMs,
    peakMemoryBytes: Math.max(0, Math.round(ctx.peakMemoryBytes)),
    exportedNetlists,
  };

  const result: AnalysisResult = {
    schemaVersion: 1,
    ...decision,
    solverCalls: ctx.solverCalls,
    projectPath,
    ...(circuitIr.project.name ? { projectName: circuitIr.project.name } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
    ...(finalHtmlReportPath !== undefined ? { htmlReportPath: finalHtmlReportPath } : {}),
    validation,
    missingModelTemplates,
    ...(annotatedNominal !== undefined ? { nominal: annotatedNominal } : {}),
    ...(annotatedCorners !== undefined ? { corners: annotatedCorners } : {}),
    ...(annotatedMonteCarlo !== undefined ? { monteCarlo: annotatedMonteCarlo } : {}),
    boundarySearches,
    sensitivity,
    ...(jointAnalysis !== undefined ? { jointAnalysis } : {}),
    ...(fixProposal !== undefined ? { fixProposal } : {}),
    ...(capturedWaveforms !== undefined && capturedWaveforms.length > 0
      ? { waveforms: capturedWaveforms }
      : {}),
    ...(reproducibleNetlists.length > 0 ? { reproducibleNetlists } : {}),
    ...(componentMetaByRef !== undefined ? { componentMetaByRef } : {}),
    manifest,
    diagnostics,
  };

  const htmlContent =
    outDirHtmlPath !== undefined || explicitHtmlPath !== undefined
      ? renderHtmlReport(result)
      : undefined;

  if (resolvedOutDir !== undefined) {
    const cornerPlans = cornerExpansion?.plans ?? [];
    const mcPlans = mcPlanResult?.plans ?? [];
    const samplesPayload = {
      schemaVersion: 1 as const,
      inputDigest: digests.inputDigest,
      ...(mcPlanResult !== undefined
        ? {
            seed: mcPlanResult.seed,
            algorithmVersion: mcPlanResult.algorithmVersion,
          }
        : {}),
      nominal: nominalPlan,
      corners: cornerPlans,
      monteCarlo: mcPlans,
      plans: [nominalPlan, ...cornerPlans, ...mcPlans],
    };

    const writes: Array<Promise<unknown>> = [
      writeFile(
        join(resolvedOutDir, "spec.json"),
        `${JSON.stringify(effectiveSpec, null, 2)}\n`,
        "utf8"
      ),
      writeFile(
        join(resolvedOutDir, "samples.json"),
        `${JSON.stringify(samplesPayload, null, 2)}\n`,
        "utf8"
      ),
      writeFile(
        join(resolvedOutDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8"
      ),
      writeFile(
        join(resolvedOutDir, "result.json"),
        `${JSON.stringify(result, null, 2)}\n`,
        "utf8"
      ),
    ];
    if (outDirHtmlPath !== undefined && htmlContent !== undefined) {
      writes.push(writeHtmlReport(outDirHtmlPath, htmlContent));
    }
    await Promise.all(writes);
  }

  if (
    explicitHtmlPath !== undefined &&
    htmlContent !== undefined &&
    explicitHtmlPath !== outDirHtmlPath
  ) {
    await writeHtmlReport(explicitHtmlPath, htmlContent);
  }

  return result;
}

/**
 * Strictly read-only standalone E24/E96 standard-series fix search (`readOnlyGuaranteed: true`,
 * zero writes to the project directory or disk).
 */
export async function proposeFixes(
  projectPath: string,
  options: ProposeFixesOptions = {}
): Promise<ProposeFixesResult> {
  const gate = await runPreflightGate({
    projectPath,
    ...(options.spec !== undefined ? { spec: options.spec } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxCornerCases !== undefined ? { maxCornerCases: options.maxCornerCases } : {}),
    ...(options.loadRef !== undefined ? { loadRef: options.loadRef } : {}),
    ...(options.allowedRefs !== undefined ? { allowedRefs: options.allowedRefs } : {}),
    ...(options.boundsByRef !== undefined ? { boundsByRef: options.boundsByRef } : {}),
    ...(options.maxNeighbors !== undefined ? { fixMaxNeighbors: options.maxNeighbors } : {}),
    ...(options.maxChanges !== undefined ? { fixMaxChanges: options.maxChanges } : {}),
    ...(options.maxEvaluations !== undefined
      ? { fixMaxEvaluations: options.maxEvaluations }
      : {}),
    expandMonteCarlo: false,
  });

  if (!gate.ok) {
    return {
      schemaVersion: 1,
      ok: false,
      status: "invalid",
      exitCode: 2,
      solverCalls: 0,
      projectPath,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      validation: gate.validation,
      missingModelTemplates: gate.missingModelTemplates,
      diagnostics: gate.diagnostics,
    };
  }

  const {
    circuitIr,
    effectiveSpec,
    preflight,
    validation,
    missingModelTemplates,
    diagnostics,
    resolvedLoadRef,
    cornerExpansion,
    concurrency,
  } = gate;

  const loadedManifest = await loadEprj3Manifest(projectPath);
  const digests =
    loadedManifest.ok && loadedManifest.manifest !== undefined
      ? await computeProjectDigests(loadedManifest.manifest, effectiveSpec)
      : {
          projectFiles: {} as Readonly<Record<string, string>>,
          specDigest: sha256Hex(canonicalJsonStringify(effectiveSpec)),
          inputDigest: sha256Hex(canonicalJsonStringify({ projectPath, effectiveSpec })),
        };

  const solverFactory =
    options.solverFactory ??
    (() =>
      createWasmSpiceSolver(
        options.timeoutMs !== undefined ? { defaultTimeoutMs: options.timeoutMs } : undefined
      ));
  const pool = new SolverPool(concurrency, solverFactory);

  const ctx: ExecutionContext = {
    circuitIr,
    effectiveSpec,
    preflight,
    pool,
    concurrency,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    diagnostics,
    solverCalls: 0,
    peakMemoryBytes: process.memoryUsage().rss,
    cancelled: false,
    cancelDiagEmitted: false,
    hadTimeout: false,
  };

  let baselineNominal: CaseEvaluation | undefined;
  let baselineCorners: CornerSummary | undefined;
  let fixProposal: FixProposal | undefined;

  try {
    let baselineFailedCornerIds: string[] = [];
    if (cornerExpansion !== undefined) {
      const cornerCases = await runPlansBatch(ctx, cornerExpansion.plans);
      baselineCorners = summarizeCasesToCornerSummary(
        cornerExpansion.planned,
        cornerCases,
        effectiveSpec.limits
      );
      baselineFailedCornerIds = baselineCorners.cases
        .filter((c) => c.status !== "pass")
        .map((c) => c.id);
    } else {
      const nominalPlan = createNominalPlan(circuitIr, effectiveSpec, {
        ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
      });
      baselineNominal = await executeSinglePlan(ctx, nominalPlan);
      if (baselineNominal.status !== "pass") {
        baselineFailedCornerIds = [baselineNominal.id];
      }
    }

    if (!isRunCancelled(ctx)) {
      fixProposal = await runFixProposalSearch({
        ctx,
        sourceIr: gate.sourceIr,
        runPlans: plans => runPlansBatch(ctx, plans),
        projectPath,
        inputDigest: digests.inputDigest,
        ...(resolvedLoadRef !== undefined ? { resolvedLoadRef } : {}),
        ...(options.allowedRefs !== undefined ? { allowedRefs: options.allowedRefs } : {}),
        ...(options.series !== undefined ? { series: options.series } : {}),
        ...(options.boundsByRef !== undefined ? { boundsByRef: options.boundsByRef } : {}),
        ...(options.maxNeighbors !== undefined ? { maxNeighbors: options.maxNeighbors } : {}),
        ...(options.maxChanges !== undefined ? { maxChanges: options.maxChanges } : {}),
        ...(options.maxEvaluations !== undefined
          ? { maxEvaluations: options.maxEvaluations }
          : {}),
        ...(options.maxCornerCases !== undefined
          ? { maxCornerCases: options.maxCornerCases }
          : {}),
        baselineFailedCornerIds,
      });
    }
  } finally {
    await pool.dispose();
  }

  const baselineHasUnknown =
    (baselineNominal !== undefined &&
      (baselineNominal.status === "unknown" ||
        baselineNominal.limits.some((l) => l.status === "unknown"))) ||
    (baselineCorners !== undefined &&
      baselineCorners.cases.some(
        (c) => c.status === "unknown" || c.limits.some((l) => l.status === "unknown")
      ));

  let status: AnalysisStatus;
  let exitCode: AnalysisExitCode;
  let ok: boolean;

  if (isRunCancelled(ctx) || ctx.hadTimeout || baselineHasUnknown) {
    status = "incomplete";
    exitCode = 3;
    ok = false;
  } else if (fixProposal?.feasible) {
    status = "pass";
    exitCode = 0;
    ok = true;
  } else {
    status = "fail";
    exitCode = 1;
    ok = false;
  }

  return {
    schemaVersion: 1,
    ok,
    status,
    exitCode,
    solverCalls: ctx.solverCalls,
    projectPath,
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    inputDigest: digests.inputDigest,
    validation,
    missingModelTemplates,
    ...(baselineNominal !== undefined ? { baselineNominal } : {}),
    ...(baselineCorners !== undefined ? { baselineCorners } : {}),
    ...(fixProposal !== undefined ? { fixProposal } : {}),
    diagnostics,
  };
}
