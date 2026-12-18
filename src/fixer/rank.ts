import type {
  ChangeSet,
  FixCandidateEvaluation,
  FixComponentBoundsSpec,
  FixProposal,
  YieldStats,
} from "../core/index.js";
import {
  buildChangeSet,
  compareCanonicalRef,
  type FixableComponentTarget,
} from "./patch.js";
import {
  DEFAULT_NEIGHBOR_MAX_PER_SIDE,
  findNeighborSeriesValues,
  type StandardSeries,
} from "./series.js";

export const DEFAULT_FIX_SERIES: StandardSeries = "E24";
export const DEFAULT_FIX_MAX_NEIGHBORS = DEFAULT_NEIGHBOR_MAX_PER_SIDE;
export const DEFAULT_FIX_MAX_CHANGES = 1;
export const DEFAULT_FIX_MAX_EVALUATIONS = 128;

const RANK_TIE_EPS = 1e-12;

export interface FixCandidateOutcome {
  readonly cornerYield: YieldStats;
  readonly worstMargin?: number;
  readonly failedCornerIds: readonly string[];
}

export type FixCandidateEvaluator = (
  overrides: Readonly<Record<string, number>>,
  signal?: AbortSignal
) => Promise<FixCandidateOutcome> | FixCandidateOutcome;

export interface FixSearchConfig {
  readonly projectPath: string;
  readonly inputDigest: string;
  readonly generatedAt?: string;
  /** Available tunable passive components (e.g. extracted from CircuitIR). */
  readonly components: readonly FixableComponentTarget[];
  /**
   * Explicit whitelist of modifiable component designators. Components outside
   * `allowedRefs` are NEVER modified. When omitted, all `components` are allowed.
   */
  readonly allowedRefs?: readonly string[];
  /** Preferred IEC 60063 standard series (default `"E24"`). */
  readonly series?: StandardSeries;
  /** Optional per-component inclusive search bounds `[min, max]`. */
  readonly boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>;
  /** Maximum standard-series neighbors per side of nominal (default `6`). */
  readonly maxNeighbors?: number;
  /** Maximum simultaneously modified components per candidate (default `1`). */
  readonly maxChanges?: number;
  /** Hard evaluation budget across all candidate combinations (default `128`). */
  readonly maxEvaluations?: number;
  /** Optional baseline failing corner IDs retained if no candidate is feasible. */
  readonly baselineFailedCornerIds?: readonly string[];
  readonly signal?: AbortSignal;
}

interface CandidateDraft {
  readonly changeCount: number;
  readonly totalRelativeChange: number;
  readonly maxRelativeChange: number;
  readonly items: readonly {
    readonly target: FixableComponentTarget;
    readonly candidateValue: number;
    readonly absRelChange: number;
  }[];
}

interface TargetNeighborPool {
  readonly target: FixableComponentTarget;
  readonly neighbors: readonly {
    readonly value: number;
    readonly absRelChange: number;
  }[];
}

function compareDraftCanonicalItems(
  a: CandidateDraft["items"],
  b: CandidateDraft["items"]
): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const itemA = a[i]!;
    const itemB = b[i]!;
    const refCmp = compareCanonicalRef(itemA.target.ref, itemB.target.ref);
    if (refCmp !== 0) return refCmp;
    if (itemA.candidateValue !== itemB.candidateValue) {
      return itemA.candidateValue - itemB.candidateValue;
    }
  }
  return a.length - b.length;
}

function compareCandidateDraftPriority(a: CandidateDraft, b: CandidateDraft): number {
  if (a.changeCount !== b.changeCount) {
    return a.changeCount - b.changeCount;
  }
  if (Math.abs(a.totalRelativeChange - b.totalRelativeChange) > RANK_TIE_EPS) {
    return a.totalRelativeChange - b.totalRelativeChange;
  }
  if (Math.abs(a.maxRelativeChange - b.maxRelativeChange) > RANK_TIE_EPS) {
    return a.maxRelativeChange - b.maxRelativeChange;
  }
  return compareDraftCanonicalItems(a.items, b.items);
}

