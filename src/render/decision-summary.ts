import type { ChangeSet, FaultCaseResult, FaultSeverity, ParetoSolution } from "../core/index.js";
import { escapeHtml } from "./bundle.js";
import { hasFaultInjectionContent } from "./fault-charts.js";
import {
  hasParetoContent,
  paretoObjectiveLabel,
  resolveSelectedParetoSolution,
} from "./pareto-charts.js";
import type { ReportPayload } from "./report.js";

export type DecisionCardTone = "pass" | "fail" | "warn" | "info";

export interface DecisionCardItem {
  readonly id: "verdict" | "worst-case" | "fix-plan" | "fmea";
  readonly kicker: string;
  readonly title: string;
  readonly badge: string;
  readonly tone: DecisionCardTone;
  readonly headline: string;
  readonly metrics: readonly string[];
  readonly footnote: string;
}

function fmtNum(v: number | undefined, digits = 4): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  if (v === 0) return "0";
  const abs = Math.abs(v);
  if (abs >= 1e5 || abs < 1e-3) {
    return v.toExponential(Math.max(1, digits - 1));
  }
  return Number(v.toPrecision(Math.max(2, digits))).toString();
}

function fmtSigned(v: number | undefined, digits = 4): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  if (v === 0) return "0";
  return `${v > 0 ? "+" : ""}${fmtNum(v, digits)}`;
}

function fmtPct(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "N/A";
  return `${(ratio * 100).toFixed(digits)}%`;
}

function fmtUsdDelta(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  const sign = v < 0 ? "-" : "+";
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 0.1 ? 4 : 3;
  return `${sign}$${abs.toFixed(digits)}`;
}

function fmtDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "n/a";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

function fmtSpeedup(ratio: number | undefined): string {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) return "n/a";
  if (ratio >= 100) return `${Math.round(ratio).toLocaleString("en-US")}×`;
  return `${fmtNum(ratio, 3)}×`;
}

function fmtAxisValue(value: number | undefined, unit?: string): string {
  if (value === undefined || !Number.isFinite(value)) return "n/a";
  if (unit === "ohm" || unit === "Ω") {
    const abs = Math.abs(value);
    if (abs >= 1e6) return `${fmtNum(value / 1e6, 4)} MΩ`;
    if (abs >= 1e3) return `${fmtNum(value / 1e3, 4)} kΩ`;
    return `${fmtNum(value, 4)} Ω`;
  }
  if (unit === "F") {
    const abs = Math.abs(value);
    if (abs < 1e-9) return `${fmtNum(value * 1e12, 4)} pF`;
    if (abs < 1e-6) return `${fmtNum(value * 1e9, 4)} nF`;
    if (abs < 1e-3) return `${fmtNum(value * 1e6, 4)} µF`;
    return `${fmtNum(value, 4)} F`;
  }
  if (unit === "H") {
    const abs = Math.abs(value);
    if (abs < 1e-6) return `${fmtNum(value * 1e9, 4)} nH`;
    if (abs < 1e-3) return `${fmtNum(value * 1e6, 4)} µH`;
    if (abs < 1) return `${fmtNum(value * 1e3, 4)} mH`;
    return `${fmtNum(value, 4)} H`;
  }
  return unit ? `${fmtNum(value, 4)} ${unit}` : fmtNum(value, 4);
}

function toneBadgeClass(tone: DecisionCardTone): string {
  switch (tone) {
    case "pass":
      return "sg-badge-pass";
    case "fail":
      return "sg-badge-fail";
    case "warn":
      return "sg-badge-warn";
    default:
      return "sg-badge-info";
  }
}

function formatChangeSummary(changeSet: ChangeSet, maxItems = 3): string {
  if (changeSet.changes.length === 0) return "无器件值变更";
  const parts = changeSet.changes
    .slice(0, maxItems)
    .map((c) => `${c.ref}: ${c.originalRaw} → ${c.candidateFormatted}`);
  if (changeSet.changes.length > maxItems) {
    parts.push(`等共 ${changeSet.changes.length} 项`);
  }
  return parts.join("；");
}

