import type {
  CaseStatus,
  ConditionalBoundaryResult,
  ConditionalBoundarySlice,
  JointAnalysisResult,
  JointAxisMetadata,
  JointAxisSensitivity,
  JointHeatmapCell,
  JointHeatmapResult,
  JointSafetyRadiusResult,
  JointWorstCaseSearchResult,
} from "../core/index.js";
import { escapeHtml } from "./bundle.js";

export type JointHeatmapColorMode = "margin" | "status";

/**
 * Returns true when `joint` carries at least one populated joint analysis artifact
 * (worst-case search, 2D heatmap, or conditional boundary curve).
 */
export function hasJointAnalysisContent(
  joint?: JointAnalysisResult
): joint is JointAnalysisResult {
  if (!joint) return false;
  return (
    joint.worstCaseSearch !== undefined ||
    (joint.heatmaps !== undefined && joint.heatmaps.length > 0) ||
    (joint.conditionalBoundaries !== undefined && joint.conditionalBoundaries.length > 0)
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

function fmtInt(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  if (Math.abs(v) >= 1e12) return v.toExponential(2);
  return Math.round(v)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fmtPct(ratio: number | undefined, digits = 1): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return "n/a";
  return `${(ratio * 100).toFixed(digits)}%`;
}

function fmtSignedPct(ratio: number | undefined, digits = 1): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return "n/a";
  const pct = ratio * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(digits)}%`;
}

function fmtSpeedup(ratio: number | undefined): string {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) return "n/a";
  if (ratio >= 1000) return `${fmtInt(ratio)}×`;
  if (ratio >= 10) return `${ratio.toFixed(1)}×`;
  return `${ratio.toFixed(2)}×`;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function caseBadgeClass(status: CaseStatus | string): string {
  if (status === "pass") return "sg-badge-pass";
  if (status === "fail") return "sg-badge-fail";
  return "sg-badge-warn";
}

function computeNiceTicks(minVal: number, maxVal: number, count = 5): number[] {
  let lo = minVal;
  let hi = maxVal;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  if (lo === hi) {
    const pad = Math.abs(lo) * 0.1 || 1;
    lo -= pad;
    hi += pad;
  }
  const span = hi - lo;
  const rough = span / Math.max(2, count);
  const pow10 = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / pow10;
  const step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * pow10;
  const start = Math.ceil(lo / step) * step;
  const ticks: number[] = [];
  for (let x = start; x <= hi + step * 1e-6; x += step) {
    ticks.push(Math.abs(x) < step * 1e-9 ? 0 : x);
    if (ticks.length > 16) break;
  }
  return ticks.length >= 2 ? ticks : [lo, hi];
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const n = Number.parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function lerpHex(hexA: string, hexB: string, t: number): string {
  const f = clamp01(t);
  const [r0, g0, b0] = hexToRgb(hexA);
  const [r1, g1, b1] = hexToRgb(hexB);
  const r = Math.round(r0 + (r1 - r0) * f);
  const g = Math.round(g0 + (g1 - g0) * f);
  const b = Math.round(b0 + (b1 - b0) * f);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function contrastTextColor(hex: string): string {
  const [r, g, b] = hexToRgb(hex);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return lum < 145 ? "#ffffff" : "#0f172a";
}

function resolveMarginCellColor(
  status: CaseStatus,
  margin: number | undefined,
  negMax: number,
  posMax: number,
  mode: JointHeatmapColorMode
): { fill: string; ink: string } {
  if (mode === "status") {
    if (status === "pass") return { fill: "#10b981", ink: "#ffffff" };
    if (status === "fail") return { fill: "#dc2626", ink: "#ffffff" };
    return { fill: "#cbd5e1", ink: "#334155" };
  }

  if (status === "unknown" || margin === undefined || !Number.isFinite(margin)) {
    return { fill: "#cbd5e1", ink: "#334155" };
  }

  if (margin < 0) {
    const t = clamp01(Math.abs(margin) / (negMax > 0 ? negMax : 1));
    const fill =
      t <= 0.12
        ? lerpHex("#fde047", "#fca5a5", t / 0.12)
        : lerpHex("#fca5a5", "#b91c1c", (t - 0.12) / 0.88);
    return { fill, ink: contrastTextColor(fill) };
  }

  if (margin === 0) {
    const fill = status === "fail" ? "#fca5a5" : "#fef08a";
    return { fill, ink: contrastTextColor(fill) };
  }

  const t = clamp01(margin / (posMax > 0 ? posMax : 1));
  const fill =
    t <= 0.12
      ? lerpHex("#fef08a", "#bbf7d0", t / 0.12)
      : lerpHex("#bbf7d0", "#047857", (t - 0.12) / 0.88);
  return { fill, ink: contrastTextColor(fill) };
}

function renderSafetyRadiusCard(
  sr: JointSafetyRadiusResult,
  axes: readonly JointAxisMetadata[]
): string {
  const axisById = new Map<string, JointAxisMetadata>(axes.map((a) => [a.id, a]));

  let statusBadgeCls = "sg-badge-warn";
  let statusText: string = sr.status;
  let fillClass = "sg-radius-fill-muted";
  let fillPct = 0;

  if (sr.status === "safe-in-box") {
    statusBadgeCls = "sg-badge-pass";
    statusText = "SAFE IN BOX (100%)";
    fillClass = "sg-radius-fill-safe";
    fillPct = 100;
  } else if (sr.status === "found") {
    const alpha = clamp01(sr.alpha ?? 0);
    statusBadgeCls = alpha >= 0.5 ? "sg-badge-warn" : "sg-badge-fail";
    statusText = `FOUND α*=${fmtPct(alpha)}`;
    fillClass = "sg-radius-fill-found";
    fillPct = alpha * 100;
  } else if (sr.status === "nominal-failed") {
    statusBadgeCls = "sg-badge-fail";
    statusText = "NOMINAL FAILED (0%)";
    fillClass = "sg-radius-fill-failed";
    fillPct = 0;
  } else {
    statusBadgeCls = sr.status === "solver-failed" ? "sg-badge-fail" : "sg-badge-neutral";
    statusText = sr.status.toUpperCase();
    fillPct = sr.alpha !== undefined ? clamp01(sr.alpha) * 100 : 0;
  }

  let bandHtml = "";
  if (
    sr.status === "found" &&
    sr.alphaLower !== undefined &&
    sr.alphaUpper !== undefined &&
    Number.isFinite(sr.alphaLower) &&
    Number.isFinite(sr.alphaUpper)
  ) {
    const lo = clamp01(Math.min(sr.alphaLower, sr.alphaUpper)) * 100;
    const hi = clamp01(Math.max(sr.alphaLower, sr.alphaUpper)) * 100;
    const w = Math.max(0.8, hi - lo);
    bandHtml = `<div class="sg-radius-band" style="left:${lo.toFixed(2)}%;width:${w.toFixed(2)}%;" title="${escapeHtml(
      `Precision band [${fmtPct(sr.alphaLower, 2)}, ${fmtPct(sr.alphaUpper, 2)}]`
    )}"></div>`;
  }

  const markerPct =
    sr.status === "safe-in-box"
      ? 100
      : sr.status === "nominal-failed"
        ? 0
        : sr.alpha !== undefined
          ? clamp01(sr.alpha) * 100
          : undefined;
  const markerAlignCls =
    markerPct !== undefined
      ? markerPct < 12
        ? " sg-radius-marker-left"
        : markerPct > 88
          ? " sg-radius-marker-right"
          : ""
      : "";
  const markerHtml =
    markerPct !== undefined
      ? `<div class="sg-radius-marker${markerAlignCls}" style="left:${markerPct.toFixed(2)}%;"><span class="sg-radius-pin">α* ${fmtPct(
          markerPct / 100
        )}</span></div>`
      : "";

  const precisionMeta =
    sr.alphaLower !== undefined && sr.alphaUpper !== undefined
      ? `<span class="sg-badge sg-badge-info">精度区间 [${fmtPct(sr.alphaLower, 2)}, ${fmtPct(
          sr.alphaUpper,
          2
        )}] · Δ=${fmtPct(sr.intervalWidth, 2)}</span>`
      : "";

  let nearestHtml = "";
  const nf = sr.nearestFailure;
  if (nf) {
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const ax of axes) {
      if (ax.id in nf.axisValues || ax.id in nf.normalizedOffsets) {
        orderedIds.push(ax.id);
        seen.add(ax.id);
      }
    }
    for (const k of Object.keys(nf.axisValues)) {
      if (!seen.has(k)) {
        orderedIds.push(k);
        seen.add(k);
      }
    }

    const chips = orderedIds
      .map((id) => {
        const meta = axisById.get(id);
        const label = meta?.label ?? id;
        const unit = meta?.unit ? ` ${meta.unit}` : "";
        const val = nf.axisValues[id];
        const off = nf.normalizedOffsets[id];
        const hot = off !== undefined && Math.abs(off) >= 0.35;
        return `<span class="sg-param-chip${hot ? " sg-param-chip-hot" : ""}"><strong>${escapeHtml(
          label
        )}</strong> = ${escapeHtml(fmtNum(val, 4))}${escapeHtml(unit)}${
          off !== undefined ? ` <span class="sg-chip-off">(${escapeHtml(fmtSignedPct(off))})</span>` : ""
        }</span>`;
      })
      .join("");

    nearestHtml = `<div class="sg-radius-nearest">
      <div class="sg-radius-nearest-head">
        <span>最近失效点坐标 (${escapeHtml(nf.caseId)})</span>
        <span class="sg-badge ${caseBadgeClass(nf.status)}">${escapeHtml(nf.status.toUpperCase())}</span>
        ${
          nf.worstMargin !== undefined
            ? `<span class="sg-badge sg-badge-fail">裕度 ${escapeHtml(fmtSigned(nf.worstMargin, 4))}${
                nf.unit ? ` ${escapeHtml(nf.unit)}` : ""
              }</span>`
            : ""
        }
        ${
          nf.worstLimitId
            ? `<span class="sg-badge sg-badge-neutral">限制: ${escapeHtml(nf.worstLimitId)}</span>`
            : ""
        }
      </div>
      <div class="sg-chip-list">${chips}</div>
    </div>`;
  } else if (sr.reason) {
    nearestHtml = `<div class="sg-note">${escapeHtml(sr.reason)}</div>`;
  }

  return `<div class="sg-radius-card">
    <div class="sg-radius-head">
      <div class="sg-radius-title">最近失效安全半径 (Nearest-Failure Safety Radius α*)</div>
      <div class="sg-joint-meta-badges">
        <span class="sg-badge ${statusBadgeCls}">${escapeHtml(statusText)}</span>
        <span class="sg-badge ${caseBadgeClass(sr.nominalStatus)}">Nominal: ${escapeHtml(
          sr.nominalStatus.toUpperCase()
        )}</span>
        ${precisionMeta}
        <span class="sg-badge sg-badge-neutral">${sr.converged ? "已收敛" : "未收敛"} · ${sr.evaluationsUsed} 评估</span>
      </div>
    </div>
    <div class="sg-radius-track" role="img" aria-label="${escapeHtml(
      `Safety radius track ${statusText}`
    )}">
      <div class="sg-radius-fill ${fillClass}" style="width:${fillPct.toFixed(2)}%;"></div>
      ${bandHtml}
      ${markerHtml}
    </div>
    <div class="sg-radius-scale">
      <span>0% (Nominal)</span>
      <span>25%</span>
      <span>50%</span>
      <span>75%</span>
      <span>100% (Full Box)</span>
    </div>
    ${nearestHtml}
  </div>`;
}

