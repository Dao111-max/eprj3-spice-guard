import { resolveProbeValues } from "../analysis/metrics.js";
import type {
  AnalysisResult,
  CaseEvaluation,
  LimitMetric,
  LimitSpec,
  MetricDistributionStats,
  ProbeWaveformBundle,
  SensitivityDirection,
  SensitivityRanking,
  SensitivityReplayConfirmation,
  WaveformAnalysisKind,
  WaveformEnvelope,
  WaveformThreshold,
  WaveformTrace,
} from "../core/index.js";
import type { CompiledNodeMap } from "../spice/compile.js";
import type { SpiceSimulationResult } from "../spice/types.js";
import { escapeHtml } from "./bundle.js";

export const DEFAULT_MAX_TRAN_PLOT_POINTS = 400;
export const DEFAULT_MAX_AC_PLOT_POINTS = 500;
export const DEFAULT_ENVELOPE_GRID_POINTS = 240;

const MIN_DB_MAGNITUDE = 1e-15;

function mapAxisDisplayLabel(label: string): string {
  switch (label) {
    case "Time":
      return "时间";
    case "Frequency":
      return "频率";
    case "Voltage":
      return "电压";
    case "Current":
      return "电流";
    case "Magnitude":
      return "Bode 幅值";
    case "Sweep":
      return "扫描变量";
    default:
      return label;
  }
}

export interface DownsampledSeriesResult {
  readonly x: readonly number[];
  readonly y: readonly number[];
  readonly secondary?: readonly number[];
  readonly downsampled: boolean;
}

export interface ExtractProbeTraceOptions {
  readonly nodeMap?: CompiledNodeMap;
  readonly caseId?: string;
  readonly label?: string;
  readonly status?: CaseEvaluation["status"];
  readonly temperatureC?: number;
  readonly supplyScale?: number;
  readonly loadOhm?: number;
  readonly worstMargin?: number;
  readonly maxPoints?: number;
}

export interface ExtractedProbeTrace {
  readonly probe: string;
  readonly analysis: WaveformAnalysisKind;
  readonly xLabel: string;
  readonly xUnit: string;
  readonly xScale: "linear" | "log";
  readonly yLabel: string;
  readonly yUnit: string;
  readonly rawPointCount: number;
  readonly downsampled: boolean;
  readonly rawX: readonly number[];
  readonly rawY: readonly number[];
  readonly rawPhaseDeg?: readonly number[];
  readonly trace: WaveformTrace;
}

export interface HistogramBin {
  readonly x0: number;
  readonly x1: number;
  readonly beforeCount: number;
  readonly afterCount?: number;
}

export interface HistogramChartData {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly unit?: string;
  readonly lsl?: number;
  readonly usl?: number;
  readonly before: MetricDistributionStats;
  readonly beforeSampleCount: number;
  readonly after?: MetricDistributionStats;
  readonly afterSampleCount?: number;
  readonly bins: readonly HistogramBin[];
  readonly maxBinCount: number;
}

export interface TornadoBarItem {
  readonly ref: string;
  readonly uniqueId?: string;
  readonly nets: readonly string[];
  readonly rank?: number;
  readonly combinedScore: number;
  readonly signedCombined: number;
  readonly oatAvailable: boolean;
  readonly oatDelta?: number;
  readonly oatNormalized?: number;
  readonly signedOatShare?: number;
  readonly oatDirection?: SensitivityDirection;
  readonly spearmanAvailable: boolean;
  readonly spearmanRho?: number;
  readonly spearmanDirection?: SensitivityDirection;
  readonly direction: SensitivityDirection;
  readonly tiedWith?: readonly string[];
  readonly rankConflict?: boolean;
}

export interface TornadoChartData {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly sampleCount: number;
  readonly oatPerturbationRatio?: number;
  readonly topCandidates: readonly string[];
  readonly hasRankConflict: boolean;
  readonly topReplayConfirmation?: SensitivityReplayConfirmation;
  readonly items: readonly TornadoBarItem[];
}

function roundPlotNumber(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value === 0) return 0;
  const rounded = Number(value.toPrecision(7));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizePhaseDeg(deg: number): number {
  let angle = deg;
  while (angle > 180) angle -= 360;
  while (angle < -180) angle += 360;
  return Object.is(angle, -0) ? 0 : angle;
}

function inferProbeYLabel(probe: string, analysis: WaveformAnalysisKind): { label: string; unit: string } {
  if (analysis === "ac") {
    return { label: "Magnitude", unit: "dB" };
  }
  const trimmed = probe.trim().toLowerCase();
  if (trimmed.startsWith("i(")) {
    return { label: "Current", unit: "A" };
  }
  return { label: "Voltage", unit: "V" };
}

function formatCaseLabel(caseEval: CaseEvaluation): string {
  const p = caseEval.parameters;
  const parts: string[] = [caseEval.id, `${p.temperatureC}°C`];
  if (p.supplyScale !== 1) {
    parts.push(`VDD×${roundPlotNumber(p.supplyScale)}`);
  }
  if (p.loadOhm !== undefined) {
    parts.push(`Rload=${roundPlotNumber(p.loadOhm)}Ω`);
  }
  return parts.join(" · ");
}

/**
 * Min-max bucket decimation preserving first/last endpoints and local extrema inside
 * every bucket in ascending X order so sharp edges and transient peaks are never clipped.
 */
export function downsampleRealSeries(
  x: readonly number[],
  y: readonly number[],
  maxPoints = DEFAULT_MAX_TRAN_PLOT_POINTS,
  secondary?: readonly number[]
): DownsampledSeriesResult {
  const n = Math.min(x.length, y.length, secondary ? secondary.length : Number.POSITIVE_INFINITY);
  if (n === 0) {
    return secondary !== undefined
      ? { x: [], y: [], secondary: [], downsampled: false }
      : { x: [], y: [], downsampled: false };
  }

  const limit = Math.max(4, Math.floor(maxPoints));
  if (n <= limit) {
    const outX = new Array<number>(n);
    const outY = new Array<number>(n);
    const outSec = secondary !== undefined ? new Array<number>(n) : undefined;
    for (let i = 0; i < n; i++) {
      outX[i] = roundPlotNumber(x[i]!);
      outY[i] = roundPlotNumber(y[i]!);
      if (outSec !== undefined) {
        outSec[i] = roundPlotNumber(secondary![i]!);
      }
    }
    return outSec !== undefined
      ? { x: outX, y: outY, secondary: outSec, downsampled: false }
      : { x: outX, y: outY, downsampled: false };
  }

  const interiorCount = n - 2;
  const bucketCount = Math.max(1, Math.floor((limit - 2) / 2));
  const selectedIndices: number[] = [0];

  for (let b = 0; b < bucketCount; b++) {
    const start = 1 + Math.floor((b * interiorCount) / bucketCount);
    const end = 1 + Math.floor(((b + 1) * interiorCount) / bucketCount);
    if (start >= end) continue;

    let minIdx = start;
    let maxIdx = start;
    let minVal = y[start]!;
    let maxVal = y[start]!;

    for (let i = start + 1; i < end; i++) {
      const val = y[i]!;
      if (val < minVal) {
        minVal = val;
        minIdx = i;
      }
      if (val > maxVal) {
        maxVal = val;
        maxIdx = i;
      }
    }

    if (minIdx === maxIdx) {
      selectedIndices.push(minIdx);
    } else if (minIdx < maxIdx) {
      selectedIndices.push(minIdx, maxIdx);
    } else {
      selectedIndices.push(maxIdx, minIdx);
    }
  }

  selectedIndices.push(n - 1);

  const outX: number[] = [];
  const outY: number[] = [];
  const outSec: number[] | undefined = secondary !== undefined ? [] : undefined;
  let lastIdx = -1;
  for (const idx of selectedIndices) {
    if (idx === lastIdx) continue;
    lastIdx = idx;
    outX.push(roundPlotNumber(x[idx]!));
    outY.push(roundPlotNumber(y[idx]!));
    if (outSec !== undefined) {
      outSec.push(roundPlotNumber(secondary![idx]!));
    }
  }

  return outSec !== undefined
    ? { x: outX, y: outY, secondary: outSec, downsampled: true }
    : { x: outX, y: outY, downsampled: true };
}