function summarizeBomSync(changeSet: ChangeSet | undefined): string {
  if (!changeSet || changeSet.changes.length === 0) {
    return "BOM 同步替换: 无器件变更";
  }
  const bomItems = changeSet.changes.filter((c) => c.bomActionRequired);
  if (bomItems.length === 0) {
    return "BOM 同步替换: 无需更换绑定料号（仅参数调整或未绑定固定 LCSC 料号）";
  }
  const refs = bomItems.slice(0, 4).map((c) => {
    const lcsc = c.bomTarget?.lcscPart;
    return lcsc ? `${c.ref}(原 ${lcsc})` : c.ref;
  });
  const suffix = bomItems.length > 4 ? ` 等 ${bomItems.length} 项` : `（共 ${bomItems.length} 项）`;
  return `BOM 同步替换: ${refs.join("、")}${suffix} 须同步替换匹配料号`;
}

function severityRank(sev: FaultSeverity): number {
  switch (sev) {
    case "critical":
      return 3;
    case "major":
      return 2;
    default:
      return 1;
  }
}

function findMostSevereEscaped(cases: readonly FaultCaseResult[]): FaultCaseResult | undefined {
  let worst: FaultCaseResult | undefined;
  for (const item of cases) {
    if (item.outcome !== "escaped") continue;
    if (!worst || severityRank(item.severity) > severityRank(worst.severity)) {
      worst = item;
    }
  }
  return worst;
}

function buildVerdictCard(payload: ReportPayload): DecisionCardItem {
  const v = payload.validation;
  const cmp = payload.comparison;
  const fi = payload.faultInjection;
  const hasBlindspots = fi !== undefined && fi.escapedCount > 0;

  let tone: DecisionCardTone;
  let badge: string;
  let headline: string;

  if (cmp) {
    if (cmp.afterOk && cmp.afterStatus === "pass" && cmp.afterCompleteness === "complete") {
      if (hasBlindspots) {
        tone = "warn";
        badge = "修正达标·存盲区";
        headline = `修正后验证通过（${payload.status.toUpperCase()} → ${cmp.afterStatus.toUpperCase()}），但检出 ${fi.escapedCount} 项 FMEA 规格盲区`;
      } else {
        tone = "pass";
        badge = "修正后可打样";
        headline = `修正后验证全部通过（${payload.status.toUpperCase()} → ${cmp.afterStatus.toUpperCase()}），满足打样放行条件`;
      }
    } else if (cmp.afterStatus === "incomplete" || cmp.afterCompleteness !== "complete") {
      tone = "warn";
      badge = "验证未完整";
      headline = "修正后分析未完整收敛，暂不建议直接打样";
    } else {
      tone = "fail";
      badge = "暂不可打样";
      headline = `修正后状态仍为 ${cmp.afterStatus.toUpperCase()}，须继续排查越限项`;
    }
  } else if (payload.status === "pass" && payload.ok && payload.completeness === "complete") {
    if (hasBlindspots) {
      tone = "warn";
      badge = "指标过·有盲区";
      headline = `当前指标全部通过，但 FMEA 检出 ${fi.escapedCount} 项规格盲区，建议补齐探针后打样`;
    } else {
      tone = "pass";
      badge = "可进入打样";
      headline = "所有启用分析与验收规格全部通过，满足打样条件";
    }
  } else if (payload.status === "fail") {
    tone = "fail";
    badge = "暂不可打样";
    headline = "存在规格越限或角点失效，须修正参数并复测后再打样";
  } else if (payload.status === "invalid") {
    tone = "fail";
    badge = "规则/预检拦截";
    headline = "工程解析、规则校验或 SPICE 预检未通过，已阻断仿真";
  } else {
    tone = "warn";
    badge = "分析未完整";
    headline = "存在未收敛、超时或跳过的阶段，暂不可凭此结果直接打样";
  }

  const metrics: string[] = [
    cmp
      ? `规范/完整性: 修正前 ${payload.specStatus} / ${payload.completeness} → 修正后 ${cmp.afterSpecStatus} / ${cmp.afterCompleteness}`
      : `规范/完整性: specStatus=${payload.specStatus} · completeness=${payload.completeness}`,
    `规则校验: ${v.sheetCount} 页原理图 / ${v.componentCount} 器件 / ${v.netCount} 网络 · ${v.errorCount} 错误 / ${v.warningCount} 警告`,
    `实际求解: ${payload.solverCalls} 次 SPICE 调用${
      payload.manifest ? ` · 总耗时 ${fmtDurationMs(payload.manifest.totalDurationMs)}` : ""
    }`,
  ];

  const activeIncompleteReasons =
    cmp && cmp.afterIncompleteReasons.length > 0
      ? cmp.afterIncompleteReasons
      : payload.incompleteReasons;
  let footnote: string;
  if (activeIncompleteReasons.length > 0) {
    const shown = activeIncompleteReasons.slice(0, 2).join("；");
    const extra = activeIncompleteReasons.length > 2 ? `（共 ${activeIncompleteReasons.length} 项）` : "";
    footnote = `未完整原因: ${shown}${extra}`;
  } else {
    const parts: string[] = [];
    if (payload.corners) {
      parts.push(`角点 ${payload.corners.yield.passed}/${payload.corners.yield.planned}`);
    }
    if (payload.monteCarlo) {
      parts.push(
        `Monte Carlo ${payload.monteCarlo.yield.passed}/${payload.monteCarlo.yield.planned} (${fmtPct(
          payload.monteCarlo.yield.effectiveYield
        )})`
      );
    }
    if (payload.nominal) {
      parts.push(`标称 ${payload.nominal.status.toUpperCase()}`);
    }
    footnote = parts.length > 0 ? parts.join(" · ") : "已执行离线静态规则校验";
  }

  return {
    id: "verdict",
    kicker: "01 · 设计结论与完整性",
    title: "设计结论与分析完整性",
    badge,
    tone,
    headline,
    metrics,
    footnote,
  };
}