function compareChangeSetCanonical(a: ChangeSet, b: ChangeSet): number {
  const len = Math.min(a.changes.length, b.changes.length);
  for (let i = 0; i < len; i++) {
    const ca = a.changes[i]!;
    const cb = b.changes[i]!;
    const refCmp = compareCanonicalRef(ca.ref, cb.ref);
    if (refCmp !== 0) return refCmp;
    if (ca.candidateValue !== cb.candidateValue) {
      return ca.candidateValue - cb.candidateValue;
    }
  }
  return a.changes.length - b.changes.length;
}

function compareOptionalWorstMarginDesc(
  a: number | undefined,
  b: number | undefined
): number {
  const aFinite = a !== undefined && Number.isFinite(a);
  const bFinite = b !== undefined && Number.isFinite(b);
  if (aFinite && bFinite) {
    if (Math.abs(a - b) > RANK_TIE_EPS) {
      return b - a;
    }
    return 0;
  }
  if (aFinite) return -1;
  if (bFinite) return 1;
  return 0;
}

/**
 * Deterministic comparator for fix candidate evaluations:
 * 1. `passesAllCorners` (`true` first)
 * 2. `changeCount` ascending
 * 3. `totalRelativeChange` ascending (tie eps `1e-12`), then `maxRelativeChange` ascending
 * 4. `worstMargin` descending (higher safety margin wins)
 * 5. Canonical `(ref, candidateValue)` ascending tie-breaker
 */
export function compareFixCandidates(
  a: Omit<FixCandidateEvaluation, "rank">,
  b: Omit<FixCandidateEvaluation, "rank">
): number {
  if (a.passesAllCorners !== b.passesAllCorners) {
    return a.passesAllCorners ? -1 : 1;
  }
  if (a.changeCount !== b.changeCount) {
    return a.changeCount - b.changeCount;
  }
  if (Math.abs(a.totalRelativeChange - b.totalRelativeChange) > RANK_TIE_EPS) {
    return a.totalRelativeChange - b.totalRelativeChange;
  }
  if (Math.abs(a.maxRelativeChange - b.maxRelativeChange) > RANK_TIE_EPS) {
    return a.maxRelativeChange - b.maxRelativeChange;
  }
  const marginCmp = compareOptionalWorstMarginDesc(a.worstMargin, b.worstMargin);
  if (marginCmp !== 0) {
    return marginCmp;
  }
  return compareChangeSetCanonical(a.changeSet, b.changeSet);
}

/**
 * Compares failing candidates to select the most informative failing attempt
 * when no feasible fix exists (more passed corners -> higher worstMargin -> smaller change).
 */
function compareFailingCandidates(
  a: Omit<FixCandidateEvaluation, "rank">,
  b: Omit<FixCandidateEvaluation, "rank">
): number {
  const passRatioA =
    a.cornerYield.planned > 0 ? a.cornerYield.passed / a.cornerYield.planned : 0;
  const passRatioB =
    b.cornerYield.planned > 0 ? b.cornerYield.passed / b.cornerYield.planned : 0;
  if (Math.abs(passRatioA - passRatioB) > RANK_TIE_EPS) {
    return passRatioB - passRatioA;
  }
  if (a.cornerYield.unknown !== b.cornerYield.unknown) {
    return a.cornerYield.unknown - b.cornerYield.unknown;
  }
  const marginCmp = compareOptionalWorstMarginDesc(a.worstMargin, b.worstMargin);
  if (marginCmp !== 0) {
    return marginCmp;
  }
  return compareFixCandidates(a, b);
}

class MinHeap<T> {
  private readonly items: T[] = [];

  constructor(private readonly compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    this.items.push(item);
    this.siftUp(this.items.length - 1);
  }