/**
 * Renders the Joint Worst-Case Search overview card: KPI strip (combinatorial space vs actual
 * evaluations + speedup badge, worst margin, convergence, safety radius), stage breakdown bar,
 * safety radius visual progress track, and dangerous joint operating point table.
 */
export function renderJointWorstCaseBlock(search: JointWorstCaseSearchResult): string {
  const wc = search.worstCase;
  const sr = search.safetyRadius;
  const sb = search.stageBreakdown;

  const wcKpiCls =
    wc.status === "pass" ? "sg-kpi-pass" : wc.status === "fail" ? "sg-kpi-fail" : "sg-kpi-warn";
  const convKpiCls =
    search.converged && search.status === "converged"
      ? "sg-kpi-pass"
      : search.status === "solver-failed"
        ? "sg-kpi-fail"
        : "sg-kpi-warn";

  let srKpiCls = "sg-kpi-info";
  let srKpiValue = sr.status.toUpperCase();
  if (sr.status === "safe-in-box") {
    srKpiCls = "sg-kpi-pass";
    srKpiValue = "100.0% (Safe)";
  } else if (sr.status === "found") {
    srKpiCls = (sr.alpha ?? 0) >= 0.5 ? "sg-kpi-warn" : "sg-kpi-fail";
    srKpiValue = `${fmtPct(sr.alpha)} (α*=${fmtNum(sr.alpha, 3)})`;
  } else if (sr.status === "nominal-failed") {
    srKpiCls = "sg-kpi-fail";
    srKpiValue = "0.0% (Nominal Fail)";
  } else if (sr.alpha !== undefined) {
    srKpiCls = "sg-kpi-warn";
    srKpiValue = fmtPct(sr.alpha);
  }

  const kpiHtml = `<div class="sg-kpi-grid">
    <div class="sg-kpi sg-kpi-info">
      <div class="sg-kpi-label">组合空间 vs 实际评估</div>
      <div class="sg-kpi-value">${escapeHtml(fmtInt(search.fullCombinatorialSpace))} → ${escapeHtml(
        fmtInt(search.evaluationsUsed)
      )} <span class="sg-badge sg-badge-speedup">${escapeHtml(fmtSpeedup(search.speedupRatio))}</span></div>
      <div class="sg-kpi-sub">预算 ${search.evaluationsUsed}/${search.budget} · 缓存命中 ${search.cacheHits} · Top-K=${search.topK}/${search.axes.length} 轴</div>
    </div>
    <div class="sg-kpi ${wcKpiCls}">
      <div class="sg-kpi-label">联合最坏点裕度</div>
      <div class="sg-kpi-value">${escapeHtml(fmtSigned(wc.worstMargin, 4))}${
        wc.unit ? ` ${escapeHtml(wc.unit)}` : ""
      } <span class="sg-badge ${caseBadgeClass(wc.status)}">${escapeHtml(wc.status.toUpperCase())}</span></div>
      <div class="sg-kpi-sub">限制指标: ${escapeHtml(wc.worstLimitId ?? search.limitId ?? "n/a")}${
        wc.measuredValue !== undefined
          ? ` · 实测 ${escapeHtml(fmtNum(wc.measuredValue, 4))}${wc.unit ? ` ${escapeHtml(wc.unit)}` : ""}`
          : ""
      } · ${escapeHtml(wc.caseId)}</div>
    </div>
    <div class="sg-kpi ${convKpiCls}">
      <div class="sg-kpi-label">搜索状态 &amp; 收敛性</div>
      <div class="sg-kpi-value">${escapeHtml(search.status.toUpperCase())} <span class="sg-badge ${
        search.converged ? "sg-badge-pass" : "sg-badge-warn"
      }">${search.converged ? "CONVERGED" : "INCOMPLETE"}</span></div>
      <div class="sg-kpi-sub">算法: ${escapeHtml(search.algorithm)}${
        search.message ? ` · ${escapeHtml(search.message)}` : ""
      }</div>
    </div>
    <div class="sg-kpi ${srKpiCls}">
      <div class="sg-kpi-label">最近失效安全半径 (<span style="text-transform:none">α*</span>)</div>
      <div class="sg-kpi-value">${escapeHtml(srKpiValue)}</div>
      <div class="sg-kpi-sub">${
        sr.alphaLower !== undefined && sr.alphaUpper !== undefined
          ? `区间 [${escapeHtml(fmtPct(sr.alphaLower, 2))}, ${escapeHtml(fmtPct(sr.alphaUpper, 2))}] · ${sr.evaluationsUsed} 次评估`
          : `状态: ${escapeHtml(sr.status)} · ${sr.evaluationsUsed} 次评估`
      }</div>
    </div>
  </div>`;

  const stages = [
    { key: "Screening", val: sb.screening, color: "#0284c7" },
    { key: "Predicted", val: sb.predictedCorner, color: "#7c3aed" },
    { key: "Interaction", val: sb.interactionRefinement, color: "#d97706" },
    { key: "Local", val: sb.localSearch, color: "#059669" },
    { key: "Radius", val: sb.safetyRadius, color: "#dc2626" },
  ];
  const stageTotal = Math.max(
    1,
    stages.reduce((acc, s) => acc + Math.max(0, s.val), 0)
  );
  const stageBarHtml = stages
    .filter((s) => s.val > 0)
    .map(
      (s) =>
        `<span class="sg-stage-seg" style="width:${((s.val / stageTotal) * 100).toFixed(
          2
        )}%;background:${s.color};" title="${escapeHtml(`${s.key}: ${s.val}`)}"></span>`
    )
    .join("");
  const stageChipsHtml = stages
    .map(
      (s) =>
        `<span class="sg-stage-chip"><span class="sg-swatch" style="background:${s.color};"></span>${escapeHtml(
          s.key
        )}: <strong>${s.val}</strong></span>`
    )
    .join("");

  const stageStripHtml = `<div class="sg-stage-strip">
    <div class="sg-stage-label">阶段评估分布 (Stage Breakdown)</div>
    <div class="sg-stage-bar">${stageBarHtml}</div>
    <div class="sg-stage-chips">${stageChipsHtml}</div>
  </div>`;

  const sensByAxis = new Map<string, JointAxisSensitivity>(
    search.axisSensitivities.map((s) => [s.axisId, s])
  );
  const topKSet = new Set<string>(search.topKAxisIds);

  const axisRows = search.axes
    .map((ax) => {
      const sens = sensByAxis.get(ax.id);
      const isTopK = topKSet.has(ax.id) || sens?.selectedInTopK === true;
      const wcVal = wc.axisValues[ax.id];
      const normOff = wc.normalizedOffsets[ax.id];
      const absOff = normOff !== undefined && Number.isFinite(normOff) ? Math.abs(normOff) : 0;
      const highlight = isTopK || absOff >= 0.5;
      const offCls = absOff >= 0.75 ? "sg-offset-high" : absOff >= 0.25 ? "sg-offset-mid" : "";
      const unitSuffix = ax.unit ? ` ${escapeHtml(ax.unit)}` : "";

      return `<tr class="${highlight ? "sg-row-highlight" : ""}">
        <td class="sg-mono"><strong>${escapeHtml(ax.label)}</strong>${
          ax.ref && ax.ref !== ax.label ? ` <span class="sg-note">(${escapeHtml(ax.ref)})</span>` : ""
        }</td>
        <td><span class="sg-badge sg-badge-neutral">${escapeHtml(ax.source)}</span></td>
        <td class="sg-num">${escapeHtml(fmtNum(ax.nominal, 4))}${unitSuffix}</td>
        <td class="sg-num">[${escapeHtml(fmtNum(ax.min, 4))}, ${escapeHtml(fmtNum(ax.max, 4))}]${unitSuffix}</td>
        <td class="sg-num"><strong>${escapeHtml(fmtNum(wcVal, 4))}</strong>${unitSuffix}</td>
        <td class="sg-num ${offCls}">${escapeHtml(fmtSignedPct(normOff))}</td>
        <td class="sg-num">${
          sens ? `${escapeHtml(fmtNum(sens.sensitivityScore, 4))} (${escapeHtml(sens.worstDirection)})` : "—"
        }</td>
        <td>${isTopK ? '<span class="sg-badge sg-badge-info">Top-K</span>' : "—"}</td>
      </tr>`;
    })
    .join("");

  const tableHtml =
    search.axes.length > 0
      ? `<h3 class="sg-subhead">危险联合工作点参数表 (Dangerous Joint Operating Point)</h3>
        <div class="sg-table-wrap"><table class="sg-table">
          <thead><tr><th>参数轴</th><th>来源</th><th class="sg-num">标称值</th><th class="sg-num">搜索范围</th><th class="sg-num">最坏点取值</th><th class="sg-num">归一化偏移</th><th class="sg-num">敏感度评分</th><th>Top-K</th></tr></thead>
          <tbody>${axisRows}</tbody>
        </table></div>`
      : "";

  return `<div class="sg-joint-block">
    ${kpiHtml}
    ${stageStripHtml}
    ${renderSafetyRadiusCard(sr, search.axes)}
    ${tableHtml}
  </div>`;
}