/**
 * Extracts a plot-ready (and optionally downsampled) waveform trace for `probe` directly from
 * a raw `SpiceSimulationResult`, supporting `.tran`, `.ac` (dB + phase deg), `.dc`, and `.op`.
 * Never mutates `simResult`; metrics remain strictly computed on raw waveforms.
 */
export function extractProbeTrace(
  simResult: SpiceSimulationResult,
  probe: string,
  options: ExtractProbeTraceOptions = {}
): ExtractedProbeTrace | undefined {
  const resolved = resolveProbeValues(simResult, probe, options.nodeMap);
  if (!resolved.ok) {
    return undefined;
  }

  const analysis: WaveformAnalysisKind = resolved.analysis;
  const { label: yLabel, unit: yUnit } = inferProbeYLabel(probe, analysis);
  const caseId = options.caseId ?? "nominal";
  const label = options.label ?? caseId;

  if (resolved.dataType === "complex") {
    const freqs = resolved.axis;
    if (!freqs || freqs.length !== resolved.values.length || freqs.length === 0) {
      return undefined;
    }
    const rawX = [...freqs];
    const rawY = new Array<number>(resolved.values.length);
    const rawPhaseDeg = new Array<number>(resolved.values.length);
    for (let i = 0; i < resolved.values.length; i++) {
      const c = resolved.values[i]!;
      const mag = Math.hypot(c.real, c.img);
      rawY[i] = 20 * Math.log10(Math.max(mag, MIN_DB_MAGNITUDE));
      rawPhaseDeg[i] = normalizePhaseDeg((Math.atan2(c.img, c.real) * 180) / Math.PI);
    }

    const decimated = downsampleRealSeries(
      rawX,
      rawY,
      options.maxPoints ?? DEFAULT_MAX_AC_PLOT_POINTS,
      rawPhaseDeg
    );

    const trace: WaveformTrace = {
      caseId,
      label,
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.temperatureC !== undefined ? { temperatureC: options.temperatureC } : {}),
      ...(options.supplyScale !== undefined ? { supplyScale: options.supplyScale } : {}),
      ...(options.loadOhm !== undefined ? { loadOhm: options.loadOhm } : {}),
      ...(options.worstMargin !== undefined ? { worstMargin: options.worstMargin } : {}),
      x: decimated.x,
      y: decimated.y,
      ...(decimated.secondary !== undefined ? { phaseDeg: decimated.secondary } : {}),
    };

    return {
      probe,
      analysis,
      xLabel: "Frequency",
      xUnit: "Hz",
      xScale: "log",
      yLabel,
      yUnit,
      rawPointCount: rawX.length,
      downsampled: decimated.downsampled,
      rawX,
      rawY,
      rawPhaseDeg,
      trace,
    };
  }

  // Real-valued (.tran, .dc, .op)
  const rawY = [...resolved.values];
  const rawX =
    resolved.axis && resolved.axis.length === rawY.length
      ? [...resolved.axis]
      : rawY.map((_, idx) => idx);
  if (rawX.length === 0) {
    return undefined;
  }

  const xLabel =
    analysis === "tran" ? "Time" : analysis === "dc" ? "Sweep" : "Point";
  const xUnit = analysis === "tran" ? "s" : "";
  const decimated = downsampleRealSeries(
    rawX,
    rawY,
    options.maxPoints ?? DEFAULT_MAX_TRAN_PLOT_POINTS
  );

  const trace: WaveformTrace = {
    caseId,
    label,
    ...(options.status !== undefined ? { status: options.status } : {}),
    ...(options.temperatureC !== undefined ? { temperatureC: options.temperatureC } : {}),
    ...(options.supplyScale !== undefined ? { supplyScale: options.supplyScale } : {}),
    ...(options.loadOhm !== undefined ? { loadOhm: options.loadOhm } : {}),
    ...(options.worstMargin !== undefined ? { worstMargin: options.worstMargin } : {}),
    x: decimated.x,
    y: decimated.y,
  };

  return {
    probe,
    analysis,
    xLabel,
    xUnit,
    xScale: "linear",
    yLabel,
    yUnit,
    rawPointCount: rawX.length,
    downsampled: decimated.downsampled,
    rawX,
    rawY,
    trace,
  };
}

function interpolateSeriesAt(
  xs: readonly number[],
  ys: readonly number[],
  targetX: number,
  isLog: boolean
): number {
  const n = xs.length;
  if (n === 0) return Number.NaN;
  if (n === 1 || targetX <= xs[0]!) return ys[0]!;
  if (targetX >= xs[n - 1]!) return ys[n - 1]!;

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (xs[mid]! <= targetX) lo = mid;
    else hi = mid;
  }
  const x0 = xs[lo]!;
  const x1 = xs[hi]!;
  const y0 = ys[lo]!;
  const y1 = ys[hi]!;
  if (x1 === x0) return y0;
  const frac = isLog
    ? (Math.log10(targetX) - Math.log10(x0)) / (Math.log10(x1) - Math.log10(x0))
    : (targetX - x0) / (x1 - x0);
  return y0 + frac * (y1 - y0);
}

function gridsMatchExactly(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    const tol = Math.max(1e-12, Math.abs(va) * 1e-9);
    if (Math.abs(va - vb) > tol) return false;
  }
  return true;
}

export interface CornerEnvelopeAccumulatorOptions {
  readonly maxTranPoints?: number;
  readonly maxAcPoints?: number;
  readonly envelopePoints?: number;
}

/**
 * Streaming, concurrency-order-invariant accumulator for a single probe across
 * nominal and corner simulations.
 *
 * - Envelope min/max updates are strictly commutative & associative (invariant to corner order).
 * - Worst-corner selection deterministically ranks by `(worstMargin asc, index asc)`.
 * - Keeps O(1) memory per probe regardless of corner count.
 */
export class CornerEnvelopeAccumulator {
  public readonly probe: string;
  private readonly thresholds: readonly WaveformThreshold[];
  private readonly maxTranPoints: number;
  private readonly maxAcPoints: number;
  private readonly envelopePoints: number;

  private meta?: {
    analysis: WaveformAnalysisKind;
    xLabel: string;
    xUnit: string;
    xScale: "linear" | "log";
    yLabel: string;
    yUnit: string;
    rawPointCount: number;
    downsampled: boolean;
  };
  private nominalTrace?: WaveformTrace;
  private worstCornerTrace?: WaveformTrace;
  private worstCornerRank?: {
    hasMargin: boolean;
    worstMargin: number;
    statusPriority: number;
    index: number;
  };

  private gridX?: number[];
  private envMin?: number[];
  private envMax?: number[];
  private envPhaseMin?: number[];
  private envPhaseMax?: number[];
  private cornerCount = 0;

  public constructor(
    probe: string,
    thresholds: readonly WaveformThreshold[] = [],
    options: CornerEnvelopeAccumulatorOptions = {}
  ) {
    this.probe = probe;
    this.thresholds = thresholds;
    this.maxTranPoints = options.maxTranPoints ?? DEFAULT_MAX_TRAN_PLOT_POINTS;
    this.maxAcPoints = options.maxAcPoints ?? DEFAULT_MAX_AC_PLOT_POINTS;
    this.envelopePoints = Math.max(8, Math.floor(options.envelopePoints ?? DEFAULT_ENVELOPE_GRID_POINTS));
  }

