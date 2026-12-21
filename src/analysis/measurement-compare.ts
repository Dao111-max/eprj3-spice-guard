import {
  WAVEFORM_ANALYSIS_KINDS,
  type AnalysisResult,
  type LimitEvaluation,
  type LimitMetric,
  type MetricDistributionStats,
  type ProbeWaveformBundle,
  type RunManifestModelProvenance,
  type SensitivityRanking,
  type WaveformAnalysisKind,
} from "../core/index.js";

export const MEASUREMENT_COMPARE_ITEM_STATUSES = [
  "match",
  "within-uncertainty",
  "drift-warning",
  "mismatch",
  "unmatched",
] as const;
export type MeasurementCompareItemStatus =
  (typeof MEASUREMENT_COMPARE_ITEM_STATUSES)[number];

export const MEASUREMENT_COMPARE_OVERALL_STATUSES = [
  "pass",
  "pass-with-uncertainty",
  "drift-warning",
  "mismatch",
  "unmatched",
] as const;
export type MeasurementCompareOverallStatus =
  (typeof MEASUREMENT_COMPARE_OVERALL_STATUSES)[number];

export class MeasurementCompareInputError extends Error {
  readonly code = "INVALID_MEASURED_INPUT" as const;

  constructor(message: string) {
    super(message);
    this.name = "MeasurementCompareInputError";
  }
}

export interface MeasuredMetricItem {
  readonly id?: string;
  readonly limitId?: string;
  readonly probe?: string;
  readonly metric?: LimitMetric | string;
  readonly value: number;
  readonly unit?: string;
  readonly uncertainty?: number;
  readonly note?: string;
}

export interface MeasuredMetricsInput {
  readonly schemaVersion?: 1;
  readonly syntheticFixture?: boolean;
  readonly instrument?: string;
  readonly ambientTempC?: number;
  readonly measuredAt?: string;
  readonly notes?: string;
  readonly measurements: readonly MeasuredMetricItem[];
}

export interface MeasuredWaveformPoint {
  readonly x: number;
  readonly y: number;
}

export interface MeasuredWaveformInput {
  readonly format: "waveform-csv";
  readonly syntheticFixture?: boolean;
  readonly probe?: string;
  readonly analysis?: WaveformAnalysisKind;
  readonly xLabel?: string;
  readonly xUnit?: string;
  readonly yLabel?: string;
  readonly yUnit?: string;
  readonly uncertainty?: number;
  readonly instrument?: string;
  readonly ambientTempC?: number;
  readonly measuredAt?: string;
  readonly notes?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly points: readonly MeasuredWaveformPoint[];
}

export type MeasuredInput = MeasuredMetricsInput | MeasuredWaveformInput;

export interface MeasurementCompareOptions {
  readonly probe?: string;
  readonly defaultUncertainty?: number;
  readonly driftWarningRatio?: number;
  readonly minEnvelopeContainmentPct?: number;
  readonly minWarningContainmentPct?: number;
  readonly maxRelRmsePct?: number;
  readonly maxWarningRelRmsePct?: number;
}

export interface MeasurementInputMetadata {
  readonly format: "metrics-json" | "waveform-csv";
  readonly syntheticFixture?: boolean;
  readonly instrument?: string;
  readonly ambientTempC?: number;
  readonly measuredAt?: string;
  readonly notes?: string;
}

export interface MetricCompareItemResult {
  readonly itemId: string;
  readonly limitId?: string;
  readonly probe?: string;
  readonly metric?: LimitMetric | string;
  readonly unit?: string;
  readonly status: MeasurementCompareItemStatus;
  readonly measuredValue: number;
  readonly measuredRawValue?: number;
  readonly measuredRawUnit?: string;
  readonly uncertainty: number;
  readonly simulatedNominal?: number;
  readonly simMin?: number;
  readonly simMax?: number;
  readonly effectiveMin?: number;
  readonly effectiveMax?: number;
  readonly cornerRange?: readonly [number, number];
  readonly monteCarloRange?: readonly [number, number];
  readonly monteCarloP05P95?: readonly [number, number];
  readonly specMin?: number;
  readonly specMax?: number;
  readonly signedError?: number;
  readonly absError?: number;
  readonly relErrorPct?: number | null;
  readonly withinToleranceBand: boolean;
  readonly withinEffectiveBand: boolean;
  readonly bandOvershoot?: number;
  readonly reason?: string;
  readonly note?: string;
  readonly calibrationHints: readonly string[];
}

export interface WaveformCompareResult {
  readonly probe: string;
  readonly requestedProbe?: string;
  readonly analysis?: WaveformAnalysisKind;
  readonly xUnit?: string;
  readonly yUnit?: string;
  readonly status: MeasurementCompareItemStatus;
  readonly uncertainty: number;
  readonly measuredPointCount: number;
  readonly overlapPoints: number;
  readonly overlapRange?: readonly [number, number];
  readonly hasEnvelope: boolean;
  readonly rmse?: number;
  readonly maxAbsError?: number;
  readonly worstX?: number;
  readonly meanBias?: number;
  readonly relRmsePct?: number | null;
  readonly pureEnvelopeContainmentPct?: number | null;
  readonly envelopeContainmentPct?: number | null;
  readonly reason?: string;
  readonly calibrationHints: readonly string[];
}

export interface MeasurementCompareSummary {
  readonly total: number;
  readonly matched: number;
  readonly withinUncertainty: number;
  readonly driftWarning: number;
  readonly mismatch: number;
  readonly unmatched: number;
}

export interface MeasurementCompareResult {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly overallStatus: MeasurementCompareOverallStatus;
  readonly mode: "metrics" | "waveform";
  readonly projectPath: string;
  readonly projectName?: string;
  readonly inputMetadata: MeasurementInputMetadata;
  readonly summary: MeasurementCompareSummary;
  readonly metrics: readonly MetricCompareItemResult[];
  readonly waveform?: WaveformCompareResult;
  readonly calibrationHints: readonly string[];
}

const DEFAULT_DRIFT_WARNING_RATIO = 0.5;
const DEFAULT_MIN_ENVELOPE_CONTAINMENT_PCT = 95;
const DEFAULT_MIN_WARNING_CONTAINMENT_PCT = 80;
const DEFAULT_MAX_REL_RMSE_PCT = 5;
const DEFAULT_MAX_WARNING_REL_RMSE_PCT = 15;
const ZERO_DENOM_EPS = 1e-12;

const WAVEFORM_ANALYSIS_SET: ReadonlySet<string> = new Set(WAVEFORM_ANALYSIS_KINDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string
): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw new MeasurementCompareInputError(`Field "${path}.${key}" must be a string.`);
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

interface UnitDimensionEntry {
  readonly dimension: "time" | "freq" | "voltage" | "current" | "db" | "ratio" | "ohm";
  readonly factor: number;
}

const UNIT_SCALE_MAP: Readonly<Record<string, UnitDimensionEntry>> = {
  s: { dimension: "time", factor: 1 },
  sec: { dimension: "time", factor: 1 },
  ms: { dimension: "time", factor: 1e-3 },
  us: { dimension: "time", factor: 1e-6 },
  "\u00b5s": { dimension: "time", factor: 1e-6 },
  "\u03bcs": { dimension: "time", factor: 1e-6 },
  ns: { dimension: "time", factor: 1e-9 },
  hz: { dimension: "freq", factor: 1 },
  khz: { dimension: "freq", factor: 1e3 },
  mhz: { dimension: "freq", factor: 1e6 },
  v: { dimension: "voltage", factor: 1 },
  mv: { dimension: "voltage", factor: 1e-3 },
  uv: { dimension: "voltage", factor: 1e-6 },
  "\u00b5v": { dimension: "voltage", factor: 1e-6 },
  "\u03bcv": { dimension: "voltage", factor: 1e-6 },
  a: { dimension: "current", factor: 1 },
  ma: { dimension: "current", factor: 1e-3 },
  ua: { dimension: "current", factor: 1e-6 },
  "\u00b5a": { dimension: "current", factor: 1e-6 },
  "\u03bca": { dimension: "current", factor: 1e-6 },
  db: { dimension: "db", factor: 1 },
  ratio: { dimension: "ratio", factor: 1 },
  "%": { dimension: "ratio", factor: 0.01 },
  pct: { dimension: "ratio", factor: 0.01 },
  ohm: { dimension: "ohm", factor: 1 },
  "\u03a9": { dimension: "ohm", factor: 1 },
  kohm: { dimension: "ohm", factor: 1e3 },
  "k\u03a9": { dimension: "ohm", factor: 1e3 },
};

