// Stage 0 public low-level SPICE solver & netlist exports (backward-compatible)
export {
  detectAnalysisKind,
  findVariable,
  normalizeNetlist,
  validateNetlist,
  type SpiceNetlistValidationOptions,
} from "./spice/netlist.js";
export {
  SpiceSimulationError,
  type SpiceAnalysisKind,
  type SpiceComplexNumber,
  type SpiceComplexVariable,
  type SpiceNetlistValidation,
  type SpiceRealVariable,
  type SpiceRunOptions,
  type SpiceSimulationErrorOptions,
  type SpiceSimulationResult,
  type SpiceSolver,
  type SpiceSolverErrorCode,
  type SpiceVariable,
  type SpiceVariableKind,
} from "./spice/types.js";
export {
  WasmSpiceSolver,
  createWasmSpiceSolver,
  type WasmSpiceSolverOptions,
} from "./spice/wasm-solver.js";
export {
  DEFAULT_MAX_CACHE_BYTES,
  DEFAULT_MAX_CACHE_ENTRIES,
  SolverPool,
  computeNetlistCacheKey,
  getDefaultCliConcurrency,
  type SolverPoolOptions,
  type SolverPoolStats,
} from "./spice/solver-pool.js";
export {
  NativeNgspiceSolver,
  compareSimulationResults,
  createNativeNgspiceSolver,
  parseNgspiceRawFile,
  probeNativeNgspice,
  type CompareSimulationOptions,
  type NativeNgspiceDoctorStatus,
  type NativeNgspiceSolverOptions,
  type ParseNgspiceRawFileMeta,
  type ProbeNativeNgspiceOptions,
  type SimulationComparisonSummary,
  type SimulationComparisonVariable,
} from "./spice/native-solver.js";

// Stage 1 core domain contracts, diagnostics, CircuitIR, SimSpec, and ValidationReport
export * from "./core/index.js";

// Stage 1 .eprj3 static parser & EDA/SPICE unit parsing
export * from "./parser/index.js";

// Stage 1 SPICE model registry, template generator, preflight validator, and temp-drift compiler
export * from "./spice/models.js";
export * from "./spice/validate.js";
export * from "./spice/compile.js";

// Stage 1 application use cases
export { validateProject, type ValidateProjectOptions } from "./app/validate.js";

// Stage 3 analysis engine (sampling, metrics, boundary search, OAT/Spearman sensitivity)
export * from "./analysis/index.js";

// Stage 3 E24/E96 standard-series fix proposal & ranking engine
export * from "./fixer/index.js";

// Stage 3 application use cases (analyzeProject, proposeFixes)
export {
  analyzeProject,
  computeProjectDigests,
  hashProjectFiles,
  proposeFixes,
  type AnalyzeProjectOptions,
  type ProposeFixesOptions,
  type ProposeFixesResult,
} from "./app/analyze.js";
export {
  resolveEffectiveJointSpec,
  resolveWorstCaseAxes,
  runJointAnalysisStage,
  validateJointAnalysisCrossReferences,
  validateJointAnalysisOptions,
  type JointRunnerParams,
  type ResolveWorstCaseAxesParams,
} from "./app/joint-runner.js";
export {
  resolveEffectiveParetoSpec,
  runParetoOptimization,
  validateParetoCrossReferences,
  validateParetoOptions,
  type ParetoOptionValidationInput,
  type ParetoRunnerParams,
  type PlanCompileOverrides,
} from "./app/pareto-runner.js";
export {
  mutateCircuitIrForPreflightGuard,
  runFaultInjection,
  type RunFaultInjectionOptions,
} from "./app/fault-runner.js";

// Stage 5 offline single-file HTML report workbench & waveform utilities
export * from "./render/index.js";

// Stage 5 EasyEDA Pro CLI bridge (netlist reconciliation & safe copy writeback)
export * from "./cli-bridge/index.js";

// Stage 5 fix orchestration (reconcileProjectNetlists, applyToCopy, fixProject)
export {
  applyToCopy,
  buildFixVerificationComparison,
  buildReportFixComparison,
  fixProject,
  reconcileProjectNetlists,
  type ApplyToCopyOptions,
  type ApplyToCopyResult,
  type FixHtmlReportRenderer,
  type FixProjectOptions,
  type ReconcileProjectNetlistsOptions,
} from "./app/fix.js";

// Stage 6 read-only intent translation and grounded analysis explanations
export * from "./llm/index.js";

// Phase 5 hardware measurement comparison API
export {
  MEASUREMENT_COMPARE_ITEM_STATUSES,
  MEASUREMENT_COMPARE_OVERALL_STATUSES,
  MeasurementCompareInputError,
  compareWithMeasurements,
  formatMeasurementCompareMarkdown,
  isMeasuredWaveformInput,
  parseMeasuredMetricsJson,
  parseMeasuredWaveformCsv,
  type MeasuredInput,
  type MeasuredMetricItem,
  type MeasuredMetricsInput,
  type MeasuredWaveformInput,
  type MeasuredWaveformPoint,
  type MeasurementCompareItemStatus,
  type MeasurementCompareOptions,
  type MeasurementCompareOverallStatus,
  type MeasurementCompareResult,
  type MeasurementCompareSummary,
  type MeasurementInputMetadata,
  type MetricCompareItemResult,
  type WaveformCompareResult,
} from "./analysis/measurement-compare.js";