function buildWorstCaseCard(payload: ReportPayload): DecisionCardItem {
  const wcs = payload.jointAnalysis?.worstCaseSearch;
  if (wcs) {
    const sr = wcs.safetyRadius;
    const wc = wcs.worstCase;
    let alphaLabel: string;
    let tone: DecisionCardTone;
    let badge: string;

    if (sr.status === "safe-in-box") {
      alphaLabel = "安全半径 α* ≥ 1.0（设计箱内全安全）";
      tone = wc.status === "fail" ? "fail" : "pass";
      badge = wc.status === "fail" ? "联合越限" : "箱内安全";
    } else if (sr.status === "found" && sr.alpha !== undefined) {
      const band =
        sr.alphaLower !== undefined && sr.alphaUpper !== undefined
          ? ` [${fmtNum(sr.alphaLower, 3)}, ${fmtNum(sr.alphaUpper, 3)}]`
          : "";
      alphaLabel = `安全半径 α* = ${fmtNum(sr.alpha, 4)}${band}`;
      tone = wc.status === "fail" ? "fail" : "warn";
      badge = wc.status === "fail" ? "联合越限" : "临界预警";
    } else if (sr.status === "nominal-failed") {
      alphaLabel = "安全半径 α* = 0（标称工作点已失效）";
      tone = "fail";
      badge = "标称失效";
    } else {
      alphaLabel = `安全半径状态: ${sr.status}`;
      tone = wc.status === "fail" ? "fail" : "warn";
      badge = wc.status === "fail" ? "联合越限" : "联合评估";
    }

    const rankedAxes = [...wcs.axes].sort((a, b) => {
      const oa = Math.abs(wc.normalizedOffsets[a.id] ?? 0);
      const ob = Math.abs(wc.normalizedOffsets[b.id] ?? 0);
      return ob - oa;
    });
    const topCombo = rankedAxes
      .slice(0, 3)
      .map((axis) => `${axis.label}=${fmtAxisValue(wc.axisValues[axis.id], axis.unit)}`)
      .join("，");
    const comboLine =
      topCombo.length > 0
        ? `最危险参数组合: ${topCombo}${wcs.axes.length > 3 ? `（共 ${wcs.axes.length} 轴）` : ""}`
        : `最危险工况点: T=${fmtNum(wc.temperatureC, 3)}°C · 电源倍率 ${fmtNum(wc.supplyScale, 4)}`;

    const marginLine = `联合最差裕量: ${fmtSigned(wc.worstMargin, 4)}${
      wc.unit ? ` ${wc.unit}` : ""
    }${wc.worstLimitId ? `（限制项 ${wc.worstLimitId}）` : ""} · 状态 ${wc.status.toUpperCase()}`;

    const nearestLine = sr.nearestFailure
      ? `最近失效点: ${sr.nearestFailure.caseId}（T=${fmtNum(sr.nearestFailure.temperatureC, 3)}°C, 裕量 ${fmtSigned(sr.nearestFailure.worstMargin, 4)}）`
      : `联合搜索空间: ${wcs.axes.length} 轴 · ${wcs.evaluationsUsed} 次评估（加速 ${fmtSpeedup(wcs.speedupRatio)}）`;

    return {
      id: "worst-case",
      kicker: "02 · 临界与联合工况",
      title: "最危险临界 / 联合工况",
      badge,
      tone,
      headline: alphaLabel,
      metrics: [comboLine, marginLine, nearestLine],
      footnote: `最差工况 ID: ${wc.caseId} · 组合空间 ${wcs.fullCombinatorialSpace.toLocaleString("en-US")} 点`,
    };
  }

  // Fallback when no joint worst-case search is present
  const corners = payload.corners;
  const mc = payload.monteCarlo;
  const foundBoundary = payload.boundarySearches.find((b) => b.intervals.length > 0);
  const firstBoundary = payload.boundarySearches[0];

  const margins: Array<{ label: string; margin: number; caseId?: string }> = [];
  if (corners?.worstMargin !== undefined) {
    margins.push({
      label: "角点扫描",
      margin: corners.worstMargin,
      ...(corners.worstCaseId !== undefined ? { caseId: corners.worstCaseId } : {}),
    });
  }
  if (mc?.worstMargin !== undefined) {
    margins.push({
      label: "Monte Carlo",
      margin: mc.worstMargin,
      ...(mc.worstCaseId !== undefined ? { caseId: mc.worstCaseId } : {}),
    });
  }
  if (payload.nominal?.worstMargin !== undefined) {
    margins.push({
      label: "标称工况",
      margin: payload.nominal.worstMargin,
      caseId: payload.nominal.id,
    });
  }
  margins.sort((a, b) => a.margin - b.margin);
  const worst = margins[0];

  let tone: DecisionCardTone = "info";
  let badge = "未执行联合搜索";
  let headline = "未配置多维联合搜索，已回退单维角点/临界统计";

  if (worst !== undefined) {
    if (worst.margin < 0 || (corners && !corners.yield.allPassed) || (mc && !mc.yield.allPassed)) {
      tone = "fail";
      badge = "存在越限工况";
      headline = `最小裕量 ${fmtSigned(worst.margin, 4)}（${worst.label}${worst.caseId ? ` · ${worst.caseId}` : ""}）`;
    } else if (foundBoundary) {
      tone = "warn";
      badge = "存在临界拐点";
      headline = `最小裕量 ${fmtSigned(worst.margin, 4)}（${worst.label}），已定位临界边界`;
    } else {
      tone = "pass";
      badge = "单维工况安全";
      headline = `最小裕量 ${fmtSigned(worst.margin, 4)}（${worst.label}${worst.caseId ? ` · ${worst.caseId}` : ""}）`;
    }
  } else if (foundBoundary) {
    tone = "warn";
    badge = "存在临界拐点";
    headline = `已检出 ${foundBoundary.parameterLabel} 临界边界`;
  }

  const metrics: string[] = [];
  if (corners) {
    metrics.push(
      `角点扫描: 通过 ${corners.yield.passed}/${corners.yield.planned} · 最差 ${corners.worstCaseId ?? "n/a"}（裕量 ${fmtSigned(corners.worstMargin, 4)}）`
    );
  }
  if (mc) {
    metrics.push(
      `Monte Carlo: 良率 ${fmtPct(mc.yield.effectiveYield)}（${mc.yield.passed}/${mc.yield.planned}）· 最小裕量 ${fmtSigned(mc.worstMargin, 4)}`
    );
  }
  if (foundBoundary && foundBoundary.intervals[0]) {
    const iv = foundBoundary.intervals[0];
    const u = foundBoundary.unit ? ` ${foundBoundary.unit}` : "";
    metrics.push(
      `临界边界 (${foundBoundary.parameterLabel}): [${fmtNum(iv.lowerBound, 4)}, ${fmtNum(iv.upperBound, 4)}]${u}（${iv.direction}）`
    );
  } else if (firstBoundary) {
    metrics.push(
      `边界扫描 (${firstBoundary.parameterLabel}): ${firstBoundary.status.toUpperCase()}（${firstBoundary.evaluationsUsed}/${firstBoundary.budget} 次评估）`
    );
  }
  if (metrics.length === 0) {
    metrics.push("本次运行未产生角点、Monte Carlo 或边界搜索数据");
  }

  return {
    id: "worst-case",
    kicker: "02 · 临界与联合工况",
    title: "最危险临界 / 联合工况",
    badge,
    tone,
    headline,
    metrics,
    footnote: "提示：可追加 --joint 启用多维联合最坏情况搜索与安全半径 α* 评估",
  };
}

