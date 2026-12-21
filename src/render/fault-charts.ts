import { basename } from "node:path";
import {
  FAULT_CATEGORIES,
  type FaultCaseResult,
  type FaultCategory,
  type FaultInjectionReport,
  type FaultMetricDelta,
  type FaultOutcome,
  type FaultReportStatus,
  type FaultSeverity,
} from "../core/fault-injection.js";
import { assembleSingleFileHtml, escapeHtml } from "./bundle.js";

export interface RenderFaultStandaloneHtmlOptions {
  readonly title?: string;
}

/**
 * Returns true when `report` contains renderable FMEA fault injection results or diagnostics.
 */
export function hasFaultInjectionContent(
  report?: FaultInjectionReport
): report is FaultInjectionReport {
  if (!report) return false;
  return (
    report.cases.length > 0 ||
    report.blindspotWarnings.length > 0 ||
    report.diagnostics.length > 0
  );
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

function fmtSigned(v: number | undefined, digits = 3): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  if (v === 0) return "0";
  return `${v > 0 ? "+" : ""}${fmtNum(v, digits)}`;
}

function fmtPct(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "N/A";
  return `${(ratio * 100).toFixed(digits)}%`;
}

function categoryLabel(category: FaultCategory): string {
  switch (category) {
    case "open":
      return "开路 (open)";
    case "short":
      return "短路 (short)";
    case "drift":
      return "漂移 (drift)";
    case "supply-fault":
      return "电源故障 (supply)";
    case "load-fault":
      return "负载故障 (load)";
    case "preflight-guard":
      return "预检门禁 (preflight)";
  }
}

function outcomeLabel(outcome: FaultOutcome): string {
  switch (outcome) {
    case "detected":
      return "DETECTED 已检出";
    case "escaped":
      return "ESCAPED 盲区逃逸";
    case "blocked-preflight":
      return "BLOCKED-PREFLIGHT 预检拦截";
    case "solver-error":
      return "SOLVER-ERROR 求解异常";
  }
}

function outcomeBadgeClass(outcome: FaultOutcome): string {
  switch (outcome) {
    case "detected":
      return "sg-badge-pass";
    case "escaped":
      return "sg-badge-fail";
    case "blocked-preflight":
      return "sg-badge-info";
    case "solver-error":
      return "sg-badge-warn";
  }
}

function severityBadgeClass(severity: FaultSeverity): string {
  switch (severity) {
    case "critical":
      return "sg-badge-fail";
    case "major":
      return "sg-badge-warn";
    case "minor":
      return "sg-badge-neutral";
  }
}

function reportStatusPillClass(status: FaultReportStatus): string {
  switch (status) {
    case "pass":
      return "sg-status-pass";
    case "blindspot":
      return "sg-status-fail";
    case "invalid":
      return "sg-status-invalid";
    case "incomplete":
      return "sg-status-incomplete";
  }
}

function reportStatusLabel(status: FaultReportStatus): string {
  switch (status) {
    case "pass":
      return "PASS · 零盲区逃逸";
    case "blindspot":
      return "BLINDSPOT · 检出规格盲区";
    case "invalid":
      return "INVALID · 输入/预检未通过";
    case "incomplete":
      return "INCOMPLETE · 存在求解异常";
  }
}

function resolveProjectTitle(report: FaultInjectionReport): string {
  if (report.projectName && report.projectName.trim().length > 0) {
    return report.projectName.trim();
  }
  const base = basename(report.projectPath.replace(/\\/g, "/"));
  return base.replace(/\.eprj3$/i, "") || report.projectPath;
}

/**
 * Renders an offline inline `<svg viewBox="0 0 880 280">` grouped stacked horizontal bar chart
 * summarizing fault injection outcomes across all 6 fault categories (zero external URLs / no `xmlns`).
 */
