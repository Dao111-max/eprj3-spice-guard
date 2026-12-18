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