function buildFixPlanCard(payload: ReportPayload): DecisionCardItem {
  const pareto = payload.fixProposal?.pareto;
  if (hasParetoContent(pareto)) {
    const selected: ParetoSolution | undefined = resolveSelectedParetoSolution(pareto);
    if (selected) {
      const baseMargin = pareto.baselineReference.worstMargin;
      const marginDelta = selected.worstMargin - baseMargin;
      const alphaText =
        selected.safetyRadiusAlpha !== undefined
          ? ` · α*=${fmtNum(selected.safetyRadiusAlpha, 3)}`
          : "";
      const upgradeParts = [
        `精度升级 ${selected.precisionUpgradeCount}`,
        `介质升级 ${selected.dielectricUpgradeCount}`,
        `温漂升级 ${selected.tc1UpgradeCount}`,
      ].join(" / ");

      return {
        id: "fix-plan",
        kicker: "03 · 修正与 BOM 方案",
        title: "推荐修正 / Pareto 最优方案与 BOM 变更",
        badge: `${selected.label} · ${paretoObjectiveLabel(pareto.preferredObjective)}`,
        tone: selected.passesAll ? "pass" : "warn",
        headline: formatChangeSummary(selected.changeSet),
        metrics: [
          `成本与裕量: 估算 BOM ${fmtUsdDelta(selected.estimatedBomDeltaUsd)} · 最差裕量 ${fmtSigned(baseMargin, 4)} → ${fmtSigned(selected.worstMargin, 4)} (${fmtSigned(marginDelta, 4)})${alphaText}`,
          `方案规模: 共改动 ${selected.changeCount} 项（${upgradeParts}）· 前沿候选 ${pareto.frontier.length} 套`,
          summarizeBomSync(selected.changeSet),
        ],
        footnote: `离线参考成本模型 (${pareto.costBasis.model}) · 评估模式 ${pareto.evaluationMode}`,
      };
    }

    const metrics: string[] = [
      `共评估 ${pareto.evaluatedCandidates} 组候选，前沿可行解 0 套（预算${pareto.budgetExhausted ? "已耗尽" : "未耗尽"}）`,
    ];
    if (pareto.valueOnlyDiagnosis) {
      metrics.push(`纯改阻容诊断: ${pareto.valueOnlyDiagnosis.summary}`);
    }
    if (pareto.closestInfeasible) {
      metrics.push(
        `最接近解 (${pareto.closestInfeasible.label}): 通过率 ${fmtPct(pareto.closestInfeasible.passRate)} · 裕量 ${fmtSigned(pareto.closestInfeasible.worstMargin, 4)}`
      );
    }
    return {
      id: "fix-plan",
      kicker: "03 · 修正与 BOM 方案",
      title: "推荐修正 / Pareto 最优方案与 BOM 变更",
      badge: "Pareto 无全通解",
      tone: "warn",
      headline: pareto.failureReason ?? "当前约束下未找到全工况通过的 Pareto 可行解",
      metrics,
      footnote: "建议放宽允许调整器件集合或允许容差/介质等级升级后重试",
    };
  }

  const appliedCs = payload.comparison?.appliedChangeSet;
  const bestCandidate = payload.fixProposal?.bestCandidate;
  const activeCs = appliedCs ?? bestCandidate?.changeSet;
  if (activeCs && activeCs.changes.length > 0) {
    const isApplied = payload.comparison?.mode === "applied" && appliedCs !== undefined;
    const beforeWorst = payload.corners?.worstMargin;
    const afterWorst = payload.comparison?.afterCorners?.worstMargin ?? bestCandidate?.worstMargin;
    const marginText =
      beforeWorst !== undefined && afterWorst !== undefined
        ? `${fmtSigned(beforeWorst, 4)} → ${fmtSigned(afterWorst, 4)}`
        : afterWorst !== undefined
          ? fmtSigned(afterWorst, 4)
          : "n/a";

    const metrics: string[] = [
      bestCandidate
        ? `修正成效: 角点通过 ${bestCandidate.cornerYield.passed}/${bestCandidate.cornerYield.planned} · 最差裕量 ${marginText} · ${payload.fixProposal?.series ?? "E24/E96"} 序列`
        : `修正成效: 改动 ${activeCs.changes.length} 项 · 最差裕量 ${marginText}`,
      summarizeBomSync(activeCs),
    ];
    if (payload.comparison) {
      const rec =
        payload.comparison.netlistReconciled !== undefined
          ? ` · 网表对账 ${payload.comparison.netlistReconciled ? "PASS" : "WARN"}`
          : "";
      metrics.push(
        `副本验证状态: ${payload.comparison.afterStatus.toUpperCase()}（mode=${payload.comparison.mode}${rec}）`
      );
    }

    return {
      id: "fix-plan",
      kicker: "03 · 修正与 BOM 方案",
      title: "推荐修正 / Pareto 最优方案与 BOM 变更",
      badge: isApplied ? "已应用至副本" : "推荐修正预览",
      tone:
        (payload.comparison ? payload.comparison.afterOk : bestCandidate?.passesAllCorners ?? true)
          ? "pass"
          : "warn",
      headline: formatChangeSummary(activeCs),
      metrics,
      footnote: `ChangeSet ID: ${activeCs.id} · 原始工程始终只读保护`,
    };
  }

  if (payload.fixProposal && !payload.fixProposal.feasible) {
    return {
      id: "fix-plan",
      kicker: "03 · 修正与 BOM 方案",
      title: "推荐修正 / Pareto 最优方案与 BOM 变更",
      badge: "暂无可行修正",
      tone: "fail",
      headline: `${payload.fixProposal.series} 序列评估 ${payload.fixProposal.evaluatedCandidates} 组候选均未全角通过`,
      metrics: [
        `失败原因: ${payload.fixProposal.failureReason ?? "所有候选均存在角点越限"}`,
        "BOM 同步替换: 尚未产生可落盘的器件变更",
      ],
      footnote: "建议启用 --pareto 进行多器件协同寻优与精度/介质升级",
    };
  }

  return {
    id: "fix-plan",
    kicker: "03 · 修正与 BOM 方案",
    title: "推荐修正 / Pareto 最优方案与 BOM 变更",
    badge: payload.status === "pass" ? "无需修正" : "未运行修正",
    tone: "info",
    headline:
      payload.status === "pass"
        ? "当前参数已全部通过规格验收，无需调整器件参数"
        : "本次分析未启用自动修正搜索（无待应用变更集）",
    metrics: [
      "变更与 BOM 状态: 未生成 ChangeSet 或 BOM 替换清单",
      "启用方式: 追加 --propose-fixes --pareto 或执行 spice-guard fix --pareto",
    ],
    footnote: "所有修正均遵循副本隔离与网表对账安全门禁",
  };
}

