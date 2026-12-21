import { basename } from "node:path";
import type {
  AnalysisExitCode,
  AnalysisResult,
  AnalysisStatus,
  BoundarySearchResult,
  CaseEvaluation,
  ChangeSet,
  ChangeSetEntry,
  Diagnostic,
  FaultInjectionReport,
  FixProposal,
  FormatValidateSummary,
  JointAnalysisResult,
  MetricDistributionStats,
  MissingModelTemplate,
  ProbeWaveformBundle,
  ReportComponentMeta,
  ReportFixComparison,
  ReproducibleNetlist,
  RunManifest,
  SensitivityRanking,
  ValidationSummary,
  YieldStats,
} from "../core/index.js";
import { assembleSingleFileHtml, escapeHtml } from "./bundle.js";
import {
  buildHistogramsFromResults,
  buildTornadosFromResult,
  renderHistogramSvg,
  renderTornadoSvg,
  renderWaveformSvg,
  type HistogramChartData,
  type TornadoChartData,
} from "./charts.js";
import { hasJointAnalysisContent, renderJointAnalysisSection } from "./joint-charts.js";
import { hasParetoContent, renderParetoSection } from "./pareto-charts.js";
import { hasFaultInjectionContent, renderFaultHtmlSection } from "./fault-charts.js";
import { buildDecisionMarkdownSummary, renderDecisionSummaryBlock } from "./decision-summary.js";

export interface RenderHtmlReportOptions {
  readonly title?: string;
  readonly comparison?: ReportFixComparison;
  readonly componentMetaByRef?: Readonly<Record<string, ReportComponentMeta>>;
  readonly extraNetlists?: readonly ReproducibleNetlist[];
  readonly faultInjection?: FaultInjectionReport;
}

export interface CompactSweepStats {
  readonly totalPlanned?: number;
  readonly seed?: number;
  readonly algorithmVersion?: string;
  readonly temperatureC?: number;
  readonly varyRefs?: readonly string[];
  readonly yield: YieldStats;
  readonly worstCaseId?: string;
  readonly worstMargin?: number;
  readonly metrics: readonly MetricDistributionStats[];
}

export interface ReportPayloadComparison {
  readonly mode: "preview" | "applied";
  readonly copyProjectPath?: string;
  readonly netlistReconciled?: boolean;
  readonly formatValidateSummary?: FormatValidateSummary;
  readonly appliedChangeSet?: ChangeSet;
  readonly afterStatus: AnalysisStatus;
  readonly afterSpecStatus: AnalysisResult["specStatus"];
  readonly afterCompleteness: AnalysisResult["completeness"];
  readonly afterIncompleteReasons: readonly string[];
  readonly afterOk: boolean;
  readonly afterExitCode: AnalysisExitCode;
  readonly afterCorners?: CompactSweepStats;
  readonly afterMonteCarlo?: CompactSweepStats;
  readonly afterBoundarySearches: readonly BoundarySearchResult[];
  readonly afterWaveforms: readonly ProbeWaveformBundle[];
  readonly afterNetlists: readonly ReproducibleNetlist[];
  readonly extraDiagnostics: readonly Diagnostic[];
}

export interface ReportPayload {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly projectName: string;
  readonly projectPath: string;
  readonly specPath?: string;
  readonly status: AnalysisStatus;
  readonly specStatus: AnalysisResult["specStatus"];
  readonly completeness: AnalysisResult["completeness"];
  readonly incompleteReasons: readonly string[];
  readonly ok: boolean;
  readonly exitCode: AnalysisExitCode;
  readonly solverCalls: number;
  readonly validation: ValidationSummary;
  readonly nominal?: CaseEvaluation;
  readonly corners?: CompactSweepStats;
  readonly monteCarlo?: CompactSweepStats;
  readonly boundarySearches: readonly BoundarySearchResult[];
  readonly sensitivity: readonly SensitivityRanking[];
  readonly jointAnalysis?: JointAnalysisResult;
  readonly fixProposal?: FixProposal;
  readonly faultInjection?: FaultInjectionReport;
  readonly manifest?: RunManifest;
  readonly diagnostics: readonly Diagnostic[];
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly componentMetaByRef?: Readonly<Record<string, ReportComponentMeta>>;
  readonly waveforms: readonly ProbeWaveformBundle[];
  readonly histograms: readonly HistogramChartData[];
  readonly tornados: readonly TornadoChartData[];
  readonly netlists: readonly ReproducibleNetlist[];
  readonly comparison?: ReportPayloadComparison;
  readonly decisionMarkdown?: string;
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

function fmtPct(ratio: number | undefined): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return "n/a";
  return `${(ratio * 100).toFixed(1)}%`;
}

function fmtBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "n/a";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function statusPillClass(status: AnalysisStatus): string {
  switch (status) {
    case "pass":
      return "sg-status-pass";
    case "fail":
      return "sg-status-fail";
    case "invalid":
      return "sg-status-invalid";
    default:
      return "sg-status-incomplete";
  }
}

function caseBadgeClass(status: string): string {
  if (status === "pass") return "sg-badge-pass";
  if (status === "fail") return "sg-badge-fail";
  return "sg-badge-warn";
}

function severityBadgeClass(sev: Diagnostic["severity"]): string {
  if (sev === "error") return "sg-badge-fail";
  if (sev === "warning") return "sg-badge-warn";
  return "sg-badge-info";
}

function resolveProjectName(result: AnalysisResult): string {
  if (result.projectName && result.projectName.trim().length > 0) {
    return result.projectName.trim();
  }
  const base = basename(result.projectPath.replace(/\\/g, "/"));
  return base.replace(/\.eprj3$/i, "") || result.projectPath;
}

function mergeComponentMeta(
  base?: Readonly<Record<string, ReportComponentMeta>>,
  extra?: Readonly<Record<string, ReportComponentMeta>>
): Readonly<Record<string, ReportComponentMeta>> | undefined {
  if (!base && !extra) return undefined;
  return { ...(base ?? {}), ...(extra ?? {}) };
}