  private ensureGridInitialized(extracted: ExtractedProbeTrace): void {
    if (this.meta === undefined) {
      this.meta = {
        analysis: extracted.analysis,
        xLabel: extracted.xLabel,
        xUnit: extracted.xUnit,
        xScale: extracted.xScale,
        yLabel: extracted.yLabel,
        yUnit: extracted.yUnit,
        rawPointCount: extracted.rawPointCount,
        downsampled: extracted.downsampled,
      };
    }

    if (this.gridX !== undefined || extracted.rawX.length === 0) {
      return;
    }

    const rawX = extracted.rawX;
    const isLog = extracted.xScale === "log";
    if (rawX.length <= this.envelopePoints || (isLog && rawX.length <= this.maxAcPoints)) {
      this.gridX = [...rawX];
    } else {
      const xMin = rawX[0]!;
      const xMax = rawX[rawX.length - 1]!;
      const grid = new Array<number>(this.envelopePoints);
      if (isLog && xMin > 0 && xMax > xMin) {
        const log0 = Math.log10(xMin);
        const log1 = Math.log10(xMax);
        for (let i = 0; i < this.envelopePoints; i++) {
          const frac = i / (this.envelopePoints - 1);
          grid[i] = 10 ** (log0 + frac * (log1 - log0));
        }
      } else {
        for (let i = 0; i < this.envelopePoints; i++) {
          const frac = i / (this.envelopePoints - 1);
          grid[i] = xMin + frac * (xMax - xMin);
        }
      }
      this.gridX = grid;
    }

    const len = this.gridX.length;
    this.envMin = new Array<number>(len).fill(Number.POSITIVE_INFINITY);
    this.envMax = new Array<number>(len).fill(Number.NEGATIVE_INFINITY);
    if (extracted.rawPhaseDeg !== undefined) {
      this.envPhaseMin = new Array<number>(len).fill(Number.POSITIVE_INFINITY);
      this.envPhaseMax = new Array<number>(len).fill(Number.NEGATIVE_INFINITY);
    }
  }

  private foldIntoEnvelope(
    rawX: readonly number[],
    rawY: readonly number[],
    isLog: boolean,
    rawPhaseDeg?: readonly number[]
  ): void {
    const gridX = this.gridX;
    const envMin = this.envMin;
    const envMax = this.envMax;
    if (!gridX || !envMin || !envMax || rawX.length === 0) {
      return;
    }

    const len = gridX.length;
    if (gridsMatchExactly(gridX, rawX)) {
      for (let i = 0; i < len; i++) {
        const yv = rawY[i]!;
        if (yv < envMin[i]!) envMin[i] = yv;
        if (yv > envMax[i]!) envMax[i] = yv;
        if (rawPhaseDeg && this.envPhaseMin && this.envPhaseMax) {
          const pv = rawPhaseDeg[i]!;
          if (pv < this.envPhaseMin[i]!) this.envPhaseMin[i] = pv;
          if (pv > this.envPhaseMax[i]!) this.envPhaseMax[i] = pv;
        }
      }
      return;
    }

    // 1. Fold exact interpolated values at every grid vertex
    for (let i = 0; i < len; i++) {
      const gx = gridX[i]!;
      const yv = interpolateSeriesAt(rawX, rawY, gx, isLog);
      if (Number.isFinite(yv)) {
        if (yv < envMin[i]!) envMin[i] = yv;
        if (yv > envMax[i]!) envMax[i] = yv;
      }
      if (rawPhaseDeg && this.envPhaseMin && this.envPhaseMax) {
        const pv = interpolateSeriesAt(rawX, rawPhaseDeg, gx, isLog);
        if (Number.isFinite(pv)) {
          if (pv < this.envPhaseMin[i]!) this.envPhaseMin[i] = pv;
          if (pv > this.envPhaseMax[i]!) this.envPhaseMax[i] = pv;
        }
      }
    }

    // 2. Fold every interior raw corner point into its nearest grid bin so fast spikes/glitches are strictly bounded
    if (len >= 2) {
      const x0 = gridX[0]!;
      const xLast = gridX[len - 1]!;
      const log0 = isLog && x0 > 0 ? Math.log10(x0) : 0;
      const logSpan = isLog && x0 > 0 && xLast > x0 ? Math.log10(xLast) - log0 : 1;
      const linSpan = xLast - x0;

      for (let j = 0; j < rawX.length; j++) {
        const rx = rawX[j]!;
        const ry = rawY[j]!;
        if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
        if (rx < x0 || rx > xLast) continue;
        const frac = isLog
          ? rx > 0 && logSpan > 0
            ? (Math.log10(rx) - log0) / logSpan
            : 0
          : linSpan > 0
            ? (rx - x0) / linSpan
            : 0;
        const binIdx = Math.max(0, Math.min(len - 1, Math.round(frac * (len - 1))));
        if (ry < envMin[binIdx]!) envMin[binIdx] = ry;
        if (ry > envMax[binIdx]!) envMax[binIdx] = ry;
        if (rawPhaseDeg && this.envPhaseMin && this.envPhaseMax) {
          const rp = rawPhaseDeg[j]!;
          if (Number.isFinite(rp)) {
            if (rp < this.envPhaseMin[binIdx]!) this.envPhaseMin[binIdx] = rp;
            if (rp > this.envPhaseMax[binIdx]!) this.envPhaseMax[binIdx] = rp;
          }
        }
      }
    }
  }

  private isWorseCorner(caseEval: CaseEvaluation): boolean {
    const hasMargin = caseEval.worstMargin !== undefined && Number.isFinite(caseEval.worstMargin);
    const worstMargin = hasMargin ? caseEval.worstMargin! : Number.POSITIVE_INFINITY;
    const statusPriority = caseEval.status === "fail" ? 0 : caseEval.status === "unknown" ? 1 : 2;
    const cur = this.worstCornerRank;
    if (!cur) return true;
    if (hasMargin && cur.hasMargin) {
      if (worstMargin !== cur.worstMargin) return worstMargin < cur.worstMargin;
      return caseEval.index < cur.index;
    }
    if (hasMargin !== cur.hasMargin) return hasMargin;
    if (statusPriority !== cur.statusPriority) return statusPriority < cur.statusPriority;
    return caseEval.index < cur.index;
  }

  public recordNominal(
    caseEval: CaseEvaluation,
    simResult: SpiceSimulationResult,
    nodeMap?: CompiledNodeMap
  ): void {
    const maxPts = simResult.analysis === "ac" ? this.maxAcPoints : this.maxTranPoints;
    const extracted = extractProbeTrace(simResult, this.probe, {
      ...(nodeMap !== undefined ? { nodeMap } : {}),
      caseId: caseEval.id,
      label: formatCaseLabel(caseEval),
      status: caseEval.status,
      temperatureC: caseEval.parameters.temperatureC,
      supplyScale: caseEval.parameters.supplyScale,
      ...(caseEval.parameters.loadOhm !== undefined ? { loadOhm: caseEval.parameters.loadOhm } : {}),
      ...(caseEval.worstMargin !== undefined ? { worstMargin: caseEval.worstMargin } : {}),
      maxPoints: maxPts,
    });
    if (!extracted) return;
    this.ensureGridInitialized(extracted);
    this.nominalTrace = extracted.trace;
  }

  public recordCorner(
    caseEval: CaseEvaluation,
    simResult: SpiceSimulationResult,
    nodeMap?: CompiledNodeMap
  ): void {
    const maxPts = simResult.analysis === "ac" ? this.maxAcPoints : this.maxTranPoints;
    const extracted = extractProbeTrace(simResult, this.probe, {
      ...(nodeMap !== undefined ? { nodeMap } : {}),
      caseId: caseEval.id,
      label: formatCaseLabel(caseEval),
      status: caseEval.status,
      temperatureC: caseEval.parameters.temperatureC,
      supplyScale: caseEval.parameters.supplyScale,
      ...(caseEval.parameters.loadOhm !== undefined ? { loadOhm: caseEval.parameters.loadOhm } : {}),
      ...(caseEval.worstMargin !== undefined ? { worstMargin: caseEval.worstMargin } : {}),
      maxPoints: maxPts,
    });
    if (!extracted) return;

    this.ensureGridInitialized(extracted);
    this.foldIntoEnvelope(
      extracted.rawX,
      extracted.rawY,
      extracted.xScale === "log",
      extracted.rawPhaseDeg
    );
    this.cornerCount += 1;

    if (this.isWorseCorner(caseEval)) {
      const hasMargin = caseEval.worstMargin !== undefined && Number.isFinite(caseEval.worstMargin);
      this.worstCornerRank = {
        hasMargin,
        worstMargin: hasMargin ? caseEval.worstMargin! : Number.POSITIVE_INFINITY,
        statusPriority: caseEval.status === "fail" ? 0 : caseEval.status === "unknown" ? 1 : 2,
        index: caseEval.index,
      };
      this.worstCornerTrace = extracted.trace;
    }
  }

