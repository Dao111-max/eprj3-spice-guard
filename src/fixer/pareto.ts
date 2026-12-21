import {
  PARETO_OBJECTIVES,
  type ChangeSet,
  type ComponentIR,
  type FixComponentBoundsSpec,
  type MlccDielectric,
  type ParetoBaselineReference,
  type ParetoCandidatePoint,
  type ParetoComponentUpgradeDetail,
  type ParetoCostBasis,
  type ParetoEvaluationMode,
  type ParetoObjective,
  type ParetoOptimizationResult,
  type ParetoOptimizationSpec,
  type ParetoSolution,
  type ParetoTc1UpgradeSource,
  type ParetoValueOnlyDiagnosis,
} from "../core/index.js";
import {
  isPhysicalDielectricAllowed,
  type CostableComponentKind,
} from "./cost-model.js";
import {
  compareCanonicalRef,
  type FixableComponentTarget,
} from "./patch.js";
import {
  findNeighborSeriesValues,
  formatStandardValue,
  type StandardSeries,
} from "./series.js";

const PARETO_EPS = 1e-12;

export const DEFAULT_PARETO_OBJECTIVE: ParetoObjective = "balanced";
export const DEFAULT_PARETO_MAX_CHANGES = 2;
export const DEFAULT_PARETO_MAX_EVALUATIONS = 24;
export const DEFAULT_PARETO_MAX_NEIGHBORS = 6;

const DIELECTRIC_RANK: Readonly<Record<MlccDielectric, number>> = {
  Y5V: 0,
  X5R: 1,
  X7R: 2,
  C0G: 3,
  NP0: 3,
};

export interface ParetoDominanceVector {
  readonly passesAll?: boolean;
  readonly changeCount: number;
  readonly estimatedBomDeltaUsd: number;
  readonly worstMargin: number;
  readonly totalRelativeChange: number;
}

export interface EvaluatedParetoCandidate {
  readonly id: string;
  readonly summary: string;
  readonly valueOnly: boolean;
  readonly isUnknown: boolean;
  readonly passesAll: boolean;
  readonly passRate: number;
  readonly passedCases?: number;
  readonly totalCases?: number;
  readonly worstMargin?: number;
  readonly normalizedWorstMargin?: number;
  readonly worstLimitId?: string;
  readonly safetyRadiusAlpha?: number;
  readonly changeCount: number;
  readonly precisionUpgradeCount: number;
  readonly dielectricUpgradeCount: number;
  readonly tc1UpgradeCount: number;
  readonly totalRelativeChange: number;
  readonly estimatedBomDeltaUsd: number;
  readonly relativeCostIndex: number;
  readonly upgrades: readonly ParetoComponentUpgradeDetail[];
  readonly changeSet: ChangeSet;
  readonly evaluationsUsed?: number;
  readonly rejectionReason?: string;
}

export interface ComputeParetoFrontierOptions {
  readonly evaluationMode: ParetoEvaluationMode;
  readonly preferredObjective: ParetoObjective;
  readonly costBasis: ParetoCostBasis;
  readonly baselineReference: ParetoBaselineReference;
  readonly budgetExhausted: boolean;
  readonly evaluatedCandidates?: number;
}

export interface ParetoComponentProfile {
  readonly ref: string;
  readonly component: ComponentIR;
  readonly target: FixableComponentTarget;
  readonly kind: CostableComponentKind;
  readonly originalValue: number;
  readonly originalTolerance: number;
  readonly originalTc1Ppm?: number;
  readonly originalDielectric?: MlccDielectric;
  readonly footprint?: string;
}

export interface ParetoComponentChoice {
  readonly ref: string;
  readonly candidateValue: number;
  readonly series: StandardSeries;
  readonly tolerance: number;
  readonly tc1Ppm?: number;
  readonly dielectric?: MlccDielectric;
  readonly footprint?: string;
  readonly tc1UpgradeSource: ParetoTc1UpgradeSource;
}

export interface ParetoCandidateSpec {
  readonly key: string;
  readonly layer: 1 | 2 | 3 | 4;
  readonly valueOnly: boolean;
  readonly choices: readonly ParetoComponentChoice[];
  readonly summary: string;
}

export interface GenerateParetoCandidatesConfig {
  readonly profiles: readonly ParetoComponentProfile[];
  readonly allowedRefs?: readonly string[];
  /** Optional refs eligible for specification-only upgrades (keeping nominal value fixed). Defaults to `allowedRefs`. */
  readonly specUpgradeRefs?: readonly string[];
  readonly series: StandardSeries;
  readonly boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>;
  readonly maxNeighbors?: number;
  readonly paretoSpec?: ParetoOptimizationSpec;
  /** Optional priority ordering of component refs (e.g. from sensitivity ranking). */
  readonly priorityRefs?: readonly string[];
  /** Optional beneficial value-change direction per ref (`+1` increase, `-1` decrease). */
  readonly preferredDirectionByRef?: Readonly<Record<string, 1 | -1>>;
  /** Optional anchor nominal values per ref (e.g. best Layer-1 values discovered in Stage 1). */
  readonly anchorValuesByRef?: Readonly<Record<string, readonly number[]>>;
  readonly maxCandidates?: number;
}

/**
 * Strict multi-objective Pareto dominance check (`a` dominates `b`):
 * - minimize `changeCount`
 * - minimize `estimatedBomDeltaUsd`
 * - maximize `worstMargin`
 * - when all three primary objectives tie within `1e-12`, minimize `totalRelativeChange`.
 */
export function dominatesParetoCandidate(
  a: ParetoDominanceVector,
  b: ParetoDominanceVector
): boolean {
  if (a.passesAll === false || b.passesAll === false) {
    return false;
  }
  if (!Number.isFinite(a.worstMargin) || !Number.isFinite(b.worstMargin)) {
    return false;
  }

  const noWorseChanges = a.changeCount <= b.changeCount;
  const noWorseCost = a.estimatedBomDeltaUsd <= b.estimatedBomDeltaUsd + PARETO_EPS;
  const noWorseMargin = a.worstMargin >= b.worstMargin - PARETO_EPS;

  if (!noWorseChanges || !noWorseCost || !noWorseMargin) {
    return false;
  }

  const strictlyBetterPrimary =
    a.changeCount < b.changeCount ||
    a.estimatedBomDeltaUsd < b.estimatedBomDeltaUsd - PARETO_EPS ||
    a.worstMargin > b.worstMargin + PARETO_EPS;

  if (strictlyBetterPrimary) {
    return true;
  }

  // Exact primary tie -> minimize totalRelativeChange
  return a.totalRelativeChange < b.totalRelativeChange - PARETO_EPS;
}

function formatPlanLabel(index: number): string {
  let n = index;
  let letters = "";
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `方案 ${letters}`;
}

function formatPct(value: number): string {
  return `${Number((value * 100).toPrecision(4))}%`;
}

function formatUsdDelta(delta: number): string {
  const abs = Math.abs(delta);
  const str = abs >= 0.01 ? abs.toFixed(4).replace(/0+$/, "").replace(/\.$/, "") : abs.toFixed(4);
  if (Math.abs(delta) <= PARETO_EPS) return "+$0.0000";
  return `${delta >= 0 ? "+" : "-"}$${str}`;
}

function formatMarginShort(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  const sign = value >= 0 ? "+" : "";
  return `${sign}${Number(value.toPrecision(4))}`;
}

