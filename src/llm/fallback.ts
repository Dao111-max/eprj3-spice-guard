import {
  type AnalysisResult, type CircuitIR, type Diagnostic, type FixProjectResult,
  type ParetoObjective, type ParetoOptimizationResult, type ParetoSolution,
  type SimSpec, type YieldStats,
} from "../core/index.js";
import { preflightValidate } from "../spice/validate.js";
import { buildIntent } from "./intent.js";
import { safeDiagnostics, validateCandidate } from "./guard.js";

export interface LlmRunInfo {
  readonly mode: "offline-fallback" | "llm";
  readonly provider: string;
  readonly model: string;
  readonly attempts: number;
  readonly fallbackReason?: string;
}

export interface TranslationResult extends LlmRunInfo {
  readonly validationDiagnostics: readonly Diagnostic[];
  readonly spec?: SimSpec;
  readonly missingParameters: readonly { parameter: string; suggestion: string }[];
  readonly assumptions: readonly string[];
}

export interface ExplanationResult extends LlmRunInfo {
  readonly summary: string;
  readonly rootCause: readonly string[];
  readonly boundaryFindings: readonly string[];
  readonly fixAdvice: readonly string[];
  readonly citedMetrics: Readonly<Record<string, string | number>>;
  readonly warnings: readonly string[];
}

const offline = {
  mode: "offline-fallback", provider: "offline", model: "offline", attempts: 0, fallbackReason: "OFFLINE",
} as const;

export function deterministicTranslateIntent(ir: CircuitIR, prompt: string): TranslationResult {
  const { spec, missingParameters, assumptions } = buildIntent(ir, prompt);
  const candidate = spec && !missingParameters.length ? validateCandidate(ir, spec) : undefined;
  // Only run bare-board preflight when we could not identify the topology.
  // A recognized circuit may need its own switch/charger setup before preflight.
  const missingTopology = missingParameters.some(m => m.parameter === "ground" || m.parameter === "probe");
  const diagnostics = candidate?.diagnostics ??
    (missingTopology ? [...ir.diagnostics, ...preflightValidate(ir).diagnostics] : ir.diagnostics);
  return {
    ...offline, assumptions, missingParameters,
    validationDiagnostics: safeDiagnostics(diagnostics),
    ...(candidate?.ok ? { spec: candidate.spec } : {}),
  };
}

type Metrics = Record<string, number | string>;

function summarizeYield(name: string, stats: YieldStats, metrics: Metrics): string {
  const { passed, planned, unknown, effectiveYield } = stats;
  metrics[`${name}.passed`] = passed;
  metrics[`${name}.planned`] = planned;
  metrics[`${name}.unknown`] = unknown;
  const counts = `${name} 通过 ${passed}/${planned}，未知 ${unknown}`;
  if (effectiveYield === undefined) return `${counts}，有效良率不可用`;
  metrics[`${name}.effectiveYield`] = effectiveYield;
  return `${counts}，有效良率 ${Number((effectiveYield * 100).toFixed(4))}%`;
}

function summarize(result: AnalysisResult, metrics: Metrics): string {
  const descriptions = {
    pass: "已评估工况达标", fail: "存在越限工况", invalid: "输入或预检失败", incomplete: "分析未完成",
  };
  const parts = [`仿真结论 ${result.status.toUpperCase()}，${descriptions[result.status]}`];
  for (const [name, group] of [["Corners", result.corners], ["MC", result.monteCarlo]] as const) {
    if (!group) continue;
    parts.push(summarizeYield(name, group.yield, metrics));
    group.metrics.forEach(({ probe, metric, cpk }, i) => {
      if (cpk.available && cpk.value !== undefined) {
        metrics[`${name}.cpk.${i}`] = cpk.value;
        parts.push(`${name} ${probe} ${metric} 的 Cpk 为 ${cpk.value}`);
      } else if (name === "MC") {
        parts.push(`${probe} ${metric} 的 Cpk 不可用`);
      }
    });
  }
  return parts.join("。") + "。";
}

function causes(result: AnalysisResult, metrics: Metrics): string[] {
  const lines: string[] = [];
  result.sensitivity.forEach(({ probe, metric, entries, topReplayConfirmation }, index) => {
    const ranked = entries.filter((e) => e.rank !== undefined && e.rank <= 2);
    ranked.forEach(({ rank, ref, nets, spearmanRho, oatDelta }, i) => {
      const key = `sensitivity.${index}.${i}`;
      metrics[`${key}.ref`] = ref;
      const details = [`${probe} ${metric} 的灵敏度 Top-${rank} 为 ${ref}`];
      if (nets.length) details.push(`关联网络 ${nets.join("、")}`);
      if (oatDelta !== undefined) {
        metrics[`${key}.oatDelta`] = oatDelta;
        details.push(`单因素变化量 ${oatDelta}`);
      }
      if (spearmanRho !== undefined) {
        metrics[`${key}.rho`] = spearmanRho;
        details.push(`秩相关系数 ${spearmanRho}`);
      }
      if (topReplayConfirmation?.ref === ref) {
        details.push(topReplayConfirmation.confirmed ? "扰动回放方向一致" : "扰动回放未确认");
      }
      lines.push(details.join("，") + "。");
    });
  });
  if (result.status === "invalid") {
    for (const d of result.diagnostics.filter((d) => d.severity === "error")) {
      lines.push(`请先排查 ${d.code}${d.ref ? `（${d.ref}）` : ""}。`);
    }
  }
  return lines.length ? lines : ["缺少有效灵敏度排名，无法定位根因器件。"];
}