function normalizeUnitKey(unit: string | undefined): string | undefined {
  if (!unit) return undefined;
  const trimmed = unit.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveUnitScale(
  fromUnit: string | undefined,
  toUnit: string | undefined
): { readonly ok: true; readonly factor: number } | { readonly ok: false; readonly reason: string } {
  const fromKey = normalizeUnitKey(fromUnit);
  const toKey = normalizeUnitKey(toUnit);
  if (!fromKey || !toKey || fromKey === toKey) {
    return { ok: true, factor: 1 };
  }
  const fromEntry = UNIT_SCALE_MAP[fromKey];
  const toEntry = UNIT_SCALE_MAP[toKey];
  if (!fromEntry || !toEntry) {
    return {
      ok: false,
      reason: `单位不一致且无法自动换算：实测单位 "${fromUnit}" 与仿真单位 "${toUnit}"。`,
    };
  }
  if (fromEntry.dimension !== toEntry.dimension) {
    return {
      ok: false,
      reason: `物理量纲不匹配：实测单位 "${fromUnit}" (${fromEntry.dimension}) 与仿真单位 "${toUnit}" (${toEntry.dimension})。`,
    };
  }
  return { ok: true, factor: fromEntry.factor / toEntry.factor };
}

function normalizeProbeKey(probe: string): string {
  return probe.replace(/\s+/g, "").toLowerCase();
}

function stripVoltageWrapper(probeKey: string): string {
  const match = /^v\((.+)\)$/.exec(probeKey);
  return match?.[1] ?? probeKey;
}

export function isMeasuredWaveformInput(
  input: MeasuredInput
): input is MeasuredWaveformInput {
  return (
    isPlainRecord(input) &&
    input.format === "waveform-csv" &&
    Array.isArray(input.points)
  );
}

/**
 * Parses and validates standard Measured Metrics JSON input.
 */
export function parseMeasuredMetricsJson(raw: string | unknown): MeasuredMetricsInput {
  let parsed: unknown;
  if (typeof raw === "string") {
    const clean = raw.replace(/^\uFEFF/, "").trim();
    if (!clean) {
      throw new MeasurementCompareInputError("Measured metrics JSON input is empty.");
    }
    try {
      parsed = JSON.parse(clean);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MeasurementCompareInputError(`Invalid measured metrics JSON: ${msg}`);
    }
  } else {
    parsed = raw;
  }

  if (!isPlainRecord(parsed)) {
    throw new MeasurementCompareInputError(
      "Measured metrics input must be a JSON object containing a \"measurements\" array."
    );
  }

  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) {
    throw new MeasurementCompareInputError(
      `Unsupported measured metrics schemaVersion: ${String(parsed.schemaVersion)} (expected 1).`
    );
  }

  if (
    parsed.syntheticFixture !== undefined &&
    typeof parsed.syntheticFixture !== "boolean"
  ) {
    throw new MeasurementCompareInputError('Field "syntheticFixture" must be a boolean.');
  }

  if (parsed.ambientTempC !== undefined && !isFiniteNum(parsed.ambientTempC)) {
    throw new MeasurementCompareInputError('Field "ambientTempC" must be a finite number.');
  }

  const instrument = readOptionalString(parsed, "instrument", "root");
  const measuredAt = readOptionalString(parsed, "measuredAt", "root");
  const notes = readOptionalString(parsed, "notes", "root");

  if (!Array.isArray(parsed.measurements) || parsed.measurements.length === 0) {
    throw new MeasurementCompareInputError(
      'Field "measurements" must be a non-empty array of measured metric entries.'
    );
  }

  const measurements: MeasuredMetricItem[] = [];
  for (let i = 0; i < parsed.measurements.length; i++) {
    const entry = parsed.measurements[i];
    const path = `measurements[${i}]`;
    if (!isPlainRecord(entry)) {
      throw new MeasurementCompareInputError(`${path} must be an object.`);
    }
    if (!isFiniteNum(entry.value)) {
      throw new MeasurementCompareInputError(`${path}.value must be a finite number.`);
    }
    if (entry.uncertainty !== undefined) {
      if (!isFiniteNum(entry.uncertainty) || entry.uncertainty < 0) {
        throw new MeasurementCompareInputError(
          `${path}.uncertainty must be a finite number >= 0.`
        );
      }
    }

    const id = readOptionalString(entry, "id", path);
    const limitId = readOptionalString(entry, "limitId", path);
    const probe = readOptionalString(entry, "probe", path);
    const metric = readOptionalString(entry, "metric", path);
    const unit = readOptionalString(entry, "unit", path);
    const note = readOptionalString(entry, "note", path);

    if (!limitId && !id && !probe) {
      throw new MeasurementCompareInputError(
        `${path} must specify at least one of "limitId", "id", or "probe".`
      );
    }

    measurements.push({
      ...(id !== undefined ? { id } : {}),
      ...(limitId !== undefined ? { limitId } : {}),
      ...(probe !== undefined ? { probe } : {}),
      ...(metric !== undefined ? { metric } : {}),
      value: entry.value,
      ...(unit !== undefined ? { unit } : {}),
      ...(entry.uncertainty !== undefined ? { uncertainty: entry.uncertainty } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  return {
    schemaVersion: 1,
    ...(parsed.syntheticFixture !== undefined
      ? { syntheticFixture: parsed.syntheticFixture }
      : {}),
    ...(instrument !== undefined ? { instrument } : {}),
    ...(parsed.ambientTempC !== undefined ? { ambientTempC: parsed.ambientTempC } : {}),
    ...(measuredAt !== undefined ? { measuredAt } : {}),
    ...(notes !== undefined ? { notes } : {}),
    measurements,
  };
}

function inferUnitFromHeaderCell(cell: string): string | undefined {
  const parenMatch = /\(([^()]+)\)\s*$/.exec(cell.trim());
  if (parenMatch?.[1]) {
    const candidate = parenMatch[1].trim();
    if (UNIT_SCALE_MAP[candidate.toLowerCase()]) {
      return candidate;
    }
  }
  const suffixMatch = /[_-]([a-zA-Z\u00b5\u03bc%]+)$/.exec(cell.trim());
  if (suffixMatch?.[1]) {
    const candidate = suffixMatch[1].trim();
    if (UNIT_SCALE_MAP[candidate.toLowerCase()]) {
      return candidate;
    }
  }
  return undefined;
}

function inferProbeFromHeaderCell(cell: string): string | undefined {
  const trimmed = cell.trim();
  const match = /^([vi]\([^()]+\))(?:\s*\([^()]+\))?$/i.exec(trimmed);
  return match?.[1];
}

function splitCsvRow(line: string, delimiter: string): string[] {
  const cols = line.split(delimiter).map((part) => part.trim().replace(/^"(.*)"$/, "$1"));
  while (cols.length > 2 && cols[cols.length - 1] === "") {
    cols.pop();
  }
  return cols;
}

/**
 * Parses a two-column waveform CSV with optional `# key: value` metadata comments
 * and automatic header row detection.
 */
export function parseMeasuredWaveformCsv(raw: string): MeasuredWaveformInput {
  if (typeof raw !== "string") {
    throw new MeasurementCompareInputError("Waveform CSV input must be a string.");
  }

  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  const metadata: Record<string, string> = {};
  const dataLines: Array<{ readonly lineNumber: number; readonly text: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const commentBody = line.slice(1).trim();
      const kvMatch = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.+)$/.exec(commentBody);
      if (kvMatch?.[1] && kvMatch[2] !== undefined) {
        const key = kvMatch[1].trim().toLowerCase().replace(/[_-]+/g, "");
        metadata[key] = kvMatch[2].trim();
      }
      continue;
    }
    dataLines.push({ lineNumber: i + 1, text: line });
  }

  if (dataLines.length < 2) {
    throw new MeasurementCompareInputError(
      "Waveform CSV must contain at least 2 numeric data rows."
    );
  }

  const firstText = dataLines[0]!.text;
  const delimiter = firstText.includes(",")
    ? ","
    : firstText.includes("\t")
      ? "\t"
      : firstText.includes(";")
        ? ";"
        : ",";

  let startIdx = 0;
  let xLabel = metadata.xlabel;
  let yLabel = metadata.ylabel;
  let xUnit = metadata.xunit;
  let yUnit = metadata.yunit;
  let probe = metadata.probe;

  const firstCols = splitCsvRow(firstText, delimiter);
  if (firstCols.length < 2) {
    throw new MeasurementCompareInputError(
      `Waveform CSV line ${dataLines[0]!.lineNumber} must have at least 2 columns.`
    );
  }
  const firstX = Number(firstCols[0]);
  const firstY = Number(firstCols[1]);
  const isHeaderRow =
    !Number.isFinite(firstX) || !Number.isFinite(firstY) || firstCols[0] === "" || firstCols[1] === "";

  if (isHeaderRow) {
    startIdx = 1;
    if (!xLabel && firstCols[0]) xLabel = firstCols[0];
    if (!yLabel && firstCols[1]) yLabel = firstCols[1];
    if (!xUnit && firstCols[0]) xUnit = inferUnitFromHeaderCell(firstCols[0]);
    if (!yUnit && firstCols[1]) yUnit = inferUnitFromHeaderCell(firstCols[1]);
    if (!probe && firstCols[1]) probe = inferProbeFromHeaderCell(firstCols[1]);
  }

  const points: MeasuredWaveformPoint[] = [];
  for (let i = startIdx; i < dataLines.length; i++) {
    const entry = dataLines[i]!;
    const cols = splitCsvRow(entry.text, delimiter);
    if (cols.length < 2) {
      throw new MeasurementCompareInputError(
        `Waveform CSV line ${entry.lineNumber} must have 2 numeric columns.`
      );
    }
    const x = Number(cols[0]);
    const y = Number(cols[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || cols[0] === "" || cols[1] === "") {
      throw new MeasurementCompareInputError(
        `Waveform CSV line ${entry.lineNumber} contains non-numeric values: "${entry.text}".`
      );
    }
    points.push({ x, y });
  }

  if (points.length < 2) {
    throw new MeasurementCompareInputError(
      "Waveform CSV must contain at least 2 valid numeric data points."
    );
  }

  points.sort((a, b) => a.x - b.x);
  if (points[points.length - 1]!.x <= points[0]!.x) {
    throw new MeasurementCompareInputError(
      "Waveform CSV X axis must span a non-zero range (xMax > xMin)."
    );
  }

  let uncertainty: number | undefined;
  if (metadata.uncertainty !== undefined) {
    const parsedUnc = Number(metadata.uncertainty);
    if (!Number.isFinite(parsedUnc) || parsedUnc < 0) {
      throw new MeasurementCompareInputError(
        `Invalid CSV metadata uncertainty: "${metadata.uncertainty}" (expected finite number >= 0).`
      );
    }
    uncertainty = parsedUnc;
  }

  let ambientTempC: number | undefined;
  const rawTemp = metadata.ambienttempc ?? metadata.tempc ?? metadata.temperaturec;
  if (rawTemp !== undefined) {
    const parsedTemp = Number(rawTemp);
    if (!Number.isFinite(parsedTemp)) {
      throw new MeasurementCompareInputError(
        `Invalid CSV metadata ambientTempC: "${rawTemp}".`
      );
    }
    ambientTempC = parsedTemp;
  }

  let analysis: WaveformAnalysisKind | undefined;
  if (metadata.analysis !== undefined) {
    const candidate = metadata.analysis.toLowerCase();
    if (!WAVEFORM_ANALYSIS_SET.has(candidate)) {
      throw new MeasurementCompareInputError(
        `Unsupported CSV metadata analysis kind: "${metadata.analysis}".`
      );
    }
    analysis = candidate as WaveformAnalysisKind;
  }

  const syntheticRaw = metadata.syntheticfixture ?? metadata.synthetic;
  const syntheticFixture =
    syntheticRaw !== undefined ? syntheticRaw.toLowerCase() === "true" : undefined;

  return {
    format: "waveform-csv",
    ...(syntheticFixture !== undefined ? { syntheticFixture } : {}),
    ...(probe !== undefined ? { probe } : {}),
    ...(analysis !== undefined ? { analysis } : {}),
    ...(xLabel !== undefined ? { xLabel } : {}),
    ...(xUnit !== undefined ? { xUnit } : {}),
    ...(yLabel !== undefined ? { yLabel } : {}),
    ...(yUnit !== undefined ? { yUnit } : {}),
    ...(uncertainty !== undefined ? { uncertainty } : {}),
    ...(metadata.instrument !== undefined ? { instrument: metadata.instrument } : {}),
    ...(ambientTempC !== undefined ? { ambientTempC } : {}),
    ...(metadata.measuredat !== undefined ? { measuredAt: metadata.measuredat } : {}),
    ...((metadata.notes ?? metadata.note) !== undefined
      ? { notes: metadata.notes ?? metadata.note }
      : {}),
    metadata,
    points,
  };
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function collectModelIds(result: AnalysisResult): Set<string> {
  const ids = new Set<string>();
  for (const prov of result.manifest?.modelProvenance ?? []) {
    if (prov.modelId) {
      ids.add(prov.modelId.toUpperCase());
    }
  }
  return ids;
}

function collectClass2Mlccs(result: AnalysisResult): RunManifestModelProvenance[] {
  return (result.manifest?.modelProvenance ?? []).filter(
    (p) => p.dielectric === "X5R" || p.dielectric === "X7R"
  );
}

function findSensitivityForLimit(
  result: AnalysisResult,
  limitId: string | undefined
): SensitivityRanking | undefined {
  if (!limitId) return undefined;
  const lower = limitId.toLowerCase();
  return result.sensitivity.find((s) => s.limitId.toLowerCase() === lower);
}

function buildDomainHints(params: {
  readonly result: AnalysisResult;
  readonly limitId?: string;
  readonly probe?: string;
  readonly metric?: string;
  readonly analysis?: WaveformAnalysisKind;
  readonly signedError?: number;
  readonly ambientTempC?: number;
  readonly status: MeasurementCompareItemStatus;
  readonly uncertainty: number;
}): string[] {
  const { result, limitId, probe, metric, analysis, signedError, ambientTempC, status, uncertainty } =
    params;

  if (status === "match") {
    return [];
  }
  if (status === "within-uncertainty") {
    return [
      `实测值略超出纯仿真容差包络，但落在仪器不确定度 (±${uncertainty}) 范围内；建议切换更小量程、延长稳态平均周期或降低探头噪声后再复核。`,
    ];
  }
  if (status === "unmatched") {
    return [];
  }

  const hints: string[] = [];
  const modelIds = collectModelIds(result);
  const class2Caps = collectClass2Mlccs(result);
  const sens = findSensitivityForLimit(result, limitId);
  const probeUpper = (probe ?? "").toUpperCase();
  const metricLower = (metric ?? "").toLowerCase();
  const directionText =
    signedError !== undefined && signedError !== 0
      ? signedError > 0
        ? "偏高"
        : "偏低"
      : "存在偏差";

  // 1. Top-sensitivity component attribution from AnalysisResult
  if (sens && sens.topCandidates.length > 0) {
    hints.push(
      `灵敏度归因显示主控无源器件为 ${sens.topCandidates.join("、")}，当前实测${directionText}，建议优先使用电桥/万用表复核上述器件的实际容差与焊装标称值。`
    );
  }

  // 2. X5R/X7R MLCC DC bias & thermal drift
  const isTimingOrFreqMetric =
    metricLower === "period" ||
    metricLower === "frequency" ||
    metricLower === "cutoff-hz" ||
    metricLower === "duty-cycle" ||
    analysis === "ac";
  if (class2Caps.length > 0 && (isTimingOrFreqMetric || status === "mismatch")) {
    const capList = class2Caps.map((c) => `${c.ref}(${c.dielectric})`).join("、");
    hints.push(
      `检测到二类陶瓷电容 ${capList}：X5R/X7R MLCC 在工作直流偏压下易发生 15%~45% 有效降容并伴随温漂与老化（定时周期偏短或滤波截止频率偏高），建议在偏压下用 LCR 实测容值或升级为 C0G/NP0 及更高耐压封装。`
    );
  }

  // 3. Active macromodel / semiconductor offset hints
  if (modelIds.has("LED") || probeUpper.includes("LED")) {
    hints.push(
      "LED 支路偏差常源于 LED 正向压降 Vf 分档离散 (±0.1~0.3 V)、串联限流/采样电阻阻值容差及焊盘寄生电阻；建议使用四线制复测分流电阻实际阻值。"
    );
  }
  if (modelIds.has("TL431") || probeUpper.includes("VOUT_REF") || probeUpper.includes("VREF_FB")) {
    hints.push(
      "TL431 基准电压偏差通常来自器件 Vref 初始分档精度 (A/B 档 ±0.5%~±2%)、参考端偏置电流 Iref (~2 µA) 以及上下分压电阻温漂失配。"
    );
  }
  if (
    modelIds.has("NMOS") ||
    modelIds.has("PMOS") ||
    probeUpper.includes("DRAIN") ||
    probeUpper.includes("MOS")
  ) {
    hints.push(
      "MOSFET 宏模型与实测差异重点排查实际导通电阻 Rds(on)（受 Vgs、结温及批次影响）、阈值电压 Vth 离散与走线寄生电阻。"
    );
  }
  if (modelIds.has("LDO_3PIN") || probeUpper.includes("VDD_3V3") || probeUpper.includes("LDO")) {
    hints.push(
      "LDO 输出偏差重点核查芯片初始输出精度 (通常 ±1%~±2%)、输入压差 (Dropout) 余量及负载调整率。"
    );
  }
  if (modelIds.has("ZENER") || probeUpper.includes("CLAMP")) {
    hints.push(
      "稳压二极管钳位偏差常源于批次 Vz 离散 (±2%~±5%)、实际测试电流差异导致的动态阻抗 Zz 压降及正温度系数温漂。"
    );
  }
  if (
    modelIds.has("OPAMP_5PIN") ||
    modelIds.has("OPAMP_DUAL_8PIN") ||
    modelIds.has("LM358") ||
    metricLower === "gain-db" ||
    metricLower === "cutoff-hz"
  ) {
    hints.push(
      "运放滤波/放大偏差需排查器件实际增益带宽积 (GBW)、输入偏置电流及压摆率限制（AC 扫频激励建议控制在 100~500 mVpp 以避免压摆率失真）。"
    );
  }
  if (modelIds.has("TLC555") || probeUpper.includes("555") || probeUpper.includes("RAMP")) {
    hints.push(
      "555 振荡器偏差需核查内部比较器 1/3~2/3 VDD 阈值精度、输出级高低电平压降及稳态采样窗口（跳过上电首周期）。"
    );
  }

  // 4. Ambient temperature offset
  if (ambientTempC !== undefined && Math.abs(ambientTempC - 25) >= 10) {
    hints.push(
      `实测环境温度 (${ambientTempC} °C) 与标称 25 °C 偏离较大，请确认对应温度点是否在仿真 Corners 温度范围内并已热平衡。`
    );
  }

  // 5. Passive tolerance & probe loading fallback
  hints.push(
    "请同时排查无源器件批次容差与测量探头负载效应（高阻节点优先使用 10× 探头 ~10 MΩ / 10~15 pF，缩短接地弹簧线以抑制地环路干扰）。"
  );

  return dedupeStrings(hints);
}

interface AlignedLimitReference {
  readonly limitId: string;
  readonly probe: string;
  readonly metric: LimitMetric;
  readonly unit?: string;
  readonly nominal?: LimitEvaluation;
  readonly cornerStats?: MetricDistributionStats;
  readonly mcStats?: MetricDistributionStats;
}

function buildLimitReferences(result: AnalysisResult): AlignedLimitReference[] {
  const byId = new Map<string, AlignedLimitReference>();
  const order: string[] = [];

  const ensureEntry = (
    limitId: string,
    probe: string,
    metric: LimitMetric,
    unit: string | undefined
  ) => {
    const key = limitId.toLowerCase();
    if (!byId.has(key)) {
      byId.set(key, {
        limitId,
        probe,
        metric,
        ...(unit !== undefined ? { unit } : {}),
      });
      order.push(key);
    }
    return byId.get(key)!;
  };

  for (const lim of result.nominal?.limits ?? []) {
    const existing = ensureEntry(lim.limitId, lim.probe, lim.metric, lim.unit);
    byId.set(lim.limitId.toLowerCase(), {
      ...existing,
      nominal: lim,
      ...(existing.unit === undefined && lim.unit !== undefined ? { unit: lim.unit } : {}),
    });
  }

  for (const cs of result.corners?.metrics ?? []) {
    const existing = ensureEntry(cs.limitId, cs.probe, cs.metric, cs.unit);
    byId.set(cs.limitId.toLowerCase(), {
      ...existing,
      cornerStats: cs,
      ...(existing.unit === undefined && cs.unit !== undefined ? { unit: cs.unit } : {}),
    });
  }

  for (const ms of result.monteCarlo?.metrics ?? []) {
    const existing = ensureEntry(ms.limitId, ms.probe, ms.metric, ms.unit);
    byId.set(ms.limitId.toLowerCase(), {
      ...existing,
      mcStats: ms,
      ...(existing.unit === undefined && ms.unit !== undefined ? { unit: ms.unit } : {}),
    });
  }

  return order.map((k) => byId.get(k)!);
}

function matchLimitReference(
  item: MeasuredMetricItem,
  refs: readonly AlignedLimitReference[]
): { readonly matched?: AlignedLimitReference; readonly reason?: string } {
  const targetLimitId = item.limitId ?? item.id;
  if (targetLimitId) {
    const lowerId = targetLimitId.toLowerCase();
    const byId = refs.find((r) => r.limitId.toLowerCase() === lowerId);
    if (byId) {
      return { matched: byId };
    }
  }

  if (item.probe) {
    const targetProbe = normalizeProbeKey(item.probe);
    const targetNet = stripVoltageWrapper(targetProbe);
    const probeCandidates = refs.filter((r) => {
      const refProbe = normalizeProbeKey(r.probe);
      return refProbe === targetProbe || stripVoltageWrapper(refProbe) === targetNet;
    });

    if (probeCandidates.length > 0) {
      if (item.metric) {
        const targetMetric = item.metric.trim().toLowerCase();
        const metricMatched = probeCandidates.filter(
          (r) => r.metric.toLowerCase() === targetMetric
        );
        if (metricMatched.length === 1) {
          return { matched: metricMatched[0] };
        }
        if (metricMatched.length > 1) {
          return {
            reason: `探针 "${item.probe}" + 指标 "${item.metric}" 匹配到多个 limitId (${metricMatched
              .map((m) => m.limitId)
              .join(", ")})，请在实测 JSON 中显式指定 limitId。`,
          };
        }
      } else if (probeCandidates.length === 1) {
        return { matched: probeCandidates[0] };
      } else {
        return {
          reason: `探针 "${item.probe}" 对应多个仿真指标 (${probeCandidates
            .map((c) => `${c.limitId}[${c.metric}]`)
            .join(", ")})，请补充 limitId 或 metric 字段以消除歧义。`,
        };
      }
    }
  }

  const available = refs.map((r) => `${r.limitId}(${r.probe}/${r.metric})`).join(", ");
  return {
    reason: available
      ? `未在仿真结果中找到与 "${targetLimitId ?? item.probe ?? "(unknown)"}" 对应的指标；可用指标：${available}。`
      : "仿真结果中未包含任何可对齐的指标（nominal.limits / corners.metrics / monteCarlo.metrics 均为空）。",
  };
}

function compareSingleMetric(
  result: AnalysisResult,
  item: MeasuredMetricItem,
  index: number,
  refs: readonly AlignedLimitReference[],
  ambientTempC: number | undefined,
  options: MeasurementCompareOptions
): MetricCompareItemResult {
  const itemId = item.id ?? item.limitId ?? item.probe ?? `item-${index + 1}`;
  const defaultUnc =
    options.defaultUncertainty !== undefined &&
    Number.isFinite(options.defaultUncertainty) &&
    options.defaultUncertainty >= 0
      ? options.defaultUncertainty
      : 0;
  const rawUncertainty = item.uncertainty ?? defaultUnc;
  const { matched, reason: matchReason } = matchLimitReference(item, refs);

  if (!matched) {
    return {
      itemId,
      ...(item.limitId !== undefined ? { limitId: item.limitId } : {}),
      ...(item.probe !== undefined ? { probe: item.probe } : {}),
      ...(item.metric !== undefined ? { metric: item.metric } : {}),
      ...(item.unit !== undefined ? { unit: item.unit } : {}),
      status: "unmatched",
      measuredValue: item.value,
      uncertainty: rawUncertainty,
      withinToleranceBand: false,
      withinEffectiveBand: false,
      ...(matchReason !== undefined ? { reason: matchReason } : {}),
      ...(item.note !== undefined ? { note: item.note } : {}),
      calibrationHints: [
        matchReason ??
          "实测条目无法与仿真结果中的 limitId / probe 对齐，请核对测点命名与 spec limits 定义。",
      ],
    };
  }

  const unitConversion = resolveUnitScale(item.unit, matched.unit);
  if (!unitConversion.ok) {
    return {
      itemId,
      limitId: matched.limitId,
      probe: matched.probe,
      metric: matched.metric,
      ...(matched.unit !== undefined ? { unit: matched.unit } : {}),
      status: "unmatched",
      measuredValue: item.value,
      measuredRawValue: item.value,
      ...(item.unit !== undefined ? { measuredRawUnit: item.unit } : {}),
      uncertainty: rawUncertainty,
      withinToleranceBand: false,
      withinEffectiveBand: false,
      reason: unitConversion.reason,
      ...(item.note !== undefined ? { note: item.note } : {}),
      calibrationHints: [unitConversion.reason],
    };
  }

  const scale = unitConversion.factor;
  const measuredValue = item.value * scale;
  const uncertainty = rawUncertainty * scale;

  const nominalValue =
    matched.nominal?.measuredValue ??
    matched.mcStats?.p50 ??
    matched.mcStats?.mean ??
    matched.cornerStats?.mean;

  const bandValues: number[] = [];
  if (nominalValue !== undefined && Number.isFinite(nominalValue)) {
    bandValues.push(nominalValue);
  }
  if (matched.cornerStats?.min !== undefined && Number.isFinite(matched.cornerStats.min)) {
    bandValues.push(matched.cornerStats.min);
  }
  if (matched.cornerStats?.max !== undefined && Number.isFinite(matched.cornerStats.max)) {
    bandValues.push(matched.cornerStats.max);
  }
  if (matched.mcStats?.min !== undefined && Number.isFinite(matched.mcStats.min)) {
    bandValues.push(matched.mcStats.min);
  }
  if (matched.mcStats?.max !== undefined && Number.isFinite(matched.mcStats.max)) {
    bandValues.push(matched.mcStats.max);
  }

  const jointWorst = result.jointAnalysis?.worstCaseSearch?.worstCase;
  if (
    jointWorst &&
    jointWorst.worstLimitId?.toLowerCase() === matched.limitId.toLowerCase() &&
    jointWorst.measuredValue !== undefined &&
    Number.isFinite(jointWorst.measuredValue)
  ) {
    bandValues.push(jointWorst.measuredValue);
  }

  if (nominalValue === undefined || !Number.isFinite(nominalValue) || bandValues.length === 0) {
    const missingReason = `仿真指标 "${matched.limitId}" 缺少有效的标称仿真数值，无法计算误差。`;
    return {
      itemId,
      limitId: matched.limitId,
      probe: matched.probe,
      metric: matched.metric,
      ...(matched.unit !== undefined ? { unit: matched.unit } : {}),
      status: "unmatched",
      measuredValue,
      ...(scale !== 1 ? { measuredRawValue: item.value, measuredRawUnit: item.unit } : {}),
      uncertainty,
      withinToleranceBand: false,
      withinEffectiveBand: false,
      reason: missingReason,
      ...(item.note !== undefined ? { note: item.note } : {}),
      calibrationHints: [missingReason],
    };
  }

  const simMin = Math.min(...bandValues);
  const simMax = Math.max(...bandValues);
  const effectiveMin = simMin - uncertainty;
  const effectiveMax = simMax + uncertainty;
  const eps = ZERO_DENOM_EPS * Math.max(1, Math.abs(simMin), Math.abs(simMax), Math.abs(nominalValue));

  const signedError = measuredValue - nominalValue;
  const absError = Math.abs(signedError);
  const relErrorPct =
    Math.abs(nominalValue) > ZERO_DENOM_EPS
      ? (absError / Math.abs(nominalValue)) * 100
      : absError <= ZERO_DENOM_EPS
        ? 0
        : null;

  const withinToleranceBand = measuredValue >= simMin - eps && measuredValue <= simMax + eps;
  const withinEffectiveBand =
    measuredValue >= effectiveMin - eps && measuredValue <= effectiveMax + eps;

  const bandOvershoot =
    measuredValue < effectiveMin
      ? effectiveMin - measuredValue
      : measuredValue > effectiveMax
        ? measuredValue - effectiveMax
        : 0;

  const warningRatio =
    options.driftWarningRatio !== undefined &&
    Number.isFinite(options.driftWarningRatio) &&
    options.driftWarningRatio >= 0
      ? options.driftWarningRatio
      : DEFAULT_DRIFT_WARNING_RATIO;

  const hasSpread = simMax - simMin > eps || uncertainty > eps;
  const effectiveSpan = effectiveMax - effectiveMin;
  const warningMargin = hasSpread
    ? Math.max(effectiveSpan * warningRatio, uncertainty)
    : Math.max(Math.abs(nominalValue) * 0.02, 1e-6);

  let status: MeasurementCompareItemStatus;
  if (withinToleranceBand) {
    status = "match";
  } else if (withinEffectiveBand) {
    status = "within-uncertainty";
  } else if (bandOvershoot <= warningMargin + eps) {
    status = "drift-warning";
  } else {
    status = "mismatch";
  }

  const calibrationHints = buildDomainHints({
    result,
    limitId: matched.limitId,
    probe: matched.probe,
    metric: matched.metric,
    signedError,
    ambientTempC,
    status,
    uncertainty,
  });

  const cornerRange: readonly [number, number] | undefined =
    matched.cornerStats?.min !== undefined && matched.cornerStats?.max !== undefined
      ? [matched.cornerStats.min, matched.cornerStats.max]
      : undefined;
  const monteCarloRange: readonly [number, number] | undefined =
    matched.mcStats?.min !== undefined && matched.mcStats?.max !== undefined
      ? [matched.mcStats.min, matched.mcStats.max]
      : undefined;
  const monteCarloP05P95: readonly [number, number] | undefined =
    matched.mcStats?.p05 !== undefined && matched.mcStats?.p95 !== undefined
      ? [matched.mcStats.p05, matched.mcStats.p95]
      : undefined;

  return {
    itemId,
    limitId: matched.limitId,
    probe: matched.probe,
    metric: matched.metric,
    ...(matched.unit !== undefined ? { unit: matched.unit } : {}),
    status,
    measuredValue,
    ...(scale !== 1 ? { measuredRawValue: item.value, measuredRawUnit: item.unit } : {}),
    uncertainty,
    simulatedNominal: nominalValue,
    simMin,
    simMax,
    effectiveMin,
    effectiveMax,
    ...(cornerRange !== undefined ? { cornerRange } : {}),
    ...(monteCarloRange !== undefined ? { monteCarloRange } : {}),
    ...(monteCarloP05P95 !== undefined ? { monteCarloP05P95 } : {}),
    ...(matched.nominal?.min !== undefined ? { specMin: matched.nominal.min } : {}),
    ...(matched.nominal?.max !== undefined ? { specMax: matched.nominal.max } : {}),
    signedError,
    absError,
    relErrorPct,
    withinToleranceBand,
    withinEffectiveBand,
    bandOvershoot,
    ...(item.note !== undefined ? { note: item.note } : {}),
    calibrationHints,
  };
}

function interpolateOnSeries(
  xs: readonly number[],
  ys: readonly number[],
  targetX: number,
  useLogX: boolean
): number | undefined {
  const n = Math.min(xs.length, ys.length);
  if (n === 0) return undefined;
  const firstX = xs[0]!;
  const lastX = xs[n - 1]!;
  const eps = ZERO_DENOM_EPS * Math.max(1, Math.abs(firstX), Math.abs(lastX));
  if (targetX < firstX - eps || targetX > lastX + eps) {
    return undefined;
  }
  if (n === 1 || targetX <= firstX) {
    return ys[0];
  }
  if (targetX >= lastX) {
    return ys[n - 1];
  }

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! <= targetX) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const x0 = xs[lo]!;
  const x1 = xs[hi]!;
  const y0 = ys[lo]!;
  const y1 = ys[hi]!;
  if (x1 === x0) return y0;

  let alpha: number;
  if (useLogX && x0 > 0 && x1 > 0 && targetX > 0) {
    const lx0 = Math.log10(x0);
    const lx1 = Math.log10(x1);
    alpha = lx1 === lx0 ? 0 : (Math.log10(targetX) - lx0) / (lx1 - lx0);
  } else {
    alpha = (targetX - x0) / (x1 - x0);
  }
  return y0 + alpha * (y1 - y0);
}

function selectWaveformBundle(
  result: AnalysisResult,
  requestedProbe: string | undefined
): { readonly bundle?: ProbeWaveformBundle; readonly reason?: string } {
  const bundles = result.waveforms ?? [];
  if (bundles.length === 0) {
    return {
      reason: "仿真结果中未包含任何波形数据 (waveforms 为空)，无法执行 CSV 波形对齐比对。",
    };
  }

  if (requestedProbe) {
    const key = normalizeProbeKey(requestedProbe);
    const netKey = stripVoltageWrapper(key);
    const exact = bundles.find((b) => normalizeProbeKey(b.probe) === key);
    if (exact) return { bundle: exact };
    const netMatches = bundles.filter(
      (b) => stripVoltageWrapper(normalizeProbeKey(b.probe)) === netKey
    );
    if (netMatches.length === 1) {
      return { bundle: netMatches[0] };
    }
    const available = bundles.map((b) => b.probe).join(", ");
    return {
      reason: `未找到与探针 "${requestedProbe}" 匹配的仿真波形；可用探针：${available}。`,
    };
  }

  if (bundles.length === 1) {
    return { bundle: bundles[0] };
  }

  const available = bundles.map((b) => b.probe).join(", ");
  return {
    reason: `仿真结果包含多个波形探针 (${available})，请在 CSV 注释中设置 "# probe: <name>" 或传入 --probe <name>。`,
  };
}

function compareWaveformWithResult(
  result: AnalysisResult,
  input: MeasuredWaveformInput,
  options: MeasurementCompareOptions
): WaveformCompareResult {
  const requestedProbe = options.probe?.trim() || input.probe;
  const defaultUnc =
    options.defaultUncertainty !== undefined &&
    Number.isFinite(options.defaultUncertainty) &&
    options.defaultUncertainty >= 0
      ? options.defaultUncertainty
      : 0;
  const rawUncertainty = input.uncertainty ?? defaultUnc;

  const { bundle, reason: selectReason } = selectWaveformBundle(result, requestedProbe);
  if (!bundle) {
    return {
      probe: requestedProbe ?? "(unspecified)",
      ...(requestedProbe !== undefined ? { requestedProbe } : {}),
      ...(input.analysis !== undefined ? { analysis: input.analysis } : {}),
      ...(input.xUnit !== undefined ? { xUnit: input.xUnit } : {}),
      ...(input.yUnit !== undefined ? { yUnit: input.yUnit } : {}),
      status: "unmatched",
      uncertainty: rawUncertainty,
      measuredPointCount: input.points.length,
      overlapPoints: 0,
      hasEnvelope: false,
      ...(selectReason !== undefined ? { reason: selectReason } : {}),
      calibrationHints: [
        selectReason ?? "无法匹配对应的仿真波形探针，请使用 --probe 指定有效探针名称。",
      ],
    };
  }

  const xConv = resolveUnitScale(input.xUnit, bundle.xUnit);
  if (!xConv.ok) {
    return {
      probe: bundle.probe,
      ...(requestedProbe !== undefined ? { requestedProbe } : {}),
      analysis: bundle.analysis,
      xUnit: bundle.xUnit,
      yUnit: bundle.yUnit,
      status: "unmatched",
      uncertainty: rawUncertainty,
      measuredPointCount: input.points.length,
      overlapPoints: 0,
      hasEnvelope: bundle.envelope !== undefined,
      reason: `X 轴${xConv.reason}`,
      calibrationHints: [`X 轴${xConv.reason}`],
    };
  }

  const yConv = resolveUnitScale(input.yUnit, bundle.yUnit);
  if (!yConv.ok) {
    return {
      probe: bundle.probe,
      ...(requestedProbe !== undefined ? { requestedProbe } : {}),
      analysis: bundle.analysis,
      xUnit: bundle.xUnit,
      yUnit: bundle.yUnit,
      status: "unmatched",
      uncertainty: rawUncertainty,
      measuredPointCount: input.points.length,
      overlapPoints: 0,
      hasEnvelope: bundle.envelope !== undefined,
      reason: `Y 轴${yConv.reason}`,
      calibrationHints: [`Y 轴${yConv.reason}`],
    };
  }

  const uncertainty = rawUncertainty * yConv.factor;
  const simX =
    bundle.nominal && bundle.nominal.x.length >= 2
      ? bundle.nominal.x
      : bundle.envelope?.x;
  const simY =
    bundle.nominal && bundle.nominal.y.length >= 2
      ? bundle.nominal.y
      : bundle.envelope
        ? bundle.envelope.yMin.map((minV, idx) => (minV + (bundle.envelope!.yMax[idx] ?? minV)) / 2)
        : undefined;

  if (!simX || !simY || simX.length < 2 || simY.length < 2) {
    const emptyReason = `仿真波形 "${bundle.probe}" 缺少有效的数据点序列。`;
    return {
      probe: bundle.probe,
      ...(requestedProbe !== undefined ? { requestedProbe } : {}),
      analysis: bundle.analysis,
      xUnit: bundle.xUnit,
      yUnit: bundle.yUnit,
      status: "unmatched",
      uncertainty,
      measuredPointCount: input.points.length,
      overlapPoints: 0,
      hasEnvelope: false,
      reason: emptyReason,
      calibrationHints: [emptyReason],
    };
  }

  const useLogX = bundle.xScale === "log";
  const simStart = simX[0]!;
  const simEnd = simX[simX.length - 1]!;
  const scaledPoints = input.points.map((pt) => ({
    x: pt.x * xConv.factor,
    y: pt.y * yConv.factor,
  }));
  const measStart = scaledPoints[0]!.x;
  const measEnd = scaledPoints[scaledPoints.length - 1]!.x;
  const overlapStart = Math.max(simStart, measStart);
  const overlapEnd = Math.min(simEnd, measEnd);
  const xEps = ZERO_DENOM_EPS * Math.max(1, Math.abs(simStart), Math.abs(simEnd));

  if (overlapEnd < overlapStart - xEps) {
    const noOverlapReason = `实测波形 X 轴区间 [${measStart}, ${measEnd}] ${bundle.xUnit} 与仿真区间 [${simStart}, ${simEnd}] ${bundle.xUnit} 无重叠。`;
    return {
      probe: bundle.probe,
      ...(requestedProbe !== undefined ? { requestedProbe } : {}),
      analysis: bundle.analysis,
      xUnit: bundle.xUnit,
      yUnit: bundle.yUnit,
      status: "unmatched",
      uncertainty,
      measuredPointCount: input.points.length,
      overlapPoints: 0,
      hasEnvelope: bundle.envelope !== undefined,
      reason: noOverlapReason,
      calibrationHints: [noOverlapReason],
    };
  }

  const envelope =
    bundle.envelope &&
    bundle.envelope.x.length >= 2 &&
    bundle.envelope.yMin.length === bundle.envelope.x.length &&
    bundle.envelope.yMax.length === bundle.envelope.x.length
      ? bundle.envelope
      : undefined;

  let overlapPoints = 0;
  let sumSqErr = 0;
  let sumBias = 0;
  let maxAbsError = 0;
  let worstX: number | undefined;
  let ySimMin = Number.POSITIVE_INFINITY;
  let ySimMax = Number.NEGATIVE_INFINITY;
  let sumSqSim = 0;
  let envPoints = 0;
  let pureContainedCount = 0;
  let effContainedCount = 0;

  for (const pt of scaledPoints) {
    if (pt.x < overlapStart - xEps || pt.x > overlapEnd + xEps) {
      continue;
    }
    const ySim = interpolateOnSeries(simX, simY, pt.x, useLogX);
    if (ySim === undefined || !Number.isFinite(ySim)) {
      continue;
    }
    overlapPoints++;
    const err = pt.y - ySim;
    const absErr = Math.abs(err);
    sumSqErr += err * err;
    sumBias += err;
    sumSqSim += ySim * ySim;
    if (ySim < ySimMin) ySimMin = ySim;
    if (ySim > ySimMax) ySimMax = ySim;
    if (absErr >= maxAbsError) {
      maxAbsError = absErr;
      worstX = pt.x;
    }

    const yEps = ZERO_DENOM_EPS * Math.max(1, Math.abs(ySim), Math.abs(pt.y));
    if (envelope) {
      const envMin = interpolateOnSeries(envelope.x, envelope.yMin, pt.x, useLogX);
      const envMax = interpolateOnSeries(envelope.x, envelope.yMax, pt.x, useLogX);
      if (envMin !== undefined && envMax !== undefined) {
        envPoints++;
        const low = Math.min(envMin, envMax);
        const high = Math.max(envMin, envMax);
        if (pt.y >= low - yEps && pt.y <= high + yEps) {
          pureContainedCount++;
        }
        if (pt.y >= low - uncertainty - yEps && pt.y <= high + uncertainty + yEps) {
          effContainedCount++;
        }
      }
    } else if (uncertainty > 0) {
      envPoints++;
      if (absErr <= yEps) {
        pureContainedCount++;
      }
      if (absErr <= uncertainty + yEps) {
        effContainedCount++;
      }
    }
  }

  if (overlapPoints === 0) {
    const noPtsReason = `重叠 X 轴区间 [${overlapStart}, ${overlapEnd}] 内没有可用的实测采样点。`;
    return {
      probe: bundle.probe,
      ...(requestedProbe !== undefined ? { requestedProbe } : {}),
      analysis: bundle.analysis,
      xUnit: bundle.xUnit,
      yUnit: bundle.yUnit,
      status: "unmatched",
      uncertainty,
      measuredPointCount: input.points.length,
      overlapPoints: 0,
      overlapRange: [overlapStart, overlapEnd],
      hasEnvelope: envelope !== undefined,
      reason: noPtsReason,
      calibrationHints: [noPtsReason],
    };
  }

  const rmse = Math.sqrt(sumSqErr / overlapPoints);
  const meanBias = sumBias / overlapPoints;
  const simSpan = ySimMax - ySimMin;
  const simRms = Math.sqrt(sumSqSim / overlapPoints);
  const scaleDenom = Math.max(simSpan, simRms);
  const relRmsePct =
    scaleDenom > ZERO_DENOM_EPS
      ? (rmse / scaleDenom) * 100
      : rmse <= ZERO_DENOM_EPS
        ? 0
        : null;

  const pureEnvelopeContainmentPct =
    envPoints > 0 ? (pureContainedCount / envPoints) * 100 : null;
  const envelopeContainmentPct =
    envPoints > 0 ? (effContainedCount / envPoints) * 100 : null;

  const minContainment =
    options.minEnvelopeContainmentPct ?? DEFAULT_MIN_ENVELOPE_CONTAINMENT_PCT;
  const minWarnContainment =
    options.minWarningContainmentPct ?? DEFAULT_MIN_WARNING_CONTAINMENT_PCT;
  const maxRelRmse = options.maxRelRmsePct ?? DEFAULT_MAX_REL_RMSE_PCT;
  const maxWarnRelRmse = options.maxWarningRelRmsePct ?? DEFAULT_MAX_WARNING_REL_RMSE_PCT;

  let status: MeasurementCompareItemStatus;
  if (envelope && envelopeContainmentPct !== null && pureEnvelopeContainmentPct !== null) {
    if (
      pureEnvelopeContainmentPct >= minContainment &&
      (relRmsePct === null || relRmsePct <= maxWarnRelRmse)
    ) {
      status = "match";
    } else if (envelopeContainmentPct >= minContainment) {
      status = "within-uncertainty";
    } else if (
      envelopeContainmentPct >= minWarnContainment ||
      (relRmsePct !== null && relRmsePct <= maxWarnRelRmse)
    ) {
      status = "drift-warning";
    } else {
      status = "mismatch";
    }
  } else {
    if (maxAbsError <= ZERO_DENOM_EPS || (relRmsePct !== null && relRmsePct <= maxRelRmse)) {
      status = "match";
    } else if (
      uncertainty > 0 &&
      envelopeContainmentPct !== null &&
      envelopeContainmentPct >= minContainment
    ) {
      status = "within-uncertainty";
    } else if (relRmsePct !== null && relRmsePct <= maxWarnRelRmse) {
      status = "drift-warning";
    } else {
      status = "mismatch";
    }
  }

  const matchingLimit = result.nominal?.limits.find(
    (l) => normalizeProbeKey(l.probe) === normalizeProbeKey(bundle.probe)
  );
  const hints = buildDomainHints({
    result,
    ...(matchingLimit ? { limitId: matchingLimit.limitId, metric: matchingLimit.metric } : {}),
    probe: bundle.probe,
    analysis: bundle.analysis,
    signedError: meanBias,
    ambientTempC: input.ambientTempC,
    status,
    uncertainty,
  });

  if ((status === "drift-warning" || status === "mismatch") && worstX !== undefined) {
    hints.unshift(
      `最大波形偏差 ${formatCompactNum(maxAbsError)} ${bundle.yUnit} 出现在 X=${formatCompactNum(
        worstX
      )} ${bundle.xUnit}，平均偏置 ${meanBias >= 0 ? "+" : ""}${formatCompactNum(meanBias)} ${
        bundle.yUnit
      }${
        envelopeContainmentPct !== null
          ? `，包络包含率 ${envelopeContainmentPct.toFixed(1)}%`
          : ""
      }。`
    );
  }

  return {
    probe: bundle.probe,
    ...(requestedProbe !== undefined ? { requestedProbe } : {}),
    analysis: bundle.analysis,
    xUnit: bundle.xUnit,
    yUnit: bundle.yUnit,
    status,
    uncertainty,
    measuredPointCount: input.points.length,
    overlapPoints,
    overlapRange: [overlapStart, overlapEnd],
    hasEnvelope: envelope !== undefined,
    rmse,
    maxAbsError,
    ...(worstX !== undefined ? { worstX } : {}),
    meanBias,
    relRmsePct,
    pureEnvelopeContainmentPct,
    envelopeContainmentPct,
    calibrationHints: dedupeStrings(hints),
  };
}

function summarizeStatuses(
  statuses: readonly MeasurementCompareItemStatus[]
): {
  readonly summary: MeasurementCompareSummary;
  readonly overallStatus: MeasurementCompareOverallStatus;
  readonly ok: boolean;
} {
  let matched = 0;
  let withinUncertainty = 0;
  let driftWarning = 0;
  let mismatch = 0;
  let unmatched = 0;

  for (const s of statuses) {
    if (s === "match") matched++;
    else if (s === "within-uncertainty") withinUncertainty++;
    else if (s === "drift-warning") driftWarning++;
    else if (s === "mismatch") mismatch++;
    else unmatched++;
  }

  const total = statuses.length;
  let overallStatus: MeasurementCompareOverallStatus;
  if (total === 0 || unmatched > 0) {
    overallStatus = mismatch > 0 ? "mismatch" : "unmatched";
  } else if (mismatch > 0) {
    overallStatus = "mismatch";
  } else if (driftWarning > 0) {
    overallStatus = "drift-warning";
  } else if (withinUncertainty > 0) {
    overallStatus = "pass-with-uncertainty";
  } else {
    overallStatus = "pass";
  }

  const ok =
    total > 0 &&
    mismatch === 0 &&
    driftWarning === 0 &&
    unmatched === 0;

  return {
    summary: {
      total,
      matched,
      withinUncertainty,
      driftWarning,
      mismatch,
      unmatched,
    },
    overallStatus,
    ok,
  };
}

/**
 * Compares a SpiceGuard `AnalysisResult` against measured metrics (JSON)
 * or two-column oscilloscope/Bode waveform data (CSV).
 */
export function compareWithMeasurements(
  analysisResult: AnalysisResult,
  measured: MeasuredInput,
  options: MeasurementCompareOptions = {}
): MeasurementCompareResult {
  if (isMeasuredWaveformInput(measured)) {
    const waveform = compareWaveformWithResult(analysisResult, measured, options);
    const { summary, overallStatus, ok } = summarizeStatuses([waveform.status]);
    return {
      schemaVersion: 1,
      ok,
      exitCode: ok ? 0 : 1,
      overallStatus,
      mode: "waveform",
      projectPath: analysisResult.projectPath,
      ...(analysisResult.projectName !== undefined
        ? { projectName: analysisResult.projectName }
        : {}),
      inputMetadata: {
        format: "waveform-csv",
        ...(measured.syntheticFixture !== undefined
          ? { syntheticFixture: measured.syntheticFixture }
          : {}),
        ...(measured.instrument !== undefined ? { instrument: measured.instrument } : {}),
        ...(measured.ambientTempC !== undefined ? { ambientTempC: measured.ambientTempC } : {}),
        ...(measured.measuredAt !== undefined ? { measuredAt: measured.measuredAt } : {}),
        ...(measured.notes !== undefined ? { notes: measured.notes } : {}),
      },
      summary,
      metrics: [],
      waveform,
      calibrationHints: waveform.calibrationHints,
    };
  }

  const refs = buildLimitReferences(analysisResult);
  const metrics = measured.measurements.map((item, idx) =>
    compareSingleMetric(
      analysisResult,
      item,
      idx,
      refs,
      measured.ambientTempC,
      options
    )
  );
  const { summary, overallStatus, ok } = summarizeStatuses(metrics.map((m) => m.status));
  const combinedHints = dedupeStrings(metrics.flatMap((m) => m.calibrationHints));

  return {
    schemaVersion: 1,
    ok,
    exitCode: ok ? 0 : 1,
    overallStatus,
    mode: "metrics",
    projectPath: analysisResult.projectPath,
    ...(analysisResult.projectName !== undefined
      ? { projectName: analysisResult.projectName }
      : {}),
    inputMetadata: {
      format: "metrics-json",
      ...(measured.syntheticFixture !== undefined
        ? { syntheticFixture: measured.syntheticFixture }
        : {}),
      ...(measured.instrument !== undefined ? { instrument: measured.instrument } : {}),
      ...(measured.ambientTempC !== undefined ? { ambientTempC: measured.ambientTempC } : {}),
      ...(measured.measuredAt !== undefined ? { measuredAt: measured.measuredAt } : {}),
      ...(measured.notes !== undefined ? { notes: measured.notes } : {}),
    },
    summary,
    metrics,
    calibrationHints: combinedHints,
  };
}

function formatCompactNum(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "n/a";
  }
  if (value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e-3 && abs < 1e5) {
    return Number(value.toPrecision(6)).toString();
  }
  return value.toExponential(3);
}

function statusBadgeZh(status: MeasurementCompareItemStatus): string {
  switch (status) {
    case "match":
      return "匹配 (match)";
    case "within-uncertainty":
      return "不确定度内通过 (within-uncertainty)";
    case "drift-warning":
      return "漂移告警 (drift-warning)";
    case "mismatch":
      return "失配 (mismatch)";
    case "unmatched":
      return "未对齐 (unmatched)";
  }
}

/**
 * Formats a `MeasurementCompareResult` into a structured Chinese engineering Markdown summary.
 */
export function formatMeasurementCompareMarkdown(
  report: MeasurementCompareResult
): string {
  const lines: string[] = [
    "# SpiceGuard 实测与仿真对标报告",
    "",
    `- **总体结论**：\`${report.overallStatus}\`（**${report.ok ? "PASS" : "FAIL"}**，退出码 \`${report.exitCode}\`）`,
    `- **比对模式**：\`${report.mode}\`（输入格式 \`${report.inputMetadata.format}\`）`,
    `- **工程路径**：\`${report.projectPath}\`${
      report.projectName ? `（${report.projectName}）` : ""
    }`,
  ];

  if (report.inputMetadata.syntheticFixture) {
    lines.push(
      "- **数据来源声明**：该输入标记为 `syntheticFixture=true`（合成校准夹具，非物理实验室实测读数）。"
    );
  }
  if (report.inputMetadata.instrument) {
    lines.push(`- **测试仪器**：${report.inputMetadata.instrument}`);
  }
  if (report.inputMetadata.ambientTempC !== undefined) {
    lines.push(`- **环境温度**：${report.inputMetadata.ambientTempC} °C`);
  }
  if (report.inputMetadata.measuredAt) {
    lines.push(`- **测量时间**：${report.inputMetadata.measuredAt}`);
  }
  if (report.inputMetadata.notes) {
    lines.push(`- **备注**：${report.inputMetadata.notes}`);
  }

  lines.push(
    `- **汇总统计**：总计 ${report.summary.total} 项 | 匹配 ${report.summary.matched} | 不确定度内通过 ${report.summary.withinUncertainty} | 漂移告警 ${report.summary.driftWarning} | 失配 ${report.summary.mismatch} | 未对齐 ${report.summary.unmatched}`,
    ""
  );

  if (report.mode === "metrics" && report.metrics.length > 0) {
    lines.push(
      "## 指标对标明细",
      "",
      "| 条目 / Limit ID | 探针 / 指标 | 实测值 (±不确定度) | 仿真标称 | 仿真容差带 [min, max] | 绝对误差 | 相对误差 | 判定 |",
      "|---|---|---|---|---|---|---|---|"
    );

    for (const m of report.metrics) {
      const unitSuffix = m.unit ? ` ${m.unit}` : "";
      const uncStr = m.uncertainty > 0 ? ` ± ${formatCompactNum(m.uncertainty)}` : "";
      const bandStr =
        m.simMin !== undefined && m.simMax !== undefined
          ? `[${formatCompactNum(m.simMin)}, ${formatCompactNum(m.simMax)}]${unitSuffix}`
          : "n/a";
      const relStr =
        m.relErrorPct === null
          ? "n/a (标称≈0)"
          : m.relErrorPct !== undefined
            ? `${m.relErrorPct.toFixed(2)}%`
            : "n/a";
      const idLabel = m.limitId ? `\`${m.limitId}\`` : `\`${m.itemId}\``;
      const probeLabel = m.probe ? `\`${m.probe}\` (${m.metric ?? "value"})` : "-";
      lines.push(
        `| ${idLabel} | ${probeLabel} | ${formatCompactNum(m.measuredValue)}${uncStr}${unitSuffix} | ${formatCompactNum(
          m.simulatedNominal
        )}${unitSuffix} | ${bandStr} | ${formatCompactNum(m.absError)}${unitSuffix} | ${relStr} | **${statusBadgeZh(
          m.status
        )}** |`
      );
    }
    lines.push("");
  }

  if (report.mode === "waveform" && report.waveform) {
    const wf = report.waveform;
    const xU = wf.xUnit ? ` ${wf.xUnit}` : "";
    const yU = wf.yUnit ? ` ${wf.yUnit}` : "";
    lines.push(
      "## 波形对齐明细",
      "",
      "| 探针 | 分析类型 | 重叠点数 / 总点数 | 重叠区间 | RMSE | 相对 RMSE | 最大绝对误差 | 平均偏置 | 包络包含率 | 判定 |",
      "|---|---|---|---|---|---|---|---|---|---|"
    );
    const rangeStr = wf.overlapRange
      ? `[${formatCompactNum(wf.overlapRange[0])}, ${formatCompactNum(wf.overlapRange[1])}]${xU}`
      : "n/a";
    const relRmseStr =
      wf.relRmsePct === null
        ? "n/a"
        : wf.relRmsePct !== undefined
          ? `${wf.relRmsePct.toFixed(2)}%`
          : "n/a";
    const containStr =
      wf.envelopeContainmentPct !== null && wf.envelopeContainmentPct !== undefined
        ? `${wf.envelopeContainmentPct.toFixed(1)}%`
        : "n/a";
    lines.push(
      `| \`${wf.probe}\` | \`${wf.analysis ?? "unknown"}\` | ${wf.overlapPoints} / ${
        wf.measuredPointCount
      } | ${rangeStr} | ${formatCompactNum(wf.rmse)}${yU} | ${relRmseStr} | ${formatCompactNum(
        wf.maxAbsError
      )}${yU} | ${formatCompactNum(wf.meanBias)}${yU} | ${containStr} | **${statusBadgeZh(
        wf.status
      )}** |`
    );
    if (wf.reason) {
      lines.push("", `> **说明**：${wf.reason}`);
    }
    lines.push("");
  }

  if (report.calibrationHints.length > 0) {
    lines.push("## 工程误差归因与校准建议", "");
    for (const hint of report.calibrationHints) {
      lines.push(`- ${hint}`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}
