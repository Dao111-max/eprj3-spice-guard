import type {
  CircuitIR,
  MlccDielectric,
  PinConnectionKind,
  ProvenanceSource,
} from "./circuit-ir.js";
import type { Diagnostic, SourceLocation } from "./diagnostic.js";
import type { FaultInjectionReport } from "./fault-injection.js";
import type { JointAnalysisResult } from "./joint-analysis.js";
import type { ParetoOptimizationResult } from "./pareto.js";
import type { LimitMetric } from "./sim-spec.js";

export {
  JOINT_BACKGROUND_MODES,
  JOINT_SAFETY_RADIUS_STATUSES,
  JOINT_SEARCH_STATUSES,
  type ConditionalBoundaryResult,
  type ConditionalBoundarySlice,
  type JointAnalysisResult,
  type JointAnalysisSpec,
  type JointAxisMetadata,
  type JointAxisSensitivity,
  type JointBackgroundMode,
  type JointConditionAxisSpec,
  type JointConditionalBoundarySpec,
  type JointEvaluatedPoint,
  type JointFixedConditionsSpec,
  type JointHeatmapAxisResult,
  type JointHeatmapAxisSpec,
  type JointHeatmapCell,
  type JointHeatmapResult,
  type JointHeatmapSpec,
  type JointSafetyRadiusResult,
  type JointSafetyRadiusStatus,
  type JointSearchStatus,
  type JointWorstCaseAxisSpec,
  type JointWorstCaseSearchResult,
  type JointWorstCaseSearchSpec,
} from "./joint-analysis.js";

export {
  PARETO_CANDIDATE_STATUSES,
  PARETO_EVALUATION_MODES,
  PARETO_OBJECTIVES,
  PARETO_TC1_UPGRADE_SOURCES,
  type ParetoBaselineReference,
  type ParetoCandidatePoint,
  type ParetoCandidateStatus,
  type ParetoComponentUpgradeDetail,
  type ParetoCostBasis,
  type ParetoEvaluationMode,
  type ParetoObjective,
  type ParetoOptimizationResult,
  type ParetoOptimizationSpec,
  type ParetoOptimizationSpecValidationResult,
  type ParetoSolution,
  type ParetoTc1UpgradeSource,
  type ParetoValueOnlyDiagnosis,
} from "./pareto.js";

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
  "joint",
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

export const BOUNDARY_TRANSITION_DIRECTIONS = ["pass-to-fail", "fail-to-pass"] as const;
export type BoundaryTransitionDirection = (typeof BOUNDARY_TRANSITION_DIRECTIONS)[number];