function boundaries(result: AnalysisResult, metrics: Metrics): string[] {
  const lines: string[] = [];
  result.boundarySearches.forEach((search, i) => {
    const label = search.ref ?? search.parameterLabel;
    const unit = search.unit ?? "";
    if (!search.intervals.length) lines.push(`${label} 未定位临界区间（${search.status}）。`);
    search.intervals.forEach((interval, j) => {
      const { lowerBound, upperBound, firstFailValue, converged } = interval;
      metrics[`boundary.${i}.${j}.lower`] = lowerBound;
      metrics[`boundary.${i}.${j}.upper`] = upperBound;
      metrics[`boundary.${i}.${j}.fail`] = firstFailValue;
      lines.push(`${label} 临界区间 [${lowerBound}, ${upperBound}] ${unit}，失效侧 ${firstFailValue} ${unit}（${converged ? "已收敛" : "未收敛"}）。`);
    });
  });
  return lines.length ? lines : ["没有边界搜索结果。"];
}

function paretoObjectiveName(objective: ParetoObjective): string {
  switch (objective) {
    case "min-cost":
      return "最低成本";
    case "max-margin":
      return "最大裕量";
    case "min-changes":
      return "最少改动";
    case "max-yield":
      return "最高良率";
    default:
      return "均衡推荐";
  }
}

function resolveParetoSelected(pareto: ParetoOptimizationResult): ParetoSolution | undefined {
  const byId = (id?: string) => (id ? pareto.frontier.find((s) => s.id === id) : undefined);
  return (
    byId(pareto.selectedSolutionId) ??
    byId(pareto.recommendedByObjective[pareto.preferredObjective]) ??
    pareto.frontier[0]
  );
}

function appendParetoAdvice(
  pareto: ParetoOptimizationResult,
  lines: string[],
  metrics: Metrics
): void {
  metrics["pareto.evaluationMode"] = pareto.evaluationMode;
  metrics["pareto.preferredObjective"] = pareto.preferredObjective;
  metrics["pareto.evaluatedCandidates"] = pareto.evaluatedCandidates;
  metrics["pareto.feasibleCount"] = pareto.feasibleCount;
  metrics["pareto.frontierCount"] = pareto.frontier.length;
  metrics["pareto.baselineWorstMargin"] = pareto.baselineReference.worstMargin;

  if (pareto.valueOnlyDiagnosis) {
    const vd = pareto.valueOnlyDiagnosis;
    metrics["pareto.valueOnlyEvaluatedCount"] = vd.evaluatedValueOnlyCount;
    metrics["pareto.valueOnlyFeasibleCount"] = vd.feasibleValueOnlyCount;
    if (vd.bestValueOnlyWorstMargin !== undefined && Number.isFinite(vd.bestValueOnlyWorstMargin)) {
      metrics["pareto.valueOnlyBestWorstMargin"] = vd.bestValueOnlyWorstMargin;
    }
    const cleanSummary = vd.summary.replace(/[。.]+\s*$/, "");
    lines.push(`仅改标称值诊断：${cleanSummary}。`);
  }

  const modeLabel = pareto.evaluationMode === "joint-worst-case" ? "多维联合最坏角" : "环境角点";
  const prefLabel = paretoObjectiveName(pareto.preferredObjective);
  lines.push(
    `多目标 Pareto 优化（${modeLabel}，偏好 ${prefLabel}）共评估 ${pareto.evaluatedCandidates} 个候选，产出 ${pareto.frontier.length} 套前沿可行方案（离线参考估算成本模型，非实时报价）。`
  );

  pareto.frontier.forEach((sol, idx) => {
    metrics[`pareto.frontier.${idx}.worstMargin`] = sol.worstMargin;
    metrics[`pareto.frontier.${idx}.bomDeltaUsd`] = sol.estimatedBomDeltaUsd;
    metrics[`pareto.frontier.${idx}.changeCount`] = sol.changeCount;
    metrics[`pareto.frontier.${idx}.passRate`] = sol.passRate;
    const tagText =
      sol.objectiveTags.length > 0
        ? sol.objectiveTags.map(paretoObjectiveName).join("/")
        : "前沿解";
    const upgParts: string[] = [];
    if (sol.precisionUpgradeCount > 0) upgParts.push(`精度升级 ${sol.precisionUpgradeCount} 项`);
    if (sol.dielectricUpgradeCount > 0) upgParts.push(`介质升级 ${sol.dielectricUpgradeCount} 项`);
    if (sol.tc1UpgradeCount > 0) upgParts.push(`温漂升级 ${sol.tc1UpgradeCount} 项`);
    const upgText = upgParts.length > 0 ? upgParts.join("、") : "仅调标称值";
    const passPct = Number((sol.passRate * 100).toFixed(1));
    const alphaText =
      sol.safetyRadiusAlpha !== undefined
        ? `，安全半径 α*=${Number((sol.safetyRadiusAlpha * 100).toFixed(1))}%`
        : "";
    lines.push(
      `${sol.label}（${tagText}）：改动 ${sol.changeCount} 件（${upgText}），估算 BOM 增量 +$${sol.estimatedBomDeltaUsd.toFixed(
        3
      )}（相对成本 ${sol.relativeCostIndex.toFixed(2)}×），通过率 ${passPct}%，最差裕量 ${
        sol.worstMargin
      }${alphaText}。`
    );
  });

  const selected = resolveParetoSelected(pareto);
  if (selected) {
    metrics["pareto.selectedWorstMargin"] = selected.worstMargin;
    metrics["pareto.selectedBomDeltaUsd"] = selected.estimatedBomDeltaUsd;
    metrics["pareto.selectedRelativeCostIndex"] = selected.relativeCostIndex;
    metrics["pareto.selectedChangeCount"] = selected.changeCount;
    metrics["pareto.selectedPassRate"] = selected.passRate;
    if (selected.safetyRadiusAlpha !== undefined && Number.isFinite(selected.safetyRadiusAlpha)) {
      metrics["pareto.selectedSafetyRadiusAlpha"] = selected.safetyRadiusAlpha;
    }
    const rationale =
      selected.tradeoffNotes.length > 0
        ? selected.tradeoffNotes.join("；")
        : `在 ${prefLabel} 目标下兼顾成本增量 +$${selected.estimatedBomDeltaUsd.toFixed(
            3
          )} 与最差裕量 ${selected.worstMargin}`;
    lines.push(`推荐结论（${prefLabel}）：优先选用 ${selected.label}，${rationale}。`);
  } else if (pareto.closestInfeasible) {
    const ci = pareto.closestInfeasible;
    metrics["pareto.closestInfeasibleWorstMargin"] = ci.worstMargin;
    lines.push(
      `多目标搜索未发现全通过前沿方案，最接近不可行方案 ${ci.label} 的最差裕量为 ${ci.worstMargin}（${
        pareto.failureReason ?? "仍存在越限工况"
      }）。`
    );
  }
}