function mapContinuousToAxisPos(
  values: readonly number[],
  target: number,
  origin: number,
  span: number,
  reverse: boolean
): number | undefined {
  const n = values.length;
  if (n === 0 || !Number.isFinite(target)) return undefined;
  const cellSize = span / n;
  const centerAt = (idx: number): number =>
    reverse ? origin + (n - 1 - idx + 0.5) * cellSize : origin + (idx + 0.5) * cellSize;

  if (n === 1) {
    const v0 = values[0]!;
    const tol = Math.max(1e-9, Math.abs(v0) * 1e-6);
    return Math.abs(target - v0) <= tol ? centerAt(0) : undefined;
  }

  for (let i = 0; i < n - 1; i++) {
    const a = values[i]!;
    const b = values[i + 1]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const eps = Math.max(1e-12, (hi - lo) * 1e-6);
    if (target >= lo - eps && target <= hi + eps) {
      const frac = b === a ? 0 : clamp01((target - a) / (b - a));
      const c0 = centerAt(i);
      const c1 = centerAt(i + 1);
      return c0 + frac * (c1 - c0);
    }
  }
  return undefined;
}

/**
 * Renders an offline HTML5 inline `<svg>` 2D Margin & Failure Region Heatmap (no `xmlns`).
 */
export function renderJointHeatmapSvg(
  heatmap: JointHeatmapResult,
  mode: JointHeatmapColorMode = "margin"
): string {
  const xVals = heatmap.xAxis.values;
  const yVals = heatmap.yAxis.values;
  const cols = xVals.length;
  const rows = yVals.length;
  if (cols === 0 || rows === 0 || heatmap.cells.length === 0) {
    return '<div class="sg-empty">暂无二维热力图评估格点。</div>';
  }

  let negMax = heatmap.minMargin !== undefined && heatmap.minMargin < 0 ? Math.abs(heatmap.minMargin) : 0;
  let posMax = heatmap.maxMargin !== undefined && heatmap.maxMargin > 0 ? heatmap.maxMargin : 0;
  for (const c of heatmap.cells) {
    if (c.worstMargin !== undefined && Number.isFinite(c.worstMargin)) {
      if (c.worstMargin < 0 && Math.abs(c.worstMargin) > negMax) negMax = Math.abs(c.worstMargin);
      if (c.worstMargin > 0 && c.worstMargin > posMax) posMax = c.worstMargin;
    }
  }

  const W = 880;
  const padL = 96;
  const padR = 128;
  const padT = 38;
  const padB = 62;
  const plotW = W - padL - padR;
  const plotH = Math.max(240, Math.min(420, rows * 44));
  const H = padT + plotH + padB;
  const cellW = plotW / cols;
  const cellH = plotH / rows;

  const titleText = `${heatmap.title ?? heatmap.id}${heatmap.limitId ? ` · ${heatmap.limitId}` : ""}`;
  const parts: string[] = [
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(titleText)} 2D heatmap">`,
    `<text x="${padL}" y="22" font-size="12" font-weight="bold" fill="#0f172a">${escapeHtml(titleText)}</text>`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`,
  ];

  const showCellText = cols <= 10 && rows <= 10;
  const cellFontSize = cols > 7 || rows > 8 ? 9 : 10.5;
  const strokeW = cols > 12 || rows > 12 ? 0.5 : 1;

  let worstCell: JointHeatmapCell | undefined = heatmap.worstCell;
  if (!worstCell) {
    for (const c of heatmap.cells) {
      if (c.worstMargin !== undefined && Number.isFinite(c.worstMargin)) {
        if (!worstCell || (worstCell.worstMargin ?? Infinity) > c.worstMargin) {
          worstCell = c;
        }
      }
    }
  }

  let nomPosX: number | undefined;
  let nomPosY: number | undefined;
  if (heatmap.nominalMarker) {
    nomPosX = mapContinuousToAxisPos(xVals, heatmap.nominalMarker.x, padL, plotW, false);
    nomPosY = mapContinuousToAxisPos(yVals, heatmap.nominalMarker.y, padT, plotH, true);
  }

  for (const cell of heatmap.cells) {
    if (cell.xi < 0 || cell.xi >= cols || cell.yi < 0 || cell.yi >= rows) continue;
    const rx = padL + cell.xi * cellW;
    const ry = padT + (rows - 1 - cell.yi) * cellH;
    const { fill, ink } = resolveMarginCellColor(cell.status, cell.worstMargin, negMax, posMax, mode);

    parts.push(
      `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" fill="${fill}" stroke="#ffffff" stroke-width="${strokeW}"/>`
    );

    if (showCellText) {
      let label: string;
      if (mode === "status") {
        label = cell.status === "pass" ? "PASS" : cell.status === "fail" ? "FAIL" : "?";
      } else if (cell.status === "unknown" || cell.worstMargin === undefined || !Number.isFinite(cell.worstMargin)) {
        label = "?";
      } else {
        label = fmtSigned(cell.worstMargin, 3);
      }
      const cx = rx + cellW / 2;
      let textY = ry + cellH / 2 + 3.5;
      if (
        nomPosX !== undefined &&
        nomPosY !== undefined &&
        Math.abs(nomPosX - cx) < 26 &&
        Math.abs(nomPosY - (ry + cellH / 2)) < 11
      ) {
        textY = cellH >= 36 ? ry + cellH - 6 : ry + cellH / 2 + 12;
      }
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${textY.toFixed(1)}" text-anchor="middle" font-size="${cellFontSize}" font-weight="600" fill="${ink}">${escapeHtml(label)}</text>`
      );
    }
  }

  // Highlight global worst cell
  if (worstCell && worstCell.xi >= 0 && worstCell.xi < cols && worstCell.yi >= 0 && worstCell.yi < rows) {
    const wx = padL + worstCell.xi * cellW;
    const wy = padT + (rows - 1 - worstCell.yi) * cellH;
    parts.push(
      `<rect x="${(wx + 1.2).toFixed(1)}" y="${(wy + 1.2).toFixed(1)}" width="${Math.max(1, cellW - 2.4).toFixed(1)}" height="${Math.max(1, cellH - 2.4).toFixed(1)}" fill="none" stroke="#0f172a" stroke-width="2.4"/>`,
      `<rect x="${(wx + 3.2).toFixed(1)}" y="${(wy + 3.2).toFixed(1)}" width="${Math.max(1, cellW - 6.4).toFixed(1)}" height="${Math.max(1, cellH - 6.4).toFixed(1)}" fill="none" stroke="#ffffff" stroke-width="1" stroke-dasharray="3,2"/>`
    );
  }

  // Nominal point diamond marker when inside axis range
  if (nomPosX !== undefined && nomPosY !== undefined) {
    const r = 6.5;
    const pts = `${nomPosX.toFixed(1)},${(nomPosY - r).toFixed(1)} ${(nomPosX + r).toFixed(1)},${nomPosY.toFixed(1)} ${nomPosX.toFixed(1)},${(nomPosY + r).toFixed(1)} ${(nomPosX - r).toFixed(1)},${nomPosY.toFixed(1)}`;
    parts.push(
      `<polygon points="${pts}" fill="#0284c7" stroke="#ffffff" stroke-width="1.8"/>`,
      `<circle cx="${nomPosX.toFixed(1)}" cy="${nomPosY.toFixed(1)}" r="1.8" fill="#ffffff"/>`
    );
  }

  // X-axis tick labels
  const xStep = cols > 12 ? Math.ceil(cols / 10) : 1;
  for (let i = 0; i < cols; i += xStep) {
    const cx = padL + (i + 0.5) * cellW;
    parts.push(
      `<line x1="${cx.toFixed(1)}" y1="${padT + plotH}" x2="${cx.toFixed(1)}" y2="${padT + plotH + 4}" stroke="#64748b" stroke-width="1"/>`,
      `<text x="${cx.toFixed(1)}" y="${padT + plotH + 18}" text-anchor="middle" font-size="10" fill="#475569">${escapeHtml(fmtNum(xVals[i], 4))}</text>`
    );
  }

  // Y-axis tick labels
  const yStep = rows > 12 ? Math.ceil(rows / 10) : 1;
  for (let j = 0; j < rows; j += yStep) {
    const cy = padT + (rows - 1 - j + 0.5) * cellH;
    parts.push(
      `<line x1="${padL - 4}" y1="${cy.toFixed(1)}" x2="${padL}" y2="${cy.toFixed(1)}" stroke="#64748b" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(cy + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#475569">${escapeHtml(fmtNum(yVals[j], 4))}</text>`
    );
  }

  const xAxisTitle = `${heatmap.xAxis.label}${heatmap.xAxis.unit ? ` (${heatmap.xAxis.unit})` : ""}`;
  const yAxisTitle = `${heatmap.yAxis.label}${heatmap.yAxis.unit ? ` (${heatmap.yAxis.unit})` : ""}`;
  parts.push(
    `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="11" font-weight="bold" fill="#334155">${escapeHtml(xAxisTitle)}</text>`,
    `<text x="18" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="bold" fill="#334155" transform="rotate(-90 18 ${(padT + plotH / 2).toFixed(1)})">${escapeHtml(yAxisTitle)}</text>`
  );

  // Right-side Color Scale Legend
  const legX = padL + plotW + 22;
  const legW = 16;
  const legBarH = Math.max(120, plotH - 58);
  const legTop = padT + 14;
  const unitSuffix = heatmap.unit ? ` ${heatmap.unit}` : "";

  if (mode === "margin") {
    parts.push(
      `<text x="${legX}" y="${padT + 4}" font-size="10" font-weight="bold" fill="#334155">裕度 Margin</text>`
    );
    const totalRange = (posMax > 0 ? posMax : 0) + (negMax > 0 ? negMax : 0);
    const effPos = totalRange > 0 ? posMax : 1;
    const effNeg = totalRange > 0 ? negMax : 1;
    const effSpan = effPos + effNeg;
    const bands = 24;
    const bandH = legBarH / bands;
    for (let bi = 0; bi < bands; bi++) {
      const fracMid = (bi + 0.5) / bands;
      const val = effPos - fracMid * effSpan;
      const st: CaseStatus = val >= 0 ? "pass" : "fail";
      const col = resolveMarginCellColor(st, val, effNeg, effPos, "margin").fill;
      parts.push(
        `<rect x="${legX}" y="${(legTop + bi * bandH).toFixed(1)}" width="${legW}" height="${(bandH + 0.4).toFixed(1)}" fill="${col}"/>`
      );
    }
    parts.push(
      `<rect x="${legX}" y="${legTop}" width="${legW}" height="${legBarH}" fill="none" stroke="#94a3b8" stroke-width="0.9"/>`
    );
    const topLabelY = legTop + 8;
    const botLabelY = legTop + legBarH;
    if (posMax > 0) {
      parts.push(
        `<text x="${legX + legW + 6}" y="${topLabelY}" font-size="9.5" fill="#047857" font-weight="600">${escapeHtml(
          `+${fmtNum(posMax, 3)}${unitSuffix}`
        )}</text>`
      );
    }
    if (negMax > 0) {
      parts.push(
        `<text x="${legX + legW + 6}" y="${botLabelY}" font-size="9.5" fill="#b91c1c" font-weight="600">${escapeHtml(
          `-${fmtNum(negMax, 3)}${unitSuffix}`
        )}</text>`
      );
    }

    // Explicit 0-margin threshold indicator with >= 14 px separation from top/bottom tick labels
    const zeroFrac = clamp01(effPos / effSpan);
    const zeroY = legTop + zeroFrac * legBarH;
    const naturalZeroLabelY = zeroY + 3.5;
    const minZeroLabelY = posMax > 0 ? topLabelY + 15 : topLabelY;
    const maxZeroLabelY = negMax > 0 ? botLabelY - 15 : botLabelY;
    const zeroLabelY =
      minZeroLabelY <= maxZeroLabelY
        ? Math.max(minZeroLabelY, Math.min(maxZeroLabelY, naturalZeroLabelY))
        : naturalZeroLabelY;
    const labelShifted = Math.abs(zeroLabelY - naturalZeroLabelY) > 1.5;

    parts.push(
      `<line x1="${legX - 4}" y1="${zeroY.toFixed(1)}" x2="${legX + legW + 4}" y2="${zeroY.toFixed(1)}" stroke="#0f172a" stroke-width="2"/>`
    );
    if (labelShifted) {
      parts.push(
        `<polyline points="${legX + legW + 4},${zeroY.toFixed(1)} ${legX + legW + 9},${zeroY.toFixed(1)} ${legX + legW + 13},${(zeroLabelY - 3).toFixed(1)}" fill="none" stroke="#0f172a" stroke-width="1.2"/>`,
        `<text x="${legX + legW + 15}" y="${zeroLabelY.toFixed(1)}" font-size="9.5" font-weight="bold" fill="#0f172a">0 界限</text>`
      );
    } else {
      parts.push(
        `<polygon points="${legX + legW + 4},${zeroY.toFixed(1)} ${legX + legW + 9},${(zeroY - 3.5).toFixed(1)} ${legX + legW + 9},${(zeroY + 3.5).toFixed(1)}" fill="#0f172a"/>`,
        `<text x="${legX + legW + 12}" y="${zeroLabelY.toFixed(1)}" font-size="9.5" font-weight="bold" fill="#0f172a">0 界限</text>`
      );
    }
  } else {
    parts.push(
      `<text x="${legX}" y="${padT + 4}" font-size="10" font-weight="bold" fill="#334155">状态 Status</text>`,
      `<rect x="${legX}" y="${legTop}" width="12" height="12" rx="2" fill="#10b981"/>`,
      `<text x="${legX + 18}" y="${legTop + 10}" font-size="10" fill="#334155">Pass (${heatmap.passCount})</text>`,
      `<rect x="${legX}" y="${legTop + 20}" width="12" height="12" rx="2" fill="#dc2626"/>`,
      `<text x="${legX + 18}" y="${legTop + 30}" font-size="10" fill="#334155">Fail (${heatmap.failCount})</text>`,
      `<rect x="${legX}" y="${legTop + 40}" width="12" height="12" rx="2" fill="#cbd5e1"/>`,
      `<text x="${legX + 18}" y="${legTop + 50}" font-size="10" fill="#334155">Unknown (${heatmap.unknownCount})</text>`
    );
  }

  // Marker legend footer (Nominal & Worst & Unknown)
  const markBaseY = legTop + legBarH + 16;
  parts.push(
    `<polygon points="${legX + 6},${markBaseY - 5} ${legX + 11},${markBaseY} ${legX + 6},${markBaseY + 5} ${legX + 1},${markBaseY}" fill="#0284c7" stroke="#ffffff" stroke-width="1"/>`,
    `<text x="${legX + 17}" y="${markBaseY + 3.5}" font-size="9.5" fill="#334155">Nominal</text>`,
    `<rect x="${legX + 1}" y="${markBaseY + 11}" width="10" height="10" fill="none" stroke="#0f172a" stroke-width="2"/>`,
    `<text x="${legX + 17}" y="${markBaseY + 20}" font-size="9.5" fill="#334155">Worst Cell</text>`
  );
  if (mode === "margin" && heatmap.unknownCount > 0) {
    parts.push(
      `<rect x="${legX + 1}" y="${markBaseY + 26}" width="10" height="10" fill="#cbd5e1" stroke="#94a3b8" stroke-width="0.7"/>`,
      `<text x="${legX + 17}" y="${markBaseY + 35}" font-size="9.5" fill="#334155">Unknown</text>`
    );
  }

  parts.push("</svg>");
  return parts.join("");
}