export function renderFaultSummarySvg(report: FaultInjectionReport): string {
  if (report.cases.length === 0) {
    return '<div class="sg-empty">暂无已执行的故障注入用例，无法绘制 FMEA 分布图。</div>';
  }

  interface CatCounts {
    readonly category: FaultCategory;
    detected: number;
    blockedPreflight: number;
    escaped: number;
    solverError: number;
    total: number;
  }

  const rows: CatCounts[] = FAULT_CATEGORIES.map((category) => ({
    category,
    detected: 0,
    blockedPreflight: 0,
    escaped: 0,
    solverError: 0,
    total: 0,
  }));
  const rowByCat = new Map<FaultCategory, CatCounts>(rows.map((r) => [r.category, r]));

  for (const c of report.cases) {
    const row = rowByCat.get(c.category);
    if (!row) continue;
    row.total += 1;
    if (c.outcome === "detected") row.detected += 1;
    else if (c.outcome === "blocked-preflight") row.blockedPreflight += 1;
    else if (c.outcome === "escaped") row.escaped += 1;
    else row.solverError += 1;
  }

  const maxTotal = Math.max(1, ...rows.map((r) => r.total));
  const W = 880;
  const H = 280;
  const padL = 176;
  const padR = 176;
  const padT = 40;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const rowH = plotH / rows.length;
  const barH = Math.max(14, Math.min(22, rowH - 12));

  const titleText = "FMEA 故障注入分类与拦截结果分布 (Category × Outcome)";
  const parts: string[] = [
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(titleText)}">`,
    `<text x="${padL}" y="23" font-size="12" font-weight="bold" fill="#0f172a">${escapeHtml(titleText)}</text>`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
  ];

  // Vertical grid ticks
  const tickStep = Math.max(1, Math.ceil(maxTotal / 5));
  for (let t = 0; t <= maxTotal; t += tickStep) {
    const gx = padL + (t / maxTotal) * plotW;
    parts.push(
      `<line x1="${gx.toFixed(1)}" y1="${padT}" x2="${gx.toFixed(1)}" y2="${padT + plotH}" stroke="#e2e8f0" stroke-width="1"/>`,
      `<text x="${gx.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" font-size="10" fill="#475569">${t}</text>`
    );
  }
  if (maxTotal % tickStep !== 0) {
    const gx = padL + plotW;
    parts.push(
      `<text x="${gx.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" font-size="10" fill="#475569">${maxTotal}</text>`
    );
  }

  const segments: ReadonlyArray<{
    readonly key: "detected" | "blockedPreflight" | "escaped" | "solverError";
    readonly color: string;
  }> = [
    { key: "detected", color: "#059669" },
    { key: "blockedPreflight", color: "#2563eb" },
    { key: "escaped", color: "#dc2626" },
    { key: "solverError", color: "#d97706" },
  ];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const cy = padT + i * rowH + rowH / 2;
    const by = cy - barH / 2;
    parts.push(
      `<text x="${padL - 10}" y="${(cy + 4).toFixed(1)}" text-anchor="end" font-size="10.5" font-weight="bold" fill="#334155">${escapeHtml(
        categoryLabel(row.category)
      )}</text>`
    );

    let cursorX = padL;
    for (const seg of segments) {
      const count = row[seg.key];
      if (count <= 0) continue;
      const segW = (count / maxTotal) * plotW;
      parts.push(
        `<rect x="${cursorX.toFixed(1)}" y="${by.toFixed(1)}" width="${Math.max(2, segW).toFixed(1)}" height="${barH.toFixed(1)}" fill="${seg.color}" rx="2"/>`
      );
      if (segW >= 18) {
        parts.push(
          `<text x="${(cursorX + segW / 2).toFixed(1)}" y="${(cy + 3.5).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="bold" fill="#ffffff">${count}</text>`
        );
      }
      cursorX += segW;
    }

    const totalText =
      row.total === 0
        ? "0"
        : row.escaped > 0
          ? `${row.total} (${row.escaped} 逃逸!)`
          : `${row.total}`;
    const totalColor = row.escaped > 0 ? "#dc2626" : "#475569";
    parts.push(
      `<text x="${(cursorX + 6).toFixed(1)}" y="${(cy + 3.5).toFixed(1)}" text-anchor="start" font-size="10" font-weight="${
        row.escaped > 0 ? "bold" : "normal"
      }" fill="${totalColor}">${escapeHtml(totalText)}</text>`
    );
  }

  // Right-side legend
  const legX = padL + plotW + 18;
  const legY = padT + 14;
  parts.push(
    `<text x="${legX}" y="${padT + 2}" font-size="10" font-weight="bold" fill="#334155">图例 Legend</text>`,
    `<rect x="${legX}" y="${legY}" width="12" height="10" rx="2" fill="#059669"/>`,
    `<text x="${legX + 18}" y="${legY + 9}" font-size="9.5" fill="#334155">已检出 (${report.detectedCount})</text>`,
    `<rect x="${legX}" y="${legY + 22}" width="12" height="10" rx="2" fill="#2563eb"/>`,
    `<text x="${legX + 18}" y="${legY + 31}" font-size="9.5" fill="#334155">预检拦截 (${report.blockedPreflightCount})</text>`,
    `<rect x="${legX}" y="${legY + 44}" width="12" height="10" rx="2" fill="#dc2626"/>`,
    `<text x="${legX + 18}" y="${legY + 53}" font-size="9.5" font-weight="bold" fill="#dc2626">盲区逃逸 (${report.escapedCount})</text>`,
    `<rect x="${legX}" y="${legY + 66}" width="12" height="10" rx="2" fill="#d97706"/>`,
    `<text x="${legX + 18}" y="${legY + 75}" font-size="9.5" fill="#334155">求解异常 (${report.solverErrorCount})</text>`
  );

  parts.push("</svg>");
  return parts.join("");
}