/**
 * Summarizes whether value-only tuning (preserving original tolerance/dielectric/tc1)
 * suffices or whether specification upgrades / multi-component changes are required.
 */
export function buildValueOnlyDiagnosis(
  candidates: readonly EvaluatedParetoCandidate[]
): ParetoValueOnlyDiagnosis {
  const valueOnlyCandidates = candidates.filter((c) => c.valueOnly);
  const evaluatedValueOnlyCount = valueOnlyCandidates.length;
  const feasibleValueOnly = valueOnlyCandidates.filter(
    (c) => !c.isUnknown && c.passesAll && c.worstMargin !== undefined && Number.isFinite(c.worstMargin)
  );
  const feasibleValueOnlyCount = feasibleValueOnly.length;

  const validValueOnly = valueOnlyCandidates.filter(
    (c) => !c.isUnknown && c.worstMargin !== undefined && Number.isFinite(c.worstMargin)
  );

  let best: EvaluatedParetoCandidate | undefined;
  for (const cand of validValueOnly) {
    if (!best) {
      best = cand;
      continue;
    }
    if (cand.passesAll !== best.passesAll) {
      if (cand.passesAll) best = cand;
      continue;
    }
    if (Math.abs(cand.passRate - best.passRate) > PARETO_EPS) {
      if (cand.passRate > best.passRate) best = cand;
      continue;
    }
    const cm = cand.worstMargin ?? -Infinity;
    const bm = best.worstMargin ?? -Infinity;
    if (Math.abs(cm - bm) > PARETO_EPS) {
      if (cm > bm) best = cand;
      continue;
    }
    if (cand.totalRelativeChange < best.totalRelativeChange - PARETO_EPS) {
      best = cand;
    }
  }

  const requiresSpecUpgradeOrMultiChange =
    evaluatedValueOnlyCount > 0 && feasibleValueOnlyCount === 0;

  let summary: string;
  if (evaluatedValueOnlyCount === 0) {
    summary = "未评估仅调标称值候选；直接基于指定规格升级空间开展 Pareto 优化。";
  } else if (feasibleValueOnlyCount === 0) {
    const bestDetail = best
      ? `最佳仅调值候选（${best.summary}）通过率 ${(best.passRate * 100).toFixed(1)}%、最差裕量 ${formatMarginShort(best.worstMargin ?? Number.NaN)}`
      : "所有仅调值候选均未能通过";
    summary = `仅调整标称值并维持原容差/介质共评估 ${evaluatedValueOnlyCount} 套方案，0 套全部通过（${bestDetail}）；必须升级器件精度/温漂/介质或协同调整多器件才能消除联合越限。`;
  } else {
    const bestDetail = best
      ? `最佳仅调值候选（${best.summary}）最差裕量 ${formatMarginShort(best.worstMargin ?? Number.NaN)}`
      : "";
    summary = `仅调整标称值并维持原容差/介质已有 ${feasibleValueOnlyCount}/${evaluatedValueOnlyCount} 套可行解（${bestDetail}）；进一步升级精度/介质或多器件协同可换取更大安全裕量。`;
  }

  return Object.freeze({
    evaluatedValueOnlyCount,
    feasibleValueOnlyCount,
    ...(best !== undefined ? { bestValueOnlyPassRate: best.passRate } : {}),
    ...(best?.worstMargin !== undefined ? { bestValueOnlyWorstMargin: best.worstMargin } : {}),
    ...(best !== undefined ? { bestValueOnlySummary: best.summary } : {}),
    requiresSpecUpgradeOrMultiChange,
    summary,
  });
}


