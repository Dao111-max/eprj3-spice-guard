import type {
  SpiceAnalysisKind,
  SpiceComplexVariable,
  SpiceNetlistValidation,
  SpiceRealVariable,
  SpiceSimulationResult,
  SpiceVariable,
} from "./types.js";

export interface SpiceNetlistValidationOptions {
  allowControl?: boolean;
  allowExternalDirectives?: boolean;
}

const ELEMENT_LINE_REGEX = /^[RCLVIDQMJEFGHBSWKTOUYZAX]\S*/i;
const END_DIRECTIVE_REGEX = /^\s*\.end(?:\s|$)/i;
const CONTROL_DIRECTIVE_REGEX = /^\s*\.control(?:\s|$)/i;
const CONTROL_END_REGEX = /^\s*\.endc(?:\s|$)/i;
const SUBCKT_START_REGEX = /^\s*\.subckt(?:\s|$)/i;
const SUBCKT_END_REGEX = /^\s*\.ends(?:\s|$)/i;
const INCLUDE_DIRECTIVE_REGEX = /^\s*\.inc(?:lude)?(?:\s|$)/i;
const LIB_DIRECTIVE_REGEX = /^\s*\.lib(?:\s|$)/i;

const TWO_NODE_PREFIXES = new Set(["R", "C", "L", "V", "I", "D", "B", "F", "H", "W"]);
const THREE_NODE_PREFIXES = new Set(["J", "Z"]);
const FOUR_NODE_PREFIXES = new Set(["E", "G", "M", "S", "T", "O"]);
const VARIABLE_NODE_PREFIXES = new Set(["U", "Y", "A"]);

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
 * Strips full-line `*` comments and inline `;` comments after the title card,
 * and joins SPICE `+` continuation lines onto their preceding statement.
 */
function extractLogicalStatements(normalizedNetlist: string): string[] {
  const lines = normalizedNetlist.split("\n");
  const logical: string[] = [];

  // SPICE treats line 0 as the circuit title card regardless of its leading character.
  for (let i = 1; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    if (rawLine.trimStart().startsWith("*")) {
      continue;
    }

    const stripped = rawLine.replace(/;.*$/, "").trim();
    if (!stripped) {
      continue;
    }

    if (stripped.startsWith("+")) {
      const continuation = stripped.slice(1).trim();
      if (logical.length > 0) {
        if (continuation) {
          logical[logical.length - 1] = `${logical[logical.length - 1]} ${continuation}`;
        }
      } else {
        logical.push(stripped);
      }
      continue;
    }

    logical.push(stripped);
  }

  return logical;
}

/**
 * Extracts only electrical node tokens for a SPICE element line according to its device prefix.
 */
function extractElementNodes(statement: string): string[] {
  const tokens = statement.split(/\s+/).filter((token) => token.length > 0);
  const name = tokens[0];
  if (!name) {
    return [];
  }

  const prefix = name[0]?.toUpperCase() ?? "";
  if (!prefix || prefix === "K") {
    return [];
  }

  if (TWO_NODE_PREFIXES.has(prefix)) {
    return tokens.slice(1, 3);
  }

  if (THREE_NODE_PREFIXES.has(prefix)) {
    return tokens.slice(1, 4);
  }

  if (prefix === "Q") {
    const nodes = tokens.slice(1, 4);
    const fourth = tokens[4];
    if (
      fourth !== undefined &&
      !fourth.includes("=") &&
      tokens.slice(5).some((token) => !token.includes("="))
    ) {
      nodes.push(fourth);
    }
    return nodes;
  }

  if (FOUR_NODE_PREFIXES.has(prefix)) {
    return tokens.slice(1, 5);
  }

  if (prefix === "X") {
    const paramsIndex = tokens.findIndex(
      (token, index) => index >= 1 && token.toLowerCase().startsWith("params:")
    );
    const beforeParams = paramsIndex >= 0 ? tokens.slice(0, paramsIndex) : tokens;
    const remaining = beforeParams.filter(
      (token, index) => index === 0 || !token.includes("=")
    );
    if (remaining.length < 3) {
      return [];
    }
    return remaining.slice(1, remaining.length - 1);
  }

  if (VARIABLE_NODE_PREFIXES.has(prefix)) {
    const remaining = tokens.filter(
      (token, index) => index === 0 || (!token.includes("=") && !token.includes("("))
    );
    if (remaining.length < 3) {
      return [];
    }
    return remaining.slice(1, remaining.length - 1);
  }

  return [];
}