  pop(): T | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(index: number): void {
    let idx = index;
    while (idx > 0) {
      const parent = Math.floor((idx - 1) / 2);
      const curr = this.items[idx]!;
      const par = this.items[parent]!;
      if (this.compare(curr, par) < 0) {
        this.items[idx] = par;
        this.items[parent] = curr;
        idx = parent;
      } else {
        break;
      }
    }
  }

  private siftDown(index: number): void {
    let idx = index;
    const len = this.items.length;
    while (true) {
      const left = idx * 2 + 1;
      const right = idx * 2 + 2;
      let smallest = idx;

      if (left < len && this.compare(this.items[left]!, this.items[smallest]!) < 0) {
        smallest = left;
      }
      if (right < len && this.compare(this.items[right]!, this.items[smallest]!) < 0) {
        smallest = right;
      }
      if (smallest !== idx) {
        const tmp = this.items[idx]!;
        this.items[idx] = this.items[smallest]!;
        this.items[smallest] = tmp;
        idx = smallest;
      } else {
        break;
      }
    }
  }
}

interface CombinationHeapState {
  readonly targetIndices: readonly number[];
  readonly neighborPositions: readonly number[];
  readonly draft: CandidateDraft;
}

function buildCandidateDraft(
  pools: readonly TargetNeighborPool[],
  targetIndices: readonly number[],
  neighborPositions: readonly number[]
): CandidateDraft {
  const items: {
    readonly target: FixableComponentTarget;
    readonly candidateValue: number;
    readonly absRelChange: number;
  }[] = [];

  let totalRelativeChange = 0;
  let maxRelativeChange = 0;

  for (let i = 0; i < targetIndices.length; i++) {
    const pool = pools[targetIndices[i]!]!;
    const neighbor = pool.neighbors[neighborPositions[i]!]!;
    totalRelativeChange += neighbor.absRelChange;
    if (neighbor.absRelChange > maxRelativeChange) {
      maxRelativeChange = neighbor.absRelChange;
    }
    items.push({
      target: pool.target,
      candidateValue: neighbor.value,
      absRelChange: neighbor.absRelChange,
    });
  }

  // Canonicalize item order by component ref so tie-breaking never depends on input order.
  items.sort((a, b) => compareCanonicalRef(a.target.ref, b.target.ref));

  return {
    changeCount: items.length,
    totalRelativeChange,
    maxRelativeChange,
    items,
  };
}

/**
 * Generates up to `limit` k-component combinations lazily in deterministic
 * `(totalRelativeChange, maxRelativeChange, canonicalKey)` priority order
 * without materializing the full combinatorial Cartesian product.
 */
function* generateKChangeDrafts(
  poolsByMinDist: readonly TargetNeighborPool[],
  k: number,
  limit: number
): Generator<CandidateDraft> {
  if (k <= 0 || k > poolsByMinDist.length || limit <= 0) {
    return;
  }

  const heap = new MinHeap<CombinationHeapState>((a, b) =>
    compareCandidateDraftPriority(a.draft, b.draft)
  );
  const visited = new Set<string>();

  const enqueue = (
    targetIndices: readonly number[],
    neighborPositions: readonly number[]
  ): void => {
    const key = `${targetIndices.join(",")}|${neighborPositions.join(",")}`;
    if (visited.has(key)) {
      return;
    }
    visited.add(key);
    heap.push({
      targetIndices,
      neighborPositions,
      draft: buildCandidateDraft(poolsByMinDist, targetIndices, neighborPositions),
    });
  };

  const initialTargets = Array.from({ length: k }, (_, i) => i);
  const initialPositions = Array.from({ length: k }, () => 0);
  enqueue(initialTargets, initialPositions);

  let yielded = 0;
  while (yielded < limit && heap.size > 0) {
    const state = heap.pop()!;
    yield state.draft;
    yielded += 1;

    // 1. Expand neighbor positions for the current component subset
    for (let slot = 0; slot < k; slot++) {
      const pool = poolsByMinDist[state.targetIndices[slot]!]!;
      const nextPos = state.neighborPositions[slot]! + 1;
      if (nextPos < pool.neighbors.length) {
        const nextPositions = [...state.neighborPositions];
        nextPositions[slot] = nextPos;
        enqueue(state.targetIndices, nextPositions);
      }
    }

    // 2. Expand strictly increasing component subsets from zero-position seeds
    const allZeroPos = state.neighborPositions.every((pos) => pos === 0);
    if (allZeroPos) {
      for (let slot = 0; slot < k; slot++) {
        const nextTargetIdx = state.targetIndices[slot]! + 1;
        const upperLimit =
          slot === k - 1 ? poolsByMinDist.length : state.targetIndices[slot + 1]!;
        if (nextTargetIdx < upperLimit) {
          const nextTargets = [...state.targetIndices];
          nextTargets[slot] = nextTargetIdx;
          enqueue(nextTargets, state.neighborPositions);
        }
      }
    }
  }
}