interface PlottedBoundarySlice {
  readonly arrayIdx: number;
  readonly slice: ConditionalBoundarySlice;
  readonly sx: number;
  readonly yBoundary?: number;
  readonly yCurve?: number;
  readonly direction: "pass-to-fail" | "fail-to-pass";
  readonly hasBounds: boolean;
}

/**
 * Renders an offline HTML5 inline `<svg viewBox="0 0 880 340">` Multi-Condition Critical
 * Boundary curve (no `xmlns`), with direction-aware Safe/Failure region shading, convergence
 * error band, error whiskers, converged/unconverged markers, and most-restrictive highlight.
 */
export function renderConditionalBoundarySvg(
  boundary: ConditionalBoundaryResult,
  showBands = true
): string {
  const slices = boundary.slices;
  if (slices.length === 0) {
    return '<div class="sg-empty">暂无多条件临界边界切片数据。</div>';
  }

  let dominantDir: "pass-to-fail" | "fail-to-pass" =
    boundary.safeEnvelope?.direction ?? "fail-to-pass";
  if (!boundary.safeEnvelope?.direction) {
    for (const s of slices) {
      if (s.direction === "pass-to-fail" || s.direction === "fail-to-pass") {
        dominantDir = s.direction;
        break;
      }
    }
  }

  let yMin = boundary.searchAxis.min;
  let yMax = boundary.searchAxis.max;
  for (const s of slices) {
    const vals = [s.lowerBound, s.upperBound, s.midpoint, s.lastPassValue, s.firstFailValue];
    for (const v of vals) {
      if (v !== undefined && Number.isFinite(v)) {
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
    }
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax) || yMin >= yMax) {
    const base = Number.isFinite(yMin) ? yMin : 0;
    yMin = base - 1;
    yMax = base + 1;
  }

  const W = 880;
  const H = 340;
  const padL = 78;
  const padR = 32;
  const padT = 46;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const padX = Math.min(48, plotW * 0.06);
  const innerW = Math.max(1, plotW - 2 * padX);

  // Determine numeric vs index X spacing
  let cMin = Number.POSITIVE_INFINITY;
  let cMax = Number.NEGATIVE_INFINITY;
  const distinctCond = new Set<number>();
  let allCondFinite = true;
  for (const s of slices) {
    if (!Number.isFinite(s.conditionValue)) {
      allCondFinite = false;
      break;
    }
    if (s.conditionValue < cMin) cMin = s.conditionValue;
    if (s.conditionValue > cMax) cMax = s.conditionValue;
    distinctCond.add(s.conditionValue);
  }
  const useNumericX = allCondFinite && slices.length >= 2 && cMax > cMin && distinctCond.size === slices.length;

  const mapX = (idx: number, val: number): number => {
    if (slices.length === 1) return padL + plotW / 2;
    if (useNumericX) {
      return padL + padX + ((val - cMin) / (cMax - cMin)) * innerW;
    }
    return padL + padX + (idx / (slices.length - 1)) * innerW;
  };
  const mapY = (y: number): number => padT + plotH - ((y - yMin) / (yMax - yMin)) * plotH;

  const plotted: PlottedBoundarySlice[] = slices.map((slice, idx) => {
    const dir = slice.direction ?? dominantDir;
    const sx = mapX(idx, slice.conditionValue);
    const hasBounds =
      slice.lowerBound !== undefined &&
      slice.upperBound !== undefined &&
      Number.isFinite(slice.lowerBound) &&
      Number.isFinite(slice.upperBound);
    let yCurve: number | undefined;
    if (slice.midpoint !== undefined && Number.isFinite(slice.midpoint)) {
      yCurve = slice.midpoint;
    } else if (hasBounds) {
      yCurve = 0.5 * (slice.lowerBound! + slice.upperBound!);
    }

    let yBoundary = yCurve;
    if (yBoundary === undefined) {
      if (slice.status === "always-pass") {
        yBoundary = dir === "fail-to-pass" ? yMin : yMax;
      } else if (slice.status === "always-fail") {
        yBoundary = dir === "fail-to-pass" ? yMax : yMin;
      }
    }

    return { arrayIdx: idx, slice, sx, yBoundary, yCurve, direction: dir, hasBounds };
  });
  plotted.sort((a, b) => a.sx - b.sx);

  const titleText = `${boundary.title ?? boundary.id}${boundary.limitId ? ` · ${boundary.limitId}` : ""}`;
  const parts: string[] = [
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(titleText)} conditional boundary curve">`,
    `<text x="${padL}" y="18" font-size="12" font-weight="bold" fill="#0f172a">${escapeHtml(titleText)}</text>`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
  ];

  // Dedicated legend row below title so long titles never collide
  parts.push(
    `<rect x="${padL}" y="28" width="10" height="10" rx="2" fill="#10b981" opacity="0.35" stroke="#059669" stroke-width="0.8"/>`,
    `<text x="${padL + 14}" y="36.5" font-size="9.5" fill="#334155">安全区 Safe</text>`,
    `<rect x="${padL + 84}" y="28" width="10" height="10" rx="2" fill="#ef4444" opacity="0.32" stroke="#dc2626" stroke-width="0.8"/>`,
    `<text x="${padL + 98}" y="36.5" font-size="9.5" fill="#334155">失效区 Fail</text>`,
    `<rect x="${padL + 168}" y="28" width="10" height="10" rx="2" fill="#0284c7" opacity="0.28" stroke="#0284c7" stroke-width="0.8"/>`,
    `<text x="${padL + 182}" y="36.5" font-size="9.5" fill="#334155">收敛误差带</text>`,
    `<circle cx="${padL + 248}" cy="33" r="3.5" fill="#0284c7"/>`,
    `<text x="${padL + 255}" y="36.5" font-size="9.5" fill="#334155">已收敛</text>`,
    `<circle cx="${padL + 300}" cy="33" r="3.5" fill="#ffffff" stroke="#d97706" stroke-width="1.6"/>`,
    `<text x="${padL + 308}" y="36.5" font-size="9.5" fill="#334155">端点/未收敛</text>`,
    `<circle cx="${padL + 378}" cy="33" r="5" fill="none" stroke="#dc2626" stroke-width="1.6" stroke-dasharray="2.5,1.5"/>`,
    `<text x="${padL + 388}" y="36.5" font-size="9.5" fill="#b91c1c">最严苛切片</text>`
  );

  // Direction-aware Safe & Failure region polygons
  const pushTrap = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    dir: "pass-to-fail" | "fail-to-pass"
  ): void => {
    const py0 = mapY(y0);
    const py1 = mapY(y1);
    const topPts = `${x0.toFixed(1)},${padT} ${x1.toFixed(1)},${padT} ${x1.toFixed(1)},${py1.toFixed(1)} ${x0.toFixed(1)},${py0.toFixed(1)}`;
    const botPts = `${x0.toFixed(1)},${py0.toFixed(1)} ${x1.toFixed(1)},${py1.toFixed(1)} ${x1.toFixed(1)},${padT + plotH} ${x0.toFixed(1)},${padT + plotH}`;
    if (dir === "fail-to-pass") {
      parts.push(
        `<polygon points="${topPts}" fill="#10b981" opacity="0.16"/>`,
        `<polygon points="${botPts}" fill="#ef4444" opacity="0.15"/>`
      );
    } else {
      parts.push(
        `<polygon points="${topPts}" fill="#ef4444" opacity="0.15"/>`,
        `<polygon points="${botPts}" fill="#10b981" opacity="0.16"/>`
      );
    }
  };

  if (plotted.length === 1 && plotted[0]!.yBoundary !== undefined) {
    const p0 = plotted[0]!;
    pushTrap(padL + padX, p0.yBoundary!, padL + plotW - padX, p0.yBoundary!, p0.direction);
  } else {
    for (let i = 0; i < plotted.length - 1; i++) {
      const a = plotted[i]!;
      const b = plotted[i + 1]!;
      if (a.yBoundary === undefined || b.yBoundary === undefined) continue;
      if (a.direction === b.direction) {
        pushTrap(a.sx, a.yBoundary, b.sx, b.yBoundary, a.direction);
      } else {
        const xm = 0.5 * (a.sx + b.sx);
        pushTrap(a.sx, a.yBoundary, xm, a.yBoundary, a.direction);
        pushTrap(xm, b.yBoundary, b.sx, b.yBoundary, b.direction);
      }
    }
  }

  // Y grid & ticks
  for (const yt of computeNiceTicks(yMin, yMax, 5)) {
    const gy = mapY(yt);
    parts.push(
      `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#475569">${escapeHtml(fmtNum(yt, 4))}</text>`
    );
  }

  // X slice vertical guide lines & labels
  const isMrSlice = (p: PlottedBoundarySlice): boolean => {
    if (boundary.mostRestrictiveSliceIndex === undefined) return false;
    const effectiveIdx = p.slice.index !== undefined ? p.slice.index : p.arrayIdx;
    return effectiveIdx === boundary.mostRestrictiveSliceIndex;
  };
  const xLabelStep = plotted.length > 10 ? Math.ceil(plotted.length / 8) : 1;
  for (let i = 0; i < plotted.length; i++) {
    const p = plotted[i]!;
    const isMr = isMrSlice(p);
    parts.push(
      `<line x1="${p.sx.toFixed(1)}" y1="${padT}" x2="${p.sx.toFixed(1)}" y2="${padT + plotH}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="2,3"/>`
    );
    if (i % xLabelStep === 0 || i === plotted.length - 1 || isMr) {
      parts.push(
        `<text x="${p.sx.toFixed(1)}" y="${padT + plotH + 18}" text-anchor="middle" font-size="10" fill="#475569">${escapeHtml(p.slice.conditionLabel)}</text>`
      );
    }
  }

  // Guaranteed safe envelope reference line(s)
  const env = boundary.safeEnvelope;
  if (env) {
    if (env.guaranteedSafeMin !== undefined && Number.isFinite(env.guaranteedSafeMin)) {
      const gy = mapY(env.guaranteedSafeMin);
      if (gy >= padT && gy <= padT + plotH) {
        parts.push(
          `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" stroke="#059669" stroke-width="1.3" stroke-dasharray="5,4"/>`,
          `<text x="${padL + plotW - 4}" y="${(gy - 4).toFixed(1)}" text-anchor="end" font-size="9.5" font-weight="bold" fill="#047857">${escapeHtml(
            `安全下限 ≥ ${fmtNum(env.guaranteedSafeMin, 4)}${boundary.searchAxis.unit ? ` ${boundary.searchAxis.unit}` : ""}`
          )}</text>`
        );
      }
    }
    if (env.guaranteedSafeMax !== undefined && Number.isFinite(env.guaranteedSafeMax)) {
      const gy = mapY(env.guaranteedSafeMax);
      if (gy >= padT && gy <= padT + plotH) {
        parts.push(
          `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" stroke="#059669" stroke-width="1.3" stroke-dasharray="5,4"/>`,
          `<text x="${padL + plotW - 4}" y="${(gy + 11).toFixed(1)}" text-anchor="end" font-size="9.5" font-weight="bold" fill="#047857">${escapeHtml(
            `安全上限 ≤ ${fmtNum(env.guaranteedSafeMax, 4)}${boundary.searchAxis.unit ? ` ${boundary.searchAxis.unit}` : ""}`
          )}</text>`
        );
      }
    }
  }

  // Convergence interval band [lowerBound, upperBound]
  if (showBands) {
    let run: PlottedBoundarySlice[] = [];
    const flushBand = (): void => {
      if (run.length === 1) {
        const p = run[0]!;
        const yTop = mapY(p.slice.upperBound!);
        const yBot = mapY(p.slice.lowerBound!);
        const h = Math.max(2, yBot - yTop);
        parts.push(
          `<rect x="${(p.sx - 8).toFixed(1)}" y="${yTop.toFixed(1)}" width="16" height="${h.toFixed(1)}" fill="#0284c7" opacity="0.24" stroke="#0284c7" stroke-width="0.7" stroke-opacity="0.45"/>`
        );
      } else if (run.length >= 2) {
        const topPts = run.map((p) => `${p.sx.toFixed(1)},${mapY(p.slice.upperBound!).toFixed(1)}`);
        const botPts = run
          .slice()
          .reverse()
          .map((p) => `${p.sx.toFixed(1)},${mapY(p.slice.lowerBound!).toFixed(1)}`);
        parts.push(
          `<polygon points="${[...topPts, ...botPts].join(" ")}" fill="#0284c7" opacity="0.24" stroke="#0284c7" stroke-width="0.7" stroke-opacity="0.45"/>`
        );
      }
      run = [];
    };
    for (const p of plotted) {
      if (p.hasBounds) run.push(p);
      else flushBand();
    }
    flushBand();
  }

  // Midpoint polyline across contiguous runs with boundary midpoints
  {
    let run: string[] = [];
    const flushLine = (): void => {
      if (run.length >= 2) {
        parts.push(
          `<polyline fill="none" stroke="#0f172a" stroke-width="2.2" points="${run.join(" ")}"/>`
        );
      }
      run = [];
    };
    for (const p of plotted) {
      if (p.yCurve !== undefined) {
        run.push(`${p.sx.toFixed(1)},${mapY(p.yCurve).toFixed(1)}`);
      } else {
        flushLine();
      }
    }
    flushLine();
  }

  // Error whiskers (lastPassValue vs firstFailValue) and slice markers
  for (const p of plotted) {
    const s = p.slice;
    const hasPass = s.lastPassValue !== undefined && Number.isFinite(s.lastPassValue);
    const hasFail = s.firstFailValue !== undefined && Number.isFinite(s.firstFailValue);

    if (hasPass && hasFail) {
      const pyPass = mapY(s.lastPassValue!);
      const pyFail = mapY(s.firstFailValue!);
      parts.push(
        `<line x1="${p.sx.toFixed(1)}" y1="${pyPass.toFixed(1)}" x2="${p.sx.toFixed(1)}" y2="${pyFail.toFixed(1)}" stroke="#334155" stroke-width="1.4"/>`,
        `<line x1="${(p.sx - 5).toFixed(1)}" y1="${pyPass.toFixed(1)}" x2="${(p.sx + 5).toFixed(1)}" y2="${pyPass.toFixed(1)}" stroke="#059669" stroke-width="2"/>`,
        `<line x1="${(p.sx - 5).toFixed(1)}" y1="${pyFail.toFixed(1)}" x2="${(p.sx + 5).toFixed(1)}" y2="${pyFail.toFixed(1)}" stroke="#dc2626" stroke-width="2"/>`
      );
    } else if (p.hasBounds) {
      const pyLo = mapY(s.lowerBound!);
      const pyHi = mapY(s.upperBound!);
      parts.push(
        `<line x1="${p.sx.toFixed(1)}" y1="${pyLo.toFixed(1)}" x2="${p.sx.toFixed(1)}" y2="${pyHi.toFixed(1)}" stroke="#334155" stroke-width="1.2"/>`
      );
    }

    if (p.yBoundary !== undefined) {
      const cy = mapY(p.yBoundary);
      const isMostRestrictive = isMrSlice(p);

      if (s.status === "always-pass") {
        parts.push(
          `<circle cx="${p.sx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.8" fill="#ffffff" stroke="#059669" stroke-width="2.2"/>`
        );
      } else if (s.status === "always-fail") {
        parts.push(
          `<circle cx="${p.sx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.8" fill="#ffffff" stroke="#dc2626" stroke-width="2.2"/>`
        );
      } else if (s.converged) {
        parts.push(
          `<circle cx="${p.sx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.8" fill="#0284c7" stroke="#ffffff" stroke-width="1.6"/>`
        );
      } else {
        parts.push(
          `<circle cx="${p.sx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.8" fill="#ffffff" stroke="#d97706" stroke-width="2.2"/>`
        );
      }

      if (isMostRestrictive) {
        const tagY = cy - 15 < padT + 12 ? cy + 20 : cy - 15;
        parts.push(
          `<circle cx="${p.sx.toFixed(1)}" cy="${cy.toFixed(1)}" r="8.5" fill="none" stroke="#dc2626" stroke-width="2" stroke-dasharray="3,2"/>`,
          `<text x="${p.sx.toFixed(1)}" y="${tagY.toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="bold" fill="#b91c1c">最严苛</text>`
        );
      }
    }
  }

  // Axis titles
  const condTitle = `${boundary.conditionAxis.label}${boundary.conditionAxis.unit ? ` (${boundary.conditionAxis.unit})` : ""}`;
  const searchTitle = `${boundary.searchAxis.label}${boundary.searchAxis.unit ? ` (${boundary.searchAxis.unit})` : ""}`;
  parts.push(
    `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="11" font-weight="bold" fill="#334155">${escapeHtml(condTitle)}</text>`,
    `<text x="18" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="bold" fill="#334155" transform="rotate(-90 18 ${(padT + plotH / 2).toFixed(1)})">${escapeHtml(searchTitle)}</text>`,
    "</svg>"
  );

  return parts.join("");
}