  public finalize(): ProbeWaveformBundle | undefined {
    if (!this.meta || (!this.nominalTrace && !this.worstCornerTrace)) {
      return undefined;
    }

    let envelope: WaveformEnvelope | undefined;
    if (
      this.cornerCount > 0 &&
      this.gridX &&
      this.envMin &&
      this.envMax &&
      this.envMin.every(Number.isFinite) &&
      this.envMax.every(Number.isFinite)
    ) {
      const hasPhaseEnv =
        this.envPhaseMin !== undefined &&
        this.envPhaseMax !== undefined &&
        this.envPhaseMin.every(Number.isFinite) &&
        this.envPhaseMax.every(Number.isFinite);
      envelope = {
        cornerCount: this.cornerCount,
        x: this.gridX.map(roundPlotNumber),
        yMin: this.envMin.map(roundPlotNumber),
        yMax: this.envMax.map(roundPlotNumber),
        ...(hasPhaseEnv
          ? {
              phaseMinDeg: this.envPhaseMin!.map(roundPlotNumber),
              phaseMaxDeg: this.envPhaseMax!.map(roundPlotNumber),
            }
          : {}),
      };
    }

    return {
      probe: this.probe,
      analysis: this.meta.analysis,
      xLabel: this.meta.xLabel,
      xUnit: this.meta.xUnit,
      xScale: this.meta.xScale,
      yLabel: this.meta.yLabel,
      yUnit: this.meta.yUnit,
      rawPointCount: this.meta.rawPointCount,
      downsampled: this.meta.downsampled,
      ...(this.nominalTrace !== undefined ? { nominal: this.nominalTrace } : {}),
      ...(this.worstCornerTrace !== undefined ? { worstCorner: this.worstCornerTrace } : {}),
      ...(envelope !== undefined ? { envelope } : {}),
      thresholds: this.thresholds,
    };
  }
}

function buildThresholdsByProbe(limits: readonly LimitSpec[]): ReadonlyMap<string, WaveformThreshold[]> {
  const byProbe = new Map<string, WaveformThreshold[]>();
  const canonicalProbeByLower = new Map<string, string>();

  for (let i = 0; i < limits.length; i++) {
    const lim = limits[i]!;
    const trimmed = lim.probe.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    const canonicalProbe = canonicalProbeByLower.get(key) ?? trimmed;
    if (!canonicalProbeByLower.has(key)) {
      canonicalProbeByLower.set(key, canonicalProbe);
      byProbe.set(canonicalProbe, []);
    }
    const metric: LimitMetric = lim.metric ?? "value";
    const min = lim.minV ?? lim.min;
    const max = lim.maxV ?? lim.max;
    const threshold: WaveformThreshold = {
      limitId: lim.id?.trim() || `${canonicalProbe}:${metric}`,
      metric,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(lim.unit !== undefined ? { unit: lim.unit } : {}),
      ...(lim.atS !== undefined ? { atS: lim.atS } : {}),
      ...(lim.atHz !== undefined ? { atHz: lim.atHz } : {}),
      ...(lim.windowStartS !== undefined ? { windowStartS: lim.windowStartS } : {}),
      ...(lim.windowEndS !== undefined ? { windowEndS: lim.windowEndS } : {}),
      ...(lim.description !== undefined ? { description: lim.description } : {}),
    };
    byProbe.get(canonicalProbe)!.push(threshold);
  }
  return byProbe;
}

/**
 * Multi-probe waveform collector for `analyzeProject`, wrapping one
 * `CornerEnvelopeAccumulator` per distinct limit probe in deterministic order.
 */
export class AnalysisWaveformCollector {
  private readonly accumulators: CornerEnvelopeAccumulator[];

  public constructor(limits: readonly LimitSpec[], options?: CornerEnvelopeAccumulatorOptions) {
    const byProbe = buildThresholdsByProbe(limits);
    this.accumulators = [];
    for (const [probe, thresholds] of byProbe.entries()) {
      this.accumulators.push(new CornerEnvelopeAccumulator(probe, thresholds, options));
    }
  }

  public recordNominal(
    caseEval: CaseEvaluation,
    simResult: SpiceSimulationResult,
    nodeMap?: CompiledNodeMap
  ): void {
    for (const acc of this.accumulators) {
      acc.recordNominal(caseEval, simResult, nodeMap);
    }
  }

  public recordCorner(
    caseEval: CaseEvaluation,
    simResult: SpiceSimulationResult,
    nodeMap?: CompiledNodeMap
  ): void {
    for (const acc of this.accumulators) {
      acc.recordCorner(caseEval, simResult, nodeMap);
    }
  }

  public finalize(): readonly ProbeWaveformBundle[] {
    const bundles: ProbeWaveformBundle[] = [];
    for (const acc of this.accumulators) {
      const b = acc.finalize();
      if (b) bundles.push(b);
    }
    return bundles;
  }
}

/**
 * Builds deterministic histogram bins (shared bin edges when comparing Before & After
 * Monte Carlo distributions).
 */
export function buildHistogramData(params: {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly unit?: string;
  readonly lsl?: number;
  readonly usl?: number;
  readonly beforeStats: MetricDistributionStats;
  readonly beforeValues: readonly number[];
  readonly afterStats?: MetricDistributionStats;
  readonly afterValues?: readonly number[];
  readonly binCount?: number;
}): HistogramChartData {
  const validBefore = params.beforeValues.filter(Number.isFinite);
  const validAfter = (params.afterValues ?? []).filter(Number.isFinite);
  const combined = [...validBefore, ...validAfter];

  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (const v of combined) {
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    minVal = params.beforeStats.min ?? params.lsl ?? 0;
    maxVal = params.beforeStats.max ?? params.usl ?? minVal + 1;
  }
  if (minVal === maxVal) {
    const pad = Math.abs(minVal) * 0.05 || 0.5;
    minVal -= pad;
    maxVal += pad;
  }

  const n = Math.max(validBefore.length, validAfter.length, 1);
  const autoBins = Math.max(8, Math.min(24, Math.ceil(Math.sqrt(n))));
  const binCount = Math.max(4, Math.min(40, params.binCount ?? autoBins));
  const width = (maxVal - minVal) / binCount;

  const beforeCounts = new Array<number>(binCount).fill(0);
  const afterCounts = params.afterStats ? new Array<number>(binCount).fill(0) : undefined;

  for (const v of validBefore) {
    const idx = Math.max(0, Math.min(binCount - 1, Math.floor((v - minVal) / width)));
    beforeCounts[idx] = (beforeCounts[idx] ?? 0) + 1;
  }
  if (afterCounts) {
    for (const v of validAfter) {
      const idx = Math.max(0, Math.min(binCount - 1, Math.floor((v - minVal) / width)));
      afterCounts[idx] = (afterCounts[idx] ?? 0) + 1;
    }
  }

  let maxBinCount = 1;
  const bins: HistogramBin[] = [];
  for (let i = 0; i < binCount; i++) {
    const bc = beforeCounts[i] ?? 0;
    const ac = afterCounts ? afterCounts[i] ?? 0 : undefined;
    if (bc > maxBinCount) maxBinCount = bc;
    if (ac !== undefined && ac > maxBinCount) maxBinCount = ac;
    bins.push({
      x0: roundPlotNumber(minVal + i * width),
      x1: roundPlotNumber(i === binCount - 1 ? maxVal : minVal + (i + 1) * width),
      beforeCount: bc,
      ...(ac !== undefined ? { afterCount: ac } : {}),
    });
  }

  const lsl = params.lsl ?? params.beforeStats.cpk.lsl;
  const usl = params.usl ?? params.beforeStats.cpk.usl;

  return {
    limitId: params.limitId,
    probe: params.probe,
    metric: params.metric,
    ...(params.unit !== undefined ? { unit: params.unit } : {}),
    ...(lsl !== undefined ? { lsl } : {}),
    ...(usl !== undefined ? { usl } : {}),
    before: params.beforeStats,
    beforeSampleCount: validBefore.length,
    ...(params.afterStats !== undefined
      ? { after: params.afterStats, afterSampleCount: validAfter.length }
      : {}),
    bins,
    maxBinCount,
  };
}