function formatMetricDeltasCell(deltas: readonly FaultMetricDelta[]): string {
  if (deltas.length === 0) return '<span class="sg-note">—</span>';
  const prioritized = [
    ...deltas.filter((d) => d.triggered),
    ...deltas.filter((d) => !d.triggered),
  ].slice(0, 3);
  const lines = prioritized.map((d) => {
    const unitSuffix = d.unit ? ` ${d.unit}` : "";
    const baseStr = d.baselineValue !== undefined ? fmtNum(d.baselineValue, 3) : "n/a";
    const faultStr = d.faultValue !== undefined ? fmtNum(d.faultValue, 3) : d.faultStatus;
    const deltaStr = d.delta !== undefined ? ` (Δ${fmtSigned(d.delta, 3)})` : "";
    const mark = d.triggered ? " ✗" : "";
    const cls = d.triggered ? ' style="color:#dc2626;font-weight:700;"' : "";
    return `<div${cls}>${escapeHtml(d.limitId)}: ${escapeHtml(baseStr)} → ${escapeHtml(
      faultStr
    )}${escapeHtml(unitSuffix)}${escapeHtml(deltaStr)}${mark}</div>`;
  });
  if (deltas.length > prioritized.length) {
    lines.push(`<div class="sg-note">…另 ${deltas.length - prioritized.length} 项指标</div>`);
  }
  return lines.join("");
}

function renderFaultTableRow(c: FaultCaseResult): string {
  const isEscaped = c.outcome === "escaped";
  const rowStyle = isEscaped
    ? ' style="background:#fef2f2;box-shadow:inset 4px 0 0 #dc2626;"'
    : c.outcome === "solver-error"
      ? ' style="background:#fffbeb;"'
      : "";
  const triggeredHtml =
    c.triggeredLimitIds.length > 0
      ? c.triggeredLimitIds
          .map((id) => `<span class="sg-badge sg-badge-fail">${escapeHtml(id)}</span>`)
          .join(" ")
      : c.outcome === "blocked-preflight" && c.diagnostics && c.diagnostics.length > 0
        ? c.diagnostics
            .slice(0, 3)
            .map((d) => `<span class="sg-badge sg-badge-info">${escapeHtml(d.code)}</span>`)
            .join(" ")
        : '<span class="sg-note">无触发</span>';
  const recStyle = isEscaped ? ' style="color:#991b1b;font-weight:600;"' : "";

  return `<tr data-fault-outcome="${escapeHtml(c.outcome)}"${rowStyle}>
    <td class="sg-mono"><strong>${escapeHtml(c.faultId)}</strong></td>
    <td><span class="sg-badge sg-badge-neutral">${escapeHtml(categoryLabel(c.category))}</span></td>
    <td class="sg-mono"><strong>${escapeHtml(c.targetRef)}</strong></td>
    <td><span class="sg-badge ${severityBadgeClass(c.severity)}">${escapeHtml(
    c.severity.toUpperCase()
  )}</span></td>
    <td>${escapeHtml(c.description)}</td>
    <td><span class="sg-badge ${outcomeBadgeClass(c.outcome)}">${escapeHtml(
    outcomeLabel(c.outcome)
  )}</span></td>
    <td class="sg-mono">${triggeredHtml}</td>
    <td class="sg-mono">${formatMetricDeltasCell(c.metricDeltas)}</td>
    <td${recStyle}>${escapeHtml(c.recommendation)}</td>
  </tr>`;
}