function buildFmeaCard(payload: ReportPayload): DecisionCardItem {
  const fi = payload.faultInjection;
  if (fi && (fi.totalFaults > 0 || hasFaultInjectionContent(fi))) {
    const simDenom = fi.detectedCount + fi.escapedCount;
    const totalIntercepted = fi.detectedCount + fi.blockedPreflightCount;
    const coverageRatio = fi.totalFaults > 0 ? totalIntercepted / fi.totalFaults : null;
    const worstEscaped = findMostSevereEscaped(fi.cases);

    let tone: DecisionCardTone;
    let badge: string;
    let headline: string;
    if (fi.escapedCount > 0) {
      tone = "fail";
      badge = `盲区告警 (${fi.escapedCount})`;
      headline = `检出率 ${fmtPct(fi.detectionRate)}，发现 ${fi.escapedCount} 项未检出规格盲区`;
    } else if (fi.status === "pass") {
      tone = "pass";
      badge = "零盲区逃逸";
      headline = `检出率 ${fmtPct(fi.detectionRate)}，规格覆盖率 ${fmtPct(coverageRatio)}（零盲区逃逸）`;
    } else {
      tone = "warn";
      badge = `FMEA ${fi.status.toUpperCase()}`;
      headline = `共注入 ${fi.totalFaults} 项故障，存在 ${fi.solverErrorCount} 项求解异常`;
    }

    const worstLine = worstEscaped
      ? `最严重未检出故障: [${worstEscaped.severity.toUpperCase()}] ${worstEscaped.faultId}（${worstEscaped.targetRef} · ${worstEscaped.description}）`
      : fi.blindspotWarnings.length > 0
        ? `盲区告警: ${fi.blindspotWarnings[0]}`
        : "最严重未检出故障: 无（全部仿真故障均触发规格拦截）";

    return {
      id: "fmea",
      kicker: "04 · FMEA 规格覆盖",
      title: "FMEA 规格覆盖率与盲区告警",
      badge,
      tone,
      headline,
      metrics: [
        `覆盖与检出: 总拦截 ${totalIntercepted}/${fi.totalFaults} (${fmtPct(coverageRatio)}) · 仿真检出 ${fi.detectedCount}/${simDenom} (${fmtPct(fi.detectionRate)})`,
        `盲区与拦截细分: 盲区逃逸 ${fi.escapedCount} 项 · 预检拦截 ${fi.blockedPreflightCount} 项 · 求解异常 ${fi.solverErrorCount} 项`,
        worstLine,
      ],
      footnote: `${fi.autoGenerated ? "自动拓扑 FMEA" : "显式故障表"} · 求解调用 ${fi.solverCalls} 次 · 只读内存注入`,
    };
  }

  return {
    id: "fmea",
    kicker: "04 · FMEA 规格覆盖",
    title: "FMEA 规格覆盖率与盲区告警",
    badge: "未运行 FMEA",
    tone: "info",
    headline: "尚未执行自动故障注入与验收规格盲区检测",
    metrics: [
      "规格覆盖率: 待评估（尚未验证开路/短路/漂移/电源故障是否可被 SimSpec 检出）",
      "补齐命令: spice-guard fault <project.eprj3> --spec <sim-spec.json> --auto",
    ],
    footnote: "支持只读自动故障注入，帮助在打样前发现缺失的验收探针与规格盲区",
  };
}