function fixes(result: AnalysisResult, fix: FixProjectResult | undefined, metrics: Metrics): string[] {
  const lines: string[] = [];
  const proposal = fix?.fixProposal ?? result.fixProposal;
  const changes = fix?.appliedChangeSet ?? (proposal?.feasible ? proposal.bestCandidate?.changeSet : undefined);
  changes?.changes.forEach(({ ref, originalValue, candidateValue, series, unit }, i) => {
    metrics[`fix.${i}.ref`] = ref;
    metrics[`fix.${i}.candidateValue`] = candidateValue;
    metrics[`fix.${i}.series`] = series;
    lines.push(`${series} 候选 ${ref} 从 ${originalValue} ${unit} 调为 ${candidateValue} ${unit}。`);
  });
  if (!lines.length) lines.push(proposal?.feasible === false ? "搜索范围内没有可行修正方案。" : "暂无参数变更建议。");
  if (proposal?.pareto) {
    appendParetoAdvice(proposal.pareto, lines, metrics);
  }
  const cmp = fix?.comparison;
  if (cmp) {
    metrics.afterStatus = cmp.afterStatus;
    const parts = [`${cmp.beforeStatus.toUpperCase()} → ${cmp.afterStatus.toUpperCase()}`];
    if (cmp.beforeCornersPassed !== undefined && cmp.afterCornersPassed !== undefined) {
      parts.push(`Corners 通过数 ${cmp.beforeCornersPassed} → ${cmp.afterCornersPassed}`);
    }
    if (cmp.beforeMcPassed !== undefined && cmp.afterMcPassed !== undefined) {
      parts.push(`MC 通过数 ${cmp.beforeMcPassed} → ${cmp.afterMcPassed}`);
    }
    for (const delta of cmp.metricDeltas) {
      if (delta.beforeCpk !== undefined && delta.afterCpk !== undefined) {
        parts.push(`${delta.probe} ${delta.metric} Cpk ${delta.beforeCpk} → ${delta.afterCpk}`);
      }
    }
    lines.push(`修正前后对比（${fix?.mode === "applied" ? "副本" : "预览"}）${parts.join("，")}。`);
  } else if (changes?.changes.length) {
    lines.push("请按相同规格和随机种子复验，当前没有前后对比。");
  }
  return lines;
}

export function deterministicExplainResult(result: AnalysisResult, fix?: FixProjectResult): ExplanationResult {
  const citedMetrics: Metrics = { status: result.status };
  return {
    ...offline,
    summary: summarize(result, citedMetrics),
    rootCause: causes(result, citedMetrics),
    boundaryFindings: boundaries(result, citedMetrics),
    fixAdvice: fixes(result, fix, citedMetrics),
    citedMetrics,
    warnings: [],
  };
}
