import type {
  CircuitIR,
  MlccDielectric,
  PinConnectionKind,
  ProvenanceSource,
} from "./circuit-ir.js";
import type { Diagnostic, SourceLocation } from "./diagnostic.js";
import type { LimitMetric } from "./sim-spec.js";

export interface MissingModelPinInfo {
  readonly pinNumber: string;
  readonly pinName: string;
  readonly netName?: string;
  readonly connection: PinConnectionKind;
}

export interface MissingModelTemplate {
  readonly ref: string;
  readonly deviceName: string;
  readonly modelName?: string;
  readonly sheetName?: string;
  readonly location?: SourceLocation;
  readonly pins: readonly MissingModelPinInfo[];
  readonly template: string;
}

export interface ValidationSummary {
  readonly sheetCount: number;
  readonly componentCount: number;
  readonly netCount: number;
  readonly unconnectedPinCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
  readonly missingModelCount: number;
  readonly specValidated: boolean;
  readonly netlistCompiled: boolean;
}

export interface ValidationReport {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly exitCode: 0 | 2;
  readonly solverCalls: 0;
  readonly projectPath: string;
  readonly specPath?: string;
  readonly summary: ValidationSummary;
  readonly circuitIr?: CircuitIR;
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly compiledNetlistPreview?: string;
  readonly diagnostics: readonly Diagnostic[];
}

export const CASE_STATUSES = ["pass", "fail", "unknown"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export const ANALYSIS_STATUSES = ["pass", "fail", "invalid", "incomplete"] as const;
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number];

export type AnalysisExitCode = 0 | 1 | 2 | 3;

export const SAMPLE_KINDS = [
  "nominal",
  "corner",
  "monte-carlo",
  "boundary",
  "sensitivity",
  "fix",
] as const;
export type SampleKind = (typeof SAMPLE_KINDS)[number];

export interface SamplePlan {
  readonly id: string;
  readonly kind: SampleKind;
  readonly index: number;
  readonly temperatureC: number;
  readonly supplyScale: number;
  readonly loadRef?: string;
  readonly loadOhm?: number;
  readonly componentValues: Readonly<Record<string, number>>;
  readonly labels?: Readonly<Record<string, string | number | boolean>>;
}

export interface LimitEvaluation {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly status: CaseStatus;
  readonly measuredValue?: number;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: string;
  readonly margin?: number;
  readonly reason?: string;
}

export interface CaseEvaluation {
  readonly id: string;
  readonly kind: SampleKind;
  readonly index: number;
  readonly status: CaseStatus;
  readonly parameters: SamplePlan;
  readonly limits: readonly LimitEvaluation[];
  readonly worstMargin?: number;
  readonly durationMs?: number;
  readonly solverErrorCode?: string;
  readonly errorMessage?: string;
  readonly netlistFile?: string;
}

export interface YieldStats {
  readonly planned: number;
  readonly passed: number;
  readonly failed: number;
  readonly unknown: number;
  readonly evaluated: number;
  readonly effectiveYield?: number;
  readonly overallYieldLowerBound: number;
  readonly overallYieldUpperBound: number;
  readonly allPassed: boolean;
}

export interface CpkStats {
  readonly available: boolean;
  readonly value?: number;
  readonly cpu?: number;
  readonly cpl?: number;
  readonly mean?: number;
  readonly stdDev?: number;
  readonly lsl?: number;
  readonly usl?: number;
  readonly sampleCount: number;
  readonly assumptions?: readonly string[];
  readonly unavailableReason?: string;
}

export interface MetricDistributionStats {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly unit?: string;
  readonly validCount: number;
  readonly min?: number;
  readonly max?: number;
  readonly mean?: number;
  readonly stdDev?: number;
  readonly p05?: number;
  readonly p50?: number;
  readonly p95?: number;
  readonly cpk: CpkStats;
}

export interface CornerSummary {
  readonly totalPlanned: number;
  readonly yield: YieldStats;
  readonly cases: readonly CaseEvaluation[];
  readonly worstCaseId?: string;
  readonly worstMargin?: number;
  readonly metrics: readonly MetricDistributionStats[];
}

export interface MonteCarloSummary {
  readonly seed: number;
  readonly algorithmVersion: string;
  readonly temperatureC: number;
  readonly varyRefs: readonly string[];
  readonly yield: YieldStats;
  readonly cases: readonly CaseEvaluation[];
  readonly worstCaseId?: string;
  readonly worstMargin?: number;
  readonly metrics: readonly MetricDistributionStats[];
}

export const BOUNDARY_SEARCH_STATUSES = [
  "found",
  "multiple-transitions",
  "always-pass",
  "always-fail",
  "solver-failed",
  "budget-exhausted",
  "cancelled",
] as const;
export type BoundarySearchStatus = (typeof BOUNDARY_SEARCH_STATUSES)[number];

export interface BoundaryInterval {
  readonly lastPassValue: number;
  readonly firstFailValue: number;
  readonly lowerBound: number;
  readonly upperBound: number;
  readonly width: number;
  readonly relativeWidth: number;
  readonly direction: "pass-to-fail" | "fail-to-pass";
  readonly converged: boolean;
  readonly evaluationsUsed: number;
  readonly lastPassCaseId?: string;
  readonly firstFailCaseId?: string;
}