/**
 * Builds the 4 structured Executive Decision Cards strictly from `ReportPayload`.
 */
export function buildDecisionSummaryCards(payload: ReportPayload): readonly DecisionCardItem[] {
  return [
    buildVerdictCard(payload),
    buildWorstCaseCard(payload),
    buildFixPlanCard(payload),
    buildFmeaCard(payload),
  ];
}

/**
 * Builds a deterministic, pure-offline Markdown review summary strictly derived from `ReportPayload`.
 */
export function buildDecisionMarkdownSummary(payload: ReportPayload): string {
  const cards = buildDecisionSummaryCards(payload);
  const verdict = cards[0]!;
  const lines: string[] = [
    `# SpiceGuard 工程复核摘要 — ${payload.projectName}`,
    "",
    `- **生成时间**：\`${payload.generatedAt}\``,
    `- **工程路径**：\`${payload.projectPath}\`${
      payload.specPath ? `（规格：\`${payload.specPath}\`）` : ""
    }`,
    `- **总体状态**：\`${payload.status.toUpperCase()}\`（${verdict.badge}）`,
    `- **规范与完整性**：\`specStatus=${payload.specStatus}\` · \`completeness=${payload.completeness}\` · 求解调用 \`${payload.solverCalls}\` 次`,
  ];

  if (payload.comparison) {
    lines.push(
      `- **修正对比**：\`BEFORE=${payload.status.toUpperCase()}\` → \`AFTER=${payload.comparison.afterStatus.toUpperCase()}\`（mode=\`${payload.comparison.mode}\`）`
    );
  }

  lines.push("");

  cards.forEach((card, idx) => {
    lines.push(`## ${idx + 1}. ${card.title}（${card.badge}）`);
    lines.push(`- **核心结论**：${card.headline}`);
    for (const metric of card.metrics) {
      lines.push(`- ${metric}`);
    }
    if (card.footnote) {
      lines.push(`- 补充说明：${card.footnote}`);
    }
    lines.push("");
  });

  lines.push("---");
  lines.push("_由 SpiceGuard 离线工作台自动生成（纯本地仿真与校验数据，零外网依赖）。_");

  return lines.join("\n");
}