function collectCaseMetricValues(cases: readonly CaseEvaluation[], limitId: string): {
  values: number[];
  lsl?: number;
  usl?: number;
} {
  const values: number[] = [];
  let lsl: number | undefined;
  let usl: number | undefined;
  for (const c of cases) {
    const lim = c.limits.find((l) => l.limitId === limitId);
    if (!lim) continue;
    if (lsl === undefined && lim.min !== undefined) lsl = lim.min;
    if (usl === undefined && lim.max !== undefined) usl = lim.max;
    if (lim.measuredValue !== undefined && Number.isFinite(lim.measuredValue)) {
      values.push(lim.measuredValue);
    }
  }
  return {
    values,
    ...(lsl !== undefined ? { lsl } : {}),
    ...(usl !== undefined ? { usl } : {}),
  };
}

export function buildHistogramsFromResults(
  before: AnalysisResult,
  after?: AnalysisResult
): readonly HistogramChartData[] {
  const mc = before.monteCarlo;
  if (!mc || mc.metrics.length === 0) {
    return [];
  }

  return mc.metrics.map((metric) => {
    const beforeCollected = collectCaseMetricValues(mc.cases, metric.limitId);
    const afterMetric = after?.monteCarlo?.metrics.find((m) => m.limitId === metric.limitId);
    const afterCollected =
      after?.monteCarlo && afterMetric
        ? collectCaseMetricValues(after.monteCarlo.cases, metric.limitId)
        : undefined;

    return buildHistogramData({
      limitId: metric.limitId,
      probe: metric.probe,
      metric: metric.metric,
      ...(metric.unit !== undefined ? { unit: metric.unit } : {}),
      ...(beforeCollected.lsl !== undefined ? { lsl: beforeCollected.lsl } : {}),
      ...(beforeCollected.usl !== undefined ? { usl: beforeCollected.usl } : {}),
      beforeStats: metric,
      beforeValues: beforeCollected.values,
      ...(afterMetric !== undefined && afterCollected !== undefined
        ? { afterStats: afterMetric, afterValues: afterCollected.values }
        : {}),
    });
  });
}

function directionSign(dir: SensitivityDirection | undefined): number {
  if (dir === "positive") return 1;
  if (dir === "negative") return -1;
  return 0;
}

export function buildTornadoData(ranking: SensitivityRanking): TornadoChartData {
  let maxOat = 0;
  for (const e of ranking.entries) {
    if (e.oatAvailable && e.oatNormalized !== undefined && e.oatNormalized > maxOat) {
      maxOat = e.oatNormalized;
    }
  }

  const items: TornadoBarItem[] = ranking.entries.map((entry) => {
    const direction: SensitivityDirection =
      entry.oatDirection ?? entry.spearmanDirection ?? "zero";
    const combinedScore = entry.combinedScore ?? 0;
    const signedCombined = roundPlotNumber(combinedScore * directionSign(direction));
    const signedOatShare =
      entry.oatAvailable && entry.oatNormalized !== undefined
        ? roundPlotNumber(
            (maxOat > 0 ? entry.oatNormalized / maxOat : 0) * directionSign(entry.oatDirection)
          )
        : undefined;

    return {
      ref: entry.ref,
      ...(entry.uniqueId !== undefined ? { uniqueId: entry.uniqueId } : {}),
      nets: entry.nets,
      ...(entry.rank !== undefined ? { rank: entry.rank } : {}),
      combinedScore: roundPlotNumber(combinedScore),
      signedCombined,
      oatAvailable: entry.oatAvailable,
      ...(entry.oatDelta !== undefined ? { oatDelta: entry.oatDelta } : {}),
      ...(entry.oatNormalized !== undefined ? { oatNormalized: entry.oatNormalized } : {}),
      ...(signedOatShare !== undefined ? { signedOatShare } : {}),
      ...(entry.oatDirection !== undefined ? { oatDirection: entry.oatDirection } : {}),
      spearmanAvailable: entry.spearmanAvailable,
      ...(entry.spearmanRho !== undefined ? { spearmanRho: entry.spearmanRho } : {}),
      ...(entry.spearmanDirection !== undefined ? { spearmanDirection: entry.spearmanDirection } : {}),
      direction,
      ...(entry.tiedWith !== undefined ? { tiedWith: entry.tiedWith } : {}),
      ...(entry.rankConflict !== undefined ? { rankConflict: entry.rankConflict } : {}),
    };
  });

  return {
    limitId: ranking.limitId,
    probe: ranking.probe,
    metric: ranking.metric,
    sampleCount: ranking.sampleCount,
    ...(ranking.oatPerturbationRatio !== undefined
      ? { oatPerturbationRatio: ranking.oatPerturbationRatio }
      : {}),
    topCandidates: ranking.topCandidates,
    hasRankConflict: ranking.hasRankConflict,
    ...(ranking.topReplayConfirmation !== undefined
      ? { topReplayConfirmation: ranking.topReplayConfirmation }
      : {}),
    items,
  };
}

export function buildTornadosFromResult(result: AnalysisResult): readonly TornadoChartData[] {
  return result.sensitivity.map(buildTornadoData);
}

function fmtAxisNum(v: number, digits = 4): string {
  if (!Number.isFinite(v)) return "n/a";
  if (v === 0) return "0";
  const abs = Math.abs(v);
  if (abs >= 1e5 || abs < 1e-3) {
    return v.toExponential(Math.max(1, digits - 1));
  }
  return Number(v.toPrecision(Math.max(2, digits))).toString();
}

