export type SpiceAnalysisKind = "tran" | "ac" | "dc" | "op" | "noise" | "unknown";

export type SpiceVariableKind =
  | "voltage"
  | "current"
  | "time"
  | "frequency"
  | "notype";

export interface SpiceComplexNumber {
  real: number;
  img: number;
}

export interface SpiceRealVariable {
  name: string;
  type: SpiceVariableKind;
  values: number[];
}

export interface SpiceComplexVariable {
  name: string;
  type: SpiceVariableKind;
  values: SpiceComplexNumber[];
}

export type SpiceVariable = SpiceRealVariable | SpiceComplexVariable;

interface SpiceSimulationResultBase {
  header: string;
  analysis: SpiceAnalysisKind;
  numVariables: number;
  numPoints: number;
  variableNames: string[];
  info: string;
  errors: string[];
  durationMs: number;
}

export type SpiceSimulationResult =
  | (SpiceSimulationResultBase & {
      dataType: "real";
      data: SpiceRealVariable[];
    })
  | (SpiceSimulationResultBase & {
      dataType: "complex";
      data: SpiceComplexVariable[];
    });

export interface SpiceRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  allowControl?: boolean;
  allowExternalDirectives?: boolean;
}

export interface SpiceNetlistValidation {
  valid: boolean;
  analysis: SpiceAnalysisKind;
  issues: string[];
  normalizedNetlist: string;
}

export type SpiceSolverErrorCode =
  | "INVALID_NETLIST"
  | "INIT_TIMEOUT"
  | "RUN_TIMEOUT"
  | "CANCELLED"
  | "SOLVER_ERROR";

export interface SpiceSimulationErrorOptions {
  errors?: string[];
  info?: string;
  cause?: unknown;
}

/**
 * Structured error raised when netlist validation, WASM startup, or ngspice solving fails.
 */
export class SpiceSimulationError extends Error {
  public readonly code: SpiceSolverErrorCode;
  public readonly errors: string[];
  public readonly info: string;

  public constructor(
    code: SpiceSolverErrorCode,
    message: string,
    options: SpiceSimulationErrorOptions = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SpiceSimulationError";
    this.code = code;
    this.errors = options.errors ?? [];
    this.info = options.info ?? "";
  }
}

export interface SpiceSolver {
  init(timeoutMs?: number): Promise<void>;
  run(netlist: string, options?: SpiceRunOptions): Promise<SpiceSimulationResult>;
  isReady(): boolean;
  getInitInfo(): string;
  dispose(): Promise<void>;
}