/**
 * Renders the top Executive Decision Card panel (4 high-density decision cards + offline Markdown copy button).
 * Uses `<div role="region">` rather than `<section>` so the report `<section id="...">` order remains unchanged.
 */
export function renderDecisionSummaryBlock(payload: ReportPayload): string {
  const cards = buildDecisionSummaryCards(payload);
  const cardsHtml = cards
    .map((card) => {
      const listItems = card.metrics
        .map((line) => `<li>${escapeHtml(line)}</li>`)
        .join("");
      return `<article class="sg-decision-card sg-decision-${card.tone}" data-decision-card="${card.id}">
        <div class="sg-decision-card-body">
          <div class="sg-decision-card-top">
            <div>
              <div class="sg-decision-kicker">${escapeHtml(card.kicker)}</div>
              <h3 class="sg-decision-card-title">${escapeHtml(card.title)}</h3>
            </div>
            <span class="sg-badge ${toneBadgeClass(card.tone)}">${escapeHtml(card.badge)}</span>
          </div>
          <div class="sg-decision-headline">${escapeHtml(card.headline)}</div>
          <ul class="sg-decision-list">${listItems}</ul>
        </div>
        <div class="sg-decision-foot">${escapeHtml(card.footnote)}</div>
      </article>`;
    })
    .join("");

  return `<div id="sg-decision-summary" class="sg-decision-panel" role="region" aria-label="一页纸工程决策总览卡">
    <div class="sg-decision-head">
      <div>
        <div class="sg-decision-eyebrow">EXECUTIVE DECISION SUMMARY · 一页纸工程决策总览</div>
        <h2 class="sg-decision-title">一页纸工程决策总览卡</h2>
      </div>
      <div class="sg-decision-actions">
        <span id="sg-copy-md-status" class="sg-copy-status" aria-live="polite"></span>
        <button type="button" id="sg-copy-md-btn" class="sg-btn sg-btn-primary">复制 Markdown 复核摘要</button>
      </div>
    </div>
    <div class="sg-decision-grid">${cardsHtml}</div>
    <div id="sg-copy-md-fallback-wrap" class="sg-md-fallback-wrap" hidden>
      <div class="sg-note" style="margin-top:0;margin-bottom:6px;">当前离线环境剪贴板受限，可直接全选复制以下 Markdown 复核摘要：</div>
      <textarea id="sg-copy-md-fallback" class="sg-md-fallback" readonly rows="8" aria-label="Markdown 复核摘要离线备份"></textarea>
    </div>
  </div>`;
}
