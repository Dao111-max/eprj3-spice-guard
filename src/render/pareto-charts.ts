import type {
  ChangeSetEntry,
  ParetoComponentUpgradeDetail,
  ParetoObjective,
  ParetoOptimizationResult,
  ParetoSolution,
  ReportComponentMeta,
} from "../core/index.js";
import { escapeHtml } from "./bundle.js";

export type ParetoAxisMode = "cost-margin" | "changes-margin";

export interface RenderParetoScatterOptions {
  readonly axisMode?: ParetoAxisMode;
  readonly selectedId?: string;
}

/**
 * Returns true when `pareto` carries renderable multi-objective optimization content.
 */
export function hasParetoContent(
  pareto?: ParetoOptimizationResult
): pareto is ParetoOptimizationResult {
  if (!pareto) return false;
  return (
    pareto.frontier.length > 0 ||
    pareto.allCandidates.length > 0 ||
    pareto.closestInfeasible !== undefined ||
    pareto.valueOnlyDiagnosis !== undefined ||
    (pareto.failureReason !== undefined && pareto.failureReason.trim().length > 0)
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

function fmtSigned(v: number | undefined, digits = 4): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  if (v === 0) return "0";
  return `${v > 0 ? "+" : ""}${fmtNum(v, digits)}`;
}

function fmtPct(ratio: number | undefined, digits = 1): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return "n/a";
  return `${(ratio * 100).toFixed(digits)}%`;
}

function fmtUsdDelta(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  const sign = v < 0 ? "-" : "+";
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 0.1 ? 4 : 3;
  return `${sign}$${abs.toFixed(digits)}`;
}

function fmtUsd(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return "n/a";
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 0.1 ? 4 : 3;
  return `$${v.toFixed(digits)}`;
}

function fmtTol(fraction: number | undefined): string {
  if (fraction === undefined || !Number.isFinite(fraction)) return "未指定";
  return `±${fmtNum(fraction * 100, 3)}%`;
}

