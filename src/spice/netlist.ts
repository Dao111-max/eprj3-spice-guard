import type {
  SpiceAnalysisKind,
  SpiceComplexVariable,
  SpiceNetlistValidation,
  SpiceRealVariable,
  SpiceSimulationResult,
  SpiceVariable,
} from "./types.js";

const ELEMENT_LINE_REGEX = /^[RCLVIDQMJEFGHBSWKTOUYZAX]\S*/i;
const END_DIRECTIVE_REGEX = /^\s*\.end(?:\s|$)/i;
const CONTROL_DIRECTIVE_REGEX = /^\s*\.control(?:\s|$)/i;

const ANALYSIS_PATTERNS: ReadonlyArray<{
  kind: Exclude<SpiceAnalysisKind, "unknown">;
  pattern: RegExp;
}> = [
  { kind: "tran", pattern: /^\s*\.tran(?:\s|$)/i },
  { kind: "ac", pattern: /^\s*\.ac(?:\s|$)/i },
  { kind: "dc", pattern: /^\s*\.dc(?:\s|$)/i },
  { kind: "op", pattern: /^\s*\.op(?:\s|$)/i },
  { kind: "noise", pattern: /^\s*\.noise(?:\s|$)/i },
];

/**
 * Normalizes line endings to LF, trims trailing blank lines while keeping the SPICE title line,
 * and guarantees a single trailing newline.
 */
export function normalizeNetlist(netlist: string): string {
  const lines = netlist.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    if (last === undefined || last.trim() !== "") {
      break;
    }
    lines.pop();
  }
  if (lines.length === 0) {
    return "";
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Detects the primary SPICE analysis directive present after the title line.
 */
export function detectAnalysisKind(netlist: string): SpiceAnalysisKind {
  const normalized = normalizeNetlist(netlist);
  if (!normalized) {
    return "unknown";
  }

  const lines = normalized.split("\n");
  // SPICE treats line 1 as the circuit title card regardless of its leading character.
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? "";
    if (!line || line.startsWith("*")) {
      continue;
    }
    for (const entry of ANALYSIS_PATTERNS) {
      if (entry.pattern.test(line)) {
        return entry.kind;
      }
    }
  }
  return "unknown";
}

/**
 * Performs lightweight structural validation of an ngspice netlist before passing it to WASM.
 */
export function validateNetlist(netlist: string): SpiceNetlistValidation {
  const normalizedNetlist = normalizeNetlist(netlist);
  const issues: string[] = [];

  if (!normalizedNetlist) {
    issues.push("Netlist is empty.");
    return {
      valid: false,
      analysis: "unknown",
      issues,
      normalizedNetlist,
    };
  }

  const lines = normalizedNetlist.split("\n");
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length < 2) {
    issues.push("Netlist must include a title line and at least one circuit/control statement.");
  }

  let hasEnd = false;
  let hasElement = false;
  let hasControl = false;
  const analysis = detectAnalysisKind(normalizedNetlist);

  // Skip line 0 (SPICE title card) when scanning statements and directives.
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]?.trim() ?? "";
    if (!trimmed || trimmed.startsWith("*")) {
      continue;
    }
    if (END_DIRECTIVE_REGEX.test(trimmed)) {
      hasEnd = true;
      continue;
    }
    if (CONTROL_DIRECTIVE_REGEX.test(trimmed)) {
      hasControl = true;
      continue;
    }
    if (!trimmed.startsWith(".") && ELEMENT_LINE_REGEX.test(trimmed)) {
      hasElement = true;
    }
  }

  if (!hasEnd) {
    issues.push("Missing required '.end' directive.");
  }
  if (!hasElement) {
    issues.push("No SPICE circuit element lines found after title line.");
  }
  if (analysis === "unknown" && !hasControl) {
    issues.push(
      "Missing analysis directive (.tran, .ac, .dc, .op, .noise) or .control block."
    );
  }

  return {
    valid: issues.length === 0,
    analysis,
    issues,
    normalizedNetlist,
  };
}

/**
 * Looks up a simulated output variable by name (case-insensitive).
 */
export function findVariable(
  result: Extract<SpiceSimulationResult, { dataType: "real" }>,
  name: string
): SpiceRealVariable | undefined;
export function findVariable(
  result: Extract<SpiceSimulationResult, { dataType: "complex" }>,
  name: string
): SpiceComplexVariable | undefined;
export function findVariable(
  result: SpiceSimulationResult,
  name: string
): SpiceVariable | undefined;
export function findVariable(
  result: SpiceSimulationResult,
  name: string
): SpiceVariable | undefined {
  const target = name.trim().toLowerCase();
  if (!target) {
    return undefined;
  }
  for (const variable of result.data) {
    if (variable.name.toLowerCase() === target) {
      return variable;
    }
  }
  return undefined;
}