function pushUniqueIssue(issues: string[], message: string): void {
  if (!issues.includes(message)) {
    issues.push(message);
  }
}

/**
 * Detects the primary SPICE analysis directive present after the title line.
 */
export function detectAnalysisKind(netlist: string): SpiceAnalysisKind {
  const normalized = normalizeNetlist(netlist);
  if (!normalized) {
    return "unknown";
  }

  const statements = extractLogicalStatements(normalized);
  let subcktDepth = 0;
  let inControlBlock = false;

  for (const statement of statements) {
    if (CONTROL_DIRECTIVE_REGEX.test(statement)) {
      inControlBlock = true;
      continue;
    }
    if (CONTROL_END_REGEX.test(statement)) {
      inControlBlock = false;
      continue;
    }
    if (SUBCKT_START_REGEX.test(statement)) {
      subcktDepth += 1;
      continue;
    }
    if (SUBCKT_END_REGEX.test(statement)) {
      subcktDepth = Math.max(0, subcktDepth - 1);
      continue;
    }
    if (inControlBlock || subcktDepth > 0) {
      continue;
    }
    for (const entry of ANALYSIS_PATTERNS) {
      if (entry.pattern.test(statement)) {
        return entry.kind;
      }
    }
  }
  return "unknown";
}

/**
 * Performs lightweight structural validation of an ngspice netlist before passing it to WASM.
 */
export function validateNetlist(
  netlist: string,
  options: SpiceNetlistValidationOptions = {}
): SpiceNetlistValidation {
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

  const statements = extractLogicalStatements(normalizedNetlist);
  let hasEnd = false;
  let hasElement = false;
  let hasGroundNode = false;
  let hasControl = false;
  let subcktDepth = 0;
  let inControlBlock = false;
  const analysis = detectAnalysisKind(normalizedNetlist);

  for (const statement of statements) {
    if (INCLUDE_DIRECTIVE_REGEX.test(statement)) {
      if (!options.allowExternalDirectives) {
        pushUniqueIssue(
          issues,
          "External file directive '.include'/'.inc' is not allowed unless allowExternalDirectives is enabled."
        );
      }
      continue;
    }

    if (LIB_DIRECTIVE_REGEX.test(statement)) {
      if (!options.allowExternalDirectives) {
        pushUniqueIssue(
          issues,
          "External library directive '.lib' is not allowed unless allowExternalDirectives is enabled."
        );
      }
      continue;
    }

    if (CONTROL_DIRECTIVE_REGEX.test(statement)) {
      hasControl = true;
      inControlBlock = true;
      if (!options.allowControl) {
        pushUniqueIssue(
          issues,
          "Interactive '.control' block is not allowed unless allowControl is enabled."
        );
      }
      continue;
    }

    if (CONTROL_END_REGEX.test(statement)) {
      inControlBlock = false;
      continue;
    }

    if (SUBCKT_START_REGEX.test(statement)) {
      subcktDepth += 1;
      continue;
    }

    if (SUBCKT_END_REGEX.test(statement)) {
      subcktDepth = Math.max(0, subcktDepth - 1);
      continue;
    }

    if (END_DIRECTIVE_REGEX.test(statement)) {
      hasEnd = true;
      continue;
    }

    if (inControlBlock || subcktDepth > 0) {
      continue;
    }

    if (!statement.startsWith(".") && ELEMENT_LINE_REGEX.test(statement)) {
      hasElement = true;
      if (!hasGroundNode && extractElementNodes(statement).includes("0")) {
        hasGroundNode = true;
      }
    }
  }

  if (!hasEnd) {
    issues.push("Missing required '.end' directive.");
  }
  if (!hasElement) {
    issues.push("No SPICE circuit element lines found after title line.");
  } else if (!hasGroundNode) {
    issues.push("Missing reference ground node '0' in top-level circuit elements.");
  }

  const canSatisfyWithControl = options.allowControl === true && hasControl;
  if (analysis === "unknown" && !canSatisfyWithControl) {
    issues.push(
      options.allowControl
        ? "Missing analysis directive (.tran, .ac, .dc, .op, .noise) or .control block."
        : "Missing analysis directive (.tran, .ac, .dc, .op, .noise)."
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