function renderHeatmapSummaryBadges(hm: JointHeatmapResult): string {
  const badges: string[] = [
    `<span class="sg-badge sg-badge-pass">安全占比 ${escapeHtml(fmtPct(hm.safeRatio))} (${hm.passCount}/${hm.totalCells})</span>`,
    `<span class="sg-badge ${hm.failCount > 0 ? "sg-badge-fail" : "sg-badge-neutral"}">失效占比 ${escapeHtml(
      fmtPct(hm.failRatio)
    )} (${hm.failCount})</span>`,
  ];
  if (hm.worstCell) {
    const wc = hm.worstCell;
    const wcUnit = wc.unit ?? hm.unit;
    badges.push(
      `<span class="sg-badge sg-badge-warn">最差格点 (${escapeHtml(fmtNum(wc.x, 3))}, ${escapeHtml(
        fmtNum(wc.y, 3)
      )}) 裕度=${escapeHtml(fmtSigned(wc.worstMargin, 3))}${wcUnit ? ` ${escapeHtml(wcUnit)}` : ""}</span>`
    );
  }
  badges.push(`<span class="sg-badge sg-badge-info">背景: ${escapeHtml(hm.backgroundMode)}</span>`);
  for (const [k, v] of Object.entries(hm.fixedConditions)) {
    badges.push(`<span class="sg-badge sg-badge-neutral">${escapeHtml(`${k}=${String(v)}`)}</span>`);
  }
  return badges.join("");
}