export interface BoundaryInterval {
  readonly lastPassValue: number;
  readonly firstFailValue: number;
  readonly lowerBound: number;
  readonly upperBound: number;
  readonly width: number;
  readonly relativeWidth: number;
  readonly direction: BoundaryTransitionDirection;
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

export interface BomTarget {
  readonly targetValue: number;
  readonly unit: "ohm" | "F" | "H";
  readonly originalTolerance?: number;
  readonly recommendedTolerance?: number;
  readonly footprint?: string;
  readonly tc1Ppm?: number;
  readonly dielectric?: string;
  readonly lcscPart?: string;
  readonly manufacturerPart?: string;
  readonly partName?: string;
}

export interface ChangeSetEntry {
  readonly bomActionRequired?: boolean;
  readonly bomTarget?: BomTarget;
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
  readonly bomActionRequired?: boolean;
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
  readonly pareto?: ParetoOptimizationResult;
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
  readonly cacheHits?: number;
  readonly cacheMisses?: number;
  readonly phaseTimingsMs?: Readonly<Record<string, number>>;
  readonly totalDurationMs: number;
  readonly peakMemoryBytes: number;
  readonly exportedNetlists: readonly RunManifestNetlistRecord[];
}

export const WAVEFORM_ANALYSIS_KINDS = [
  "tran",
  "ac",
  "dc",
  "op",
  "noise",
  "unknown",
] as const;
export type WaveformAnalysisKind = (typeof WAVEFORM_ANALYSIS_KINDS)[number];

export interface WaveformThreshold {
  readonly limitId: string;
  readonly metric: LimitMetric;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: string;
  readonly atS?: number;
  readonly atHz?: number;
  readonly windowStartS?: number;
  readonly windowEndS?: number;
  readonly description?: string;
}

export interface WaveformTrace {
  readonly caseId: string;
  readonly label: string;
  readonly status?: CaseStatus;
  readonly temperatureC?: number;
  readonly supplyScale?: number;
  readonly loadOhm?: number;
  readonly worstMargin?: number;
  readonly x: readonly number[];
  readonly y: readonly number[];
  readonly phaseDeg?: readonly number[];
}

export interface WaveformEnvelope {
  readonly cornerCount: number;
  readonly x: readonly number[];
  readonly yMin: readonly number[];
  readonly yMax: readonly number[];
  readonly phaseMinDeg?: readonly number[];
  readonly phaseMaxDeg?: readonly number[];
}

export interface ProbeWaveformBundle {
  readonly probe: string;
  readonly analysis: WaveformAnalysisKind;
  readonly xLabel: string;
  readonly xUnit: string;
  readonly xScale: "linear" | "log";
  readonly yLabel: string;
  readonly yUnit: string;
  readonly rawPointCount: number;
  readonly downsampled: boolean;
  readonly nominal?: WaveformTrace;
  readonly worstCorner?: WaveformTrace;
  readonly envelope?: WaveformEnvelope;
  readonly thresholds: readonly WaveformThreshold[];
}

export interface ReproducibleNetlist {
  readonly caseId: string;
  readonly role: "nominal" | "worst" | "failed" | "other";
  readonly relativePath?: string;
  readonly content: string;
}

export interface ReportComponentMeta {
  readonly lcscPart?: string;
  readonly deviceName?: string;
  readonly footprint?: string;
}

export interface FormatValidateProblem {
  readonly severity: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
  readonly file?: string;
  readonly fileLine?: number;
  readonly hint?: string;
}

export interface FormatValidateFileResult {
  readonly file: string;
  readonly ok: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount?: number;
  readonly problems?: readonly FormatValidateProblem[];
}

export interface FormatValidateSummary {
  readonly ok: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount?: number;
  readonly files?: readonly FormatValidateFileResult[];
}

export interface AnalysisResult {
  /** Primary nominal/corner/MC limits only. Boundary probes are exploratory. */
  readonly specStatus: CaseStatus;
  readonly completeness: "complete" | "incomplete";
  readonly incompleteReasons: readonly string[];
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly status: AnalysisStatus;
  readonly exitCode: AnalysisExitCode;
  readonly solverCalls: number;
  readonly projectPath: string;
  readonly projectName?: string;
  readonly specPath?: string;
  readonly outDir?: string;
  readonly htmlReportPath?: string;
  readonly validation: ValidationSummary;
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly nominal?: CaseEvaluation;
  readonly corners?: CornerSummary;
  readonly monteCarlo?: MonteCarloSummary;
  readonly boundarySearches: readonly BoundarySearchResult[];
  readonly sensitivity: readonly SensitivityRanking[];
  readonly jointAnalysis?: JointAnalysisResult;
  readonly fixProposal?: FixProposal;
  readonly faultInjection?: FaultInjectionReport;
  readonly waveforms?: readonly ProbeWaveformBundle[];
  readonly reproducibleNetlists?: readonly ReproducibleNetlist[];
  readonly componentMetaByRef?: Readonly<Record<string, ReportComponentMeta>>;
  readonly manifest?: RunManifest;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ReportFixComparison {
  readonly after: AnalysisResult;
  readonly appliedChangeSet?: ChangeSet;
  readonly mode?: "preview" | "applied";
  readonly copyProjectPath?: string;
  readonly netlistReconciled?: boolean;
  readonly formatValidateSummary?: FormatValidateSummary;
  readonly extraDiagnostics?: readonly Diagnostic[];
}

export interface EdaDoctorStatus {
  readonly available: boolean;
  readonly executable?: string;
  readonly distribution?: string;
  readonly edition?: string;
  readonly version?: string;
  readonly versionSupported?: boolean;
  readonly connected?: boolean;
  readonly bridgeVersion?: string;
  readonly versionMatch?: boolean;
  readonly endpoint?: string;
  readonly mode?: string;
  readonly warnings: readonly string[];
  readonly error?: string;
}

export interface NetlistReconciliationExclusion {
  readonly ref: string;
  readonly reason: string;
  readonly scope: "normal" | "ngspice" | "both";
}

export interface NetlistReconciliationMismatch {
  readonly source: "normal" | "ngspice";
  readonly kind:
    | "missing-component"
    | "extra-component"
    | "pin-net-mismatch"
    | "ground-mismatch"
    | "export-empty";
  readonly ref?: string;
  readonly pin?: string;
  readonly irNet?: string;
  readonly externalNet?: string;
  readonly message: string;
}

export interface NetlistReconciliationResult {
  readonly ok: boolean;
  readonly projectPath: string;
  readonly normalFormat?: string;
  readonly normalExported: boolean;
  readonly ngspiceExported: boolean;
  readonly comparedComponentCount: number;
  readonly comparedNetCount: number;
  readonly groundAliases: readonly string[];
  readonly exclusions: readonly NetlistReconciliationExclusion[];
  readonly mismatches: readonly NetlistReconciliationMismatch[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface CopyWritebackItemResult {
  readonly bomActionRequired?: boolean;
  readonly bomTarget?: BomTarget;
  readonly ref: string;
  readonly uniqueId: string;
  readonly primitiveId?: string;
  readonly sheetName?: string;
  readonly file?: string;
  readonly property: "Value";
  readonly originalRaw: string;
  readonly candidateFormatted: string;
  readonly applied: boolean;
  readonly fixedPartConflict?: boolean;
  readonly preservedProperties?: readonly string[];
  readonly lcscPart?: string;
  readonly manufacturerPart?: string;
  readonly errorMessage?: string;
}

export interface CopyWritebackResult {
  readonly ok: boolean;
  readonly degraded?: boolean;
  readonly originalProjectPath: string;
  readonly copyProjectPath?: string;
  readonly copyManifestPath?: string;
  readonly inputDigest: string;
  readonly originalHashesBefore?: Readonly<Record<string, string>>;
  readonly originalHashesAfter?: Readonly<Record<string, string>>;
  readonly originalUnchanged: boolean;
  readonly reconciliation?: NetlistReconciliationResult;
  readonly items: readonly CopyWritebackItemResult[];
  readonly persistReady: boolean;
  readonly docsConsistent: boolean;
  readonly formatValidate?: FormatValidateSummary;
  readonly diskReparseVerified: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

export interface FixVerificationMetricDelta {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly unit?: string;
  readonly beforeMean?: number;
  readonly afterMean?: number;
  readonly beforeP50?: number;
  readonly afterP50?: number;
  readonly beforeP95?: number;
  readonly afterP95?: number;
  readonly beforeCpk?: number;
  readonly afterCpk?: number;
  readonly cpkDelta?: number;
}

export interface FixVerificationComparison {
  readonly sameSpecDigest: boolean;
  readonly sameMonteCarloSeed: boolean;
  readonly beforeStatus: AnalysisStatus;
  readonly afterStatus: AnalysisStatus;
  readonly beforeCornersPassed?: number;
  readonly beforeCornersPlanned?: number;
  readonly afterCornersPassed?: number;
  readonly afterCornersPlanned?: number;
  readonly beforeMcPassed?: number;
  readonly beforeMcPlanned?: number;
  readonly afterMcPassed?: number;
  readonly afterMcPlanned?: number;
  readonly beforeWorstMargin?: number;
  readonly afterWorstMargin?: number;
  readonly worstMarginDelta?: number;
  readonly metricDeltas: readonly FixVerificationMetricDelta[];
  readonly improved: boolean;
  readonly allPassedAfter: boolean;
}

export interface FixProjectResult {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly status: AnalysisStatus;
  readonly exitCode: AnalysisExitCode;
  readonly mode: "preview" | "applied";
  readonly degraded: boolean;
  readonly solverCalls: number;
  readonly projectPath: string;
  readonly specPath?: string;
  readonly outDir?: string;
  readonly htmlReportPath?: string;
  readonly copyProjectPath?: string;
  readonly inputDigest?: string;
  readonly validation: ValidationSummary;
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly before?: AnalysisResult;
  readonly after?: AnalysisResult;
  readonly fixProposal?: FixProposal;
  readonly appliedChangeSet?: ChangeSet;
  readonly writeback?: CopyWritebackResult;
  readonly comparison?: FixVerificationComparison;
  readonly diagnostics: readonly Diagnostic[];
}