function fmtEngAxis(v: number, unit: string): string {
  if (!Number.isFinite(v)) return "n/a";
  const abs = Math.abs(v);
  if (unit === "Hz") {
    if (abs >= 1e6) return `${fmtAxisNum(v / 1e6)} MHz`;
    if (abs >= 1e3) return `${fmtAxisNum(v / 1e3)} kHz`;
    return `${fmtAxisNum(v)} Hz`;
  }
  if (unit === "s") {
    if (abs > 0 && abs < 1e-6) return `${fmtAxisNum(v * 1e9)} ns`;
    if (abs > 0 && abs < 1e-3) return `${fmtAxisNum(v * 1e6)} us`;
    if (abs > 0 && abs < 1) return `${fmtAxisNum(v * 1e3)} ms`;
    return `${fmtAxisNum(v)} s`;
  }
  return unit ? `${fmtAxisNum(v)} ${unit}` : fmtAxisNum(v);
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

function computeLogTicks(minVal: number, maxVal: number): number[] {
  const lo = Math.floor(Math.log10(Math.max(minVal, 1e-12)));
  const hi = Math.ceil(Math.log10(Math.max(maxVal, 1e-11)));
  const ticks: number[] = [];
  for (let p = lo; p <= hi; p++) {
    const v = 10 ** p;
    if (v >= minVal * 0.999 && v <= maxVal * 1.001) ticks.push(v);
  }
  return ticks.length >= 2 ? ticks : [minVal, maxVal];
}

function polylinePoints(
  xs: readonly number[],
  ys: readonly number[],
  mapX: (x: number) => number,
  mapY: (y: number) => number
): string {
  const pts: string[] = [];
  const n = Math.min(xs.length, ys.length);
  for (let i = 0; i < n; i++) {
    const px = mapX(xs[i]!);
    const py = mapY(ys[i]!);
    if (Number.isFinite(px) && Number.isFinite(py)) {
      pts.push(`${px.toFixed(1)},${py.toFixed(1)}`);
    }
  }
  return pts.join(" ");
}

function envelopePolygonPoints(
  xs: readonly number[],
  yMin: readonly number[],
  yMax: readonly number[],
  mapX: (x: number) => number,
  mapY: (y: number) => number
): string {
  const top: string[] = [];
  const bot: string[] = [];
  const n = Math.min(xs.length, yMin.length, yMax.length);
  for (let i = 0; i < n; i++) {
    const px = mapX(xs[i]!);
    const pyTop = mapY(yMax[i]!);
    const pyBot = mapY(yMin[i]!);
    if (Number.isFinite(px) && Number.isFinite(pyTop) && Number.isFinite(pyBot)) {
      top.push(`${px.toFixed(1)},${pyTop.toFixed(1)}`);
      bot.push(`${px.toFixed(1)},${pyBot.toFixed(1)}`);
    }
  }
  bot.reverse();
  return [...top, ...bot].join(" ");
}

/**
 * Renders a deterministic SSR HTML5 inline `<svg>` multi-corner waveform envelope chart
 * (zero `xmlns` attribute, strictly escaped text). Supports `.tran`, `.ac` Bode (dB + Phase),
 * and `.dc`/`.op`.
 */
export function renderWaveformSvg(
  bundle: ProbeWaveformBundle,
  afterBundle?: ProbeWaveformBundle
): string {
  const isAc = bundle.analysis === "ac";
  const isLog = bundle.xScale === "log";
  const hasPhase =
    isAc &&
    ((bundle.nominal?.phaseDeg?.length ?? 0) > 0 ||
      (bundle.worstCorner?.phaseDeg?.length ?? 0) > 0);

  let xMin = Number.POSITIVE_INFINITY;
  let xMax = Number.NEGATIVE_INFINITY;
  let yMin = Number.POSITIVE_INFINITY;
  let yMax = Number.NEGATIVE_INFINITY;

  const scan = (xs?: readonly number[], ys?: readonly number[]): void => {
    if (!xs || !ys) return;
    const n = Math.min(xs.length, ys.length);
    for (let i = 0; i < n; i++) {
      const xv = xs[i]!;
      const yv = ys[i]!;
      if (Number.isFinite(xv) && (!isLog || xv > 0)) {
        if (xv < xMin) xMin = xv;
        if (xv > xMax) xMax = xv;
      }
      if (Number.isFinite(yv)) {
        if (yv < yMin) yMin = yv;
        if (yv > yMax) yMax = yv;
      }
    }
  };

  scan(bundle.envelope?.x, bundle.envelope?.yMin);
  scan(bundle.envelope?.x, bundle.envelope?.yMax);
  scan(bundle.nominal?.x, bundle.nominal?.y);
  scan(bundle.worstCorner?.x, bundle.worstCorner?.y);
  scan(afterBundle?.nominal?.x, afterBundle?.nominal?.y);
  scan(afterBundle?.worstCorner?.x, afterBundle?.worstCorner?.y);

  if (!Number.isFinite(xMin) || !Number.isFinite(yMin)) {
    return '<div class="sg-empty">当前探针暂无可绘制的仿真波形样本。</div>';
  }

  const yThresholds: Array<{ val: number; label: string }> = [];
  const xThresholds: Array<{ val: number; label: string }> = [];
  const windows: Array<{ start: number; end: number }> = [];

  for (const th of bundle.thresholds) {
    if (th.windowStartS !== undefined && th.windowEndS !== undefined && !isLog) {
      windows.push({ start: th.windowStartS, end: th.windowEndS });
    }
    if (th.metric === "cutoff-hz" && isLog) {
      if (th.min !== undefined) xThresholds.push({ val: th.min, label: `LSL ${fmtEngAxis(th.min, "Hz")}` });
      if (th.max !== undefined) xThresholds.push({ val: th.max, label: `USL ${fmtEngAxis(th.max, "Hz")}` });
    } else if (
      th.metric === "value" ||
      th.metric === "min" ||
      th.metric === "max" ||
      th.metric === "avg" ||
      th.metric === "rms" ||
      (isAc && (th.metric === "gain-db" || th.metric === "magnitude"))
    ) {
      const conv = (v: number): number =>
        isAc && th.metric === "magnitude" && v > 0 ? 20 * Math.log10(v) : v;
      if (th.min !== undefined) {
        const yv = conv(th.min);
        yThresholds.push({ val: yv, label: `LSL ${fmtAxisNum(yv)} ${bundle.yUnit}`.trim() });
        if (yv < yMin) yMin = yv;
        if (yv > yMax) yMax = yv;
      }
      if (th.max !== undefined) {
        const yv = conv(th.max);
        yThresholds.push({ val: yv, label: `USL ${fmtAxisNum(yv)} ${bundle.yUnit}`.trim() });
        if (yv < yMin) yMin = yv;
        if (yv > yMax) yMax = yv;
      }
    }
  }

  const yPad = (yMax - yMin) * 0.08 || (Math.abs(yMax) * 0.1 || 1);
  yMin -= yPad;
  yMax += yPad;
  if (xMin === xMax) {
    if (isLog) {
      xMin /= 2;
      xMax *= 2;
    } else {
      xMin -= 0.5;
      xMax += 0.5;
    }
  }

  const W = 880;
  const padL = 72;
  const padR = 24;
  const padT = 20;
  const mainH = hasPhase ? 220 : 290;
  const gapH = hasPhase ? 34 : 0;
  const phaseH = hasPhase ? 130 : 0;
  const padB = 42;
  const H = padT + mainH + gapH + phaseH + padB;
  const plotW = W - padL - padR;

  const logMin = isLog ? Math.log10(xMin) : 0;
  const logMax = isLog ? Math.log10(xMax) : 1;
  const mapX = (x: number): number =>
    isLog
      ? padL + ((Math.log10(Math.max(x, 1e-15)) - logMin) / (logMax - logMin)) * plotW
      : padL + ((x - xMin) / (xMax - xMin)) * plotW;
  const mapY = (y: number): number => padT + mainH - ((y - yMin) / (yMax - yMin)) * mainH;

  const parts: string[] = [
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(bundle.probe)} waveform chart">`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${mainH}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
  ];

  for (const w of windows) {
    const wx0 = Math.max(padL, mapX(w.start));
    const wx1 = Math.min(padL + plotW, mapX(w.end));
    if (wx1 > wx0) {
      parts.push(
        `<rect x="${wx0.toFixed(1)}" y="${padT}" width="${(wx1 - wx0).toFixed(1)}" height="${mainH}" fill="#eff6ff" opacity="0.7"/>`
      );
    }
  }

  const xTicks = isLog ? computeLogTicks(xMin, xMax) : computeNiceTicks(xMin, xMax, 6);
  const pTopY = padT + mainH + gapH;
  for (const tick of xTicks) {
    const gx = mapX(tick);
    parts.push(
      `<line x1="${gx.toFixed(1)}" y1="${padT}" x2="${gx.toFixed(1)}" y2="${padT + mainH}" stroke="#e2e8f0" stroke-width="1"/>`
    );
    if (hasPhase) {
      parts.push(
        `<line x1="${gx.toFixed(1)}" y1="${pTopY}" x2="${gx.toFixed(1)}" y2="${pTopY + phaseH}" stroke="#e2e8f0" stroke-width="1"/>`
      );
    }
    const labelY = hasPhase ? pTopY + phaseH + 18 : padT + mainH + 18;
    parts.push(
      `<text x="${gx.toFixed(1)}" y="${labelY}" text-anchor="middle" font-size="10.5" fill="#475569">${escapeHtml(fmtEngAxis(tick, bundle.xUnit))}</text>`
    );
  }

  for (const tick of computeNiceTicks(yMin, yMax, 5)) {
    const gy = mapY(tick);
    parts.push(
      `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#475569">${escapeHtml(fmtAxisNum(tick))}</text>`
    );
  }

  const xAxisTitle = `${mapAxisDisplayLabel(bundle.xLabel)}${bundle.xUnit ? ` (${bundle.xUnit})` : ""}${isLog ? " [log]" : ""}`;
  const yAxisTitle = `${mapAxisDisplayLabel(bundle.yLabel)}${bundle.yUnit ? ` (${bundle.yUnit})` : ""}`;
  parts.push(
    `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#334155" font-weight="bold">${escapeHtml(xAxisTitle)}</text>`,
    `<text x="16" y="${(padT + mainH / 2).toFixed(1)}" text-anchor="middle" font-size="11" fill="#334155" font-weight="bold" transform="rotate(-90 16 ${(padT + mainH / 2).toFixed(1)})">${escapeHtml(yAxisTitle)}</text>`
  );

  if (bundle.envelope && bundle.envelope.x.length > 1) {
    parts.push(
      `<polygon points="${envelopePolygonPoints(bundle.envelope.x, bundle.envelope.yMin, bundle.envelope.yMax, mapX, mapY)}" fill="#38bdf8" opacity="0.22" stroke="#0284c7" stroke-width="0.6" stroke-opacity="0.45"/>`
    );
  }
  if (afterBundle?.envelope && afterBundle.envelope.x.length > 1) {
    parts.push(
      `<polygon points="${envelopePolygonPoints(afterBundle.envelope.x, afterBundle.envelope.yMin, afterBundle.envelope.yMax, mapX, mapY)}" fill="#14b8a6" opacity="0.18" stroke="#0d9488" stroke-width="0.6" stroke-opacity="0.45"/>`
    );
  }

  for (const yt of yThresholds) {
    const ty = mapY(yt.val);
    if (ty >= padT && ty <= padT + mainH) {
      const isLslY = yt.label.startsWith("LSL");
      parts.push(
        `<line x1="${padL}" y1="${ty.toFixed(1)}" x2="${padL + plotW}" y2="${ty.toFixed(1)}" stroke="#dc2626" stroke-width="1.4" stroke-dasharray="6,4"/>`,
        `<text x="${padL + plotW - 4}" y="${(isLslY ? ty + 11 : ty - 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#dc2626" font-weight="bold">${escapeHtml(yt.label)}</text>`
      );
    }
  }
  for (let i = 0; i < xThresholds.length; i++) {
    const xt = xThresholds[i]!;
    const tx = mapX(xt.val);
    if (tx >= padL && tx <= padL + plotW) {
      const isLslX = xt.label.startsWith("LSL");
      parts.push(
        `<line x1="${tx.toFixed(1)}" y1="${padT}" x2="${tx.toFixed(1)}" y2="${padT + mainH}" stroke="#dc2626" stroke-width="1.4" stroke-dasharray="6,4"/>`,
        `<text x="${(isLslX ? tx - 4 : tx + 4).toFixed(1)}" y="${padT + 14}" text-anchor="${isLslX ? "end" : "start"}" font-size="10" fill="#dc2626" font-weight="bold">${escapeHtml(xt.label)}</text>`
      );
    }
  }

  const drawTrace = (trace: WaveformTrace | undefined, color: string, width: number, dash?: string): void => {
    if (!trace || trace.x.length === 0) return;
    if (trace.x.length === 1) {
      parts.push(`<circle cx="${mapX(trace.x[0]!).toFixed(1)}" cy="${mapY(trace.y[0]!).toFixed(1)}" r="5" fill="${color}"/>`);
      return;
    }
    const dashAttr = dash ? ` stroke-dasharray="${dash}"` : "";
    parts.push(
      `<polyline fill="none" stroke="${color}" stroke-width="${width}"${dashAttr} points="${polylinePoints(trace.x, trace.y, mapX, mapY)}"/>`
    );
  };

  drawTrace(bundle.worstCorner, "#ea580c", 1.8);
  drawTrace(bundle.nominal, "#0284c7", 2.1);
  drawTrace(afterBundle?.worstCorner, "#0f766e", 1.7, "5,3");
  drawTrace(afterBundle?.nominal, "#059669", 2.2);

  if (hasPhase) {
    const mapP = (p: number): number => pTopY + phaseH - ((p + 180) / 360) * phaseH;
    parts.push(
      `<rect x="${padL}" y="${pTopY}" width="${plotW}" height="${phaseH}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`
    );
    for (const pTick of [-180, -90, 0, 90, 180]) {
      const py = mapP(pTick);
      parts.push(
        `<line x1="${padL}" y1="${py.toFixed(1)}" x2="${padL + plotW}" y2="${py.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`,
        `<text x="${padL - 8}" y="${(py + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#475569">${pTick}°</text>`
      );
    }
    parts.push(
      `<text x="16" y="${(pTopY + phaseH / 2).toFixed(1)}" text-anchor="middle" font-size="11" fill="#334155" font-weight="bold" transform="rotate(-90 16 ${(pTopY + phaseH / 2).toFixed(1)})">Bode 相位 (°)</text>`
    );
    if (bundle.envelope?.phaseMinDeg && bundle.envelope.phaseMaxDeg) {
      parts.push(
        `<polygon points="${envelopePolygonPoints(bundle.envelope.x, bundle.envelope.phaseMinDeg, bundle.envelope.phaseMaxDeg, mapX, mapP)}" fill="#818cf8" opacity="0.2"/>`
      );
    }
    if (bundle.worstCorner?.phaseDeg) {
      parts.push(
        `<polyline fill="none" stroke="#ea580c" stroke-width="1.6" points="${polylinePoints(bundle.worstCorner.x, bundle.worstCorner.phaseDeg, mapX, mapP)}"/>`
      );
    }
    if (bundle.nominal?.phaseDeg) {
      parts.push(
        `<polyline fill="none" stroke="#4f46e5" stroke-width="1.9" points="${polylinePoints(bundle.nominal.x, bundle.nominal.phaseDeg, mapX, mapP)}"/>`
      );
    }
    if (afterBundle?.nominal?.phaseDeg) {
      parts.push(
        `<polyline fill="none" stroke="#059669" stroke-width="1.9" points="${polylinePoints(afterBundle.nominal.x, afterBundle.nominal.phaseDeg, mapX, mapP)}"/>`
      );
    }
  }

  parts.push("</svg>");
  return parts.join("");
}