function renderBoundarySummaryBadges(cb: ConditionalBoundaryResult): string {
  const badges: string[] = [];
  if (cb.mostRestrictiveSliceIndex !== undefined) {
    const slice = cb.slices.find(
      (s, i) => (s.index !== undefined ? s.index : i) === cb.mostRestrictiveSliceIndex
    );
    if (slice) {
      const boundTxt =
        slice.midpoint !== undefined
          ? `${fmtNum(slice.midpoint, 4)}${cb.searchAxis.unit ? ` ${cb.searchAxis.unit}` : ""}`
          : slice.status;
      badges.push(
        `<span class="sg-badge sg-badge-fail">最严苛切片: ${escapeHtml(slice.conditionLabel)} (${escapeHtml(
          boundTxt
        )})</span>`
      );
    }
  }
  if (cb.safeEnvelope) {
    badges.push(
      `<span class="sg-badge sg-badge-pass">安全包络: ${escapeHtml(cb.safeEnvelope.summary)}</span>`
    );
  }
  badges.push(`<span class="sg-badge sg-badge-info">背景: ${escapeHtml(cb.backgroundMode)}</span>`);
  for (const [k, v] of Object.entries(cb.fixedConditions)) {
    badges.push(`<span class="sg-badge sg-badge-neutral">${escapeHtml(`${k}=${String(v)}`)}</span>`);
  }
  return badges.join("");
}

