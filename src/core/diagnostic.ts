export const DIAGNOSTIC_CODES = [
  // Manifest / Parse
  "MANIFEST_NOT_FOUND",
  "AMBIGUOUS_MANIFEST",
  "INVALID_MANIFEST",
  "MISSING_SCHEMATIC_FILE",
  "CORRUPTED_DOCHEAD",
  "MALFORMED_RECORD",
  "INVALID_UNIT_VALUE",
  "AMBIGUOUS_UNIT_VALUE",
  "DUPLICATE_DESIGNATOR",
  // Spec
  "INVALID_SPEC_SCHEMA",
  "INVALID_SPEC_SEMANTICS",
  "INVALID_ANALYSIS_WINDOW",
  "INVALID_LIMIT_BOUNDS",
  "UNKNOWN_SPEC_REFERENCE",
  // Preflight / Spice
  "MISSING_GROUND",
  "UNMODELED_COMPONENT",
  "MODEL_PIN_MISMATCH",
  "MISSING_POWER_CONNECTION",
  "FLOATING_NODE",
  "UNSAFE_SPICE_DIRECTIVE",
  "INVALID_NETLIST",
  // Analysis / Solve / Fix
  "BUDGET_EXCEEDED",
  "BOUNDARY_BUDGET_EXHAUSTED",
  "BOUNDARY_NOT_CONVERGED",
  "BOUNDARY_EVALUATION_FAILED",
  "JOINT_BUDGET_EXHAUSTED",
  "JOINT_EVALUATION_FAILED",
  "UNKNOWN_SAMPLE",
  "SOLVER_ERROR",
  "SOLVER_TIMEOUT",
  "ANALYSIS_CANCELLED",
  "METRIC_EXTRACTION_FAILED",
  "NO_FEASIBLE_FIX",
  // EDA Bridge / Reconcile / Writeback
  "EDA_CLIENT_UNAVAILABLE",
  "EDA_BRIDGE_ERROR",
  "NETLIST_EXPORT_FAILED",
  "NETLIST_MISMATCH",
  "UNSAFE_WRITE_TARGET",
  "INPUT_DRIFT_DETECTED",
  "FIXED_PART_VALUE_CONFLICT",
  "PERSIST_WAIT_FAILED",
  "FORMAT_VALIDATE_FAILED",
  "WRITEBACK_VERIFY_FAILED",
  // General
  "INTERNAL_ERROR",
] as const;

export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export type DiagnosticSeverity = "error" | "warning" | "info";

export const DIAGNOSTIC_STAGES = [
  "manifest",
  "parse",
  "spec",
  "preflight",
  "compile",
  "solve",
  "analysis",
  "fix",
  "reconcile",
  "writeback",
  "report",
] as const;

export type DiagnosticStage = (typeof DIAGNOSTIC_STAGES)[number];

export interface SourceLocation {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}

export interface Diagnostic {
  readonly code: DiagnosticCode;
  readonly severity: DiagnosticSeverity;
  readonly stage: DiagnosticStage;
  readonly message: string;
  readonly suggestion?: string;
  readonly location?: SourceLocation;
  readonly ref?: string;
  readonly net?: string;
  readonly caseId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface CreateDiagnosticInput {
  readonly code: DiagnosticCode;
  readonly severity?: DiagnosticSeverity;
  readonly stage: DiagnosticStage;
  readonly message: string;
  readonly suggestion?: string;
  readonly location?: SourceLocation;
  readonly ref?: string;
  readonly net?: string;
  readonly caseId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface DiagnosticSeverityCounts {
  readonly error: number;
  readonly warning: number;
  readonly info: number;
}

const DIAGNOSTIC_CODE_SET: ReadonlySet<string> = new Set(DIAGNOSTIC_CODES);

export function isDiagnosticCode(value: unknown): value is DiagnosticCode {
  return typeof value === "string" && DIAGNOSTIC_CODE_SET.has(value);
}

/**
 * Creates a clean, immutable structured Diagnostic without undefined optional keys.
 */
export function createDiagnostic(input: CreateDiagnosticInput): Diagnostic {
  const diagnostic: {
    code: DiagnosticCode;
    severity: DiagnosticSeverity;
    stage: DiagnosticStage;
    message: string;
    suggestion?: string;
    location?: SourceLocation;
    ref?: string;
    net?: string;
    caseId?: string;
    details?: Readonly<Record<string, unknown>>;
  } = {
    code: input.code,
    severity: input.severity ?? "error",
    stage: input.stage,
    message: input.message,
  };

  if (input.suggestion !== undefined) {
    diagnostic.suggestion = input.suggestion;
  }
  if (input.location !== undefined) {
    const loc: { file: string; line?: number; column?: number } = {
      file: input.location.file,
    };
    if (input.location.line !== undefined) {
      loc.line = input.location.line;
    }
    if (input.location.column !== undefined) {
      loc.column = input.location.column;
    }
    diagnostic.location = loc;
  }
  if (input.ref !== undefined) {
    diagnostic.ref = input.ref;
  }
  if (input.net !== undefined) {
    diagnostic.net = input.net;
  }
  if (input.caseId !== undefined) {
    diagnostic.caseId = input.caseId;
  }
  if (input.details !== undefined) {
    diagnostic.details = input.details;
  }

  return diagnostic;
}

export function hasErrorDiagnostics(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((entry) => entry.severity === "error");
}

export function countDiagnosticsBySeverity(
  diagnostics: readonly Diagnostic[]
): DiagnosticSeverityCounts {
  let error = 0;
  let warning = 0;
  let info = 0;
  for (const entry of diagnostics) {
    if (entry.severity === "error") {
      error += 1;
    } else if (entry.severity === "warning") {
      warning += 1;
    } else {
      info += 1;
    }
  }
  return { error, warning, info };
}