function deduplicateNetlists(
  primary: readonly ReproducibleNetlist[],
  extra: readonly ReproducibleNetlist[]
): readonly ReproducibleNetlist[] {
  const seen = new Set<string>();
  const out: ReproducibleNetlist[] = [];
  for (const item of [...primary, ...extra]) {
    const key = `${item.role}::${item.caseId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function compactCorners(result: AnalysisResult): CompactSweepStats | undefined {
  if (!result.corners) return undefined;
  return {
    totalPlanned: result.corners.totalPlanned,
    yield: result.corners.yield,
    ...(result.corners.worstCaseId !== undefined ? { worstCaseId: result.corners.worstCaseId } : {}),
    ...(result.corners.worstMargin !== undefined ? { worstMargin: result.corners.worstMargin } : {}),
    metrics: result.corners.metrics,
  };
}

function compactMonteCarlo(result: AnalysisResult): CompactSweepStats | undefined {
  if (!result.monteCarlo) return undefined;
  return {
    seed: result.monteCarlo.seed,
    algorithmVersion: result.monteCarlo.algorithmVersion,
    temperatureC: result.monteCarlo.temperatureC,
    varyRefs: result.monteCarlo.varyRefs,
    yield: result.monteCarlo.yield,
    ...(result.monteCarlo.worstCaseId !== undefined
      ? { worstCaseId: result.monteCarlo.worstCaseId }
      : {}),
    ...(result.monteCarlo.worstMargin !== undefined
      ? { worstMargin: result.monteCarlo.worstMargin }
      : {}),
    metrics: result.monteCarlo.metrics,
  };
}

/**
 * Builds the compact, JSON-serializable report payload embedded inside `#spice-guard-report-data`.
 * Strictly preserves all numerical statistics from `AnalysisResult` without altering metrics.
 */
export function buildReportPayload(
  result: AnalysisResult,
  options: RenderHtmlReportOptions = {}
): ReportPayload {
  const projectName = resolveProjectName(result);
  const comparison = options.comparison;
  const after = comparison?.after;
  const waveforms = result.waveforms ?? [];
  const histograms = buildHistogramsFromResults(result, after);
  const tornados = buildTornadosFromResult(result);
  const netlists = deduplicateNetlists(result.reproducibleNetlists ?? [], options.extraNetlists ?? []);
  const componentMetaByRef = mergeComponentMeta(
    result.componentMetaByRef,
    options.componentMetaByRef
  );

  const combinedDiagnostics: Diagnostic[] = [...result.diagnostics];
  if (comparison?.extraDiagnostics) {
    combinedDiagnostics.push(...comparison.extraDiagnostics);
  }

  const afterNetlists =
    after?.reproducibleNetlists?.map((entry) => ({
      ...entry,
      caseId: entry.caseId.startsWith("after-") ? entry.caseId : `after-${entry.caseId}`,
    })) ?? [];

  const cornersCompact = compactCorners(result);
  const mcCompact = compactMonteCarlo(result);
  const afterCornersCompact = after ? compactCorners(after) : undefined;
  const afterMcCompact = after ? compactMonteCarlo(after) : undefined;

  const comparisonPayload: ReportPayloadComparison | undefined = comparison
    ? {
        mode: comparison.mode ?? "applied",
        ...(comparison.copyProjectPath !== undefined
          ? { copyProjectPath: comparison.copyProjectPath }
          : {}),
        ...(comparison.netlistReconciled !== undefined
          ? { netlistReconciled: comparison.netlistReconciled }
          : {}),
        ...(comparison.formatValidateSummary !== undefined
          ? { formatValidateSummary: comparison.formatValidateSummary }
          : {}),
        ...(comparison.appliedChangeSet !== undefined
          ? { appliedChangeSet: comparison.appliedChangeSet }
          : {}),
        afterStatus: comparison.after.status,
        afterSpecStatus: comparison.after.specStatus,
        afterCompleteness: comparison.after.completeness,
        afterIncompleteReasons: comparison.after.incompleteReasons,
        afterOk: comparison.after.ok,
        afterExitCode: comparison.after.exitCode,
        ...(afterCornersCompact !== undefined ? { afterCorners: afterCornersCompact } : {}),
        ...(afterMcCompact !== undefined ? { afterMonteCarlo: afterMcCompact } : {}),
        afterBoundarySearches: comparison.after.boundarySearches,
        afterWaveforms: comparison.after.waveforms ?? [],
        afterNetlists,
        extraDiagnostics: comparison.extraDiagnostics ?? [],
      }
    : undefined;

  const basePayload: ReportPayload = {
    schemaVersion: 1,
    generatedAt: result.manifest?.createdAt ?? new Date().toISOString(),
    projectName,
    projectPath: result.projectPath,
    ...(result.specPath !== undefined ? { specPath: result.specPath } : {}),
    status: result.status,
    specStatus: result.specStatus,
    completeness: result.completeness,
    incompleteReasons: result.incompleteReasons,
    ok: result.ok,
    exitCode: result.exitCode,
    solverCalls: result.solverCalls,
    validation: result.validation,
    ...(result.nominal !== undefined ? { nominal: result.nominal } : {}),
    ...(cornersCompact !== undefined ? { corners: cornersCompact } : {}),
    ...(mcCompact !== undefined ? { monteCarlo: mcCompact } : {}),
    boundarySearches: result.boundarySearches,
    sensitivity: result.sensitivity,
    ...(result.jointAnalysis !== undefined ? { jointAnalysis: result.jointAnalysis } : {}),
    ...(result.fixProposal !== undefined ? { fixProposal: result.fixProposal } : {}),
    ...((options.faultInjection ?? result.faultInjection) !== undefined
      ? { faultInjection: options.faultInjection ?? result.faultInjection }
      : {}),
    ...(result.manifest !== undefined ? { manifest: result.manifest } : {}),
    diagnostics: combinedDiagnostics,
    missingModelTemplates: result.missingModelTemplates,
    ...(componentMetaByRef !== undefined ? { componentMetaByRef } : {}),
    waveforms,
    histograms,
    tornados,
    netlists,
    ...(comparisonPayload !== undefined ? { comparison: comparisonPayload } : {}),
  };

  return {
    ...basePayload,
    decisionMarkdown: buildDecisionMarkdownSummary(basePayload),
  };
}

function findPrimaryCpk(metrics?: readonly MetricDistributionStats[]): MetricDistributionStats | undefined {
  if (!metrics || metrics.length === 0) return undefined;
  let worstAvailable: MetricDistributionStats | undefined;
  for (const m of metrics) {
    if (m.cpk.available && m.cpk.value !== undefined) {
      if (worstAvailable === undefined || m.cpk.value < (worstAvailable.cpk.value ?? Infinity)) {
        worstAvailable = m;
      }
    }
  }
  return worstAvailable ?? metrics[0];
}

function summarizeBoundaryShort(searches: readonly BoundarySearchResult[]): { value: string; sub: string; cls: string } {
  if (searches.length === 0) {
    return { value: "N/A", sub: "未配置临界边界搜索", cls: "sg-kpi-info" };
  }
  const found = searches.find((b) => b.intervals.length > 0);
  if (found && found.intervals[0]) {
    const iv = found.intervals[0];
    const u = found.unit ? ` ${found.unit}` : "";
    return {
      value: `[${fmtNum(iv.lowerBound, 4)}, ${fmtNum(iv.upperBound, 4)}]${u}`,
      sub: `${found.parameterLabel} · 相对宽度 ${(iv.relativeWidth * 100).toFixed(2)}% (${iv.converged ? "已收敛" : "未收敛"})`,
      cls: "sg-kpi-warn",
    };
  }
  const first = searches[0]!;
  return {
    value: first.status.toUpperCase(),
    sub: `${first.parameterLabel} (${first.evaluationsUsed}/${first.budget} 次评估)`,
    cls: first.status === "always-pass" ? "sg-kpi-pass" : "sg-kpi-fail",
  };
}

function renderOverviewSection(payload: ReportPayload): string {
  const v = payload.validation;
  const corners = payload.corners;
  const mc = payload.monteCarlo;
  const primaryCpk = findPrimaryCpk(mc?.metrics);
  const bsSummary = summarizeBoundaryShort(payload.boundarySearches);

  const cornerKpi = corners
    ? `<div class="sg-kpi ${corners.yield.allPassed ? "sg-kpi-pass" : "sg-kpi-fail"}">
        <div class="sg-kpi-label">角点良率</div>
        <div class="sg-kpi-value">${corners.yield.passed}/${corners.yield.planned} (${fmtPct(corners.yield.effectiveYield)})</div>
        <div class="sg-kpi-sub">失效: ${corners.yield.failed} · 未知: ${corners.yield.unknown} · 最差: ${escapeHtml(corners.worstCaseId ?? "n/a")} (裕量 ${fmtNum(corners.worstMargin, 4)})</div>
      </div>`
    : `<div class="sg-kpi sg-kpi-info">
        <div class="sg-kpi-label">角点良率</div>
        <div class="sg-kpi-value">N/A</div>
        <div class="sg-kpi-sub">未配置角点扫描</div>
      </div>`;

  const mcKpi = mc
    ? `<div class="sg-kpi ${mc.yield.allPassed ? "sg-kpi-pass" : "sg-kpi-fail"}">
        <div class="sg-kpi-label">Monte Carlo 良率</div>
        <div class="sg-kpi-value">${mc.yield.passed}/${mc.yield.planned} (${fmtPct(mc.yield.effectiveYield)})</div>
        <div class="sg-kpi-sub">Seed: ${mc.seed} · 失效: ${mc.yield.failed} · 未知: ${mc.yield.unknown}</div>
      </div>`
    : `<div class="sg-kpi sg-kpi-info">
        <div class="sg-kpi-label">Monte Carlo 良率</div>
        <div class="sg-kpi-value">N/A</div>
        <div class="sg-kpi-sub">未配置 Monte Carlo 采样</div>
      </div>`;

  const cpkKpi = primaryCpk
    ? `<div class="sg-kpi ${
        primaryCpk.cpk.available
          ? (primaryCpk.cpk.value ?? 0) >= 1.0
            ? "sg-kpi-pass"
            : "sg-kpi-fail"
          : "sg-kpi-warn"
      }">
        <div class="sg-kpi-label">过程能力指数 (Cpk)</div>
        <div class="sg-kpi-value">${primaryCpk.cpk.available ? fmtNum(primaryCpk.cpk.value, 4) : "N/A"}</div>
        <div class="sg-kpi-sub">${escapeHtml(primaryCpk.limitId)} · ${
          primaryCpk.cpk.available
            ? `P05=${fmtNum(primaryCpk.p05, 4)}, P50=${fmtNum(primaryCpk.p50, 4)}, P95=${fmtNum(primaryCpk.p95, 4)}`
            : escapeHtml(primaryCpk.cpk.unavailableReason ?? "不可用")
        }</div>
      </div>`
    : `<div class="sg-kpi sg-kpi-info">
        <div class="sg-kpi-label">过程能力指数 (Cpk)</div>
        <div class="sg-kpi-value">N/A</div>
        <div class="sg-kpi-sub">需 Monte Carlo 双边规格限值</div>
      </div>`;

  const boundaryKpi = `<div class="sg-kpi ${bsSummary.cls}">
      <div class="sg-kpi-label">临界边界区间</div>
      <div class="sg-kpi-value">${escapeHtml(bsSummary.value)}</div>
      <div class="sg-kpi-sub">${escapeHtml(bsSummary.sub)}</div>
    </div>`;

  // Optional Fix Before/After comparison KPI block
  let compareHtml = "";
  const cmp = payload.comparison;
  if (cmp) {
    const afterCpk = findPrimaryCpk(cmp.afterMonteCarlo?.metrics);
    const beforeCpkVal = primaryCpk?.cpk.available ? primaryCpk.cpk.value : undefined;
    const afterCpkVal = afterCpk?.cpk.available ? afterCpk.cpk.value : undefined;
    const cpkDelta =
      beforeCpkVal !== undefined && afterCpkVal !== undefined ? afterCpkVal - beforeCpkVal : undefined;
    const afterBs = summarizeBoundaryShort(cmp.afterBoundarySearches);

    const badges: string[] = [
      `<span class="sg-badge ${cmp.afterOk ? "sg-badge-pass" : "sg-badge-fail"}">After: ${escapeHtml(cmp.afterStatus.toUpperCase())}</span>`,
      `<span class="sg-badge sg-badge-neutral">Mode: ${escapeHtml(cmp.mode)}</span>`,
    ];
    if (cmp.netlistReconciled !== undefined) {
      badges.push(
        `<span class="sg-badge ${cmp.netlistReconciled ? "sg-badge-pass" : "sg-badge-warn"}">Netlist Reconcile: ${cmp.netlistReconciled ? "PASS" : "SKIPPED/WARN"}</span>`
      );
    }
    if (cmp.formatValidateSummary) {
      const fv = cmp.formatValidateSummary;
      badges.push(
        `<span class="sg-badge ${fv.ok && fv.errorCount === 0 ? "sg-badge-pass" : "sg-badge-fail"}">format validate: ${fv.errorCount} Error / ${fv.warningCount} Warn</span>`
      );
    }

    compareHtml = `<div class="sg-compare-box">
      <div class="sg-compare-title">
        <span>修正前后验证对比</span>
        ${badges.join("")}
      </div>
      ${
        cmp.copyProjectPath
          ? `<div class="sg-note" style="margin-top:0;margin-bottom:10px;">隔离副本工程: <span class="sg-mono">${escapeHtml(cmp.copyProjectPath)}</span></div>`
          : ""
      }
      <div class="sg-kpi-grid" style="margin-bottom:0;">
        <div class="sg-kpi sg-kpi-after">
          <div class="sg-kpi-label">角点良率（修正前 → 修正后）</div>
          <div class="sg-kpi-value">${
            corners ? `${corners.yield.passed}/${corners.yield.planned}` : "n/a"
          } → ${
            cmp.afterCorners ? `${cmp.afterCorners.yield.passed}/${cmp.afterCorners.yield.planned}` : "n/a"
          }</div>
          <div class="sg-kpi-sub">${fmtPct(corners?.yield.effectiveYield)} → ${fmtPct(cmp.afterCorners?.yield.effectiveYield)}</div>
        </div>
        <div class="sg-kpi sg-kpi-after">
          <div class="sg-kpi-label">Monte Carlo 良率（修正前 → 修正后）</div>
          <div class="sg-kpi-value">${
            mc ? `${mc.yield.passed}/${mc.yield.planned}` : "n/a"
          } → ${
            cmp.afterMonteCarlo ? `${cmp.afterMonteCarlo.yield.passed}/${cmp.afterMonteCarlo.yield.planned}` : "n/a"
          }</div>
          <div class="sg-kpi-sub">${fmtPct(mc?.yield.effectiveYield)} → ${fmtPct(cmp.afterMonteCarlo?.yield.effectiveYield)}</div>
        </div>
        <div class="sg-kpi sg-kpi-after">
          <div class="sg-kpi-label">Cpk（修正前 → 修正后）</div>
          <div class="sg-kpi-value">${fmtNum(beforeCpkVal, 4)} → ${fmtNum(afterCpkVal, 4)}</div>
          <div class="sg-kpi-sub">${
            cpkDelta !== undefined ? `增量: ${cpkDelta >= 0 ? "+" : ""}${fmtNum(cpkDelta, 4)}` : "n/a"
          }</div>
        </div>
        <div class="sg-kpi sg-kpi-after">
          <div class="sg-kpi-label">临界边界状态（修正前 → 修正后）</div>
          <div class="sg-kpi-value">${escapeHtml(afterBs.value)}</div>
          <div class="sg-kpi-sub">修正前: ${escapeHtml(bsSummary.value)} · ${escapeHtml(afterBs.sub)}</div>
        </div>
      </div>
    </div>`;
  }

  // Boundary details table
  let boundaryTableHtml = "";
  if (payload.boundarySearches.length > 0) {
    const rows = payload.boundarySearches
      .map((bs) => {
        const ivText =
          bs.intervals.length > 0
            ? bs.intervals
                .map(
                  (iv) =>
                    `[${fmtNum(iv.lowerBound, 5)}, ${fmtNum(iv.upperBound, 5)}]${
                      bs.unit ? ` ${bs.unit}` : ""
                    } (${(iv.relativeWidth * 100).toFixed(2)}%, ${iv.direction})`
                )
                .join("; ")
            : bs.message ?? "None";
        return `<tr>
          <td class="sg-mono">${escapeHtml(bs.id)}</td>
          <td class="sg-mono">${escapeHtml(bs.parameterLabel)}</td>
          <td class="sg-mono">[${fmtNum(bs.searchRange[0], 4)}, ${fmtNum(bs.searchRange[1], 4)}]${bs.unit ? ` ${escapeHtml(bs.unit)}` : ""}</td>
          <td><span class="sg-badge ${bs.status === "always-pass" ? "sg-badge-pass" : bs.status === "found" ? "sg-badge-warn" : "sg-badge-fail"}">${escapeHtml(bs.status)}</span></td>
          <td class="sg-mono">${escapeHtml(ivText)}</td>
          <td class="sg-num">${bs.evaluationsUsed}/${bs.budget}</td>
        </tr>`;
      })
      .join("");
    boundaryTableHtml = `<h3 class="sg-subhead">临界边界搜索区间</h3>
      <div class="sg-table-wrap"><table class="sg-table">
        <thead><tr><th>边界 ID</th><th>扫描参数</th><th>搜索范围</th><th>状态</th><th>临界区间</th><th class="sg-num">评估次数</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  // Nominal limit summary table
  let nominalTableHtml = "";
  if (payload.nominal && payload.nominal.limits.length > 0) {
    const rows = payload.nominal.limits
      .map((lim) => {
        const bounds = `${lim.min !== undefined ? fmtNum(lim.min, 5) : "-∞"} .. ${lim.max !== undefined ? fmtNum(lim.max, 5) : "+∞"}`;
        return `<tr>
          <td class="sg-mono">${escapeHtml(lim.limitId)}</td>
          <td class="sg-mono">${escapeHtml(lim.probe)}</td>
          <td class="sg-mono">${escapeHtml(lim.metric)}</td>
          <td class="sg-num">${fmtNum(lim.measuredValue, 5)}${lim.unit ? ` ${escapeHtml(lim.unit)}` : ""}</td>
          <td class="sg-num">${escapeHtml(bounds)}</td>
          <td class="sg-num">${fmtNum(lim.margin, 5)}</td>
          <td><span class="sg-badge ${caseBadgeClass(lim.status)}">${escapeHtml(lim.status.toUpperCase())}</span></td>
        </tr>`;
      })
      .join("");
    nominalTableHtml = `<h3 class="sg-subhead">标称工况限值核验 (${escapeHtml(payload.nominal.id)})</h3>
      <div class="sg-table-wrap"><table class="sg-table">
        <thead><tr><th>限值 ID</th><th>探针</th><th>指标</th><th class="sg-num">实测值</th><th class="sg-num">规格 [LSL..USL]</th><th class="sg-num">裕量</th><th>状态</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  return `<section id="overview" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">1. 总览与验证结论</h2>
      <div class="sg-section-meta">原理图页: ${v.sheetCount} · 器件: ${v.componentCount} · 网络: ${v.netCount} · 求解调用: ${payload.solverCalls} · 错误: ${v.errorCount} · 警告: ${v.warningCount}</div>
    </div>
    <div class="sg-kpi-grid">${cornerKpi}${mcKpi}${cpkKpi}${boundaryKpi}</div>
    ${compareHtml}
    ${nominalTableHtml}
    ${boundaryTableHtml}
  </section>`;
}

function renderWaveformSection(payload: ReportPayload): string {
  if (payload.waveforms.length === 0) {
    return `<section id="waveforms" class="sg-section">
      <div class="sg-section-head">
        <h2 class="sg-section-title">2. 多工况波形包络</h2>
        <div class="sg-section-meta">未捕获波形</div>
      </div>
      <div class="sg-empty">本次运行未捕获仿真波形（所有指标均绝不虚构）。</div>
    </section>`;
  }

  const first = payload.waveforms[0]!;
  const afterFirst = payload.comparison?.afterWaveforms.find((w) => w.probe === first.probe);
  const hasAfter = (payload.comparison?.afterWaveforms.length ?? 0) > 0;
  const isAcFirst = first.analysis === "ac";

  const probeOptions = payload.waveforms
    .map(
      (w, idx) =>
        `<option value="${idx}">${escapeHtml(`${w.probe} (${w.analysis.toUpperCase()})`)}</option>`
    )
    .join("");

  const plotPts = first.nominal?.x.length ?? 0;
  const metaText = `${first.probe} | ${first.analysis.toUpperCase()} | 原始 ${first.rawPointCount} 点（绘制 ${plotPts}${first.downsampled ? "，极值保留降采样" : "，无损全量"}）`;

  return `<section id="waveforms" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">2. 交互式多工况波形包络</h2>
      <div id="sg-wf-meta" class="sg-section-meta">${escapeHtml(metaText)}</div>
    </div>
    <div class="sg-toolbar">
      <div class="sg-control-group">
        <label class="sg-control-label" for="sg-wf-probe">探针:</label>
        <select id="sg-wf-probe" class="sg-select">${probeOptions}</select>
      </div>
      <div class="sg-control-group">
        <label class="sg-check"><input type="checkbox" id="sg-wf-nominal" checked><span class="sg-swatch" style="background:#0284c7"></span>标称</label>
        <label class="sg-check"><input type="checkbox" id="sg-wf-worst" checked><span class="sg-swatch" style="background:#ea580c"></span>最差角点</label>
        <label class="sg-check"><input type="checkbox" id="sg-wf-envelope" checked><span class="sg-swatch" style="background:#38bdf8"></span>角点包络</label>
        ${
          hasAfter
            ? `<label class="sg-check"><input type="checkbox" id="sg-wf-after-nominal" checked><span class="sg-swatch" style="background:#059669"></span>修正后标称</label>
               <label class="sg-check"><input type="checkbox" id="sg-wf-after-worst"><span class="sg-swatch" style="background:#0f766e"></span>修正后最差</label>`
            : ""
        }
        <label class="sg-check"><input type="checkbox" id="sg-wf-thresholds" checked><span class="sg-swatch" style="background:#dc2626"></span>LSL/USL 限值线</label>
        <label class="sg-check" id="sg-wf-phase-wrap" style="display:${isAcFirst ? "inline-flex" : "none"}"><input type="checkbox" id="sg-wf-phase" checked><span class="sg-swatch" style="background:#4f46e5"></span>Bode 相位 (°)</label>
      </div>
    </div>
    <div id="sg-wf-chart" class="sg-chart-wrap">${renderWaveformSvg(first, afterFirst)}</div>
    <div id="sg-wf-readout" class="sg-readout"><span class="sg-readout-muted">将鼠标移至波形图区域查看精确插值读数。</span></div>
    <div class="sg-note">本报告所有指标均严格基于原始 SPICE 仿真波形计算；波形轨迹仅在离线展示时采用极值保留降采样。</div>
  </section>`;
}

function renderMonteCarloSection(payload: ReportPayload): string {
  const mc = payload.monteCarlo;
  if (!mc || payload.histograms.length === 0) {
    return `<section id="montecarlo" class="sg-section">
      <div class="sg-section-head">
        <h2 class="sg-section-title">3. Monte Carlo 分布直方图</h2>
        <div class="sg-section-meta">无 Monte Carlo 样本</div>
      </div>
      <div class="sg-empty">本次运行未配置 Monte Carlo 分析或未产生有效样本。</div>
    </section>`;
  }

  const first = payload.histograms[0]!;
  const hasAfter = payload.histograms.some((h) => h.after !== undefined);
  const limitOptions = payload.histograms
    .map(
      (h, idx) =>
        `<option value="${idx}">${escapeHtml(`${h.limitId} (${h.probe} · ${h.metric})`)}</option>`
    )
    .join("");

  const statsRows = payload.histograms
    .map((h) => {
      const b = h.before;
      const a = h.after;
      const bounds = `${h.lsl !== undefined ? fmtNum(h.lsl, 4) : "-∞"} .. ${h.usl !== undefined ? fmtNum(h.usl, 4) : "+∞"}`;
      const bCpk = b.cpk.available ? fmtNum(b.cpk.value, 4) : "n/a";
      const aCpk = a ? (a.cpk.available ? fmtNum(a.cpk.value, 4) : "n/a") : undefined;
      return `<tr>
        <td class="sg-mono">${escapeHtml(h.limitId)}</td>
        <td class="sg-mono">${escapeHtml(h.probe)}</td>
        <td class="sg-num">${b.validCount}${a ? ` / ${a.validCount}` : ""}</td>
        <td class="sg-num">${escapeHtml(bounds)}${h.unit ? ` ${escapeHtml(h.unit)}` : ""}</td>
        <td class="sg-num">${fmtNum(b.mean, 5)}${a ? ` → ${fmtNum(a.mean, 5)}` : ""}</td>
        <td class="sg-num">${fmtNum(b.p05, 5)}</td>
        <td class="sg-num">${fmtNum(b.p50, 5)}${a ? ` → ${fmtNum(a.p50, 5)}` : ""}</td>
        <td class="sg-num">${fmtNum(b.p95, 5)}</td>
        <td class="sg-num">${fmtNum(b.stdDev, 4)}</td>
        <td class="sg-num"><strong>${escapeHtml(bCpk)}${aCpk !== undefined ? ` → ${escapeHtml(aCpk)}` : ""}</strong></td>
      </tr>`;
    })
    .join("");

  return `<section id="montecarlo" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">3. Monte Carlo 分布直方图</h2>
      <div class="sg-section-meta">Seed: ${mc.seed ?? "n/a"} · 算法: ${escapeHtml(mc.algorithmVersion ?? "n/a")} · T=${mc.temperatureC ?? "n/a"}°C · 通过: ${mc.yield.passed}/${mc.yield.planned} (${fmtPct(mc.yield.effectiveYield)})</div>
    </div>
    <div class="sg-toolbar">
      <div class="sg-control-group">
        <label class="sg-control-label" for="sg-hist-limit">限值项:</label>
        <select id="sg-hist-limit" class="sg-select">${limitOptions}</select>
      </div>
      <div class="sg-control-group">
        <label class="sg-check"><input type="checkbox" id="sg-hist-before" checked><span class="sg-swatch" style="background:#3b82f6"></span>修正前（基线）</label>
        ${
          hasAfter
            ? `<label class="sg-check"><input type="checkbox" id="sg-hist-after" checked><span class="sg-swatch" style="background:#10b981"></span>修正后叠加对比</label>`
            : ""
        }
      </div>
    </div>
    <div id="sg-hist-chart" class="sg-chart-wrap">${renderHistogramSvg(first)}</div>
    <div id="sg-hist-readout" class="sg-readout"><span class="sg-readout-muted">将鼠标移至直方图柱体查看区间样本数与占比。</span></div>
    <div class="sg-table-wrap"><table class="sg-table">
      <thead><tr><th>限值 ID</th><th>探针</th><th class="sg-num">有效样本 N</th><th class="sg-num">规格 [LSL..USL]</th><th class="sg-num">均值</th><th class="sg-num">P05</th><th class="sg-num">P50</th><th class="sg-num">P95</th><th class="sg-num">标准差</th><th class="sg-num">Cpk</th></tr></thead>
      <tbody>${statsRows}</tbody>
    </table></div>
  </section>`;
}

function renderSensitivitySection(payload: ReportPayload): string {
  if (payload.tornados.length === 0) {
    return `<section id="sensitivity" class="sg-section">
      <div class="sg-section-head">
        <h2 class="sg-section-title">4. 灵敏度龙卷风与归因</h2>
        <div class="sg-section-meta">无灵敏度排序</div>
      </div>
      <div class="sg-empty">灵敏度分析已关闭或未产生可排序器件。</div>
    </section>`;
  }

  const first = payload.tornados[0]!;
  const limitOptions = payload.tornados
    .map(
      (t, idx) =>
        `<option value="${idx}">${escapeHtml(`${t.limitId} (${t.probe} · ${t.metric})`)}</option>`
    )
    .join("");

  const replayBadge = first.topReplayConfirmation
    ? `<span class="sg-badge ${first.topReplayConfirmation.confirmed ? "sg-badge-pass" : "sg-badge-warn"}">${escapeHtml(
        `Top-1 Replay (${first.topReplayConfirmation.ref}): ${
          first.topReplayConfirmation.confirmed ? "CONFIRMED" : "UNCONFIRMED"
        } [${first.topReplayConfirmation.observedDirection}${
          first.topReplayConfirmation.metricDelta !== undefined
            ? `, delta=${fmtNum(first.topReplayConfirmation.metricDelta, 4)}`
            : ""
        }]`
      )}</span>`
    : "";

  const rows = payload.tornados
    .flatMap((t) =>
      t.items.map((item) => {
        const dirSym =
          item.direction === "positive" ? "+" : item.direction === "negative" ? "-" : "0";
        const notes: string[] = [];
        if (item.rankConflict) notes.push("OAT/Spearman conflict");
        if (item.tiedWith && item.tiedWith.length > 0) {
          notes.push(`tied: ${item.tiedWith.join(", ")}`);
        }
        return `<tr>
          <td class="sg-mono">${escapeHtml(t.limitId)}</td>
          <td class="sg-num">${item.rank !== undefined ? `#${item.rank}` : "n/a"}</td>
          <td class="sg-mono"><strong>${escapeHtml(item.ref)}</strong></td>
          <td class="sg-mono">${escapeHtml(item.nets.join(", ") || "none")}</td>
          <td><span class="sg-badge ${item.direction === "positive" ? "sg-badge-info" : item.direction === "negative" ? "sg-badge-warn" : "sg-badge-neutral"}">${dirSym} (${escapeHtml(item.direction)})</span></td>
          <td class="sg-num">${fmtNum(item.combinedScore, 4)}</td>
          <td class="sg-num">${item.spearmanAvailable ? fmtNum(item.spearmanRho, 4) : "n/a"}</td>
          <td class="sg-num">${item.oatAvailable ? fmtNum(item.oatDelta, 4) : "n/a"}</td>
          <td>${escapeHtml(notes.join("; ") || "—")}</td>
        </tr>`;
      })
    )
    .join("");

  return `<section id="sensitivity" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">4. 灵敏度龙卷风与归因</h2>
      <div id="sg-tor-replay" class="sg-section-meta">${replayBadge}</div>
    </div>
    <div class="sg-toolbar">
      <div class="sg-control-group">
        <label class="sg-control-label" for="sg-tor-limit">限值项:</label>
        <select id="sg-tor-limit" class="sg-select">${limitOptions}</select>
      </div>
      <div class="sg-control-group">
        <button type="button" class="sg-btn sg-btn-active" data-tor-mode="combined">综合评分</button>
        <button type="button" class="sg-btn" data-tor-mode="spearman">Spearman ρ</button>
        <button type="button" class="sg-btn" data-tor-mode="oat">OAT 占比</button>
      </div>
    </div>
    <div id="sg-tor-chart" class="sg-chart-wrap">${renderTornadoSvg(first)}</div>
    <div id="sg-tor-readout" class="sg-readout"><span class="sg-readout-muted">将鼠标移至龙卷风条形查看关联网络、OAT 增量与 Spearman 相关性。</span></div>
    <div class="sg-table-wrap"><table class="sg-table">
      <thead><tr><th>限值 ID</th><th class="sg-num">排名</th><th>位号</th><th>关联网络</th><th>影响方向</th><th class="sg-num">综合评分</th><th class="sg-num">Spearman ρ</th><th class="sg-num">OAT Δ</th><th>说明</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </section>`;
}

function renderBomAction(change: ChangeSetEntry): string {
  if (!change.bomActionRequired) return "";
  const target = change.bomTarget;
  const tolerance = (fraction?: number) => fraction === undefined ? "未指定" : `±${fmtNum(100 * fraction)}%`;
  const drift = target?.tc1Ppm !== undefined ? `${target.tc1Ppm} ppm/°C` : target?.dielectric ?? "未指定";
  const summary = [
    `目标 ${change.candidateFormatted}`,
    `原容差 ${tolerance(target?.originalTolerance)}`,
    `推荐精度 ${tolerance(target?.recommendedTolerance)}`,
    `原封装 ${target?.footprint ?? "未指定"}`,
    `温漂 ${drift}`,
    `原 LCSC ${target?.lcscPart ?? "未绑定"}`,
    `原厂型号 ${target?.manufacturerPart ?? "未绑定"}`,
  ].join(" · ");
  return `<br><strong>同步替换 BOM 料号</strong><br>${escapeHtml(summary)}`;
}

function renderArtifactsSection(payload: ReportPayload, sectionNumber = 5): string {
  // 5A. ChangeSet Table
  const activeChangeSet =
    payload.comparison?.appliedChangeSet ?? payload.fixProposal?.bestCandidate?.changeSet;
  const isApplied =
    payload.comparison?.mode === "applied" && payload.comparison.appliedChangeSet !== undefined;
  const metaMap = payload.componentMetaByRef ?? {};

  let changeSetHtml: string;
  if (activeChangeSet && activeChangeSet.changes.length > 0) {
    const rows = activeChangeSet.changes
      .map((ch) => {
        const meta = metaMap[ch.ref];
        const loc = [ch.sheetName, ch.file ? `${ch.file}${ch.line ? `:${ch.line}` : ""}` : undefined]
          .filter(Boolean)
          .join(" · ");
        const partInfo = [meta?.lcscPart, meta?.deviceName, meta?.footprint]
          .filter(Boolean)
          .join(" / ");
        const relPct = `${ch.relativeChange >= 0 ? "+" : ""}${(ch.relativeChange * 100).toFixed(2)}%`;
        return `<tr>
          <td class="sg-mono"><strong>${escapeHtml(ch.ref)}</strong></td>
          <td class="sg-mono">${escapeHtml(ch.uniqueId)}</td>
          <td class="sg-mono">${escapeHtml(loc || "—")}</td>
          <td class="sg-mono">${escapeHtml(ch.originalRaw)}</td>
          <td class="sg-mono"><strong>${escapeHtml(ch.candidateFormatted)}</strong></td>
          <td><span class="sg-badge sg-badge-info">${escapeHtml(ch.series)}</span></td>
          <td class="sg-num">${escapeHtml(relPct)}</td>
          <td class="sg-mono">${escapeHtml(partInfo || "—")}${renderBomAction(ch)}</td>
          <td><span class="sg-badge ${isApplied ? "sg-badge-pass" : "sg-badge-neutral"}">${
            isApplied ? "已写入副本" : "只读预览"
          }</span></td>
        </tr>`;
      })
      .join("");
    changeSetHtml = `<h3 class="sg-subhead">修正变更集 (${escapeHtml(activeChangeSet.id)})</h3>
      <div class="sg-table-wrap"><table class="sg-table">
        <thead><tr><th>位号</th><th>Unique ID</th><th>原理图位置</th><th>原值</th><th>候选值</th><th>序列</th><th class="sg-num">Δ%</th><th>LCSC / 型号 / 封装</th><th>状态</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  } else if (payload.fixProposal && !payload.fixProposal.feasible) {
    changeSetHtml = `<h3 class="sg-subhead">修正变更集</h3>
      <div class="sg-empty">${escapeHtml(payload.fixProposal.series)} 序列共评估 ${payload.fixProposal.evaluatedCandidates} 组候选均未全角通过：${escapeHtml(payload.fixProposal.failureReason ?? "无可行解")}</div>`;
  } else {
    changeSetHtml = `<h3 class="sg-subhead">修正变更集</h3>
      <div class="sg-empty">未生成修正变更集（可追加 <code>--propose-fixes</code> 或执行 <code>spice-guard fix</code> 生成）。</div>`;
  }

  // 5B. Diagnostics & Missing Models
  const diags = payload.diagnostics;
  const errCount = diags.filter((d) => d.severity === "error").length;
  const warnCount = diags.filter((d) => d.severity === "warning").length;
  const infoCount = diags.filter((d) => d.severity === "info").length;

  const diagHtml =
    diags.length > 0
      ? `<h3 class="sg-subhead">诊断信息 (${diags.length})</h3>
        <div class="sg-toolbar">
          <div class="sg-control-group">
            <button type="button" class="sg-btn sg-btn-active" data-diag-filter="all">全部 (${diags.length})</button>
            <button type="button" class="sg-btn" data-diag-filter="error">错误 (${errCount})</button>
            <button type="button" class="sg-btn" data-diag-filter="warning">警告 (${warnCount})</button>
            <button type="button" class="sg-btn" data-diag-filter="info">提示 (${infoCount})</button>
          </div>
        </div>
        <div class="sg-table-wrap"><table class="sg-table">
          <thead><tr><th>级别</th><th>诊断码</th><th>阶段</th><th>目标</th><th>位置</th><th>信息与建议</th></tr></thead>
          <tbody>${diags
            .map((d) => {
              const targets = [
                d.ref ? `ref=${d.ref}` : undefined,
                d.net ? `net=${d.net}` : undefined,
                d.caseId ? `case=${d.caseId}` : undefined,
              ]
                .filter(Boolean)
                .join(", ");
              const loc = d.location
                ? `${d.location.file}${d.location.line !== undefined ? `:${d.location.line}` : ""}`
                : "—";
              return `<tr data-diag-severity="${escapeHtml(d.severity)}">
                <td><span class="sg-badge ${severityBadgeClass(d.severity)}">${escapeHtml(d.severity.toUpperCase())}</span></td>
                <td class="sg-mono">${escapeHtml(d.code)}</td>
                <td class="sg-mono">${escapeHtml(d.stage)}</td>
                <td class="sg-mono">${escapeHtml(targets || "—")}</td>
                <td class="sg-mono">${escapeHtml(loc)}</td>
                <td><div>${escapeHtml(d.message)}</div>${
                  d.suggestion
                    ? `<div class="sg-note" style="margin-top:3px;">建议: ${escapeHtml(d.suggestion)}</div>`
                    : ""
                }</td>
              </tr>`;
            })
            .join("")}</tbody>
        </table></div>`
      : `<h3 class="sg-subhead">诊断信息</h3><div class="sg-empty">未报告任何诊断信息。</div>`;

  const missingModelsHtml =
    payload.missingModelTemplates.length > 0
      ? `<h3 class="sg-subhead">缺失的 SPICE 模型模板 (${payload.missingModelTemplates.length})</h3>
        ${payload.missingModelTemplates
          .map(
            (tpl) => `<div style="margin-bottom:10px;">
              <div class="sg-mono"><strong>${escapeHtml(tpl.ref)}</strong> (${escapeHtml(tpl.deviceName)})${
                tpl.sheetName ? ` · ${escapeHtml(tpl.sheetName)}` : ""
              }</div>
              <pre class="sg-code">${escapeHtml(tpl.template)}</pre>
            </div>`
          )
          .join("")}`
      : "";

  // 5C. Reproducible .cir Manifest
  const mf = payload.manifest;
  const manifestSummaryHtml = mf
    ? `<div class="sg-table-wrap"><table class="sg-table">
        <tbody>
          <tr><th>运行 ID</th><td class="sg-mono">${escapeHtml(mf.runId)}</td><th>生成时间</th><td class="sg-mono">${escapeHtml(mf.createdAt)}</td></tr>
          <tr><th>仿真引擎</th><td class="sg-mono">${escapeHtml(mf.engine)}</td><th>运行环境</th><td class="sg-mono">Node ${escapeHtml(mf.nodeVersion)} · SpiceGuard v${escapeHtml(mf.toolVersion)}</td></tr>
          <tr><th>工程摘要</th><td class="sg-mono">${escapeHtml(mf.inputDigest)}</td><th>规格摘要</th><td class="sg-mono">${escapeHtml(mf.specDigest ?? "—")}</td></tr>
          <tr><th>执行开销</th><td class="sg-mono">${mf.totalSolverCalls} 次求解 · ${fmtNum(mf.totalDurationMs, 4)} ms · 峰值 ${fmtBytes(mf.peakMemoryBytes)}</td><th>Monte Carlo 种子</th><td class="sg-mono">${mf.monteCarloSeed !== undefined ? `${mf.monteCarloSeed} (${escapeHtml(mf.samplingAlgorithmVersion ?? "")})` : "—"}</td></tr>
        </tbody>
      </table></div>`
    : "";

  const allNetlists: readonly ReproducibleNetlist[] = [
    ...payload.netlists,
    ...(payload.comparison?.afterNetlists ?? []),
  ];
  const netlistViewerHtml =
    allNetlists.length > 0
      ? `<div class="sg-toolbar" style="margin-top:12px;">
          <div class="sg-control-group">
            <label class="sg-control-label" for="sg-cir-select">可复现 .cir:</label>
            <select id="sg-cir-select" class="sg-select">${allNetlists
              .map(
                (n, idx) =>
                  `<option value="${idx}">${escapeHtml(
                    `${n.caseId} [${n.role}]${n.relativePath ? ` (${n.relativePath})` : ""}`
                  )}</option>`
              )
              .join("")}</select>
          </div>
          <div class="sg-control-group">
            <button type="button" class="sg-btn" id="sg-cir-copy">复制 .cir</button>
            <button type="button" class="sg-btn" id="sg-cir-download">下载 .cir</button>
            <span id="sg-cir-status" class="sg-section-meta"></span>
          </div>
        </div>
        <pre id="sg-cir-code" class="sg-code">${escapeHtml(allNetlists[0]!.content)}</pre>`
      : mf && mf.exportedNetlists.length > 0
        ? `<div class="sg-table-wrap"><table class="sg-table">
            <thead><tr><th>工况 ID</th><th>角色</th><th>相对路径</th></tr></thead>
            <tbody>${mf.exportedNetlists
              .map(
                (rec) => `<tr><td class="sg-mono">${escapeHtml(rec.caseId)}</td><td><span class="sg-badge sg-badge-neutral">${escapeHtml(rec.role)}</span></td><td class="sg-mono">${escapeHtml(rec.relativePath)}</td></tr>`
              )
              .join("")}</tbody>
          </table></div>`
        : `<div class="sg-empty">本报告未附带可复现 .cir 网表。</div>`;

  const provenanceHtml =
    mf && mf.modelProvenance.length > 0
      ? `<h3 class="sg-subhead">器件模型与温漂溯源 (${mf.modelProvenance.length})</h3>
        <div class="sg-table-wrap"><table class="sg-table">
          <thead><tr><th>位号</th><th>模型</th><th class="sg-num">tc1 (ppm/°C)</th><th>tc1 来源</th><th>介质类型</th><th>介质来源</th></tr></thead>
          <tbody>${mf.modelProvenance
            .map(
              (p) => `<tr>
                <td class="sg-mono"><strong>${escapeHtml(p.ref)}</strong></td>
                <td class="sg-mono">${escapeHtml(p.modelId ?? "—")}</td>
                <td class="sg-num">${p.tc1Ppm !== undefined ? String(p.tc1Ppm) : "—"}</td>
                <td class="sg-mono">${escapeHtml(p.tc1Source ?? "—")}</td>
                <td class="sg-mono">${escapeHtml(p.dielectric ?? "—")}</td>
                <td class="sg-mono">${escapeHtml(p.dielectricSource ?? "—")}</td>
              </tr>`
            )
            .join("")}</tbody>
        </table></div>`
      : "";

  return `<section id="artifacts" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">${sectionNumber}. 修正变更集、诊断与可复现 .cir 清单</h2>
      <div class="sg-section-meta">100% 离线可复现工程产物</div>
    </div>
    ${changeSetHtml}
    ${diagHtml}
    ${missingModelsHtml}
    <h3 class="sg-subhead">可复现运行清单与 SPICE 网表</h3>
    ${manifestSummaryHtml}
    ${netlistViewerHtml}
    ${provenanceHtml}
  </section>`;
}

/**
 * Renders a 100% self-contained single-file offline HTML interactive report workbench
 * from an `AnalysisResult` (and optional `fix` Before/After comparison).
 */
export function renderHtmlReport(
  result: AnalysisResult,
  options: RenderHtmlReportOptions = {}
): string {
  const payload = buildReportPayload(result, options);
  const title = options.title?.trim() || `SpiceGuard Report — ${payload.projectName}`;

  const afterPill = payload.comparison
    ? `<span class="sg-status-pill ${statusPillClass(payload.comparison.afterStatus)}">AFTER: ${escapeHtml(
        payload.comparison.afterStatus.toUpperCase()
      )}</span>`
    : "";

  const assessment = (label: string, spec: string, completeness: string, reasons: readonly string[]) =>
    `<p class="sg-subtitle">${label}Specification: ${escapeHtml(spec)} · Completeness: ${escapeHtml(completeness)}</p>` +
    reasons.map(reason => `<p class="sg-subtitle">${escapeHtml(reason)}</p>`).join("");
  const cmp = payload.comparison;
  const hasJoint = hasJointAnalysisContent(payload.jointAnalysis);
  const hasPareto = hasParetoContent(payload.fixProposal?.pareto);
  const hasFault = hasFaultInjectionContent(payload.faultInjection);
  let nextSectionNumber = 5;
  const jointSectionNumber = hasJoint ? nextSectionNumber++ : undefined;
  const paretoSectionNumber = hasPareto ? nextSectionNumber++ : undefined;
  const faultSectionNumber = hasFault ? nextSectionNumber++ : undefined;
  const artifactsSectionNumber = nextSectionNumber;
  const jointNavLink =
    jointSectionNumber !== undefined
      ? `\n      <a href="#joint">${jointSectionNumber}. 多维极限边界</a>`
      : "";
  const paretoNavLink =
    paretoSectionNumber !== undefined
      ? `\n      <a href="#pareto">${paretoSectionNumber}. 多目标 Pareto 权衡</a>`
      : "";
  const faultNavLink =
    faultSectionNumber !== undefined
      ? `\n      <a href="#fmea">${faultSectionNumber}. 故障注入 FMEA</a>`
      : "";
  const headerHtml = `<header class="sg-header">
    <div class="sg-header-top">
      <div>
        <div class="sg-brand">SpiceGuard · 离线电路验证工作台</div>
        <h1 class="sg-title">${escapeHtml(payload.projectName)}</h1>
        <p class="sg-subtitle">${escapeHtml(payload.projectPath)}${
          payload.specPath ? ` · 规格: ${escapeHtml(payload.specPath)}` : ""
        }</p>
        ${assessment(cmp ? "Before · " : "", payload.specStatus, payload.completeness, payload.incompleteReasons)}
        ${cmp ? assessment("After · ", cmp.afterSpecStatus, cmp.afterCompleteness, cmp.afterIncompleteReasons) : ""}
      </div>
      <div class="sg-header-badges">
        <span class="sg-status-pill ${statusPillClass(payload.status)}">${escapeHtml(
          payload.comparison ? `BEFORE: ${payload.status.toUpperCase()}` : payload.status.toUpperCase()
        )}</span>
        ${afterPill}
      </div>
    </div>
    <nav class="sg-nav" aria-label="报告章节导航">
      <a href="#overview">1. 总览</a>
      <a href="#waveforms">2. 波形包络</a>
      <a href="#montecarlo">3. Monte Carlo</a>
      <a href="#sensitivity">4. 灵敏度</a>${jointNavLink}${paretoNavLink}${faultNavLink}
      <a href="#artifacts">${artifactsSectionNumber}. 变更集与 .cir</a>
    </nav>
  </header>`;

  const jointSectionHtml =
    hasJoint && jointSectionNumber !== undefined
      ? `\n    ${renderJointAnalysisSection(payload.jointAnalysis, jointSectionNumber)}`
      : "";
  const paretoSectionHtml =
    hasPareto && paretoSectionNumber !== undefined
      ? `\n    ${renderParetoSection(payload.fixProposal!.pareto!, paretoSectionNumber, payload.componentMetaByRef)}`
      : "";
  const faultSectionHtml =
    hasFault && faultSectionNumber !== undefined
      ? `\n    ${renderFaultHtmlSection(payload.faultInjection!, faultSectionNumber)}`
      : "";
  const bodyHtml = `<main class="sg-page">
    ${headerHtml}
    ${renderDecisionSummaryBlock(payload)}
    ${renderOverviewSection(payload)}
    ${renderWaveformSection(payload)}
    ${renderMonteCarloSection(payload)}
    ${renderSensitivitySection(payload)}${jointSectionHtml}${paretoSectionHtml}${faultSectionHtml}
    ${renderArtifactsSection(payload, artifactsSectionNumber)}
    <footer class="sg-footer">由 SpiceGuard 离线生成（${escapeHtml(payload.generatedAt)}）· 零外部网络依赖</footer>
  </main>`;

  return assembleSingleFileHtml({
    title,
    bodyHtml,
    payload,
  });
}