function resolveBoundsForRef(
  ref: string,
  boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>
): FixComponentBoundsSpec | undefined {
  if (!boundsByRef) return undefined;
  const exact = boundsByRef[ref];
  if (exact !== undefined) return exact;
  const lower = ref.toLowerCase();
  for (const [key, value] of Object.entries(boundsByRef)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function dedupeStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return Object.freeze(out);
}

/**
 * Pure, solver-agnostic E24/E96 standard-series parameter fix search and ranking engine.
 *
 * Strictly enforces `allowedRefs` (never modifying unauthorized components), respects
 * per-component bounds and evaluation budgets, honors `AbortSignal`, guarantees zero
 * filesystem writes (`readOnlyGuaranteed: true`), and produces deterministic rankings.
 */
export async function searchAndRankFixes(
  config: FixSearchConfig,
  evaluateCandidate: FixCandidateEvaluator
): Promise<FixProposal> {
  const series = config.series ?? DEFAULT_FIX_SERIES;
  const maxNeighbors = config.maxNeighbors ?? DEFAULT_FIX_MAX_NEIGHBORS;
  const maxChanges = config.maxChanges ?? DEFAULT_FIX_MAX_CHANGES;
  const maxEvaluations = config.maxEvaluations ?? DEFAULT_FIX_MAX_EVALUATIONS;

  if (!Number.isInteger(maxNeighbors) || maxNeighbors < 1) {
    throw new RangeError(`maxNeighbors must be an integer >= 1 (got ${maxNeighbors}).`);
  }
  if (!Number.isInteger(maxChanges) || maxChanges < 1) {
    throw new RangeError(`maxChanges must be an integer >= 1 (got ${maxChanges}).`);
  }
  if (!Number.isInteger(maxEvaluations) || maxEvaluations < 1) {
    throw new RangeError(`maxEvaluations must be an integer >= 1 (got ${maxEvaluations}).`);
  }

  const projectPath = config.projectPath.trim();
  const inputDigest = config.inputDigest.trim();
  if (projectPath.length === 0) {
    throw new RangeError("FixSearchConfig.projectPath must be a non-empty string.");
  }
  if (inputDigest.length === 0) {
    throw new RangeError("FixSearchConfig.inputDigest must be a non-empty string.");
  }

  const generatedAt =
    config.generatedAt !== undefined && config.generatedAt.trim().length > 0
      ? config.generatedAt.trim()
      : new Date().toISOString();

  // Deduplicate and validate incoming components
  const byRefLower = new Map<string, FixableComponentTarget>();
  for (const comp of config.components) {
    const key = comp.ref.trim().toLowerCase();
    if (key.length === 0) {
      throw new RangeError("Component ref must be a non-empty string.");
    }
    if (byRefLower.has(key)) {
      throw new RangeError(`Duplicate component ref "${comp.ref}" in FixSearchConfig.components.`);
    }
    byRefLower.set(key, comp);
  }

  // Filter strictly to allowedRefs (never touch unauthorized components)
  const eligibleTargets: FixableComponentTarget[] = [];
  if (config.allowedRefs !== undefined) {
    const seenAllowed = new Set<string>();
    for (const rawRef of config.allowedRefs) {
      const key = rawRef.trim().toLowerCase();
      if (key.length === 0 || seenAllowed.has(key)) {
        continue;
      }
      seenAllowed.add(key);
      const match = byRefLower.get(key);
      if (match) {
        eligibleTargets.push(match);
      }
    }
  } else {
    for (const comp of byRefLower.values()) {
      eligibleTargets.push(comp);
    }
  }

  eligibleTargets.sort((a, b) => compareCanonicalRef(a.ref, b.ref));
  const allowedRefs = Object.freeze(eligibleTargets.map((target) => target.ref));
  const baselineFailedCornerIds = dedupeStrings(config.baselineFailedCornerIds ?? []);

  if (config.signal?.aborted) {
    return Object.freeze({
      feasible: false,
      series,
      evaluatedCandidates: 0,
      allowedRefs,
      candidates: Object.freeze([]),
      failureReason: "Fix search was cancelled before evaluating any candidate.",
      failedCornerIds: baselineFailedCornerIds,
      readOnlyGuaranteed: true as const,
    });
  }

  if (eligibleTargets.length === 0) {
    return Object.freeze({
      feasible: false,
      series,
      evaluatedCandidates: 0,
      allowedRefs,
      candidates: Object.freeze([]),
      failureReason:
        config.allowedRefs !== undefined
          ? "No tunable passive components match allowedRefs."
          : "No tunable passive components were provided for fix search.",
      failedCornerIds: baselineFailedCornerIds,
      readOnlyGuaranteed: true as const,
    });
  }

  // Enumerate deterministic standard-series neighbors for each allowed component (excluding nominal)
  const pools: TargetNeighborPool[] = [];
  for (const target of eligibleTargets) {
    const bounds = resolveBoundsForRef(target.ref, config.boundsByRef);
    const neighborValues = findNeighborSeriesValues(target.originalValue, series, {
      ...(bounds?.min !== undefined ? { min: bounds.min } : {}),
      ...(bounds?.max !== undefined ? { max: bounds.max } : {}),
      maxPerSide: maxNeighbors,
      includeNominal: false,
    });
    if (neighborValues.length === 0) {
      continue;
    }
    const neighbors = neighborValues.map((value) => ({
      value,
      absRelChange: Math.abs(value - target.originalValue) / target.originalValue,
    }));
    pools.push({ target, neighbors });
  }

  if (pools.length === 0) {
    return Object.freeze({
      feasible: false,
      series,
      evaluatedCandidates: 0,
      allowedRefs,
      candidates: Object.freeze([]),
      failureReason: `No valid ${series} neighbor values exist within the configured bounds for allowedRefs (${allowedRefs.join(", ")}).`,
      failedCornerIds: baselineFailedCornerIds,
      readOnlyGuaranteed: true as const,
    });
  }

  // Order pools by smallest first-neighbor relative change (then canonical ref) for lazy best-first k-tuples
  const poolsByMinDist = [...pools].sort((a, b) => {
    const dA = a.neighbors[0]!.absRelChange;
    const dB = b.neighbors[0]!.absRelChange;
    if (Math.abs(dA - dB) > RANK_TIE_EPS) {
      return dA - dB;
    }
    return compareCanonicalRef(a.target.ref, b.target.ref);
  });

  const effectiveMaxChanges = Math.min(maxChanges, poolsByMinDist.length);
  const passingCandidates: Omit<FixCandidateEvaluation, "rank">[] = [];
  let bestFailingCandidate: Omit<FixCandidateEvaluation, "rank"> | undefined;
  let evaluatedCandidates = 0;
  let cancelled = false;
  let hasMoreCandidatesBeyondBudget = false;

  outer: for (let k = 1; k <= effectiveMaxChanges; k++) {
    const remainingBudget = maxEvaluations - evaluatedCandidates;
    if (remainingBudget <= 0) {
      hasMoreCandidatesBeyondBudget = true;
      break;
    }

    // Request up to remainingBudget + 1 to accurately detect whether the budget clipped additional candidates
    const generator = generateKChangeDrafts(poolsByMinDist, k, remainingBudget + 1);
    for (const draft of generator) {
      if (evaluatedCandidates >= maxEvaluations) {
        hasMoreCandidatesBeyondBudget = true;
        break outer;
      }
      if (config.signal?.aborted) {
        cancelled = true;
        break outer;
      }

      const overridesObj: Record<string, number> = {};
      for (const item of draft.items) {
        overridesObj[item.target.ref] = item.candidateValue;
      }
      const overrides: Readonly<Record<string, number>> = Object.freeze(overridesObj);

      const outcome = await evaluateCandidate(overrides, config.signal);
      evaluatedCandidates += 1;

      const changeSet = buildChangeSet({
        projectPath,
        inputDigest,
        generatedAt,
        series,
        changes: draft.items.map((item) => ({
          target: item.target,
          candidateValue: item.candidateValue,
        })),
      });

      const failedCornerIds = dedupeStrings(outcome.failedCornerIds);
      const passesAllCorners =
        outcome.cornerYield.allPassed === true &&
        outcome.cornerYield.planned > 0 &&
        outcome.cornerYield.failed === 0 &&
        outcome.cornerYield.unknown === 0 &&
        failedCornerIds.length === 0;

      const worstMargin =
        outcome.worstMargin !== undefined && Number.isFinite(outcome.worstMargin)
          ? outcome.worstMargin
          : undefined;

      const evaluation: Omit<FixCandidateEvaluation, "rank"> = {
        passesAllCorners,
        changeCount: changeSet.changes.length,
        maxRelativeChange: draft.maxRelativeChange,
        totalRelativeChange: draft.totalRelativeChange,
        ...(worstMargin !== undefined ? { worstMargin } : {}),
        cornerYield: outcome.cornerYield,
        failedCornerIds,
        changeSet,
      };

      if (passesAllCorners) {
        passingCandidates.push(evaluation);
      } else if (
        bestFailingCandidate === undefined ||
        compareFailingCandidates(evaluation, bestFailingCandidate) < 0
      ) {
        bestFailingCandidate = evaluation;
      }
    }
  }

  if (passingCandidates.length > 0) {
    passingCandidates.sort(compareFixCandidates);
    const rankedCandidates: readonly FixCandidateEvaluation[] = Object.freeze(
      passingCandidates.map((cand, index) =>
        Object.freeze({
          rank: index + 1,
          ...cand,
        })
      )
    );
    return Object.freeze({
      feasible: true,
      series,
      evaluatedCandidates,
      allowedRefs,
      bestCandidate: rankedCandidates[0],
      candidates: rankedCandidates,
      readOnlyGuaranteed: true as const,
    });
  }

  const failedCornerIds =
    bestFailingCandidate && bestFailingCandidate.failedCornerIds.length > 0
      ? bestFailingCandidate.failedCornerIds
      : baselineFailedCornerIds;

  let failureReason: string;
  if (cancelled) {
    failureReason = `Fix search was cancelled after evaluating ${evaluatedCandidates} ${series} candidate(s); no feasible fix was found.`;
  } else if (hasMoreCandidatesBeyondBudget) {
    failureReason = `No feasible ${series} fix passed all corners within the evaluation budget (${evaluatedCandidates}/${maxEvaluations} candidate(s) evaluated).`;
  } else {
    failureReason = `No feasible ${series} fix passed all corners across ${evaluatedCandidates} evaluated candidate(s).`;
  }

  return Object.freeze({
    feasible: false,
    series,
    evaluatedCandidates,
    allowedRefs,
    candidates: Object.freeze([]),
    failureReason,
    failedCornerIds,
    readOnlyGuaranteed: true as const,
  });
}