export function paretoObjectiveLabel(obj: ParetoObjective): string {
  switch (obj) {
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

function objectiveBadgeClass(obj: ParetoObjective): string {
  switch (obj) {
    case "balanced":
      return "sg-badge-info";
    case "min-cost":
      return "sg-badge-pass";
    case "max-margin":
      return "sg-badge-speedup";
    case "min-changes":
      return "sg-badge-warn";
    default:
      return "sg-badge-neutral";
  }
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

export function resolveSelectedParetoSolution(
  pareto: ParetoOptimizationResult,
  selectedId?: string
): ParetoSolution | undefined {
  const byId = (id?: string): ParetoSolution | undefined => {
    if (!id) return undefined;
    const hit = pareto.frontier.find((s) => s.id === id);
    if (hit) return hit;
    if (pareto.closestInfeasible && pareto.closestInfeasible.id === id) {
      return pareto.closestInfeasible;
    }
    return undefined;
  };
  return (
    byId(selectedId) ??
    byId(pareto.selectedSolutionId) ??
    byId(pareto.recommendedByObjective[pareto.preferredObjective]) ??
    pareto.frontier[0] ??
    pareto.closestInfeasible
  );
}

interface ScatterPoint {
  readonly id: string;
  readonly status: "frontier" | "dominated" | "infeasible" | "unknown" | "baseline";
  readonly label?: string;
  readonly x: number;
  readonly y: number;
  readonly isSelected: boolean;
}

function collectScatterPoints(
  pareto: ParetoOptimizationResult,
  axisMode: ParetoAxisMode,
  selectedId?: string
): ScatterPoint[] {
  const pts: ScatterPoint[] = [];
  const seen = new Set<string>();
  const frontierById = new Map<string, ParetoSolution>(pareto.frontier.map((s) => [s.id, s]));

  const pickX = (costDelta: number, changeCount: number): number =>
    axisMode === "changes-margin" ? changeCount : costDelta;

  for (const c of pareto.allCandidates) {
    if (c.worstMargin === undefined || !Number.isFinite(c.worstMargin)) continue;
    const x = pickX(c.estimatedBomDeltaUsd, c.changeCount);
    if (!Number.isFinite(x)) continue;
    seen.add(c.id);
    const fSol = frontierById.get(c.id);
    pts.push({
      id: c.id,
      status: c.status,
      ...(fSol?.label ?? c.label ? { label: fSol?.label ?? c.label } : {}),
      x,
      y: c.worstMargin,
      isSelected: selectedId !== undefined && c.id === selectedId,
    });
  }

  for (const sol of pareto.frontier) {
    if (seen.has(sol.id) || !Number.isFinite(sol.worstMargin)) continue;
    const x = pickX(sol.estimatedBomDeltaUsd, sol.changeCount);
    if (!Number.isFinite(x)) continue;
    seen.add(sol.id);
    pts.push({
      id: sol.id,
      status: "frontier",
      label: sol.label,
      x,
      y: sol.worstMargin,
      isSelected: selectedId !== undefined && sol.id === selectedId,
    });
  }

  if (
    pareto.closestInfeasible &&
    !seen.has(pareto.closestInfeasible.id) &&
    Number.isFinite(pareto.closestInfeasible.worstMargin)
  ) {
    const ci = pareto.closestInfeasible;
    pts.push({
      id: ci.id,
      status: "infeasible",
      label: ci.label,
      x: pickX(ci.estimatedBomDeltaUsd, ci.changeCount),
      y: ci.worstMargin,
      isSelected: selectedId !== undefined && ci.id === selectedId,
    });
  }

  return pts;
}

/**
 * Renders an offline HTML5 inline `<svg viewBox="0 0 880 340">` Pareto trade-off scatter plot
 * (strictly omitting `xmlns` and any external URLs).
 */
export function renderParetoScatterSvg(
  pareto: ParetoOptimizationResult,
  options: RenderParetoScatterOptions = {}
): string {
  const axisMode: ParetoAxisMode = options.axisMode ?? "cost-margin";
  const selected = resolveSelectedParetoSolution(pareto, options.selectedId);
  const selectedId = selected?.id;
  const pts = collectScatterPoints(pareto, axisMode, selectedId);

  const baseline = pareto.baselineReference;
  const hasBaseline = Number.isFinite(baseline.worstMargin);
  const baseX = axisMode === "changes-margin" ? 0 : baseline.estimatedBomDeltaUsd;

  if (pts.length === 0 && !hasBaseline) {
    return '<div class="sg-empty">暂无可绘制的 Pareto 候选散点。</div>';
  }

  let xMin = hasBaseline ? baseX : Number.POSITIVE_INFINITY;
  let xMax = hasBaseline ? baseX : Number.NEGATIVE_INFINITY;
  let yMin = hasBaseline ? Math.min(0, baseline.worstMargin) : 0;
  let yMax = hasBaseline ? Math.max(0, baseline.worstMargin) : 0;

  for (const p of pts) {
    if (p.x < xMin) xMin = p.x;
    if (p.x > xMax) xMax = p.x;
    if (p.y < yMin) yMin = p.y;
    if (p.y > yMax) yMax = p.y;
  }

  if (axisMode === "changes-margin") {
    xMin = Math.min(0, xMin);
    xMax = Math.max(xMin + 1, xMax);
  }
  const xSpan = xMax - xMin;
  const xPad = xSpan > 0 ? xSpan * 0.1 : axisMode === "changes-margin" ? 0.5 : 0.01;
  xMin = axisMode === "changes-margin" ? Math.max(-0.3, xMin - 0.35) : xMin - xPad;
  xMax = axisMode === "changes-margin" ? xMax + 0.5 : xMax + xPad;

  const ySpan = yMax - yMin;
  const yPad = ySpan > 0 ? ySpan * 0.14 : 0.1;
  yMin -= yPad;
  yMax += Math.max(yPad, ySpan * 0.18);

  const W = 880;
  const H = 340;
  const padL = 78;
  const padR = 148;
  const padT = 38;
  const padB = 54;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const mapX = (x: number): number => padL + ((x - xMin) / (xMax - xMin)) * plotW;
  const mapY = (y: number): number => padT + plotH - ((y - yMin) / (yMax - yMin)) * plotH;

  const titleText =
    axisMode === "changes-margin"
      ? "Pareto 前沿权衡散点图 · 改动件数 vs 最差裕量"
      : "Pareto 前沿权衡散点图 · 估算 BOM 增量成本 (USD) vs 最差裕量";

  const parts: string[] = [
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(titleText)}">`,
    `<text x="${padL}" y="22" font-size="12" font-weight="bold" fill="#0f172a">${escapeHtml(titleText)}</text>`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
  ];

  // Safe (>=0) vs Fail (<0) background shading
  const zeroY = mapY(0);
  const clampedZeroY = Math.max(padT, Math.min(padT + plotH, zeroY));
  if (clampedZeroY > padT) {
    parts.push(
      `<rect x="${padL}" y="${padT}" width="${plotW}" height="${(clampedZeroY - padT).toFixed(1)}" fill="#ecfdf5" opacity="0.55"/>`
    );
  }
  if (clampedZeroY < padT + plotH) {
    parts.push(
      `<rect x="${padL}" y="${clampedZeroY.toFixed(1)}" width="${plotW}" height="${(padT + plotH - clampedZeroY).toFixed(1)}" fill="#fef2f2" opacity="0.55"/>`
    );
  }

  // X ticks & grid
  const xTicks =
    axisMode === "changes-margin"
      ? Array.from(
          { length: Math.min(12, Math.max(2, Math.ceil(xMax) + 1)) },
          (_, i) => i
        ).filter((v) => v >= xMin && v <= xMax)
      : computeNiceTicks(xMin, xMax, 5);
  for (const xt of xTicks) {
    const gx = mapX(xt);
    if (gx < padL - 1 || gx > padL + plotW + 1) continue;
    const xLbl = axisMode === "changes-margin" ? String(Math.round(xt)) : fmtUsdDelta(xt);
    parts.push(
      `<line x1="${gx.toFixed(1)}" y1="${padT}" x2="${gx.toFixed(1)}" y2="${padT + plotH}" stroke="#e2e8f0" stroke-width="1"/>`,
      `<text x="${gx.toFixed(1)}" y="${padT + plotH + 18}" text-anchor="middle" font-size="10" fill="#475569">${escapeHtml(xLbl)}</text>`
    );
  }

  // Y ticks & grid
  for (const yt of computeNiceTicks(yMin, yMax, 5)) {
    const gy = mapY(yt);
    if (gy < padT - 1 || gy > padT + plotH + 1) continue;
    parts.push(
      `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#475569">${escapeHtml(fmtSigned(yt, 4))}</text>`
    );
  }

  // y = 0 red dashed violation line (label anchored at left to avoid right-side frontier points)
  const placedBoxes: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  if (zeroY >= padT && zeroY <= padT + plotH) {
    const redLabelY = zeroY - 6 < padT + 11 ? zeroY + 12 : zeroY - 6;
    parts.push(
      `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${padL + plotW}" y2="${zeroY.toFixed(1)}" stroke="#dc2626" stroke-width="1.6" stroke-dasharray="6,4"/>`,
      `<text x="${padL + 8}" y="${redLabelY.toFixed(1)}" text-anchor="start" font-size="9.5" font-weight="bold" fill="#dc2626">y = 0 越限红线</text>`
    );
    placedBoxes.push({ x0: padL + 6, y0: redLabelY - 11, x1: padL + 92, y1: redLabelY + 2 });
  }

  // Pareto frontier dashed connecting polyline (sorted by X ascending, then Y ascending)
  const frontierPts = pts
    .filter((p) => p.status === "frontier")
    .sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  if (frontierPts.length >= 2) {
    const polyPts = frontierPts.map((p) => `${mapX(p.x).toFixed(1)},${mapY(p.y).toFixed(1)}`).join(" ");
    parts.push(
      `<polyline fill="none" stroke="#0284c7" stroke-width="2" stroke-dasharray="5,3" points="${polyPts}"/>`
    );
  }

  // Draw infeasible and dominated points first so frontier points sit on top
  for (const p of pts) {
    if (p.status === "frontier") continue;
    const cx = mapX(p.x);
    const cy = mapY(p.y);
    if (p.status === "dominated") {
      parts.push(
        `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="#94a3b8" stroke="#475569" stroke-width="1.2" opacity="0.88"/>`
      );
    } else {
      parts.push(
        `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="#fee2e2" stroke="#dc2626" stroke-width="1.5"/>`
      );
    }
    if (p.isSelected) {
      parts.push(
        `<circle class="sg-pareto-selected-ring" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10.5" fill="none" stroke="#0f172a" stroke-width="2.2" stroke-dasharray="3,2"/>`
      );
    }
  }

  // Baseline diamond marker
  if (hasBaseline) {
    const bx = mapX(baseX);
    const by = mapY(baseline.worstMargin);
    const r = 6.5;
    const dPts = `${bx.toFixed(1)},${(by - r).toFixed(1)} ${(bx + r).toFixed(1)},${by.toFixed(1)} ${bx.toFixed(1)},${(by + r).toFixed(1)} ${(bx - r).toFixed(1)},${by.toFixed(1)}`;
    const lblY = by + 18 > padT + plotH - 4 ? by - 10 : by + 18;
    parts.push(
      `<polygon points="${dPts}" fill="#d97706" stroke="#ffffff" stroke-width="1.6"/>`,
      `<text x="${(bx + 8).toFixed(1)}" y="${lblY.toFixed(1)}" font-size="9.5" font-weight="bold" fill="#b45309">基线 Baseline</text>`
    );
    placedBoxes.push({ x0: bx + 6, y0: lblY - 11, x1: bx + 84, y1: lblY + 2 });
  }

  // Frontier points + selected ring first, then collision-free labels (top-most Y first)
  const frontierCoords = frontierPts.map((p) => ({ p, cx: mapX(p.x), cy: mapY(p.y) }));
  for (const item of frontierCoords) {
    parts.push(
      `<circle cx="${item.cx.toFixed(1)}" cy="${item.cy.toFixed(1)}" r="6.5" fill="#059669" stroke="#ffffff" stroke-width="1.8"/>`
    );
    if (item.p.isSelected) {
      parts.push(
        `<circle class="sg-pareto-selected-ring" cx="${item.cx.toFixed(1)}" cy="${item.cy.toFixed(1)}" r="10.5" fill="none" stroke="#0f172a" stroke-width="2.2" stroke-dasharray="3,2"/>`
      );
    }
  }

  const labelOrder = frontierCoords
    .slice()
    .sort((a, b) => (a.cy !== b.cy ? a.cy - b.cy : b.cx - a.cx));

  const overlapsBox = (
    a: { x0: number; y0: number; x1: number; y1: number },
    b: { x0: number; y0: number; x1: number; y1: number },
    pad = 2.5
  ): boolean => !(a.x1 + pad < b.x0 || a.x0 - pad > b.x1 || a.y1 + pad < b.y0 || a.y0 - pad > b.y1);

  const hitsAnyFrontierDot = (
    box: { x0: number; y0: number; x1: number; y1: number }
  ): boolean =>
    frontierCoords.some(
      (dot) =>
        dot.cx >= box.x0 - 7 &&
        dot.cx <= box.x1 + 7 &&
        dot.cy >= box.y0 - 7 &&
        dot.cy <= box.y1 + 7
    );

  for (const item of labelOrder) {
    const label = item.p.label;
    if (!label) continue;
    const estW = Math.max(38, label.length * 9.5);
    const estH = 12;
    const { cx, cy } = item;
    const candidates: Array<{ lx: number; ly: number; anchor: "start" | "middle" | "end" }> = [
      { lx: cx, ly: cy - 13, anchor: "middle" },
      { lx: cx - 12, ly: cy + 3, anchor: "end" },
      { lx: cx - 11, ly: cy - 10, anchor: "end" },
      { lx: cx + 11, ly: cy - 10, anchor: "start" },
      { lx: cx + 12, ly: cy + 3, anchor: "start" },
      { lx: cx, ly: cy - 27, anchor: "middle" },
      { lx: cx - 12, ly: cy - 23, anchor: "end" },
      { lx: cx + 12, ly: cy - 23, anchor: "start" },
      { lx: cx, ly: cy + 21, anchor: "middle" },
    ];
    const toBox = (c: { lx: number; ly: number; anchor: "start" | "middle" | "end" }) => {
      const x0 =
        c.anchor === "middle"
          ? c.lx - estW / 2
          : c.anchor === "end"
            ? c.lx - estW
            : c.lx;
      return { x0, y0: c.ly - estH, x1: x0 + estW, y1: c.ly + 1 };
    };
    const inBounds = (b: { x0: number; y0: number; x1: number; y1: number }) =>
      b.x0 >= padL + 3 && b.x1 <= padL + plotW - 3 && b.y0 >= padT + 2 && b.y1 <= padT + plotH - 3;

    let chosen = candidates[0]!;
    let chosenBox = toBox(chosen);
    let picked = false;
    for (const strictRed of [true, false]) {
      for (const cand of candidates) {
        const box = toBox(cand);
        if (!inBounds(box)) continue;
        if (strictRed && box.y1 > zeroY - 1.5 && box.y0 < zeroY + 1.5) continue;
        if (hitsAnyFrontierDot(box)) continue;
        if (placedBoxes.some((pb) => overlapsBox(box, pb))) continue;
        chosen = cand;
        chosenBox = box;
        picked = true;
        break;
      }
      if (picked) break;
    }
    if (!picked) {
      const fallback = candidates.find((c) => inBounds(toBox(c))) ?? candidates[0]!;
      chosen = fallback;
      chosenBox = toBox(fallback);
    }
    placedBoxes.push(chosenBox);
    parts.push(
      `<text x="${chosen.lx.toFixed(1)}" y="${chosen.ly.toFixed(1)}" text-anchor="${chosen.anchor}" font-size="10.5" font-weight="bold" fill="#065f46">${escapeHtml(label)}</text>`
    );
  }

  // Interactive hit targets (matching workbench.js classes)
  if (hasBaseline) {
    parts.push(
      `<circle class="sg-pareto-point-hit" data-pareto-id="__baseline__" cx="${mapX(baseX).toFixed(1)}" cy="${mapY(baseline.worstMargin).toFixed(1)}" r="11" fill="transparent"/>`
    );
  }
  for (const p of pts) {
    parts.push(
      `<circle class="sg-pareto-point-hit" data-pareto-id="${escapeHtml(p.id)}" cx="${mapX(p.x).toFixed(1)}" cy="${mapY(p.y).toFixed(1)}" r="12" fill="transparent"/>`
    );
  }

  // Axis titles
  const xAxisTitle =
    axisMode === "changes-margin"
      ? "改动器件件数 (Change Count)"
      : "估算 BOM 增量成本 (Estimated BOM Δ USD · 离线参考)";
  parts.push(
    `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="11" font-weight="bold" fill="#334155">${escapeHtml(xAxisTitle)}</text>`,
    `<text x="18" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="bold" fill="#334155" transform="rotate(-90 18 ${(padT + plotH / 2).toFixed(1)})">最差裕量 (Worst Margin)</text>`
  );

  // Right-side Legend
  const legX = padL + plotW + 16;
  const legY = padT + 14;
  parts.push(
    `<text x="${legX}" y="${padT + 2}" font-size="10" font-weight="bold" fill="#334155">图例 Legend</text>`,
    `<circle cx="${legX + 6}" cy="${legY + 4}" r="5.5" fill="#059669" stroke="#ffffff" stroke-width="1.4"/>`,
    `<text x="${legX + 18}" y="${legY + 8}" font-size="9.5" fill="#334155">前沿方案 (${pareto.frontier.length})</text>`,
    `<circle cx="${legX + 6}" cy="${legY + 24}" r="6.5" fill="none" stroke="#0f172a" stroke-width="2" stroke-dasharray="3,2"/>`,
    `<text x="${legX + 18}" y="${legY + 28}" font-size="9.5" fill="#334155">当前选中</text>`,
    `<circle cx="${legX + 6}" cy="${legY + 44}" r="4.5" fill="#94a3b8" stroke="#475569" stroke-width="1.2"/>`,
    `<text x="${legX + 18}" y="${legY + 48}" font-size="9.5" fill="#334155">被支配解 (${pareto.dominatedCount})</text>`,
    `<circle cx="${legX + 6}" cy="${legY + 64}" r="4.5" fill="#fee2e2" stroke="#dc2626" stroke-width="1.5"/>`,
    `<text x="${legX + 18}" y="${legY + 68}" font-size="9.5" fill="#334155">不可行解 (${pareto.infeasibleCount})</text>`,
    `<polygon points="${legX + 6},${legY + 79} ${legX + 11},${legY + 84} ${legX + 6},${legY + 89} ${legX + 1},${legY + 84}" fill="#d97706" stroke="#ffffff" stroke-width="1"/>`,
    `<text x="${legX + 18}" y="${legY + 88}" font-size="9.5" fill="#334155">原电路基线</text>`,
    `<line x1="${legX}" y1="${legY + 104}" x2="${legX + 14}" y2="${legY + 104}" stroke="#0284c7" stroke-width="2" stroke-dasharray="4,2"/>`,
    `<text x="${legX + 18}" y="${legY + 108}" font-size="9.5" fill="#334155">Pareto 前沿</text>`,
    `<line x1="${legX}" y1="${legY + 124}" x2="${legX + 14}" y2="${legY + 124}" stroke="#dc2626" stroke-width="1.6" stroke-dasharray="4,3"/>`,
    `<text x="${legX + 18}" y="${legY + 128}" font-size="9.5" fill="#dc2626">y = 0 越限线</text>`
  );

  parts.push("</svg>");
  return parts.join("");
}

function summarizeUpgradeBadges(sol: ParetoSolution): string {
  const tags: string[] = [];
  if (sol.precisionUpgradeCount > 0) {
    tags.push(`<span class="sg-badge sg-badge-info">精度升级 ×${sol.precisionUpgradeCount}</span>`);
  }
  if (sol.dielectricUpgradeCount > 0) {
    tags.push(`<span class="sg-badge sg-badge-speedup">介质升级 ×${sol.dielectricUpgradeCount}</span>`);
  }
  if (sol.tc1UpgradeCount > 0) {
    tags.push(`<span class="sg-badge sg-badge-warn">温漂升级 ×${sol.tc1UpgradeCount}</span>`);
  }
  if (tags.length === 0) {
    tags.push('<span class="sg-badge sg-badge-neutral">仅调标称值</span>');
  }
  return tags.join(" ");
}

function summarizeSolutionChanges(sol: ParetoSolution): string {
  const upgByRef = new Map<string, ParetoComponentUpgradeDetail>(
    sol.upgrades.map((u) => [u.ref.trim().toLowerCase(), u])
  );
  const items = sol.changeSet.changes.map((ch) => {
    const upg = upgByRef.get(ch.ref.trim().toLowerCase());
    const extras: string[] = [];
    if (upg?.toleranceUpgraded && upg.candidateTolerance !== undefined) {
      extras.push(fmtTol(upg.candidateTolerance));
    }
    if (upg?.dielectricUpgraded && upg.candidateDielectric) {
      extras.push(upg.candidateDielectric);
    }
    if (upg?.tc1Upgraded && upg.candidateTc1Ppm !== undefined) {
      extras.push(`${upg.candidateTc1Ppm}ppm`);
    }
    const suffix = extras.length > 0 ? ` [${extras.join(" ")}]` : "";
    return `${ch.ref}: ${ch.originalRaw} → ${ch.candidateFormatted}${suffix}`;
  });
  return items.length > 0 ? items.join("；") : "—";
}

function formatUpgradeSpecsCell(upg?: ParetoComponentUpgradeDetail): string {
  if (!upg) return '<span class="sg-note">维持原规格</span>';
  const rows: string[] = [];
  if (upg.toleranceUpgraded) {
    rows.push(`容差 ${fmtTol(upg.originalTolerance)} → ${fmtTol(upg.candidateTolerance)}`);
  }
  if (upg.dielectricUpgraded) {
    rows.push(`介质 ${upg.originalDielectric ?? "未指定"} → ${upg.candidateDielectric ?? "未指定"}`);
  }
  if (upg.tc1Upgraded) {
    const srcNote =
      upg.tc1UpgradeSource === "coupled-with-precision"
        ? " (随精度联动)"
        : upg.tc1UpgradeSource === "explicit-tc1"
          ? " (显式温漂)"
          : "";
    rows.push(
      `温漂 ${upg.originalTc1Ppm !== undefined ? `${upg.originalTc1Ppm}` : "未指定"} → ${
        upg.candidateTc1Ppm !== undefined ? `${upg.candidateTc1Ppm} ppm/°C` : "未指定"
      }${srcNote}`
    );
  }
  if (rows.length === 0) {
    return '<span class="sg-note">维持原规格</span>';
  }
  return rows.map((line) => `<div>${escapeHtml(line)}</div>`).join("");
}

function renderParetoBomCell(
  ch: ChangeSetEntry,
  meta?: ReportComponentMeta,
  upg?: ParetoComponentUpgradeDetail
): string {
  const partInfo = [meta?.lcscPart, meta?.deviceName, meta?.footprint].filter(Boolean).join(" / ");
  const target = ch.bomTarget;
  const needsBom = Boolean(
    ch.bomActionRequired ||
      target !== undefined ||
      upg?.toleranceUpgraded ||
      upg?.dielectricUpgraded ||
      upg?.tc1Upgraded
  );
  if (!needsBom) {
    return escapeHtml(partInfo || "—");
  }
  const origTol = target?.originalTolerance ?? upg?.originalTolerance;
  const recTol = target?.recommendedTolerance ?? upg?.candidateTolerance;
  const fp = target?.footprint ?? meta?.footprint ?? "未指定";
  const drift =
    target?.tc1Ppm !== undefined
      ? `${target.tc1Ppm} ppm/°C`
      : upg?.candidateTc1Ppm !== undefined
        ? `${upg.candidateTc1Ppm} ppm/°C`
        : target?.dielectric ?? upg?.candidateDielectric ?? "未指定";
  const lcsc = target?.lcscPart ?? meta?.lcscPart ?? "未绑定";
  const mpn = target?.manufacturerPart ?? "未绑定";
  const summary = [
    `目标 ${ch.candidateFormatted}`,
    `原容差 ${fmtTol(origTol)}`,
    `推荐精度 ${fmtTol(recTol)}`,
    `原封装 ${fp}`,
    `温漂/介质 ${drift}`,
    `原 LCSC ${lcsc}`,
    `原厂型号 ${mpn}`,
  ].join(" · ");
  return `${partInfo ? `${escapeHtml(partInfo)}<br>` : ""}<strong>同步替换 BOM 料号</strong><br>${escapeHtml(
    summary
  )}`;
}

/**
 * Renders the Pareto A/B/C decision trade-off table (rows carry `data-pareto-select` hooks).
 */
export function renderParetoTradeoffTable(
  pareto: ParetoOptimizationResult,
  selectedId?: string
): string {
  const active = resolveSelectedParetoSolution(pareto, selectedId);
  const rowsList: readonly ParetoSolution[] =
    pareto.frontier.length > 0
      ? pareto.frontier
      : pareto.closestInfeasible
        ? [pareto.closestInfeasible]
        : [];

  if (rowsList.length === 0) {
    return `<h3 class="sg-subhead">方案权衡对比表 (Pareto Frontier Trade-off Table)</h3>
      <div class="sg-empty">${escapeHtml(
        pareto.failureReason ?? "搜索范围内未找到可行 Pareto 方案。"
      )}</div>`;
  }

  const isInfeasibleFallback = pareto.frontier.length === 0;
  const rowsHtml = rowsList
    .map((sol) => {
      const isSelected = active?.id === sol.id;
      const objBadges = sol.objectiveTags
        .map(
          (tag) =>
            `<span class="sg-badge ${objectiveBadgeClass(tag)}">${escapeHtml(
              paretoObjectiveLabel(tag)
            )}</span>`
        )
        .join(" ");
      const passText =
        sol.passedCases !== undefined && sol.totalCases !== undefined
          ? `${sol.passedCases}/${sol.totalCases} (${fmtPct(sol.passRate)})`
          : fmtPct(sol.passRate);
      const alphaText =
        sol.safetyRadiusAlpha !== undefined ? ` · α*=${fmtPct(sol.safetyRadiusAlpha)}` : "";
      const bomCount = sol.changeSet.changes.filter((c) => c.bomActionRequired).length;
      const bomBadge =
        bomCount > 0 || sol.changeSet.bomActionRequired
          ? `<span class="sg-badge sg-badge-warn">替换 BOM (${Math.max(1, bomCount)})</span>`
          : '<span class="sg-badge sg-badge-neutral">按需复核</span>';

      return `<tr class="sg-pareto-row${isSelected ? " sg-pareto-row-active" : ""}" data-pareto-select="${escapeHtml(
        sol.id
      )}" data-pareto-role="row">
        <td>
          <div><strong>${escapeHtml(sol.label)}</strong> <span class="sg-mono sg-note">${escapeHtml(
        sol.id
      )}</span></div>
          <div class="sg-pareto-tags">${objBadges || '<span class="sg-badge sg-badge-neutral">前沿解</span>'}</div>
        </td>
        <td class="sg-mono">${escapeHtml(summarizeSolutionChanges(sol))}</td>
        <td>${summarizeUpgradeBadges(sol)}</td>
        <td class="sg-num">${sol.changeCount}</td>
        <td class="sg-num">
          <div><strong>${escapeHtml(fmtUsdDelta(sol.estimatedBomDeltaUsd))}</strong></div>
          <div class="sg-note">${escapeHtml(`${sol.relativeCostIndex.toFixed(2)}×`)}</div>
        </td>
        <td class="sg-num"><span class="sg-badge ${
          sol.passesAll ? "sg-badge-pass" : "sg-badge-fail"
        }">${escapeHtml(passText)}</span></td>
        <td class="sg-num"><strong>${escapeHtml(fmtSigned(sol.worstMargin, 4))}</strong>${escapeHtml(
        alphaText
      )}</td>
        <td>${bomBadge}</td>
      </tr>`;
    })
    .join("");

  const fallbackNote = isInfeasibleFallback
    ? `<div class="sg-note">未找到全部工况通过的前沿解，下表展示最接近可行的候选方案（${escapeHtml(
        pareto.failureReason ?? "所有候选仍有越限"
      )}）。</div>`
    : "";

  return `<h3 class="sg-subhead">方案 A / B / C 决策权衡表 (点击行或散点切换下方 ChangeSet 与 BOM 规格预览)</h3>
    ${fallbackNote}
    <div class="sg-table-wrap"><table class="sg-table">
      <thead>
        <tr>
          <th>方案 / 目标标签</th>
          <th>改动明细</th>
          <th>规格升级</th>
          <th class="sg-num">改动件数</th>
          <th class="sg-num">估算 BOM 增量</th>
          <th class="sg-num">通过率</th>
          <th class="sg-num">最差裕量 / α*</th>
          <th>BOM 动作</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table></div>`;
}

/**
 * Renders the currently selected Pareto solution's ChangeSet & BOM specification preview block.
 */
export function renderParetoSolutionDetail(
  solution: ParetoSolution | undefined,
  componentMetaByRef?: Readonly<Record<string, ReportComponentMeta>>
): string {
  if (!solution) {
    return `<div class="sg-pareto-detail">
      <h3 class="sg-subhead">当前选中方案 ChangeSet 与 BOM 采购规格预览</h3>
      <div id="sg-pareto-detail-meta" class="sg-joint-meta-badges"></div>
      <div class="sg-empty">暂无可预览的方案变更集。</div>
    </div>`;
  }

  const metaMap = componentMetaByRef ?? {};
  const upgByRef = new Map<string, ParetoComponentUpgradeDetail>(
    solution.upgrades.map((u) => [u.ref.trim().toLowerCase(), u])
  );

  const metaBadges: string[] = [
    `<span class="sg-badge sg-badge-info">当前方案: ${escapeHtml(solution.label)}</span>`,
    ...solution.objectiveTags.map(
      (t) =>
        `<span class="sg-badge ${objectiveBadgeClass(t)}">${escapeHtml(
          paretoObjectiveLabel(t)
        )}</span>`
    ),
    `<span class="sg-badge ${solution.passesAll ? "sg-badge-pass" : "sg-badge-fail"}">最差裕量 ${escapeHtml(
      fmtSigned(solution.worstMargin, 4)
    )}</span>`,
    `<span class="sg-badge sg-badge-neutral">BOM 增量 ${escapeHtml(
      fmtUsdDelta(solution.estimatedBomDeltaUsd)
    )} (${solution.relativeCostIndex.toFixed(2)}×)</span>`,
    `<span class="sg-badge sg-badge-neutral">ChangeSet: ${escapeHtml(solution.changeSet.id)}</span>`,
  ];
  if (solution.tradeoffNotes.length > 0) {
    metaBadges.push(
      `<span class="sg-badge sg-badge-neutral">${escapeHtml(solution.tradeoffNotes.join(" · "))}</span>`
    );
  }

  const rowsHtml = solution.changeSet.changes
    .map((ch) => {
      const upg = upgByRef.get(ch.ref.trim().toLowerCase());
      const meta = metaMap[ch.ref];
      const relPct = `${ch.relativeChange >= 0 ? "+" : ""}${(ch.relativeChange * 100).toFixed(2)}%`;
      const unitDelta = upg !== undefined ? fmtUsdDelta(upg.deltaUnitUsd) : "—";
      return `<tr>
        <td class="sg-mono"><strong>${escapeHtml(ch.ref)}</strong></td>
        <td class="sg-mono">${escapeHtml(ch.uniqueId)}</td>
        <td class="sg-mono">${escapeHtml(ch.originalRaw)} → <strong>${escapeHtml(
        ch.candidateFormatted
      )}</strong> <span class="sg-badge sg-badge-info">${escapeHtml(ch.series)}</span> <span class="sg-note">(${escapeHtml(
        relPct
      )})</span></td>
        <td class="sg-mono">${formatUpgradeSpecsCell(upg)}</td>
        <td class="sg-num">${escapeHtml(unitDelta)}</td>
        <td class="sg-mono">${renderParetoBomCell(ch, meta, upg)}</td>
      </tr>`;
    })
    .join("");

  return `<div class="sg-pareto-detail">
    <h3 class="sg-subhead">当前选中方案 ChangeSet 与 BOM 采购规格预览 (只读预览 · 零伪造料号)</h3>
    <div id="sg-pareto-detail-meta" class="sg-joint-meta-badges" style="margin-bottom:8px;">${metaBadges.join(
      ""
    )}</div>
    <div class="sg-table-wrap"><table class="sg-table">
      <thead>
        <tr>
          <th>Designator</th>
          <th>Unique ID</th>
          <th>参数值变更</th>
          <th>精度 / 介质 / 温漂升级</th>
          <th class="sg-num">估算单价增量</th>
          <th>BOM 采购规格与替换提示</th>
        </tr>
      </thead>
      <tbody id="sg-pareto-changeset-body">${
        rowsHtml || '<tr><td colspan="6" class="sg-empty">该方案无器件参数变更。</td></tr>'
      }</tbody>
    </table></div>
  </div>`;
}

/**
 * Renders the full `#pareto` interactive trade-off workbench section.
 */
export function renderParetoSection(
  pareto: ParetoOptimizationResult,
  sectionNumber: number,
  componentMetaByRef?: Readonly<Record<string, ReportComponentMeta>>
): string {
  const selected = resolveSelectedParetoSolution(pareto);
  const selectedId = selected?.id;
  const base = pareto.baselineReference;

  const frontierKpiCls =
    pareto.frontier.length > 0 ? "sg-kpi-pass" : "sg-kpi-fail";
  const marginKpiCls =
    selected && selected.passesAll ? "sg-kpi-pass" : "sg-kpi-fail";

  const kpiHtml = `<div class="sg-kpi-grid">
    <div class="sg-kpi ${frontierKpiCls}">
      <div class="sg-kpi-label">Pareto 前沿方案数</div>
      <div class="sg-kpi-value">${pareto.frontier.length} 套前沿 / ${pareto.feasibleCount} 可行</div>
      <div class="sg-kpi-sub">总评估 ${pareto.evaluatedCandidates} · 被支配 ${pareto.dominatedCount} · 不可行 ${pareto.infeasibleCount} · 未知拒收 ${pareto.unknownRejectedCount}${
    pareto.budgetExhausted ? " · 预算已满" : ""
  }</div>
    </div>
    <div class="sg-kpi ${marginKpiCls}">
      <div class="sg-kpi-label">最差裕量 (基线 → 推荐)</div>
      <div class="sg-kpi-value">${escapeHtml(fmtSigned(base.worstMargin, 4))} → ${escapeHtml(
    selected ? fmtSigned(selected.worstMargin, 4) : "n/a"
  )}</div>
      <div class="sg-kpi-sub">基线通过率 ${escapeHtml(fmtPct(base.passRate))}${
    base.safetyRadiusAlpha !== undefined ? ` (α*=${escapeHtml(fmtPct(base.safetyRadiusAlpha))})` : ""
  } → ${escapeHtml(selected ? `${selected.label} ${fmtPct(selected.passRate)}` : "无可行解")}${
    selected?.safetyRadiusAlpha !== undefined
      ? ` (α*=${escapeHtml(fmtPct(selected.safetyRadiusAlpha))})`
      : ""
  }</div>
    </div>
    <div class="sg-kpi sg-kpi-info">
      <div class="sg-kpi-label">推荐方案估算 BOM 增量</div>
      <div class="sg-kpi-value">${escapeHtml(
        selected ? fmtUsdDelta(selected.estimatedBomDeltaUsd) : "n/a"
      )} ${
    selected
      ? `<span class="sg-badge sg-badge-info">${selected.relativeCostIndex.toFixed(2)}×</span>`
      : ""
  }</div>
      <div class="sg-kpi-sub">基线受控器件组参考估算 ${escapeHtml(
        fmtUsd(base.baselineComponentGroupUsd)
      )} · 币种 ${escapeHtml(pareto.costBasis.currency)}</div>
    </div>
    <div class="sg-kpi sg-kpi-warn">
      <div class="sg-kpi-label">推荐目标 &amp; 改动规模</div>
      <div class="sg-kpi-value">${escapeHtml(
        selected ? `${selected.label} · ${selected.changeCount} 件` : "INFEASIBLE"
      )}</div>
      <div class="sg-kpi-sub">目标: ${escapeHtml(
        paretoObjectiveLabel(pareto.preferredObjective)
      )} (${escapeHtml(pareto.preferredObjective)}) · 精度+${selected?.precisionUpgradeCount ?? 0} · 介质+${
    selected?.dielectricUpgradeCount ?? 0
  } · 温漂+${selected?.tc1UpgradeCount ?? 0}</div>
    </div>
  </div>`;

  const costBannerHtml = `<div class="sg-pareto-banner sg-pareto-cost-banner">
    <div class="sg-pareto-banner-head">
      <strong>离线参考成本基准声明</strong>
      <span class="sg-badge sg-badge-neutral">${escapeHtml(pareto.costBasis.model)}</span>
      <span class="sg-badge sg-badge-neutral">${escapeHtml(pareto.costBasis.currency)}</span>
      ${
        pareto.costBasis.customOverridesApplied
          ? '<span class="sg-badge sg-badge-info">已应用自定义 costOverrides</span>'
          : '<span class="sg-badge sg-badge-neutral">默认离线参考单价表</span>'
      }
    </div>
    <div class="sg-pareto-banner-body">${escapeHtml(pareto.costBasis.disclaimer)}</div>
  </div>`;

  let valueOnlyHtml = "";
  if (pareto.valueOnlyDiagnosis) {
    const vd = pareto.valueOnlyDiagnosis;
    const bannerCls = vd.requiresSpecUpgradeOrMultiChange
      ? "sg-pareto-diag-warn"
      : "sg-pareto-diag-pass";
    const metaChips = [
      `仅改标称值评估 ${vd.evaluatedValueOnlyCount} 项`,
      `可行 ${vd.feasibleValueOnlyCount} 项`,
      ...(vd.bestValueOnlyPassRate !== undefined
        ? [`最高通过率 ${fmtPct(vd.bestValueOnlyPassRate)}`]
        : []),
      ...(vd.bestValueOnlyWorstMargin !== undefined
        ? [`最佳最差裕量 ${fmtSigned(vd.bestValueOnlyWorstMargin, 4)}`]
        : []),
    ].join(" · ");
    valueOnlyHtml = `<div class="sg-pareto-banner ${bannerCls}">
      <div class="sg-pareto-banner-head">
        <strong>仅调标称值诊断 (Value-Only Diagnosis)</strong>
        <span class="sg-badge ${
          vd.requiresSpecUpgradeOrMultiChange ? "sg-badge-warn" : "sg-badge-pass"
        }">${vd.requiresSpecUpgradeOrMultiChange ? "需规格升级或协同改动" : "仅改标称值存在可行解"}</span>
        <span class="sg-section-meta">${escapeHtml(metaChips)}</span>
      </div>
      <div class="sg-pareto-banner-body">${escapeHtml(vd.summary)}</div>
    </div>`;
  }

  const quickButtonsHtml =
    pareto.frontier.length > 0
      ? `<div class="sg-control-group">
          <span class="sg-control-label">切换方案:</span>
          ${pareto.frontier
            .map((sol) => {
              const isSelected = sol.id === selectedId;
              const primaryTag = sol.objectiveTags[0];
              const btnLabel = primaryTag
                ? `${sol.label} · ${paretoObjectiveLabel(primaryTag)}`
                : sol.label;
              return `<button type="button" class="sg-btn${
                isSelected ? " sg-btn-active" : ""
              }" data-pareto-select="${escapeHtml(sol.id)}" data-pareto-role="btn">${escapeHtml(
                btnLabel
              )}</button>`;
            })
            .join("")}
        </div>`
      : "";

  const metaParts = [
    `评估模式: ${pareto.evaluationMode}`,
    `前沿 ${pareto.frontier.length} 套`,
    `总候选 ${pareto.evaluatedCandidates}`,
    `首选目标: ${paretoObjectiveLabel(pareto.preferredObjective)}`,
  ];

  return `<section id="pareto" class="sg-section">
    <div class="sg-section-head">
      <h2 class="sg-section-title">${sectionNumber}. 多目标 Pareto 自动优化与方案权衡</h2>
      <div class="sg-section-meta">${escapeHtml(metaParts.join(" · "))}</div>
    </div>
    ${kpiHtml}
    ${costBannerHtml}
    ${valueOnlyHtml}
    <div class="sg-toolbar">
      <div class="sg-control-group">
        <span class="sg-control-label">坐标投影:</span>
        <button type="button" class="sg-btn sg-btn-active" data-pareto-axes="cost-margin">估算 BOM 成本增量 vs 最差裕量</button>
        <button type="button" class="sg-btn" data-pareto-axes="changes-margin">改动件数 vs 最差裕量</button>
      </div>
      ${quickButtonsHtml}
    </div>
    <div id="sg-pareto-chart" class="sg-chart-wrap">${renderParetoScatterSvg(pareto, {
      axisMode: "cost-margin",
      ...(selectedId !== undefined ? { selectedId } : {}),
    })}</div>
    <div id="sg-pareto-readout" class="sg-readout"><span class="sg-readout-muted">将鼠标移至散点查看各候选的成本增量、改动件数、通过率与最差裕量；点击前沿散点或方案 A/B/C 按钮/表格行联动切换 ChangeSet 与 BOM 规格。</span></div>
    ${renderParetoTradeoffTable(pareto, selectedId)}
    ${renderParetoSolutionDetail(selected, componentMetaByRef)}
  </section>`;
}