/**
 * Renders a deterministic SSR HTML5 inline `<svg>` Monte Carlo histogram
 * (supporting optional Before/After overlaid distributions + LSL/USL & P05/P50/P95/Mean markers).
 */
export function renderHistogramSvg(h: HistogramChartData): string {
  if (h.bins.length === 0) {
    return '<div class="sg-empty">暂无可用于绘制直方图的 Monte Carlo 样本。</div>';
  }

  const W = 880;
  const H = 300;
  const padL = 64;
  const padR = 24;
  const padT = 26;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  let xMin = h.bins[0]!.x0;
  let xMax = h.bins[h.bins.length - 1]!.x1;
  if (h.lsl !== undefined && h.lsl < xMin) xMin = h.lsl;
  if (h.usl !== undefined && h.usl > xMax) xMax = h.usl;
  const xPad = (xMax - xMin) * 0.04 || 1e-6;
  xMin -= xPad;
  xMax += xPad;

  const yMax = Math.ceil(Math.max(1, h.maxBinCount) * 1.15);
  const mapX = (x: number): number => padL + ((x - xMin) / (xMax - xMin)) * plotW;
  const mapY = (c: number): number => padT + plotH - (c / yMax) * plotH;

  const parts: string[] = [
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(h.limitId)} Monte Carlo histogram">`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
  ];

  if (h.lsl !== undefined || h.usl !== undefined) {
    const passL = h.lsl !== undefined ? Math.max(padL, mapX(h.lsl)) : padL;
    const passR = h.usl !== undefined ? Math.min(padL + plotW, mapX(h.usl)) : padL + plotW;
    if (passR > passL) {
      parts.push(
        `<rect x="${passL.toFixed(1)}" y="${padT}" width="${(passR - passL).toFixed(1)}" height="${plotH}" fill="#ecfdf5" opacity="0.7"/>`
      );
    }
  }

  for (const yt of computeNiceTicks(0, yMax, 5)) {
    if (yt < 0) continue;
    const gy = mapY(yt);
    parts.push(
      `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#475569">${Math.round(yt)}</text>`
    );
  }
  for (const xt of computeNiceTicks(xMin, xMax, 6)) {
    const gx = mapX(xt);
    parts.push(
      `<text x="${gx.toFixed(1)}" y="${padT + plotH + 18}" text-anchor="middle" font-size="10.5" fill="#475569">${escapeHtml(fmtAxisNum(xt))}</text>`
    );
  }

  const xLabel = `${h.limitId}${h.unit ? ` (${h.unit})` : ""}`;
  parts.push(
    `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#334155" font-weight="bold">${escapeHtml(xLabel)}</text>`,
    `<text x="16" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" font-size="11" fill="#334155" font-weight="bold" transform="rotate(-90 16 ${(padT + plotH / 2).toFixed(1)})">样本数</text>`
  );

  const hasAfter = h.after !== undefined;
  for (const bin of h.bins) {
    const bx0 = mapX(bin.x0);
    const bx1 = mapX(bin.x1);
    const bw = Math.max(2, bx1 - bx0 - 1.5);
    const mid = 0.5 * (bin.x0 + bin.x1);
    const outOfSpec = (h.lsl !== undefined && mid < h.lsl) || (h.usl !== undefined && mid > h.usl);

    if (bin.beforeCount > 0) {
      const y = mapY(bin.beforeCount);
      parts.push(
        `<rect x="${(bx0 + 0.75).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, padT + plotH - y).toFixed(1)}" fill="${outOfSpec ? "#ef4444" : "#3b82f6"}" opacity="${hasAfter ? "0.52" : "0.82"}" stroke="${outOfSpec ? "#b91c1c" : "#1d4ed8"}" stroke-width="0.7"/>`
      );
    }
    if (hasAfter && (bin.afterCount ?? 0) > 0) {
      const y = mapY(bin.afterCount!);
      parts.push(
        `<rect x="${(bx0 + 0.75).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, padT + plotH - y).toFixed(1)}" fill="#10b981" opacity="0.62" stroke="#047857" stroke-width="0.9"/>`
      );
    }
  }

  const drawMarker = (val: number | undefined, label: string, color: string, dash: string | undefined, yOff: number): void => {
    if (val === undefined || !Number.isFinite(val)) return;
    const mx = mapX(val);
    if (mx < padL || mx > padL + plotW) return;
    const dashAttr = dash ? ` stroke-dasharray="${dash}"` : "";
    parts.push(
      `<line x1="${mx.toFixed(1)}" y1="${padT}" x2="${mx.toFixed(1)}" y2="${padT + plotH}" stroke="${color}" stroke-width="1.5"${dashAttr}/>`,
      `<text x="${(mx + 3).toFixed(1)}" y="${padT + 12 + yOff}" font-size="9.5" fill="${color}" font-weight="bold">${escapeHtml(label)}</text>`
    );
  };

  drawMarker(h.lsl, `LSL ${fmtAxisNum(h.lsl ?? 0)}`, "#dc2626", "5,3", 0);
  drawMarker(h.usl, `USL ${fmtAxisNum(h.usl ?? 0)}`, "#dc2626", "5,3", 0);
  drawMarker(h.before.p05, "P05", "#64748b", "2,3", 14);
  drawMarker(h.before.p50, "P50", "#1e3a8a", "3,2", 26);
  drawMarker(h.before.mean, "均值", "#0284c7", undefined, 38);
  drawMarker(h.before.p95, "P95", "#64748b", "2,3", 14);
  if (h.after) {
    drawMarker(h.after.mean, "修正后均值", "#047857", undefined, 52);
  }

  parts.push("</svg>");
  return parts.join("");
}