/**
 * Renders the full `#joint` ("{N}. 多维极限边界与安全工作区") section combining
 * joint worst-case search, interactive 2D heatmaps, and conditional boundary curves.
 */
export function renderJointAnalysisSection(
  joint: JointAnalysisResult,
  sectionNumber = 5
): string {
  const metaParts: string[] = [];
  if (joint.worstCaseSearch) {
    metaParts.push(
      `联合搜索 ${joint.worstCaseSearch.axes.length} 轴 (${fmtSpeedup(joint.worstCaseSearch.speedupRatio)} 加速)`
    );
  }
  const heatmaps = joint.heatmaps ?? [];
  const boundaries = joint.conditionalBoundaries ?? [];
  if (heatmaps.length > 0) metaParts.push(`${heatmaps.length} 张二维热力图`);
  if (boundaries.length > 0) metaParts.push(`${boundaries.length} 条条件边界曲线`);

  const worstCaseHtml = joint.worstCaseSearch
    ? renderJointWorstCaseBlock(joint.worstCaseSearch)
    : "";

  let heatmapHtml = "";
  if (heatmaps.length > 0) {
    const first = heatmaps[0]!;
    const selectorHtml =
      heatmaps.length > 1
        ? `<div class="sg-control-group">
            <label class="sg-control-label" for="sg-joint-hm-select">热力图:</label>
            <select id="sg-joint-hm-select" class="sg-select">${heatmaps
              .map(
                (hm, idx) =>
                  `<option value="${idx}">${escapeHtml(
                    `${hm.title ?? hm.id} (${hm.xAxis.label} × ${hm.yAxis.label})`
                  )}</option>`
              )
              .join("")}</select>
          </div>`
        : "";

    heatmapHtml = `<div class="sg-joint-block">
      <h3 class="sg-subhead">二维失效区域与裕度热力图 (2D Failure Region &amp; Margin Heatmap)</h3>
      <div class="sg-toolbar">
        ${selectorHtml}
        <div class="sg-control-group">
          <button type="button" class="sg-btn sg-btn-active" data-joint-hm-mode="margin">连续裕度 (Margin)</button>
          <button type="button" class="sg-btn" data-joint-hm-mode="status">通过/失效 (Status)</button>
        </div>
        <div id="sg-joint-hm-meta" class="sg-control-group sg-joint-meta-badges">${renderHeatmapSummaryBadges(
          first
        )}</div>
      </div>
      <div id="sg-joint-hm-chart" class="sg-chart-wrap">${renderJointHeatmapSvg(first, "margin")}</div>
      <div id="sg-joint-hm-readout" class="sg-readout"><span class="sg-readout-muted">将鼠标移至热力图格点查看精确裕度与限制指标；点击可固定/取消固定当前格点。</span></div>
    </div>`;
  }

  let boundaryHtml = "";
  if (boundaries.length > 0) {
    const first = boundaries[0]!;
    const selectorHtml =
      boundaries.length > 1
        ? `<div class="sg-control-group">
            <label class="sg-control-label" for="sg-joint-cb-select">边界曲线:</label>
            <select id="sg-joint-cb-select" class="sg-select">${boundaries
              .map(
                (cb, idx) =>
                  `<option value="${idx}">${escapeHtml(
                    `${cb.title ?? cb.id} (${cb.conditionAxis.label} → ${cb.searchAxis.label})`
                  )}</option>`
              )
              .join("")}</select>
          </div>`
        : "";

    boundaryHtml = `<div class="sg-joint-block">
      <h3 class="sg-subhead">多条件临界边界曲线 (Multi-Condition Critical Boundary)</h3>
      <div class="sg-toolbar">
        ${selectorHtml}
        <div class="sg-control-group">
          <label class="sg-check"><input type="checkbox" id="sg-joint-cb-bands" checked><span class="sg-swatch" style="background:#0284c7"></span>收敛误差带 [lower, upper]</label>
        </div>
        <div id="sg-joint-cb-meta" class="sg-control-group sg-joint-meta-badges">${renderBoundarySummaryBadges(
          first
        )}</div>
      </div>
      <div id="sg-joint-cb-chart" class="sg-chart-wrap">${renderConditionalBoundarySvg(first, true)}</div>
      <div id="sg-joint-cb-readout" class="sg-readout"><span class="sg-readout-muted">将鼠标移至条件边界各切片查看 Last Pass / First Fail、收敛区间与方向。</span></div>
    </div>`;
  }

  return `<section id="joint" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">${sectionNumber}. 多维极限边界与安全工作区</h2>
      <div class="sg-section-meta">${escapeHtml(metaParts.join(" · "))}</div>
    </div>
    ${worstCaseHtml}
    ${heatmapHtml}
    ${boundaryHtml}
  </section>`;
}
