import {
  createDiagnostic,
  type AnalysisResult,
  type BoundarySearchResult,
  type CaseEvaluation,
  type Diagnostic,
  type JointAnalysisResult,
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

export function jointAnalysisDiagnostics(jointAnalysis?: JointAnalysisResult): Diagnostic[] {
  if (!jointAnalysis) return [];
  const issues: Diagnostic[] = [];

  const wcs = jointAnalysis.worstCaseSearch;
  if (wcs) {
    const searchFailed = wcs.status === "solver-failed" || wcs.status === "cancelled";
    if (searchFailed || wcs.worstCase.status === "unknown") {
      issues.push(createDiagnostic({
        code: "JOINT_EVALUATION_FAILED",
        stage: "analysis",
        severity: "error",
        message: `Joint worst-case search failed (status=${wcs.status}, worstCase=${wcs.worstCase.status}, ${wcs.evaluationsUsed}/${wcs.budget} evaluations).`,
        details: {
          substage: "worstCaseSearch",
          status: wcs.status,
          worstCaseStatus: wcs.worstCase.status,
          evaluationsUsed: wcs.evaluationsUsed,
          budget: wcs.budget,
        },
      }));
    }
    if (!searchFailed && (wcs.status === "budget-exhausted" || !wcs.converged)) {
      issues.push(createDiagnostic({
        code: "JOINT_BUDGET_EXHAUSTED",
        stage: "analysis",
        severity: "error",
        message: `Joint worst-case search incomplete (status=${wcs.status}, converged=${wcs.converged}, ${wcs.evaluationsUsed}/${wcs.budget} evaluations).`,
        details: {
          substage: "worstCaseSearch",
          status: wcs.status,
          converged: wcs.converged,
          evaluationsUsed: wcs.evaluationsUsed,
          budget: wcs.budget,
        },
      }));
    }

    const sr = wcs.safetyRadius;
    if (sr.status === "solver-failed" || sr.status === "cancelled") {
      issues.push(createDiagnostic({
        code: "JOINT_EVALUATION_FAILED",
        stage: "analysis",
        severity: "error",
        message: `Joint safety-radius search failed (status=${sr.status}, evaluations=${sr.evaluationsUsed}).`,
        details: {
          substage: "safetyRadius",
          status: sr.status,
          nominalStatus: sr.nominalStatus,
          evaluationsUsed: sr.evaluationsUsed,
        },
      }));
    } else if (sr.status === "budget-exhausted" || (sr.status !== "skipped" && !sr.converged)) {
      issues.push(createDiagnostic({
        code: "JOINT_BUDGET_EXHAUSTED",
        stage: "analysis",
        severity: "error",
        message: `Joint safety-radius search did not converge (status=${sr.status}, converged=${sr.converged}, evaluations=${sr.evaluationsUsed}).`,
        details: {
          substage: "safetyRadius",
          status: sr.status,
          converged: sr.converged,
          evaluationsUsed: sr.evaluationsUsed,
        },
      }));
    }
  }

  for (const hm of jointAnalysis.heatmaps ?? []) {
    if (hm.totalCells === 0 || hm.unknownCount > 0 || hm.cells.length < hm.totalCells) {
      issues.push(createDiagnostic({
        code: "JOINT_EVALUATION_FAILED",
        stage: "analysis",
        severity: "error",
        message: `Joint heatmap ${hm.id}: incomplete grid (${hm.cells.length}/${hm.totalCells} cells, ${hm.unknownCount} unknown).`,
        details: {
          substage: "heatmap",
          heatmapId: hm.id,
          evaluatedCells: hm.cells.length,
          totalCells: hm.totalCells,
          unknownCount: hm.unknownCount,
        },
      }));
    }
  }

  for (const cb of jointAnalysis.conditionalBoundaries ?? []) {
    if (cb.slices.length === 0) {
      issues.push(createDiagnostic({
        code: "JOINT_EVALUATION_FAILED",
        stage: "analysis",
        severity: "error",
        message: `Conditional boundary ${cb.id}: no condition slices were evaluated.`,
        details: {
          substage: "conditionalBoundary",
          conditionalBoundaryId: cb.id,
          sliceCount: 0,
        },
      }));
      continue;
    }
    for (const slice of cb.slices) {
      if (slice.status === "solver-failed" || slice.status === "cancelled") {
        issues.push(createDiagnostic({
          code: "BOUNDARY_EVALUATION_FAILED",
          stage: "analysis",
          severity: "error",
          message: `Conditional boundary ${cb.id} slice #${slice.index} (${slice.conditionLabel}): ${slice.status} (${slice.evaluationsUsed} evaluations).`,
          details: {
            substage: "conditionalBoundary",
            conditionalBoundaryId: cb.id,
            sliceIndex: slice.index,
            conditionValue: slice.conditionValue,
            status: slice.status,
            evaluationsUsed: slice.evaluationsUsed,
          },
        }));
      } else if (slice.status === "budget-exhausted") {
        issues.push(createDiagnostic({
          code: "BOUNDARY_BUDGET_EXHAUSTED",
          stage: "analysis",
          severity: "error",
          message: `Conditional boundary ${cb.id} slice #${slice.index} (${slice.conditionLabel}): budget-exhausted (${slice.evaluationsUsed} evaluations).`,
          details: {
            substage: "conditionalBoundary",
            conditionalBoundaryId: cb.id,
            sliceIndex: slice.index,
            conditionValue: slice.conditionValue,
            status: slice.status,
            evaluationsUsed: slice.evaluationsUsed,
          },
        }));
      } else if (!slice.converged) {
        issues.push(createDiagnostic({
          code: "BOUNDARY_NOT_CONVERGED",
          stage: "analysis",
          severity: "error",
          message: `Conditional boundary ${cb.id} slice #${slice.index} (${slice.conditionLabel}): not converged (status=${slice.status}, ${slice.evaluationsUsed} evaluations).`,
          details: {
            substage: "conditionalBoundary",
            conditionalBoundaryId: cb.id,
            sliceIndex: slice.index,
            conditionValue: slice.conditionValue,
            status: slice.status,
            converged: slice.converged,
            evaluationsUsed: slice.evaluationsUsed,
          },
        }));
      }
    }
  }

  return issues;
}

export function decideAnalysis(
  cases: readonly CaseEvaluation[],
  boundaries: readonly BoundarySearchResult[],
  diagnostics: Diagnostic[],
  cancelled: boolean,
  timedOut: boolean,
  jointAnalysis?: JointAnalysisResult
): Decision {
  const unknown = cases.filter(c => c.status === "unknown" || c.limits.some(l => l.status === "unknown"));
  const jointFailed = jointAnalysis?.worstCaseSearch?.worstCase.status === "fail";
  const jointUnknown = jointAnalysis?.worstCaseSearch?.worstCase.status === "unknown";
  const failed = cases.some(c => c.status === "fail" || c.limits.some(l => l.status === "fail")) || jointFailed;
  const specStatus = failed ? "fail" : unknown.length || !cases.length || jointUnknown ? "unknown" : "pass";
  const issues = [...boundaryDiagnostics(boundaries), ...jointAnalysisDiagnostics(jointAnalysis)];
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