/**
 * Renders a deterministic SSR HTML5 inline `<svg>` signed Sensitivity Tornado chart.
 */
export function renderTornadoSvg(t: TornadoChartData): string {
  if (t.items.length === 0) {
    return '<div class="sg-empty">暂无可排序的灵敏度分析条目。</div>';
  }

  const rowH = 34;
  const padL = 175;
  const padR = 95;
  const padT = 26;
  const padB = 34;
  const W = 880;
  const H = padT + t.items.length * rowH + padB;
  const plotW = W - padL - padR;
  const zeroX = padL + plotW / 2;
  const halfW = plotW / 2;

  const parts: string[] = [
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(t.limitId)} sensitivity tornado chart">`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${t.items.length * rowH}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="${zeroX.toFixed(1)}" y="15" text-anchor="middle" font-size="11" fill="#334155" font-weight="bold">带符号综合灵敏度评分 (-1 .. +1)</text>`,
  ];

  for (const tick of [-1, -0.5, 0, 0.5, 1]) {
    const tx = zeroX + tick * halfW;
    parts.push(
      `<line x1="${tx.toFixed(1)}" y1="${padT}" x2="${tx.toFixed(1)}" y2="${padT + t.items.length * rowH}" stroke="${tick === 0 ? "#475569" : "#e2e8f0"}" stroke-width="${tick === 0 ? 1.4 : 1}"/>`,
      `<text x="${tx.toFixed(1)}" y="${padT + t.items.length * rowH + 16}" text-anchor="middle" font-size="10" fill="#475569">${tick > 0 ? `+${tick.toFixed(1)}` : tick.toFixed(1)}</text>`
    );
  }

  for (let i = 0; i < t.items.length; i++) {
    const item = t.items[i]!;
    const cy = padT + i * rowH + rowH / 2;
    const val = Math.max(-1, Math.min(1, item.signedCombined));
    const barW = Math.abs(val) * halfW;
    const bx = val >= 0 ? zeroX : zeroX - barW;
    const dirSym = item.direction === "positive" ? "+" : item.direction === "negative" ? "-" : "0";
    const barColor = val > 0 ? "#0284c7" : val < 0 ? "#ea580c" : "#94a3b8";
    const rankPrefix = item.rank !== undefined ? `#${item.rank} ` : "- ";
    const netLabel = item.nets.length > 0 ? item.nets.slice(0, 3).join(", ") : "(无关联网络)";

    parts.push(
      `<text x="${padL - 10}" y="${(cy - 2).toFixed(1)}" text-anchor="end" font-size="11.5" fill="#0f172a" font-weight="bold">${escapeHtml(`${rankPrefix}${item.ref} (${dirSym})`)}</text>`,
      `<text x="${padL - 10}" y="${(cy + 11).toFixed(1)}" text-anchor="end" font-size="9.5" fill="#64748b">${escapeHtml(netLabel)}</text>`,
      `<rect x="${bx.toFixed(1)}" y="${(cy - 9).toFixed(1)}" width="${Math.max(1.5, barW).toFixed(1)}" height="18" rx="3" fill="${barColor}" opacity="0.86"/>`,
      `<text x="${padL + plotW + 8}" y="${(cy + 4).toFixed(1)}" text-anchor="start" font-size="10.5" fill="#334155">${val > 0 ? `+${val.toFixed(3)}` : val.toFixed(3)}</text>`
    );
  }

  parts.push("</svg>");
  return parts.join("");
}
