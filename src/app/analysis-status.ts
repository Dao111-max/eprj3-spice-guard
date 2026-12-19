import {
  createDiagnostic, type AnalysisResult, type BoundarySearchResult, type CaseEvaluation, type Diagnostic,
} from "../core/index.js";

type Decision = Pick<AnalysisResult,
  "specStatus" | "completeness" | "incompleteReasons" | "status" | "exitCode" | "ok">;

export function boundaryDiagnostics(boundaries: readonly BoundarySearchResult[]): Diagnostic[] {
  const issues: Diagnostic[] = [];
  for (const b of boundaries) {
    const unconverged = b.intervals.filter(i => !i.converged).length;
    const failed = b.status === "solver-failed" || b.status === "cancelled";
    if (!failed && b.status !== "budget-exhausted" && !unconverged) continue;
    const code = failed ? "BOUNDARY_EVALUATION_FAILED"
      : b.status === "budget-exhausted" ? "BOUNDARY_BUDGET_EXHAUSTED" : "BOUNDARY_NOT_CONVERGED";
    issues.push(createDiagnostic({
      code, stage: "analysis", severity: "error",
      message: `Boundary ${b.id}: ${b.status}, ${unconverged} unconverged intervals (${b.evaluationsUsed}/${b.budget} evaluations).`,
      details: { boundaryId: b.id, status: b.status, unconverged, budget: b.budget, used: b.evaluationsUsed },
    }));
  }
  return issues;
}

export function decideAnalysis(
  cases: readonly CaseEvaluation[],
  boundaries: readonly BoundarySearchResult[],
  diagnostics: Diagnostic[],
  cancelled: boolean,
  timedOut: boolean
): Decision {
  const unknown = cases.filter(c => c.status === "unknown" || c.limits.some(l => l.status === "unknown"));
  const failed = cases.some(c => c.status === "fail" || c.limits.some(l => l.status === "fail"));
  const specStatus = failed ? "fail" : unknown.length || !cases.length ? "unknown" : "pass";
  const issues = boundaryDiagnostics(boundaries);
  if (unknown.length || !cases.length) {
    issues.push(createDiagnostic({
      code: "UNKNOWN_SAMPLE", stage: "analysis", severity: "error",
      message: unknown.length ? `${unknown.length} primary samples unknown, first: ${unknown[0]!.id}.` : "No primary samples.",
    }));
  }
  const incompleteReasons = issues.map(i => i.message);
  if (cancelled) incompleteReasons.push("Analysis cancelled.");
  if (timedOut) incompleteReasons.push("Solver timed out.");
  // Also catch an unknown metric outside the chosen boundary limit, or in a replay.
  const sampleError = diagnostics.find(d => d.caseId && d.severity === "error");
  if (sampleError && !unknown.length) incompleteReasons.push(`${sampleError.caseId}: ${sampleError.message}`);
  diagnostics.push(...issues);
  if (incompleteReasons.length) {
    return { specStatus, completeness: "incomplete", incompleteReasons, status: "incomplete", ok: false, exitCode: 3 };
  }
  return {
    specStatus, completeness: "complete", incompleteReasons,
    status: failed ? "fail" : "pass", ok: !failed, exitCode: failed ? 1 : 0,
  };
}
