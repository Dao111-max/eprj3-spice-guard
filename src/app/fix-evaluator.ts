import { computeYieldStats, createNominalPlan, expandCornerPlans } from "../analysis/index.js";
import {
  createDiagnostic, type CaseEvaluation, type CircuitIR, type Diagnostic, type FixComponentBoundsSpec,
  type FixProposal, type FixSeries, type SamplePlan, type SimSpec,
} from "../core/index.js";
import {
  extractFixableTargets, searchAndRankFixes, type FixCandidateOutcome,
} from "../fixer/index.js";

interface RunFixSearchParams {
  readonly ctx: {
    readonly circuitIr: CircuitIR;
    readonly effectiveSpec: SimSpec;
    readonly baseComponentValueOverrides?: Readonly<Record<string, number>>;
    readonly signal?: AbortSignal;
    readonly diagnostics: Diagnostic[];
  };
  readonly sourceIr: CircuitIR;
  readonly runPlans: (plans: readonly SamplePlan[]) => Promise<CaseEvaluation[]>;
  readonly projectPath: string;
  readonly inputDigest: string;
  readonly resolvedLoadRef?: string;
  readonly allowedRefs?: readonly string[];
  readonly series?: FixSeries;
  readonly boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>;
  readonly maxNeighbors?: number;
  readonly maxChanges?: number;
  readonly maxEvaluations?: number;
  readonly maxCornerCases?: number;
  readonly baselineFailedCornerIds: readonly string[];
}

async function evaluateCandidate(
  params: RunFixSearchParams,
  overrides: Readonly<Record<string, number>>
): Promise<FixCandidateOutcome> {
  const { ctx, sourceIr, resolvedLoadRef: loadRef } = params;
  const { effectiveSpec: spec } = ctx;
  const nominalOverrides = { ...ctx.baseComponentValueOverrides, ...overrides };
  let plans: readonly SamplePlan[];
  if (spec.corners) {
    // The source IR retains the old centers even when the baseline itself is overridden.
    const expanded = expandCornerPlans(sourceIr, spec, {
      nominalOverrides, loadRef, maxCases: params.maxCornerCases,
    });
    if (!expanded.ok) {
      ctx.diagnostics.push(expanded.diagnostic);
      return { cornerYield: computeYieldStats(["unknown"]), failedCornerIds: [expanded.diagnostic.code] };
    }
    plans = expanded.plans;
  } else {
    plans = [createNominalPlan(ctx.circuitIr, spec, { loadRef, componentValues: nominalOverrides })];
  }

  const cases = await params.runPlans(plans);
  let worstMargin = Infinity;
  for (const sample of cases) {
    if (sample.worstMargin !== undefined && Number.isFinite(sample.worstMargin)) {
      worstMargin = Math.min(worstMargin, sample.worstMargin);
    }
  }
  return {
    cornerYield: computeYieldStats(cases.map(c => c.status)),
    failedCornerIds: cases.filter(c => c.status !== "pass").map(c => c.id),
    ...(Number.isFinite(worstMargin) ? { worstMargin } : {}),
  };
}

export async function runFixProposalSearch(params: RunFixSearchParams): Promise<FixProposal> {
  const { ctx, projectPath, inputDigest, resolvedLoadRef } = params;
  const { circuitIr, effectiveSpec } = ctx;
  const components = extractFixableTargets(circuitIr, undefined, effectiveSpec);
  const fix = effectiveSpec.fix;
  const sweptLoad = effectiveSpec.corners?.loadOhm?.length ? resolvedLoadRef?.trim().toLowerCase() : undefined;
  const allowedRefs = params.allowedRefs ?? fix?.allowedRefs ??
    components.map(c => c.ref).filter(ref => ref.toLowerCase() !== sweptLoad);
  const proposal = await searchAndRankFixes({
    projectPath, inputDigest, components, allowedRefs,
    series: params.series ?? fix?.series,
    boundsByRef: params.boundsByRef ?? fix?.boundsByRef,
    maxNeighbors: params.maxNeighbors ?? fix?.maxNeighbors,
    maxChanges: params.maxChanges ?? fix?.maxChanges,
    maxEvaluations: params.maxEvaluations,
    baselineFailedCornerIds: params.baselineFailedCornerIds,
    signal: ctx.signal,
  }, overrides => evaluateCandidate(params, overrides));

  if (!proposal.feasible) {
    ctx.diagnostics.push(
      createDiagnostic({
        code: "NO_FEASIBLE_FIX",
        severity: "warning",
        stage: "fix",
        message: proposal.failureReason ?? "No feasible standard-series fix passed all corners.",
        suggestion:
          "Expand fix.allowedRefs, increase maxNeighbors/maxChanges, switch to E96 series, or review limit margins.",
        details: {
          series: proposal.series,
          evaluatedCandidates: proposal.evaluatedCandidates,
          allowedRefs: proposal.allowedRefs,
          failedCornerIds: proposal.failedCornerIds ?? [],
        },
      })
    );
  }

  return proposal;
}
