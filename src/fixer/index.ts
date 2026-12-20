export {
  DEFAULT_NEIGHBOR_MAX_PER_SIDE,
  DEFAULT_SERIES_REL_TOL,
  E24_BASE_VALUES,
  E96_BASE_VALUES,
  STANDARD_SERIES,
  findNearestSeriesValue,
  findNeighborSeriesValues,
  formatStandardValue,
  generateSeriesValues,
  getSeriesBaseValues,
  isStandardSeriesValue,
  type NeighborSeriesOptions,
  type StandardComponentUnit,
  type StandardSeries,
} from "./series.js";

export {
  buildChangeSet,
  buildChangeSetEntry,
  compareCanonicalRef,
  extractFixableComponentTarget,
  extractFixableTargets,
  type BuildChangeSetEntryInput,
  type BuildChangeSetInput,
  type BuildChangeSetItemInput,
  type FixableComponentTarget,
} from "./patch.js";

export {
  DEFAULT_FIX_MAX_CHANGES,
  DEFAULT_FIX_MAX_EVALUATIONS,
  DEFAULT_FIX_MAX_NEIGHBORS,
  DEFAULT_FIX_SERIES,
  compareFixCandidates,
  searchAndRankFixes,
  type FixCandidateEvaluator,
  type FixCandidateOutcome,
  type FixSearchConfig,
} from "./rank.js";

export {
  bomAction,
  bomRequirements,
  bomRequirementsWithOverrides,
  type BomRequirementOverrides,
  type BomRequirements,
} from "./bom.js";

export {
  OFFLINE_REFERENCE_COST_DISCLAIMER,
  OFFLINE_REFERENCE_COST_MODEL_ID,
  createParetoCostBasis,
  estimateBomDeltaCost,
  estimateComponentUnitCostUsd,
  extractBaselineCostInput,
  isPhysicalDielectricAllowed,
  normalizeFootprintSize,
  type BomDeltaCostEstimate,
  type ComponentCostInput,
  type ComponentUpgradeComparisonInput,
  type CostableComponentKind,
  type NormalizedFootprintSize,
} from "./cost-model.js";

export {
  DEFAULT_PARETO_MAX_CHANGES,
  DEFAULT_PARETO_MAX_EVALUATIONS,
  DEFAULT_PARETO_MAX_NEIGHBORS,
  DEFAULT_PARETO_OBJECTIVE,
  buildValueOnlyDiagnosis,
  canonicalParetoChoiceKey,
  computeParetoFrontier,
  dominatesParetoCandidate,
  generateParetoCandidateSpecs,
  generateUpgradeAndMultiChangeCandidateSpecs,
  generateValueOnlyCandidateSpecs,
  type ComputeParetoFrontierOptions,
  type EvaluatedParetoCandidate,
  type GenerateParetoCandidatesConfig,
  type ParetoCandidateSpec,
  type ParetoComponentChoice,
  type ParetoComponentProfile,
  type ParetoDominanceVector,
} from "./pareto.js";