function compareFrontierSortOrder(
  a: EvaluatedParetoCandidate,
  b: EvaluatedParetoCandidate
): number {
  const costDiff = a.estimatedBomDeltaUsd - b.estimatedBomDeltaUsd;
  if (Math.abs(costDiff) > PARETO_EPS) return costDiff;
  if (a.changeCount !== b.changeCount) return a.changeCount - b.changeCount;
  const marginDiff = (b.worstMargin ?? -Infinity) - (a.worstMargin ?? -Infinity);
  if (Math.abs(marginDiff) > PARETO_EPS) return marginDiff;
  const relDiff = a.totalRelativeChange - b.totalRelativeChange;
  if (Math.abs(relDiff) > PARETO_EPS) return relDiff;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareClosestInfeasible(
  a: EvaluatedParetoCandidate,
  b: EvaluatedParetoCandidate
): number {
  const passDiff = b.passRate - a.passRate;
  if (Math.abs(passDiff) > PARETO_EPS) return passDiff;
  const marginDiff = (b.worstMargin ?? -Infinity) - (a.worstMargin ?? -Infinity);
  if (Math.abs(marginDiff) > PARETO_EPS) return marginDiff;
  const costDiff = a.estimatedBomDeltaUsd - b.estimatedBomDeltaUsd;
  if (Math.abs(costDiff) > PARETO_EPS) return costDiff;
  if (a.changeCount !== b.changeCount) return a.changeCount - b.changeCount;
  const relDiff = a.totalRelativeChange - b.totalRelativeChange;
  if (Math.abs(relDiff) > PARETO_EPS) return relDiff;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function selectRecommendedByObjective(
  frontier: readonly EvaluatedParetoCandidate[]
): Partial<Record<ParetoObjective, string>> {
  if (frontier.length === 0) return {};

  const pickBest = (
    cmp: (a: EvaluatedParetoCandidate, b: EvaluatedParetoCandidate) => number
  ): string => {
    const sorted = [...frontier].sort(cmp);
    return sorted[0]!.id;
  };

  const minCost = pickBest((a, b) => {
    const c = a.estimatedBomDeltaUsd - b.estimatedBomDeltaUsd;
    if (Math.abs(c) > PARETO_EPS) return c;
    const m = (b.worstMargin ?? -Infinity) - (a.worstMargin ?? -Infinity);
    if (Math.abs(m) > PARETO_EPS) return m;
    if (a.changeCount !== b.changeCount) return a.changeCount - b.changeCount;
    const r = a.totalRelativeChange - b.totalRelativeChange;
    if (Math.abs(r) > PARETO_EPS) return r;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const maxMargin = pickBest((a, b) => {
    const m = (b.worstMargin ?? -Infinity) - (a.worstMargin ?? -Infinity);
    if (Math.abs(m) > PARETO_EPS) return m;
    const alphaDiff = (b.safetyRadiusAlpha ?? 0) - (a.safetyRadiusAlpha ?? 0);
    if (Math.abs(alphaDiff) > PARETO_EPS) return alphaDiff;
    const c = a.estimatedBomDeltaUsd - b.estimatedBomDeltaUsd;
    if (Math.abs(c) > PARETO_EPS) return c;
    if (a.changeCount !== b.changeCount) return a.changeCount - b.changeCount;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const minChanges = pickBest((a, b) => {
    if (a.changeCount !== b.changeCount) return a.changeCount - b.changeCount;
    const c = a.estimatedBomDeltaUsd - b.estimatedBomDeltaUsd;
    if (Math.abs(c) > PARETO_EPS) return c;
    const m = (b.worstMargin ?? -Infinity) - (a.worstMargin ?? -Infinity);
    if (Math.abs(m) > PARETO_EPS) return m;
    const r = a.totalRelativeChange - b.totalRelativeChange;
    if (Math.abs(r) > PARETO_EPS) return r;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const maxYield = pickBest((a, b) => {
    const p = b.passRate - a.passRate;
    if (Math.abs(p) > PARETO_EPS) return p;
    const aAlpha = a.safetyRadiusAlpha ?? -Infinity;
    const bAlpha = b.safetyRadiusAlpha ?? -Infinity;
    if (Number.isFinite(aAlpha) || Number.isFinite(bAlpha)) {
      const alphaDiff = bAlpha - aAlpha;
      if (Math.abs(alphaDiff) > PARETO_EPS) return alphaDiff;
    }
    const aNorm = a.normalizedWorstMargin ?? a.worstMargin ?? -Infinity;
    const bNorm = b.normalizedWorstMargin ?? b.worstMargin ?? -Infinity;
    if (Math.abs(bNorm - aNorm) > PARETO_EPS) return bNorm - aNorm;
    const m = (b.worstMargin ?? -Infinity) - (a.worstMargin ?? -Infinity);
    if (Math.abs(m) > PARETO_EPS) return m;
    const c = a.estimatedBomDeltaUsd - b.estimatedBomDeltaUsd;
    if (Math.abs(c) > PARETO_EPS) return c;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // Utopia normalized Euclidean knee point for "balanced"
  let costMin = Infinity;
  let costMax = -Infinity;
  let chgMin = Infinity;
  let chgMax = -Infinity;
  let marginMin = Infinity;
  let marginMax = -Infinity;

  for (const s of frontier) {
    const m = s.worstMargin ?? 0;
    if (s.estimatedBomDeltaUsd < costMin) costMin = s.estimatedBomDeltaUsd;
    if (s.estimatedBomDeltaUsd > costMax) costMax = s.estimatedBomDeltaUsd;
    if (s.changeCount < chgMin) chgMin = s.changeCount;
    if (s.changeCount > chgMax) chgMax = s.changeCount;
    if (m < marginMin) marginMin = m;
    if (m > marginMax) marginMax = m;
  }

  const costSpan = costMax - costMin;
  const chgSpan = chgMax - chgMin;
  const marginSpan = marginMax - marginMin;

  const utopiaDistance = (s: EvaluatedParetoCandidate): number => {
    const normCost = costSpan > PARETO_EPS ? (s.estimatedBomDeltaUsd - costMin) / costSpan : 0;
    const normChg = chgSpan > PARETO_EPS ? (s.changeCount - chgMin) / chgSpan : 0;
    const normMargin =
      marginSpan > PARETO_EPS ? (marginMax - (s.worstMargin ?? 0)) / marginSpan : 0;
    return Math.sqrt(normCost * normCost + normChg * normChg + normMargin * normMargin);
  };

  const balanced = pickBest((a, b) => {
    const d = utopiaDistance(a) - utopiaDistance(b);
    if (Math.abs(d) > PARETO_EPS) return d;
    const m = (b.worstMargin ?? -Infinity) - (a.worstMargin ?? -Infinity);
    if (Math.abs(m) > PARETO_EPS) return m;
    const c = a.estimatedBomDeltaUsd - b.estimatedBomDeltaUsd;
    if (Math.abs(c) > PARETO_EPS) return c;
    if (a.changeCount !== b.changeCount) return a.changeCount - b.changeCount;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    balanced,
    "min-cost": minCost,
    "max-margin": maxMargin,
    "min-changes": minChanges,
    "max-yield": maxYield,
  };
}

function buildTradeoffNotes(
  cand: EvaluatedParetoCandidate,
  tags: readonly ParetoObjective[]
): readonly string[] {
  const notes: string[] = [];
  if (tags.length > 0) {
    const tagLabels: Readonly<Record<ParetoObjective, string>> = {
      balanced: "综合均衡拐点",
      "min-cost": "最低参考 BOM 增量",
      "max-margin": "最大最差裕量",
      "min-changes": "最少改动器件数",
      "max-yield": "最高安全半径/鲁棒性",
    };
    notes.push(`目标标签：${tags.map((t) => tagLabels[t]).join("、")}`);
  }

  const alphaNote =
    cand.safetyRadiusAlpha !== undefined && Number.isFinite(cand.safetyRadiusAlpha)
      ? `，安全半径 α*=${Number(cand.safetyRadiusAlpha.toFixed(3))}`
      : "";
  notes.push(
    `改动 ${cand.changeCount} 颗器件，参考 BOM 增量 ${formatUsdDelta(cand.estimatedBomDeltaUsd)}（相对成本 ×${cand.relativeCostIndex.toFixed(2)}），最差裕量 ${formatMarginShort(cand.worstMargin ?? Number.NaN)}${alphaNote}。`
  );

  const specUpgrades: string[] = [];
  for (const u of cand.upgrades) {
    const parts: string[] = [];
    if (u.toleranceUpgraded && u.originalTolerance !== undefined && u.candidateTolerance !== undefined) {
      parts.push(`精度 ±${formatPct(u.originalTolerance)}→±${formatPct(u.candidateTolerance)}`);
    }
    if (u.dielectricUpgraded && u.candidateDielectric !== undefined) {
      parts.push(`介质 ${u.originalDielectric ?? "未标注"}→${u.candidateDielectric}`);
    }
    if (u.tc1Upgraded && u.candidateTc1Ppm !== undefined) {
      const srcNote =
        u.tc1UpgradeSource === "coupled-with-precision" ? "（随高精度电阻耦合）" : "（显式温漂升级）";
      parts.push(`温漂 ${u.originalTc1Ppm ?? 100}→${u.candidateTc1Ppm}ppm/°C${srcNote}`);
    }
    if (parts.length > 0) {
      specUpgrades.push(`${u.ref}：${parts.join("，")}`);
    }
  }
  if (specUpgrades.length > 0) {
    notes.push(`器件规格升级：${specUpgrades.join("；")}。`);
  } else {
    notes.push("仅调整标称值，维持原有器件精度、温漂与介质规格。");
  }

  return Object.freeze(notes);
}

function toParetoSolution(
  cand: EvaluatedParetoCandidate,
  label: string,
  objectiveTags: readonly ParetoObjective[],
  tradeoffNotes: readonly string[]
): ParetoSolution {
  return Object.freeze({
    id: cand.id,
    label,
    objectiveTags: Object.freeze([...objectiveTags]),
    passesAll: cand.passesAll,
    passRate: cand.passRate,
    ...(cand.passedCases !== undefined ? { passedCases: cand.passedCases } : {}),
    ...(cand.totalCases !== undefined ? { totalCases: cand.totalCases } : {}),
    worstMargin: cand.worstMargin ?? Number.NEGATIVE_INFINITY,
    ...(cand.normalizedWorstMargin !== undefined
      ? { normalizedWorstMargin: cand.normalizedWorstMargin }
      : {}),
    ...(cand.worstLimitId !== undefined ? { worstLimitId: cand.worstLimitId } : {}),
    ...(cand.safetyRadiusAlpha !== undefined ? { safetyRadiusAlpha: cand.safetyRadiusAlpha } : {}),
    changeCount: cand.changeCount,
    precisionUpgradeCount: cand.precisionUpgradeCount,
    dielectricUpgradeCount: cand.dielectricUpgradeCount,
    tc1UpgradeCount: cand.tc1UpgradeCount,
    totalRelativeChange: cand.totalRelativeChange,
    estimatedBomDeltaUsd: cand.estimatedBomDeltaUsd,
    relativeCostIndex: cand.relativeCostIndex,
    tradeoffNotes,
    upgrades: Object.freeze([...cand.upgrades]),
    changeSet: cand.changeSet,
    ...(cand.evaluationsUsed !== undefined ? { evaluationsUsed: cand.evaluationsUsed } : {}),
  });
}

/**
 * Computes the strict non-dominated Pareto frontier, dominated mappings, objective
 * recommendations, value-only diagnosis, and closest-infeasible fallback.
 *
 * Candidates with `isUnknown === true` or non-finite `worstMargin` are strictly
 * rejected from the frontier and counted in `unknownRejectedCount`.
 */
export function computeParetoFrontier(
  candidates: readonly EvaluatedParetoCandidate[],
  options: ComputeParetoFrontierOptions
): ParetoOptimizationResult {
  const unknownCandidates: EvaluatedParetoCandidate[] = [];
  const feasibleCandidates: EvaluatedParetoCandidate[] = [];
  const infeasibleCandidates: EvaluatedParetoCandidate[] = [];

  for (const cand of candidates) {
    const hasFiniteMargin =
      cand.worstMargin !== undefined && Number.isFinite(cand.worstMargin);
    if (cand.isUnknown || !hasFiniteMargin) {
      unknownCandidates.push(cand);
      continue;
    }
    if (
      cand.passesAll &&
      cand.passRate >= 1 - PARETO_EPS &&
      cand.worstMargin! >= -PARETO_EPS
    ) {
      feasibleCandidates.push(cand);
    } else {
      infeasibleCandidates.push(cand);
    }
  }

  // Strict non-dominated sort over feasible candidates
  const nonDominatedRaw: EvaluatedParetoCandidate[] = [];
  const dominatedRaw: EvaluatedParetoCandidate[] = [];

  for (let i = 0; i < feasibleCandidates.length; i++) {
    const cand = feasibleCandidates[i]!;
    const candVec: ParetoDominanceVector = {
      passesAll: true,
      changeCount: cand.changeCount,
      estimatedBomDeltaUsd: cand.estimatedBomDeltaUsd,
      worstMargin: cand.worstMargin!,
      totalRelativeChange: cand.totalRelativeChange,
    };
    let isDominated = false;
    for (let j = 0; j < feasibleCandidates.length; j++) {
      if (i === j) continue;
      const other = feasibleCandidates[j]!;
      const otherVec: ParetoDominanceVector = {
        passesAll: true,
        changeCount: other.changeCount,
        estimatedBomDeltaUsd: other.estimatedBomDeltaUsd,
        worstMargin: other.worstMargin!,
        totalRelativeChange: other.totalRelativeChange,
      };
      if (dominatesParetoCandidate(otherVec, candVec)) {
        isDominated = true;
        break;
      }
    }
    if (isDominated) {
      dominatedRaw.push(cand);
    } else {
      nonDominatedRaw.push(cand);
    }
  }

  nonDominatedRaw.sort(compareFrontierSortOrder);
  const recommendedByObjective = selectRecommendedByObjective(nonDominatedRaw);

  const labelById = new Map<string, string>();
  const tagsById = new Map<string, readonly ParetoObjective[]>();
  const frontier: ParetoSolution[] = nonDominatedRaw.map((cand, index) => {
    const label = formatPlanLabel(index);
    const tags = PARETO_OBJECTIVES.filter((obj) => recommendedByObjective[obj] === cand.id);
    labelById.set(cand.id, label);
    tagsById.set(cand.id, tags);
    return toParetoSolution(cand, label, tags, buildTradeoffNotes(cand, tags));
  });

  // Map every dominated feasible candidate to a frontier solution that strictly dominates it
  const dominatedPoints: ParetoCandidatePoint[] = [...dominatedRaw]
    .sort(compareFrontierSortOrder)
    .map((cand) => {
      const candVec: ParetoDominanceVector = {
        passesAll: true,
        changeCount: cand.changeCount,
        estimatedBomDeltaUsd: cand.estimatedBomDeltaUsd,
        worstMargin: cand.worstMargin!,
        totalRelativeChange: cand.totalRelativeChange,
      };
      const frontierDominator =
        nonDominatedRaw.find((f) =>
          dominatesParetoCandidate(
            {
              passesAll: true,
              changeCount: f.changeCount,
              estimatedBomDeltaUsd: f.estimatedBomDeltaUsd,
              worstMargin: f.worstMargin!,
              totalRelativeChange: f.totalRelativeChange,
            },
            candVec
          )
        ) ?? nonDominatedRaw[0];

      return Object.freeze({
        id: cand.id,
        status: "dominated" as const,
        ...(frontierDominator !== undefined ? { dominatedBy: frontierDominator.id } : {}),
        summary: cand.summary,
        passesAll: true,
        passRate: cand.passRate,
        ...(cand.worstMargin !== undefined ? { worstMargin: cand.worstMargin } : {}),
        ...(cand.safetyRadiusAlpha !== undefined
          ? { safetyRadiusAlpha: cand.safetyRadiusAlpha }
          : {}),
        changeCount: cand.changeCount,
        precisionUpgradeCount: cand.precisionUpgradeCount,
        dielectricUpgradeCount: cand.dielectricUpgradeCount,
        tc1UpgradeCount: cand.tc1UpgradeCount,
        estimatedBomDeltaUsd: cand.estimatedBomDeltaUsd,
        relativeCostIndex: cand.relativeCostIndex,
        valueOnly: cand.valueOnly,
      });
    });

  const frontierPoints: ParetoCandidatePoint[] = nonDominatedRaw.map((cand) =>
    Object.freeze({
      id: cand.id,
      status: "frontier" as const,
      label: labelById.get(cand.id)!,
      summary: cand.summary,
      objectiveTags: tagsById.get(cand.id)!,
      passesAll: true,
      passRate: cand.passRate,
      ...(cand.worstMargin !== undefined ? { worstMargin: cand.worstMargin } : {}),
      ...(cand.safetyRadiusAlpha !== undefined
        ? { safetyRadiusAlpha: cand.safetyRadiusAlpha }
        : {}),
      changeCount: cand.changeCount,
      precisionUpgradeCount: cand.precisionUpgradeCount,
      dielectricUpgradeCount: cand.dielectricUpgradeCount,
      tc1UpgradeCount: cand.tc1UpgradeCount,
      estimatedBomDeltaUsd: cand.estimatedBomDeltaUsd,
      relativeCostIndex: cand.relativeCostIndex,
      valueOnly: cand.valueOnly,
    })
  );

  const sortedInfeasible = [...infeasibleCandidates].sort(compareClosestInfeasible);
  const infeasiblePoints: ParetoCandidatePoint[] = sortedInfeasible.map((cand) =>
    Object.freeze({
      id: cand.id,
      status: "infeasible" as const,
      summary: cand.summary,
      passesAll: false,
      passRate: cand.passRate,
      ...(cand.worstMargin !== undefined ? { worstMargin: cand.worstMargin } : {}),
      ...(cand.safetyRadiusAlpha !== undefined
        ? { safetyRadiusAlpha: cand.safetyRadiusAlpha }
        : {}),
      changeCount: cand.changeCount,
      precisionUpgradeCount: cand.precisionUpgradeCount,
      dielectricUpgradeCount: cand.dielectricUpgradeCount,
      tc1UpgradeCount: cand.tc1UpgradeCount,
      estimatedBomDeltaUsd: cand.estimatedBomDeltaUsd,
      relativeCostIndex: cand.relativeCostIndex,
      valueOnly: cand.valueOnly,
      ...(cand.rejectionReason !== undefined ? { rejectionReason: cand.rejectionReason } : {}),
    })
  );

  const unknownPoints: ParetoCandidatePoint[] = unknownCandidates.map((cand) =>
    Object.freeze({
      id: cand.id,
      status: "unknown" as const,
      summary: cand.summary,
      passesAll: false,
      passRate: 0,
      changeCount: cand.changeCount,
      precisionUpgradeCount: cand.precisionUpgradeCount,
      dielectricUpgradeCount: cand.dielectricUpgradeCount,
      tc1UpgradeCount: cand.tc1UpgradeCount,
      estimatedBomDeltaUsd: cand.estimatedBomDeltaUsd,
      relativeCostIndex: cand.relativeCostIndex,
      valueOnly: cand.valueOnly,
      rejectionReason:
        cand.rejectionReason ?? "评估结果为 unknown/未收敛/已取消，严格拒绝进入 Pareto 前沿。",
    })
  );

  const selectedSolutionId =
    frontier.length > 0
      ? recommendedByObjective[options.preferredObjective] ?? frontier[0]!.id
      : undefined;

  let closestInfeasible: ParetoSolution | undefined;
  let failureReason: string | undefined;
  if (frontier.length === 0) {
    const bestInfeasible = sortedInfeasible[0];
    if (bestInfeasible !== undefined) {
      closestInfeasible = toParetoSolution(
        bestInfeasible,
        "最接近可行方案",
        [],
        Object.freeze([
          `未满足全部约束（通过率 ${(bestInfeasible.passRate * 100).toFixed(1)}%，最差裕量 ${formatMarginShort(bestInfeasible.worstMargin ?? Number.NaN)}），仅供参考。`,
        ])
      );
    }
    const evaluatedTotal = options.evaluatedCandidates ?? candidates.length;
    failureReason =
      evaluatedTotal === 0
        ? "当前约束（allowedRefs / lockedRefs / boundsByRef）下未生成任何可评估候选方案。"
        : `已评估 ${evaluatedTotal} 套候选方案，均未在所有约束下通过（不可行 ${infeasibleCandidates.length}，未知/未收敛拒绝 ${unknownCandidates.length}${options.budgetExhausted ? "，评估预算已耗尽" : ""}）。`;
  }

  const valueOnlyDiagnosis = buildValueOnlyDiagnosis(candidates);

  return Object.freeze({
    schemaVersion: 1 as const,
    evaluationMode: options.evaluationMode,
    preferredObjective: options.preferredObjective,
    costBasis: options.costBasis,
    evaluatedCandidates: options.evaluatedCandidates ?? candidates.length,
    feasibleCount: feasibleCandidates.length,
    dominatedCount: dominatedRaw.length,
    infeasibleCount: infeasibleCandidates.length,
    unknownRejectedCount: unknownCandidates.length,
    budgetExhausted: options.budgetExhausted,
    frontier: Object.freeze(frontier),
    allCandidates: Object.freeze([
      ...frontierPoints,
      ...dominatedPoints,
      ...infeasiblePoints,
      ...unknownPoints,
    ]),
    recommendedByObjective: Object.freeze({ ...recommendedByObjective }),
    ...(selectedSolutionId !== undefined ? { selectedSolutionId } : {}),
    baselineReference: options.baselineReference,
    valueOnlyDiagnosis,
    ...(closestInfeasible !== undefined ? { closestInfeasible } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
  });
}


function isSameNumber(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

function lookupRefMap<T>(
  map: Readonly<Record<string, T>> | undefined,
  ref: string
): T | undefined {
  if (!map) return undefined;
  const target = ref.trim().toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.trim().toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

function isChoiceModified(
  profile: ParetoComponentProfile,
  choice: ParetoComponentChoice
): boolean {
  const valChanged = !isSameNumber(choice.candidateValue, profile.originalValue);
  const tolChanged = !isSameNumber(choice.tolerance, profile.originalTolerance);
  const tc1Changed =
    profile.kind === "resistor" &&
    choice.tc1Ppm !== undefined &&
    !isSameNumber(choice.tc1Ppm, profile.originalTc1Ppm ?? 100);
  const dielChanged =
    profile.kind === "capacitor" &&
    choice.dielectric !== undefined &&
    choice.dielectric !== profile.originalDielectric;
  return valChanged || tolChanged || tc1Changed || dielChanged;
}

function isWithinBounds(value: number, bounds: FixComponentBoundsSpec | undefined): boolean {
  if (!Number.isFinite(value) || value <= 0) return false;
  if (bounds?.min !== undefined && value < bounds.min * (1 - 1e-9)) return false;
  if (bounds?.max !== undefined && value > bounds.max * (1 + 1e-9)) return false;
  return true;
}

export function canonicalParetoChoiceKey(choices: readonly ParetoComponentChoice[]): string {
  const sorted = [...choices].sort((a, b) => compareCanonicalRef(a.ref, b.ref));
  return sorted
    .map((c) => {
      const val = Number(c.candidateValue.toPrecision(8));
      const tol = Number(c.tolerance.toPrecision(6));
      const tc1 = c.tc1Ppm !== undefined ? `|tc1=${Number(c.tc1Ppm.toPrecision(6))}` : "";
      const diel = c.dielectric !== undefined ? `|diel=${c.dielectric}` : "";
      return `${c.ref.trim().toUpperCase()}=${val}|tol=${tol}${tc1}${diel}`;
    })
    .join(";");
}

function formatSingleChoiceSummary(
  profile: ParetoComponentProfile,
  choice: ParetoComponentChoice
): string {
  const unit = profile.target.unit;
  const origStr = formatStandardValue(profile.originalValue, unit);
  const candStr = formatStandardValue(choice.candidateValue, unit);
  const valChanged = !isSameNumber(choice.candidateValue, profile.originalValue);
  const tags: string[] = [];

  if (!isSameNumber(choice.tolerance, profile.originalTolerance)) {
    tags.push(`±${formatPct(choice.tolerance)}`);
  }
  if (profile.kind === "capacitor" && choice.dielectric && choice.dielectric !== profile.originalDielectric) {
    tags.push(choice.dielectric);
  }
  if (
    profile.kind === "resistor" &&
    choice.tc1Ppm !== undefined &&
    !isSameNumber(choice.tc1Ppm, profile.originalTc1Ppm ?? 100)
  ) {
    tags.push(`${choice.tc1Ppm}ppm/°C`);
  }

  const tagStr = tags.length > 0 ? ` (${tags.join(", ")})` : "";
  if (valChanged) {
    return `${profile.ref}: ${origStr} -> ${candStr}${tagStr}`;
  }
  return `${profile.ref}: ${origStr}${tagStr}`;
}

function buildCandidateSpec(
  layer: 1 | 2 | 3 | 4,
  valueOnly: boolean,
  choices: readonly ParetoComponentChoice[],
  profileByRefLower: ReadonlyMap<string, ParetoComponentProfile>
): ParetoCandidateSpec {
  const sorted = [...choices].sort((a, b) => compareCanonicalRef(a.ref, b.ref));
  const summary = sorted
    .map((c) => {
      const prof = profileByRefLower.get(c.ref.trim().toLowerCase());
      return prof ? formatSingleChoiceSummary(prof, c) : `${c.ref}=${c.candidateValue}`;
    })
    .join(" + ");
  return Object.freeze({
    key: canonicalParetoChoiceKey(sorted),
    layer,
    valueOnly,
    choices: Object.freeze(sorted),
    summary,
  });
}

function resolveOrderedProfiles(config: GenerateParetoCandidatesConfig): {
  readonly valueProfiles: readonly ParetoComponentProfile[];
  readonly specProfiles: readonly ParetoComponentProfile[];
  readonly profileByRefLower: ReadonlyMap<string, ParetoComponentProfile>;
} {
  const lockedSet = new Set(
    (config.paretoSpec?.lockedRefs ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean)
  );
  const allowedSet =
    config.allowedRefs !== undefined
      ? new Set(config.allowedRefs.map((r) => r.trim().toLowerCase()).filter(Boolean))
      : undefined;
  const specSet =
    config.specUpgradeRefs !== undefined
      ? new Set(config.specUpgradeRefs.map((r) => r.trim().toLowerCase()).filter(Boolean))
      : allowedSet;

  const priorityRank = new Map<string, number>();
  (config.priorityRefs ?? []).forEach((ref, idx) => {
    const key = ref.trim().toLowerCase();
    if (key && !priorityRank.has(key)) priorityRank.set(key, idx);
  });

  const sortProfiles = (list: ParetoComponentProfile[]): ParetoComponentProfile[] =>
    list.sort((a, b) => {
      const ra = priorityRank.get(a.ref.trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      const rb = priorityRank.get(b.ref.trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return compareCanonicalRef(a.ref, b.ref);
    });

  const profileByRefLower = new Map<string, ParetoComponentProfile>();
  const valueProfiles: ParetoComponentProfile[] = [];
  const specProfiles: ParetoComponentProfile[] = [];

  for (const profile of config.profiles) {
    const lower = profile.ref.trim().toLowerCase();
    profileByRefLower.set(lower, profile);
    if (lockedSet.has(lower)) continue;
    if (allowedSet === undefined || allowedSet.has(lower)) {
      valueProfiles.push(profile);
    }
    if (specSet === undefined || specSet.has(lower)) {
      specProfiles.push(profile);
    }
  }

  return {
    valueProfiles: sortProfiles(valueProfiles),
    specProfiles: sortProfiles(specProfiles),
    profileByRefLower,
  };
}

function getResistorUpgradeSpecs(
  profile: ParetoComponentProfile,
  paretoSpec: ParetoOptimizationSpec | undefined
): ReadonlyArray<{
  readonly tolerance: number;
  readonly tc1Ppm: number;
  readonly tc1UpgradeSource: ParetoTc1UpgradeSource;
}> {
  const origTol = profile.originalTolerance;
  const origTc1 = profile.originalTc1Ppm ?? 100;
  const explicitTols = lookupRefMap(paretoSpec?.allowedTolerancesByRef, profile.ref);
  const explicitTc1s = lookupRefMap(paretoSpec?.allowedTc1ByRef, profile.ref);
  const allowTol = paretoSpec?.allowToleranceUpgrade !== false || explicitTols !== undefined;
  const allowTc1 = paretoSpec?.allowTc1Upgrade;

  const targetTols = explicitTols
    ? [...new Set(explicitTols.filter((t) => Number.isFinite(t) && t > 0 && t <= 0.5))].sort(
        (a, b) => b - a
      )
    : allowTol
      ? [0.01, 0.005, 0.001].filter((t) => t < origTol - PARETO_EPS)
      : [];

  const out: Array<{
    readonly tolerance: number;
    readonly tc1Ppm: number;
    readonly tc1UpgradeSource: ParetoTc1UpgradeSource;
  }> = [];
  const seen = new Set<string>();
  const pushUnique = (
    tolerance: number,
    tc1Ppm: number,
    tc1UpgradeSource: ParetoTc1UpgradeSource
  ): void => {
    const key = `${Number(tolerance.toPrecision(6))}|${Number(tc1Ppm.toPrecision(6))}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ tolerance, tc1Ppm, tc1UpgradeSource });
  };

  for (const tol of targetTols) {
    if (explicitTc1s && explicitTc1s.length > 0) {
      const sortedTc1 = [...new Set(explicitTc1s)].sort((a, b) => b - a);
      for (const tc1 of sortedTc1) {
        pushUnique(tol, tc1, isSameNumber(tc1, origTc1) ? "none" : "explicit-tc1");
      }
    } else if (allowTc1 === false) {
      pushUnique(tol, origTc1, "none");
    } else {
      const coupledTc1 =
        tol <= 0.001 + PARETO_EPS
          ? Math.min(origTc1, 25)
          : tol <= 0.005 + PARETO_EPS
            ? Math.min(origTc1, 50)
            : origTc1;
      const source: ParetoTc1UpgradeSource =
        coupledTc1 < origTc1 - PARETO_EPS ? "coupled-with-precision" : "none";
      pushUnique(tol, coupledTc1, source);
    }
  }

  // Explicit tc1-only upgrade at original tolerance
  if (explicitTc1s && explicitTc1s.length > 0) {
    const sortedTc1 = [...new Set(explicitTc1s)].sort((a, b) => b - a);
    for (const tc1 of sortedTc1) {
      if (!isSameNumber(tc1, origTc1)) {
        pushUnique(origTol, tc1, "explicit-tc1");
      }
    }
  } else if (allowTc1 === true) {
    for (const tc1 of [50, 25].filter((t) => t < origTc1 - PARETO_EPS)) {
      pushUnique(origTol, tc1, "explicit-tc1");
    }
  }

  return out;
}

function getCapacitorUpgradeSpecs(
  profile: ParetoComponentProfile,
  paretoSpec: ParetoOptimizationSpec | undefined
): ReadonlyArray<{
  readonly tolerance: number;
  readonly dielectric?: MlccDielectric;
}> {
  const origTol = profile.originalTolerance;
  const origDiel = profile.originalDielectric;
  const explicitDiels = lookupRefMap(paretoSpec?.allowedDielectricsByRef, profile.ref);
  const explicitTols = lookupRefMap(paretoSpec?.allowedTolerancesByRef, profile.ref);
  const allowDiel = paretoSpec?.allowDielectricUpgrade !== false || explicitDiels !== undefined;
  const allowTol = paretoSpec?.allowToleranceUpgrade !== false || explicitTols !== undefined;

  const out: Array<{ readonly tolerance: number; readonly dielectric?: MlccDielectric }> = [];
  const seen = new Set<string>();
  const pushUnique = (tolerance: number, dielectric?: MlccDielectric): void => {
    const key = `${dielectric ?? "none"}|${Number(tolerance.toPrecision(6))}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ tolerance, ...(dielectric !== undefined ? { dielectric } : {}) });
  };

  if (explicitDiels && explicitDiels.length > 0) {
    const tols =
      explicitTols && explicitTols.length > 0
        ? [...new Set(explicitTols)].sort((a, b) => b - a)
        : [origTol];
    for (const diel of explicitDiels) {
      for (const tol of tols) {
        const effTol =
          !explicitTols && (diel === "C0G" || diel === "NP0") && allowTol
            ? Math.min(origTol, 0.05)
            : tol;
        pushUnique(effTol, diel);
      }
    }
    return out;
  }

  // Automatic physically-guarded dielectric upgrades (higher stability than baseline)
  if (allowDiel) {
    const origRank = origDiel !== undefined ? DIELECTRIC_RANK[origDiel] : -1;
    const candidateDiels: MlccDielectric[] = (["C0G", "X7R"] as const).filter(
      (d) =>
        DIELECTRIC_RANK[d] > origRank &&
        isPhysicalDielectricAllowed(profile.originalValue, d, profile.footprint)
    );
    for (const diel of candidateDiels) {
      if (explicitTols && explicitTols.length > 0) {
        for (const tol of [...new Set(explicitTols)].sort((a, b) => b - a)) {
          pushUnique(tol, diel);
        }
      } else if (diel === "C0G" || diel === "NP0") {
        pushUnique(allowTol ? Math.min(origTol, 0.05) : origTol, diel);
      } else {
        pushUnique(allowTol ? Math.min(origTol, 0.1) : origTol, diel);
      }
    }
  }

  // Tolerance-only upgrades keeping original dielectric
  if (allowTol) {
    const targetTols = explicitTols
      ? [...new Set(explicitTols)].sort((a, b) => b - a)
      : [0.1, 0.05].filter((t) => t < origTol - PARETO_EPS);
    for (const tol of targetTols) {
      pushUnique(tol, origDiel);
    }
  }

  return out;
}

/**
 * Stage 1 (Layer 1): generates value-only E24/E96 candidates preserving original
 * tolerance, dielectric, and tc1 specifications (never inferring precision from E-series).
 */
export function generateValueOnlyCandidateSpecs(
  config: GenerateParetoCandidatesConfig
): readonly ParetoCandidateSpec[] {
  const { valueProfiles, profileByRefLower } = resolveOrderedProfiles(config);
  const maxNeighbors = config.maxNeighbors ?? DEFAULT_PARETO_MAX_NEIGHBORS;
  const maxCandidates = config.maxCandidates ?? Number.MAX_SAFE_INTEGER;
  const seenKeys = new Set<string>();
  const perProfileSpecs: ParetoCandidateSpec[][] = [];

  for (const profile of valueProfiles) {
    const bounds = lookupRefMap(config.boundsByRef, profile.ref);
    const rawNeighbors = findNeighborSeriesValues(profile.originalValue, config.series, {
      maxPerSide: maxNeighbors,
      includeNominal: false,
      ...(bounds?.min !== undefined ? { min: bounds.min } : {}),
      ...(bounds?.max !== undefined ? { max: bounds.max } : {}),
    });

    const up = rawNeighbors
      .filter((v) => v > profile.originalValue && isWithinBounds(v, bounds))
      .sort((a, b) => a - b);
    const down = rawNeighbors
      .filter((v) => v < profile.originalValue && isWithinBounds(v, bounds))
      .sort((a, b) => b - a);

    // Multi-scale ordering: sample immediate step + coarse strides first so large E96/E24 shifts are discovered early
    const multiScaleOrder = (arr: readonly number[]): number[] => {
      if (arr.length <= 3) return [...arr];
      const stride = Math.max(2, Math.round(arr.length / 4));
      const picked = new Set<number>();
      const ordered: number[] = [];
      const addIdx = (idx: number): void => {
        if (idx >= 0 && idx < arr.length && !picked.has(idx)) {
          picked.add(idx);
          ordered.push(arr[idx]!);
        }
      };
      addIdx(0);
      for (let idx = stride; idx < arr.length; idx += stride) addIdx(idx);
      addIdx(arr.length - 1);
      for (let idx = 0; idx < arr.length; idx++) addIdx(idx);
      return ordered;
    };

    const upOrdered = multiScaleOrder(up);
    const downOrdered = multiScaleOrder(down);
    const dir = lookupRefMap(config.preferredDirectionByRef, profile.ref);
    const neighbors: number[] = [];
    if (dir === 1) {
      neighbors.push(...upOrdered, ...downOrdered);
    } else if (dir === -1) {
      neighbors.push(...downOrdered, ...upOrdered);
    } else {
      const m = Math.max(upOrdered.length, downOrdered.length);
      for (let i = 0; i < m; i++) {
        if (i < upOrdered.length) neighbors.push(upOrdered[i]!);
        if (i < downOrdered.length) neighbors.push(downOrdered[i]!);
      }
    }

    const list: ParetoCandidateSpec[] = [];
    for (const val of neighbors) {
      if (!isWithinBounds(val, bounds) || isSameNumber(val, profile.originalValue)) continue;
      const choice: ParetoComponentChoice = {
        ref: profile.ref,
        candidateValue: val,
        series: config.series,
        tolerance: profile.originalTolerance,
        ...(profile.originalTc1Ppm !== undefined ? { tc1Ppm: profile.originalTc1Ppm } : {}),
        ...(profile.originalDielectric !== undefined
          ? { dielectric: profile.originalDielectric }
          : {}),
        ...(profile.footprint !== undefined ? { footprint: profile.footprint } : {}),
        tc1UpgradeSource: "none",
      };
      const spec = buildCandidateSpec(1, true, [choice], profileByRefLower);
      if (!seenKeys.has(spec.key)) {
        seenKeys.add(spec.key);
        list.push(spec);
      }
    }
    if (list.length > 0) perProfileSpecs.push(list);
  }

  // Round-robin interleave across editable components by neighbor proximity rank
  const out: ParetoCandidateSpec[] = [];
  const maxLen = perProfileSpecs.reduce((m, arr) => Math.max(m, arr.length), 0);
  for (let rank = 0; rank < maxLen && out.length < maxCandidates; rank++) {
    for (const arr of perProfileSpecs) {
      const item = arr[rank];
      if (item !== undefined && out.length < maxCandidates) {
        out.push(item);
      }
    }
  }
  return out;
}

/**
 * Stage 2 (Layers 2, 3, 4): generates resistor precision/tc1 upgrades (Layer 2),
 * capacitor dielectric/tolerance upgrades (Layer 3), and multi-component combinations
 * (Layer 4, when `maxChanges >= 2`), anchored around Stage-1 top nominal values.
 */
export function generateUpgradeAndMultiChangeCandidateSpecs(
  config: GenerateParetoCandidatesConfig,
  existingKeys?: ReadonlySet<string>
): readonly ParetoCandidateSpec[] {
  const { valueProfiles, specProfiles, profileByRefLower } = resolveOrderedProfiles(config);
  const maxChanges = config.paretoSpec?.maxChanges ?? DEFAULT_PARETO_MAX_CHANGES;
  const maxCandidates = config.maxCandidates ?? Number.MAX_SAFE_INTEGER;
  const seenKeys = new Set<string>(existingKeys ?? []);
  const out: ParetoCandidateSpec[] = [];

  const valueEditableLower = new Set(valueProfiles.map((p) => p.ref.trim().toLowerCase()));

  const getAnchorValues = (profile: ParetoComponentProfile): readonly number[] => {
    const bounds = lookupRefMap(config.boundsByRef, profile.ref);
    const anchors: number[] = [];
    const pushVal = (v: number): void => {
      if (!Number.isFinite(v) || v <= 0) return;
      if (
        !isSameNumber(v, profile.originalValue) &&
        (!valueEditableLower.has(profile.ref.trim().toLowerCase()) || !isWithinBounds(v, bounds))
      ) {
        return;
      }
      if (!anchors.some((a) => isSameNumber(a, v))) {
        anchors.push(v);
      }
    };
    const supplied = lookupRefMap(config.anchorValuesByRef, profile.ref) ?? [];
    for (const v of supplied.slice(0, 2)) pushVal(v);
    pushVal(profile.originalValue);
    return anchors;
  };

  const pushSpec = (spec: ParetoCandidateSpec): boolean => {
    if (out.length >= maxCandidates || seenKeys.has(spec.key)) return false;
    seenKeys.add(spec.key);
    out.push(spec);
    return true;
  };

  // Track compact top choices per ref for Layer 4 multi-component combinations
  const layer4PoolByRef = new Map<string, ParetoComponentChoice[]>();
  const addLayer4Choice = (choice: ParetoComponentChoice, maxPerRef = 3): void => {
    const key = choice.ref.trim().toLowerCase();
    const list = layer4PoolByRef.get(key) ?? [];
    if (list.length >= maxPerRef) return;
    const cKey = canonicalParetoChoiceKey([choice]);
    if (!list.some((x) => canonicalParetoChoiceKey([x]) === cKey)) {
      list.push(choice);
      layer4PoolByRef.set(key, list);
    }
  };

  // Seed Layer 4 pool with each value-editable ref's top anchor value-only choice
  for (const profile of valueProfiles) {
    const anchors = getAnchorValues(profile);
    const bestNonOrig = anchors.find((v) => !isSameNumber(v, profile.originalValue));
    if (bestNonOrig !== undefined) {
      addLayer4Choice({
        ref: profile.ref,
        candidateValue: bestNonOrig,
        series: config.series,
        tolerance: profile.originalTolerance,
        ...(profile.originalTc1Ppm !== undefined ? { tc1Ppm: profile.originalTc1Ppm } : {}),
        ...(profile.originalDielectric !== undefined
          ? { dielectric: profile.originalDielectric }
          : {}),
        ...(profile.footprint !== undefined ? { footprint: profile.footprint } : {}),
        tc1UpgradeSource: "none",
      });
    }
  }

  const secondarySpecs: ParetoCandidateSpec[] = [];

  // Layer 2: Resistor tolerance / tc1 upgrades (Pass 1: top-1 anchor per ref; secondary anchors deferred)
  for (const profile of specProfiles) {
    if (profile.kind !== "resistor") continue;
    const anchors = getAnchorValues(profile);
    const upgrades = getResistorUpgradeSpecs(profile, config.paretoSpec);
    for (let aIdx = 0; aIdx < anchors.length; aIdx++) {
      const val = anchors[aIdx]!;
      for (const upg of upgrades) {
        const choice: ParetoComponentChoice = {
          ref: profile.ref,
          candidateValue: val,
          series: config.series,
          tolerance: upg.tolerance,
          tc1Ppm: upg.tc1Ppm,
          ...(profile.footprint !== undefined ? { footprint: profile.footprint } : {}),
          tc1UpgradeSource: upg.tc1UpgradeSource,
        };
        if (!isChoiceModified(profile, choice)) continue;
        const spec = buildCandidateSpec(2, false, [choice], profileByRefLower);
        if (aIdx === 0) {
          pushSpec(spec);
          addLayer4Choice(choice);
        } else {
          secondarySpecs.push(spec);
        }
      }
    }
  }

  // Layer 3: Capacitor dielectric / tolerance upgrades (Pass 1: primary upgrade per capacitor first)
  const capSpecsByTier: ParetoCandidateSpec[][] = [];
  for (const profile of specProfiles) {
    if (profile.kind !== "capacitor") continue;
    const anchors = getAnchorValues(profile);
    const upgrades = getCapacitorUpgradeSpecs(profile, config.paretoSpec);
    for (let aIdx = 0; aIdx < anchors.length; aIdx++) {
      const val = anchors[aIdx]!;
      for (let uIdx = 0; uIdx < upgrades.length; uIdx++) {
        const upg = upgrades[uIdx]!;
        const choice: ParetoComponentChoice = {
          ref: profile.ref,
          candidateValue: val,
          series: config.series,
          tolerance: upg.tolerance,
          ...(upg.dielectric !== undefined ? { dielectric: upg.dielectric } : {}),
          ...(profile.footprint !== undefined ? { footprint: profile.footprint } : {}),
          tc1UpgradeSource: "none",
        };
        if (!isChoiceModified(profile, choice)) continue;
        const spec = buildCandidateSpec(3, false, [choice], profileByRefLower);
        if (aIdx === 0) {
          const tier = capSpecsByTier[uIdx] ?? [];
          tier.push(spec);
          capSpecsByTier[uIdx] = tier;
          addLayer4Choice(choice);
        } else {
          secondarySpecs.push(spec);
        }
      }
    }
  }
  for (const tier of capSpecsByTier) {
    if (!tier) continue;
    for (const spec of tier) pushSpec(spec);
  }

  // Layer 4: Multi-component combinations (round-robin across pairs so R+C and R+R synergies both run early)
  if (maxChanges >= 2 && out.length < maxCandidates) {
    const orderedRefs: string[] = [];
    const pushRef = (r: string): void => {
      const lower = r.trim().toLowerCase();
      if (layer4PoolByRef.has(lower) && !orderedRefs.includes(lower)) {
        orderedRefs.push(lower);
      }
    };
    for (const p of valueProfiles) pushRef(p.ref);
    for (const p of specProfiles) pushRef(p.ref);

    const pairBuckets: ParetoCandidateSpec[][] = [];
    for (let i = 0; i < orderedRefs.length; i++) {
      const choicesA = layer4PoolByRef.get(orderedRefs[i]!) ?? [];
      for (let j = i + 1; j < orderedRefs.length; j++) {
        const choicesB = layer4PoolByRef.get(orderedRefs[j]!) ?? [];
        const bucket: ParetoCandidateSpec[] = [];
        for (const a of choicesA) {
          for (const b of choicesB) {
            const profA = profileByRefLower.get(a.ref.trim().toLowerCase());
            const profB = profileByRefLower.get(b.ref.trim().toLowerCase());
            if (!profA || !profB) continue;
            const bothValueOnly =
              isSameNumber(a.tolerance, profA.originalTolerance) &&
              a.dielectric === profA.originalDielectric &&
              a.tc1UpgradeSource === "none" &&
              isSameNumber(b.tolerance, profB.originalTolerance) &&
              b.dielectric === profB.originalDielectric &&
              b.tc1UpgradeSource === "none";
            bucket.push(buildCandidateSpec(4, bothValueOnly, [a, b], profileByRefLower));
          }
        }
        if (bucket.length > 0) pairBuckets.push(bucket);
      }
    }

    const maxBucketLen = pairBuckets.reduce((m, b) => Math.max(m, b.length), 0);
    for (let rank = 0; rank < maxBucketLen && out.length < maxCandidates; rank++) {
      for (const bucket of pairBuckets) {
        const spec = bucket[rank];
        if (spec !== undefined && out.length < maxCandidates) {
          pushSpec(spec);
        }
      }
    }
  }

  // Pass 2: Drain secondary-anchor upgrade candidates if budget remains
  for (const spec of secondarySpecs) {
    if (out.length >= maxCandidates) break;
    pushSpec(spec);
  }

  return out;
}

/**
 * Generates deduplicated layered Pareto candidate specifications across Layers 1–4.
 */
export function generateParetoCandidateSpecs(
  config: GenerateParetoCandidatesConfig
): readonly ParetoCandidateSpec[] {
  const maxCandidates = config.maxCandidates ?? Number.MAX_SAFE_INTEGER;
  const layer1 = generateValueOnlyCandidateSpecs({
    ...config,
    maxCandidates,
  });
  if (layer1.length >= maxCandidates) {
    return layer1.slice(0, maxCandidates);
  }
  const existingKeys = new Set(layer1.map((c) => c.key));
  const rest = generateUpgradeAndMultiChangeCandidateSpecs(
    {
      ...config,
      maxCandidates: maxCandidates - layer1.length,
    },
    existingKeys
  );
  return [...layer1, ...rest];
}