/**
 * Renders the reusable `#fmea` section card (embeddable in combined reports or standalone HTML).
 */
export function renderFaultHtmlSection(
  report: FaultInjectionReport,
  sectionNumber?: number
): string {
  const headingPrefix = sectionNumber !== undefined ? `${sectionNumber}. ` : "";
  const rateCls =
    report.escapedCount > 0
      ? "sg-kpi-fail"
      : report.detectedCount > 0 || report.blockedPreflightCount > 0
        ? "sg-kpi-pass"
        : "sg-kpi-info";
  const escapedCls = report.escapedCount > 0 ? "sg-kpi-fail" : "sg-kpi-pass";
  const preflightCls = report.solverErrorCount > 0 ? "sg-kpi-warn" : "sg-kpi-info";
  const simDenom = report.detectedCount + report.escapedCount;

  const kpiHtml = `<div class="sg-kpi-grid">
    <div class="sg-kpi sg-kpi-info">
      <div class="sg-kpi-label">总故障注入用例 (Total Faults)</div>
      <div class="sg-kpi-value">${report.totalFaults} 项</div>
      <div class="sg-kpi-sub">${report.autoGenerated ? "自动拓扑生成 (Auto FMEA)" : "显式故障清单"} · 只读保护: ${
    report.readOnlyGuaranteed ? "已启用" : "未启用"
  }</div>
    </div>
    <div class="sg-kpi ${rateCls}">
      <div class="sg-kpi-label">故障检出率 (Detection Rate)</div>
      <div class="sg-kpi-value">${escapeHtml(fmtPct(report.detectionRate))}</div>
      <div class="sg-kpi-sub">已检出 ${report.detectedCount} / 可判定仿真故障 ${simDenom}</div>
    </div>
    <div class="sg-kpi ${escapedCls}">
      <div class="sg-kpi-label">规格盲区逃逸 (ESCAPED)</div>
      <div class="sg-kpi-value" style="${
        report.escapedCount > 0 ? "color:#dc2626;" : "color:#059669;"
      }">${report.escapedCount} 项</div>
      <div class="sg-kpi-sub">${
        report.escapedCount > 0
          ? "存在未拦截的功能盲区，须补充验收探针"
          : "零逃逸 · 全部关键仿真故障均被验收规格拦截"
      }</div>
    </div>
    <div class="sg-kpi ${preflightCls}">
      <div class="sg-kpi-label">预检拦截 &amp; 求解开销</div>
      <div class="sg-kpi-value">${report.blockedPreflightCount} 项预检 / ${report.solverCalls} 次求解</div>
      <div class="sg-kpi-sub">预检门禁 0 求解器调用 · 求解异常 ${report.solverErrorCount} 项</div>
    </div>
  </div>`;

  const blindspotBannerHtml =
    report.escapedCount > 0
      ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-left:5px solid #dc2626;border-radius:8px;padding:14px 16px;margin-bottom:14px;">
          <div style="font-size:14px;font-weight:700;color:#991b1b;margin-bottom:8px;">
            ⚠ 检测到 ${report.escapedCount} 项规格盲区逃逸故障 (ESCAPED Specification Blindspots)
          </div>
          <ul style="margin:0;padding-left:20px;color:#7f1d1d;font-size:12.5px;">
            ${report.blindspotWarnings
              .map((w) => `<li style="margin-bottom:4px;">${escapeHtml(w)}</li>`)
              .join("")}
          </ul>
        </div>`
      : report.status === "pass"
        ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;border-left:5px solid #059669;border-radius:8px;padding:12px 16px;margin-bottom:14px;color:#065f46;font-size:13px;">
            <strong>✓ 验收规格覆盖完备：</strong>全部 ${report.detectedCount} 项仿真故障均被当前 SimSpec 限值拦截，${report.blockedPreflightCount} 项结构故障由 Preflight 零求解器拦截，零盲区逃逸。
          </div>`
        : "";

  const diagHtml =
    report.diagnostics.length > 0
      ? `<h3 class="sg-subhead">诊断信息 (Diagnostics · ${report.diagnostics.length})</h3>
        <div class="sg-table-wrap"><table class="sg-table">
          <thead><tr><th>Code</th><th>Severity</th><th>Stage</th><th>Ref</th><th>Message</th></tr></thead>
          <tbody>${report.diagnostics
            .map(
              (d) => `<tr>
                <td class="sg-mono">${escapeHtml(d.code)}</td>
                <td><span class="sg-badge ${
                  d.severity === "error"
                    ? "sg-badge-fail"
                    : d.severity === "warning"
                      ? "sg-badge-warn"
                      : "sg-badge-info"
                }">${escapeHtml(d.severity.toUpperCase())}</span></td>
                <td class="sg-mono">${escapeHtml(d.stage)}</td>
                <td class="sg-mono">${escapeHtml(d.ref ?? "—")}</td>
                <td>${escapeHtml(d.message)}</td>
              </tr>`
            )
            .join("")}</tbody>
        </table></div>`
      : "";

  const tableRowsHtml =
    report.cases.length > 0
      ? report.cases.map((c) => renderFaultTableRow(c)).join("")
      : '<tr><td colspan="9" class="sg-empty">未执行任何故障注入用例。</td></tr>';

  const metaParts = [
    `状态: ${report.status.toUpperCase()}`,
    `检出率: ${fmtPct(report.detectionRate)}`,
    `逃逸: ${report.escapedCount}`,
    `求解调用: ${report.solverCalls}`,
  ];

  return `<section id="fmea" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">${escapeHtml(
        `${headingPrefix}自动故障注入与验收规格盲区检测 (FMEA)`
      )}</h2>
      <div class="sg-section-meta">${escapeHtml(metaParts.join(" · "))}</div>
    </div>
    ${kpiHtml}
    ${blindspotBannerHtml}
    <div class="sg-chart-wrap">${renderFaultSummarySvg(report)}</div>
    <h3 class="sg-subhead">完整 FMEA 故障注入明细表 (${report.cases.length} 项)</h3>
    <div class="sg-table-wrap"><table class="sg-table">
      <thead>
        <tr>
          <th>Fault ID</th>
          <th>故障分类</th>
          <th>目标器件/轨</th>
          <th>严重度</th>
          <th>故障描述</th>
          <th>拦截结果</th>
          <th>触发限值 / 诊断码</th>
          <th>关键指标偏移 (基线 → 故障)</th>
          <th>工程建议 (Recommendation)</th>
        </tr>
      </thead>
      <tbody>${tableRowsHtml}</tbody>
    </table></div>
    ${diagHtml}
  </section>`;
}