export interface BoundarySearchResult {
  readonly id: string;
  readonly parameterLabel: string;
  readonly parameterKind: "component" | "temperature" | "supplyScale" | "custom";
  readonly ref?: string;
  readonly unit?: string;
  readonly limitId?: string;
  readonly searchRange: readonly [number, number];
  readonly initialSpan: number;
  readonly targetWidth: number;
  readonly status: BoundarySearchStatus;
  readonly intervals: readonly BoundaryInterval[];
  readonly evaluationsUsed: number;
  readonly budget: number;
  readonly message?: string;
}

export const SENSITIVITY_DIRECTIONS = ["positive", "negative", "zero"] as const;
export type SensitivityDirection = (typeof SENSITIVITY_DIRECTIONS)[number];

export interface SensitivityEntry {
  readonly ref: string;
  readonly uniqueId?: string;
  readonly nets: readonly string[];
  readonly rank?: number;
  readonly oatAvailable: boolean;
  readonly oatDelta?: number;
  readonly oatNormalized?: number;
  readonly oatDirection?: SensitivityDirection;
  readonly oatReason?: string;
  readonly spearmanAvailable: boolean;
  readonly spearmanRho?: number;
  readonly spearmanDirection?: SensitivityDirection;
  readonly spearmanReason?: string;
  readonly combinedScore?: number;
  readonly tiedWith?: readonly string[];
  readonly rankConflict?: boolean;
}

export interface SensitivityReplayConfirmation {
  readonly ref: string;
  readonly perturbationRatio: number;
  readonly baselineValue: number;
  readonly perturbedValue: number;
  readonly expectedDirection: SensitivityDirection;
  readonly observedDirection: SensitivityDirection | "unknown";
  readonly confirmed: boolean;
  readonly metricDelta?: number;
  readonly caseId?: string;
  readonly reason?: string;
}

export interface SensitivityRanking {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly sampleCount: number;
  readonly oatPerturbationRatio?: number;
  readonly entries: readonly SensitivityEntry[];
  readonly topCandidates: readonly string[];
  readonly hasRankConflict: boolean;
  readonly topReplayConfirmation?: SensitivityReplayConfirmation;
}

export interface ChangeSetEntry {
  readonly ref: string;
  readonly uniqueId: string;
  readonly sheetName?: string;
  readonly file?: string;
  readonly line?: number;
  readonly property: "Value";
  readonly originalValue: number;
  readonly originalRaw: string;
  readonly candidateValue: number;
  readonly candidateFormatted: string;
  readonly series: "E24" | "E96";
  readonly relativeChange: number;
  readonly unit: "ohm" | "F" | "H";
}

export interface ChangeSet {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly projectPath: string;
  readonly inputDigest: string;
  readonly generatedAt: string;
  readonly changes: readonly ChangeSetEntry[];
  readonly readOnlyPreview: true;
}

export interface FixCandidateEvaluation {
  readonly rank: number;
  readonly passesAllCorners: boolean;
  readonly changeCount: number;
  readonly maxRelativeChange: number;
  readonly totalRelativeChange: number;
  readonly worstMargin?: number;
  readonly cornerYield: YieldStats;
  readonly failedCornerIds: readonly string[];
  readonly changeSet: ChangeSet;
}

export interface FixProposal {
  readonly feasible: boolean;
  readonly series: "E24" | "E96";
  readonly evaluatedCandidates: number;
  readonly allowedRefs: readonly string[];
  readonly bestCandidate?: FixCandidateEvaluation;
  readonly candidates: readonly FixCandidateEvaluation[];
  readonly failureReason?: string;
  readonly failedCornerIds?: readonly string[];
  readonly readOnlyGuaranteed: true;
}

export interface RunManifestModelProvenance {
  readonly ref: string;
  readonly modelId?: string;
  readonly tc1Ppm?: number;
  readonly tc1Source?: ProvenanceSource;
  readonly dielectric?: MlccDielectric;
  readonly dielectricSource?: ProvenanceSource;
}

export interface RunManifestNetlistRecord {
  readonly caseId: string;
  readonly role: "nominal" | "worst" | "failed" | "other";
  readonly relativePath: string;
}

export interface RunManifest {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly createdAt: string;
  readonly toolVersion: string;
  readonly nodeVersion: string;
  readonly engine: string;
  readonly projectPath: string;
  readonly specPath?: string;
  readonly inputDigest: string;
  readonly projectFiles: Readonly<Record<string, string>>;
  readonly specDigest?: string;
  readonly modelProvenance: readonly RunManifestModelProvenance[];
  readonly samplingAlgorithmVersion?: string;
  readonly monteCarloSeed?: number;
  readonly concurrency: number;
  readonly totalSolverCalls: number;
  readonly totalDurationMs: number;
  readonly peakMemoryBytes: number;
  readonly exportedNetlists: readonly RunManifestNetlistRecord[];
}

export interface AnalysisResult {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly status: AnalysisStatus;
  readonly exitCode: AnalysisExitCode;
  readonly solverCalls: number;
  readonly projectPath: string;
  readonly specPath?: string;
  readonly outDir?: string;
  readonly validation: ValidationSummary;
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly nominal?: CaseEvaluation;
  readonly corners?: CornerSummary;
  readonly monteCarlo?: MonteCarloSummary;
  readonly boundarySearches: readonly BoundarySearchResult[];
  readonly sensitivity: readonly SensitivityRanking[];
  readonly fixProposal?: FixProposal;
  readonly manifest?: RunManifest;
  readonly diagnostics: readonly Diagnostic[];
}