/**
 * Renders a 100% self-contained single-file offline HTML5 FMEA report using `assembleSingleFileHtml`.
 */
export function renderFaultStandaloneHtml(
  report: FaultInjectionReport,
  options: RenderFaultStandaloneHtmlOptions = {}
): string {
  const projectTitle = resolveProjectTitle(report);
  const title = options.title?.trim() || `SpiceGuard FMEA Report — ${projectTitle}`;
  const generatedAt = new Date().toISOString();

  const headerHtml = `<header class="sg-header">
    <div class="sg-header-top">
      <div>
        <div class="sg-brand">SpiceGuard · Automated Fault Injection &amp; Specification Blindspot FMEA</div>
        <h1 class="sg-title">${escapeHtml(projectTitle)}</h1>
        <p class="sg-subtitle">${escapeHtml(report.projectPath)}${
    report.specPath ? ` · Spec: ${escapeHtml(report.specPath)}` : ""
  }</p>
        <p class="sg-subtitle">Detection Rate: ${escapeHtml(
          fmtPct(report.detectionRate)
        )} · Detected: ${report.detectedCount} · Escaped: ${report.escapedCount} · Preflight Blocked: ${
    report.blockedPreflightCount
  } · Solver Calls: ${report.solverCalls} · Read-Only Guaranteed</p>
      </div>
      <div class="sg-header-badges">
        <span class="sg-status-pill ${reportStatusPillClass(report.status)}">${escapeHtml(
    reportStatusLabel(report.status)
  )}</span>
      </div>
    </div>
  </header>`;

  const bodyHtml = `<main class="sg-page">
    ${headerHtml}
    ${renderFaultHtmlSection(report, 1)}
    <footer class="sg-footer">Generated offline by SpiceGuard FMEA (${escapeHtml(
      generatedAt
    )}) · Zero external network dependencies · Project files untouched</footer>
  </main>`;

  return assembleSingleFileHtml({
    title,
    bodyHtml,
    payload: report,
    inlineJs: "/* SpiceGuard Offline FMEA Report (Zero External Dependencies) */",
  });
}
