import type {
  CaseEvaluation,
  CaseStatus,
  CornerSummary,
  CpkStats,
  LimitEvaluation,
  LimitMetric,
  LimitSpec,
  MetricDistributionStats,
  MonteCarloSummary,
  SamplePlan,
  YieldStats,
} from "../core/index.js";
import type { CompiledNodeMap } from "../spice/compile.js";
import { findVariable } from "../spice/netlist.js";
import type {
  SpiceAnalysisKind,
  SpiceComplexNumber,
  SpiceComplexVariable,
  SpiceRealVariable,
  SpiceSimulationResult,
  SpiceVariable,
} from "../spice/types.js";

export type ResolvedProbeSeries =
  | {
      readonly ok: true;
      readonly dataType: "real";
      readonly analysis: SpiceAnalysisKind;
      readonly probe: string;
      readonly axisName?: string;
      readonly axis?: readonly number[];
      readonly values: readonly number[];
    }
  | {
      readonly ok: true;
      readonly dataType: "complex";
      readonly analysis: SpiceAnalysisKind;
      readonly probe: string;
      readonly axisName?: string;
      readonly axis?: readonly number[];
      readonly values: readonly SpiceComplexNumber[];
    }
  | {
      readonly ok: false;
      readonly probe: string;
      readonly reason: string;
    };

export interface EvaluateCaseOptions {
  readonly nodeMap?: CompiledNodeMap;
  readonly durationMs?: number;
}

export interface FailedCaseErrorInfo {
  readonly code?: string;
  readonly message: string;
  readonly durationMs?: number;
}

export interface CpkBounds {
  readonly lsl?: number;
  readonly usl?: number;
}

export interface CpkOptions {
  readonly iidAssumed?: boolean;
  readonly minSamples?: number;
}

export interface MetricDistributionOptions {
  readonly iidAssumed?: boolean;
  readonly minCpkSamples?: number;
}

export interface MonteCarloSummaryMeta {
  readonly seed: number;
  readonly algorithmVersion: string;
  readonly temperatureC: number;
  readonly varyRefs: readonly string[];
}

const DEFAULT_MIN_CPK_SAMPLES = 30;
const FLAT_SIGNAL_THRESHOLD = 1e-9;

function buildNetLowerLookup(nodeMap?: CompiledNodeMap): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!nodeMap) {
    return map;
  }
  for (const [netName, spiceNode] of Object.entries(nodeMap.netToSpice)) {
    const key = netName.trim().toLowerCase();
    if (key) {
      map.set(key, spiceNode);
    }
  }
  return map;
}

function mapNetToSpice(rawNet: string, netLowerLookup: ReadonlyMap<string, string>): string | undefined {
  const key = rawNet.trim().toLowerCase();
  if (!key) return undefined;
  if (key === "0") return "0";
  return netLowerLookup.get(key);
}

function validateRealVector(values: readonly number[], label: string): string | undefined {
  if (values.length === 0) {
    return `${label} vector is empty.`;
  }
  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (val === undefined || !Number.isFinite(val)) {
      return `${label} contains non-finite value at index ${i} (${String(val)}).`;
    }
  }
  return undefined;
}

function validateComplexVector(
  values: readonly SpiceComplexNumber[],
  label: string
): string | undefined {
  if (values.length === 0) {
    return `${label} vector is empty.`;
  }
  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (!val || !Number.isFinite(val.real) || !Number.isFinite(val.img)) {
      return `${label} contains non-finite complex value at index ${i}.`;
    }
  }
  return undefined;
}

function extractAxis(
  simResult: SpiceSimulationResult
):
  | { readonly ok: true; readonly axisName?: string; readonly axis?: readonly number[] }
  | { readonly ok: false; readonly reason: string } {
  if (simResult.analysis === "tran") {
    const timeVar =
      findVariable(simResult, "time") ??
      simResult.data.find((v) => v.type === "time");
    if (!timeVar) {
      return { ok: false, reason: 'Missing required "time" axis variable in transient simulation result.' };
    }
    if (simResult.dataType === "real") {
      const realVar = timeVar as SpiceRealVariable;
      const err = validateRealVector(realVar.values, 'Axis "time"');
      if (err) return { ok: false, reason: err };
      return { ok: true, axisName: realVar.name, axis: realVar.values };
    }
    const complexVar = timeVar as SpiceComplexVariable;
    const err = validateComplexVector(complexVar.values, 'Axis "time"');
    if (err) return { ok: false, reason: err };
    return {
      ok: true,
      axisName: complexVar.name,
      axis: complexVar.values.map((c) => c.real),
    };
  }

  if (simResult.analysis === "ac") {
    const freqVar =
      findVariable(simResult, "frequency") ??
      findVariable(simResult, "freq") ??
      simResult.data.find((v) => v.type === "frequency");
    if (!freqVar) {
      return { ok: false, reason: 'Missing required "frequency" axis variable in AC simulation result.' };
    }
    let freqs: number[];
    if (simResult.dataType === "complex") {
      const complexVar = freqVar as SpiceComplexVariable;
      const err = validateComplexVector(complexVar.values, 'Axis "frequency"');
      if (err) return { ok: false, reason: err };
      freqs = complexVar.values.map((c) => c.real);
    } else {
      const realVar = freqVar as SpiceRealVariable;
      const err = validateRealVector(realVar.values, 'Axis "frequency"');
      if (err) return { ok: false, reason: err };
      freqs = [...realVar.values];
    }
    for (let i = 0; i < freqs.length; i++) {
      const f = freqs[i];
      if (f === undefined || !Number.isFinite(f) || f <= 0) {
        return {
          ok: false,
          reason: `AC "frequency" axis contains non-positive or non-finite value at index ${i} (${String(f)}).`,
        };
      }
    }
    return { ok: true, axisName: freqVar.name, axis: freqs };
  }

  // Axis is optional for op / dc / noise / unknown
  return { ok: true };
}

type NodeLookupOutcome =
  | { readonly kind: "variable"; readonly variable: SpiceVariable }
  | { readonly kind: "ground" }
  | { readonly kind: "missing"; readonly mapped?: string };

function lookupSingleNodeVoltage(
  simResult: SpiceSimulationResult,
  rawNet: string,
  netLowerLookup: ReadonlyMap<string, string>
): NodeLookupOutcome {
  const cleanNet = rawNet.trim();
  const mapped = mapNetToSpice(cleanNet, netLowerLookup);

  const vCandidates: string[] = [];
  if (mapped !== undefined) {
    vCandidates.push(`v(${mapped})`);
  }
  vCandidates.push(`v(${cleanNet})`);

  for (const candidate of vCandidates) {
    const found = findVariable(simResult, candidate);
    if (found) {
      return { kind: "variable", variable: found };
    }
  }

  const bareCandidates = mapped !== undefined ? [mapped, cleanNet] : [cleanNet];
  for (const bare of bareCandidates) {
    const found = findVariable(simResult, bare);
    if (found && (found.type === "voltage" || found.type === "notype")) {
      return { kind: "variable", variable: found };
    }
  }

  if (mapped === "0" || cleanNet === "0") {
    return { kind: "ground" };
  }

  return mapped !== undefined ? { kind: "missing", mapped } : { kind: "missing" };
}

function finalizeSeries(
  simResult: SpiceSimulationResult,
  probe: string,
  axisName: string | undefined,
  axis: readonly number[] | undefined,
  values: readonly number[] | readonly SpiceComplexNumber[]
): ResolvedProbeSeries {
  if (simResult.dataType === "real") {
    const realValues = values as readonly number[];
    const valErr = validateRealVector(realValues, `Probe "${probe}"`);
    if (valErr) {
      return { ok: false, probe, reason: valErr };
    }
    if (axis !== undefined && axis.length !== realValues.length) {
      return {
        ok: false,
        probe,
        reason: `Vector length mismatch between axis "${axisName ?? "axis"}" (${axis.length}) and probe "${probe}" (${realValues.length}).`,
      };
    }
    const result: {
      ok: true;
      dataType: "real";
      analysis: SpiceAnalysisKind;
      probe: string;
      axisName?: string;
      axis?: readonly number[];
      values: readonly number[];
    } = {
      ok: true,
      dataType: "real",
      analysis: simResult.analysis,
      probe,
      values: realValues,
    };
    if (axisName !== undefined && axis !== undefined) {
      result.axisName = axisName;
      result.axis = axis;
    }
    return result;
  }

  const complexValues = values as readonly SpiceComplexNumber[];
  const valErr = validateComplexVector(complexValues, `Probe "${probe}"`);
  if (valErr) {
    return { ok: false, probe, reason: valErr };
  }
  if (axis !== undefined && axis.length !== complexValues.length) {
    return {
      ok: false,
      probe,
      reason: `Vector length mismatch between axis "${axisName ?? "axis"}" (${axis.length}) and probe "${probe}" (${complexValues.length}).`,
    };
  }
  const result: {
    ok: true;
    dataType: "complex";
    analysis: SpiceAnalysisKind;
    probe: string;
    axisName?: string;
    axis?: readonly number[];
    values: readonly SpiceComplexNumber[];
  } = {
    ok: true,
    dataType: "complex",
    analysis: simResult.analysis,
    probe,
    values: complexValues,
  };
  if (axisName !== undefined && axis !== undefined) {
    result.axisName = axisName;
    result.axis = axis;
  }
  return result;
}

/**
 * Resolves a probe expression (`v(net)`, differential `v(netA, netB)`, or `i(src)`) from
 * a `SpiceSimulationResult`, mapping schematic net names case-insensitively through `nodeMap`
 * and validating axis presence, non-empty vectors, equal lengths, and finiteness.
 */
export function resolveProbeValues(
  simResult: SpiceSimulationResult,
  probe: string,
  nodeMap?: CompiledNodeMap
): ResolvedProbeSeries {
  const trimmedProbe = probe.trim();
  if (!trimmedProbe) {
    return { ok: false, probe, reason: "Probe expression is empty." };
  }

  const axisOutcome = extractAxis(simResult);
  if (!axisOutcome.ok) {
    return { ok: false, probe: trimmedProbe, reason: axisOutcome.reason };
  }
  const { axisName, axis } = axisOutcome;
  const netLowerLookup = buildNetLowerLookup(nodeMap);

  // 1. Differential voltage probe: v(netA, netB)
  const diffMatch = /^v\(\s*([^,\s)]+)\s*,\s*([^,\s)]+)\s*\)$/i.exec(trimmedProbe);
  if (diffMatch && diffMatch[1] && diffMatch[2]) {
    const netA = diffMatch[1].trim();
    const netB = diffMatch[2].trim();
    const mappedA = mapNetToSpice(netA, netLowerLookup);
    const mappedB = mapNetToSpice(netB, netLowerLookup);

    const directCandidates = [trimmedProbe];
    if (mappedA !== undefined || mappedB !== undefined) {
      const a = mappedA ?? netA;
      const b = mappedB ?? netB;
      directCandidates.push(`v(${a},${b})`, `v(${a}, ${b})`);
    }
    for (const candidate of directCandidates) {
      const directVar = findVariable(simResult, candidate);
      if (directVar) {
        return finalizeSeries(simResult, trimmedProbe, axisName, axis, directVar.values);
      }
    }

    const resA = lookupSingleNodeVoltage(simResult, netA, netLowerLookup);
    const resB = lookupSingleNodeVoltage(simResult, netB, netLowerLookup);
    if (resA.kind === "missing") {
      return {
        ok: false,
        probe: trimmedProbe,
        reason: `Differential probe "${trimmedProbe}" could not resolve positive node "${netA}"${resA.mapped ? ` (SPICE node "${resA.mapped}")` : ""}.`,
      };
    }
    if (resB.kind === "missing") {
      return {
        ok: false,
        probe: trimmedProbe,
        reason: `Differential probe "${trimmedProbe}" could not resolve negative node "${netB}"${resB.mapped ? ` (SPICE node "${resB.mapped}")` : ""}.`,
      };
    }

    const fallbackLen = axis?.length ?? simResult.numPoints;
    const lenA = resA.kind === "variable" ? resA.variable.values.length : undefined;
    const lenB = resB.kind === "variable" ? resB.variable.values.length : undefined;
    if (lenA !== undefined && lenB !== undefined && lenA !== lenB) {
      return {
        ok: false,
        probe: trimmedProbe,
        reason: `Differential probe "${trimmedProbe}" node vector length mismatch: "${netA}" (${lenA}) vs "${netB}" (${lenB}).`,
      };
    }
    const length = lenA ?? lenB ?? fallbackLen;
    if (length <= 0) {
      return { ok: false, probe: trimmedProbe, reason: `Differential probe "${trimmedProbe}" vector is empty.` };
    }

    if (simResult.dataType === "real") {
      const valsA = resA.kind === "variable" ? (resA.variable as SpiceRealVariable).values : undefined;
      const valsB = resB.kind === "variable" ? (resB.variable as SpiceRealVariable).values : undefined;
      if (valsA) {
        const errA = validateRealVector(valsA, `Node "${netA}"`);
        if (errA) return { ok: false, probe: trimmedProbe, reason: errA };
      }
      if (valsB) {
        const errB = validateRealVector(valsB, `Node "${netB}"`);
        if (errB) return { ok: false, probe: trimmedProbe, reason: errB };
      }
      const diff: number[] = new Array(length);
      for (let i = 0; i < length; i++) {
        diff[i] = (valsA ? valsA[i]! : 0) - (valsB ? valsB[i]! : 0);
      }
      return finalizeSeries(simResult, trimmedProbe, axisName, axis, diff);
    }

    const valsA = resA.kind === "variable" ? (resA.variable as SpiceComplexVariable).values : undefined;
    const valsB = resB.kind === "variable" ? (resB.variable as SpiceComplexVariable).values : undefined;
    if (valsA) {
      const errA = validateComplexVector(valsA, `Node "${netA}"`);
      if (errA) return { ok: false, probe: trimmedProbe, reason: errA };
    }
    if (valsB) {
      const errB = validateComplexVector(valsB, `Node "${netB}"`);
      if (errB) return { ok: false, probe: trimmedProbe, reason: errB };
    }
    const diff: SpiceComplexNumber[] = new Array(length);
    for (let i = 0; i < length; i++) {
      const a = valsA ? valsA[i]! : { real: 0, img: 0 };
      const b = valsB ? valsB[i]! : { real: 0, img: 0 };
      diff[i] = { real: a.real - b.real, img: a.img - b.img };
    }
    return finalizeSeries(simResult, trimmedProbe, axisName, axis, diff);
  }

  // 2. Single-ended voltage probe: v(net)
  const singleVMatch = /^v\(\s*([^,\s)]+)\s*\)$/i.exec(trimmedProbe);
  if (singleVMatch && singleVMatch[1]) {
    const net = singleVMatch[1].trim();
    const res = lookupSingleNodeVoltage(simResult, net, netLowerLookup);
    if (res.kind === "variable") {
      return finalizeSeries(simResult, trimmedProbe, axisName, axis, res.variable.values);
    }
    if (res.kind === "ground") {
      const length = axis?.length ?? simResult.numPoints;
      if (length <= 0) {
        return { ok: false, probe: trimmedProbe, reason: `Ground probe "${trimmedProbe}" vector is empty.` };
      }
      if (simResult.dataType === "real") {
        return finalizeSeries(simResult, trimmedProbe, axisName, axis, new Array<number>(length).fill(0));
      }
      const zeros: SpiceComplexNumber[] = Array.from({ length }, () => ({ real: 0, img: 0 }));
      return finalizeSeries(simResult, trimmedProbe, axisName, axis, zeros);
    }
    return {
      ok: false,
      probe: trimmedProbe,
      reason: `Probe "${trimmedProbe}" not found in simulation result${res.mapped ? ` (mapped SPICE node "${res.mapped}")` : ""}. Available variables: ${simResult.variableNames.join(", ") || "(none)"}.`,
    };
  }

  // 3. Current probe: i(src) or a saved device current, e.g. i(LED3).
  const currMatch = /^i\(\s*([^,\s)]+)\s*\)$/i.exec(trimmedProbe);
  if (currMatch && currMatch[1]) {
    const src = currMatch[1].trim();
    const currCandidates = [trimmedProbe, `i(${src})`, `${src}#branch`, `i(${src}#branch)`];
    const saved = nodeMap?.currentByRef?.[src.toLowerCase()];
    if (saved) currCandidates.unshift(`i(${saved})`, saved);
    for (const candidate of currCandidates) {
      const found = findVariable(simResult, candidate);
      if (found) {
        return finalizeSeries(simResult, trimmedProbe, axisName, axis, found.values);
      }
    }
    return {
      ok: false,
      probe: trimmedProbe,
      reason: `Current probe "${trimmedProbe}" not found in simulation result. Available variables: ${simResult.variableNames.join(", ") || "(none)"}.`,
    };
  }

  // 4. Direct variable fallback
  const direct = findVariable(simResult, trimmedProbe);
  if (!direct) {
    return {
      ok: false,
      probe: trimmedProbe,
      reason: `Probe "${trimmedProbe}" not found in simulation result. Available variables: ${simResult.variableNames.join(", ") || "(none)"}.`,
    };
  }
  return finalizeSeries(simResult, trimmedProbe, axisName, axis, direct.values);
}

type MetricExtractOutcome =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: string };

function resolveDefaultMetric(limit: LimitSpec, analysis: SpiceAnalysisKind): LimitMetric {
  if (limit.metric !== undefined) {
    return limit.metric;
  }
  return analysis === "ac" ? "magnitude" : "value";
}

function inferMetricUnit(limit: LimitSpec, metric: LimitMetric): string | undefined {
  if (limit.unit !== undefined) {
    return limit.unit;
  }
  if (limit.minV !== undefined || limit.maxV !== undefined) {
    return "V";
  }
  switch (metric) {
    case "gain-db":
      return "dB";
    case "phase-deg":
      return "deg";
    case "cutoff-hz":
    case "frequency":
      return "Hz";
    case "period":
      return "s";
    default:
      return undefined;
  }
}

function buildDefaultLimitId(limit: LimitSpec, metric: LimitMetric): string {
  const probe = limit.probe.trim() || "probe";
  if (limit.atS !== undefined) {
    return `${probe}:${metric}@${limit.atS}s`;
  }
  if (limit.atHz !== undefined) {
    return `${probe}:${metric}@${limit.atHz}Hz`;
  }
  if (limit.windowStartS !== undefined && limit.windowEndS !== undefined) {
    return `${probe}:${metric}[${limit.windowStartS},${limit.windowEndS}]`;
  }
  return `${probe}:${metric}`;
}

function resolveLimitIds(
  limits: readonly LimitSpec[],
  analysis: SpiceAnalysisKind
): readonly string[] {
  const counts = new Map<string, number>();
  const baseIds = limits.map((limit) => {
    const explicit = limit.id?.trim();
    if (explicit) {
      return explicit;
    }
    return buildDefaultLimitId(limit, resolveDefaultMetric(limit, analysis));
  });

  for (const id of baseIds) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  return baseIds.map((id) => {
    if ((counts.get(id) ?? 0) <= 1) {
      return id;
    }
    const next = (seen.get(id) ?? 0) + 1;
    seen.set(id, next);
    return `${id}#${next}`;
  });
}

function isStrictlyIncreasing(xs: readonly number[]): boolean {
  for (let i = 1; i < xs.length; i++) {
    if (!(xs[i]! > xs[i - 1]!)) {
      return false;
    }
  }
  return true;
}

function interpolateRealLinear(
  xs: readonly number[],
  ys: readonly number[],
  targetX: number,
  axisLabel: string
): MetricExtractOutcome {
  if (xs.length === 0 || xs.length !== ys.length) {
    return { ok: false, reason: `Cannot interpolate on empty or mismatched ${axisLabel} axis.` };
  }
  if (!Number.isFinite(targetX)) {
    return { ok: false, reason: `Interpolation target (${String(targetX)}) is not finite.` };
  }
  if (!isStrictlyIncreasing(xs)) {
    return { ok: false, reason: `${axisLabel} axis must be strictly increasing for interpolation.` };
  }

  const xMin = xs[0]!;
  const xMax = xs[xs.length - 1]!;
  const edgeTol = Math.max(1e-15, Math.abs(targetX) * 1e-12);

  if (targetX < xMin - edgeTol || targetX > xMax + edgeTol) {
    return {
      ok: false,
      reason: `Target ${axisLabel}=${targetX} lies outside sampled range [${xMin}, ${xMax}].`,
    };
  }
  if (Math.abs(targetX - xMin) <= edgeTol) {
    return { ok: true, value: ys[0]! };
  }
  if (Math.abs(targetX - xMax) <= edgeTol) {
    return { ok: true, value: ys[ys.length - 1]! };
  }

  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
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
  const frac = (targetX - x0) / (x1 - x0);
  return { ok: true, value: y0 + frac * (y1 - y0) };
}

function sliceRealWindow(
  axis: readonly number[] | undefined,
  values: readonly number[],
  limit: LimitSpec
):
  | { readonly ok: true; readonly xs?: readonly number[]; readonly ys: readonly number[] }
  | { readonly ok: false; readonly reason: string } {
  const hasStart = limit.windowStartS !== undefined;
  const hasEnd = limit.windowEndS !== undefined;
  if (!hasStart && !hasEnd) {
    return axis !== undefined ? { ok: true, xs: axis, ys: values } : { ok: true, ys: values };
  }
  if (!hasStart || !hasEnd) {
    return { ok: false, reason: "Both windowStartS and windowEndS must be provided together." };
  }
  const startS = limit.windowStartS!;
  const endS = limit.windowEndS!;
  if (!Number.isFinite(startS) || !Number.isFinite(endS) || !(startS < endS)) {
    return {
      ok: false,
      reason: `Invalid time window [${String(startS)}, ${String(endS)}]: requires finite windowStartS < windowEndS.`,
    };
  }
  if (!axis || axis.length !== values.length) {
    return { ok: false, reason: "Time window metric requires a valid time axis." };
  }
  if (!isStrictlyIncreasing(axis)) {
    return { ok: false, reason: "Time axis must be strictly increasing to slice a time window." };
  }

  const startRes = interpolateRealLinear(axis, values, startS, "time");
  if (!startRes.ok) {
    return { ok: false, reason: `windowStartS error: ${startRes.reason}` };
  }
  const endRes = interpolateRealLinear(axis, values, endS, "time");
  if (!endRes.ok) {
    return { ok: false, reason: `windowEndS error: ${endRes.reason}` };
  }

  const startTol = Math.max(1e-15, Math.abs(startS) * 1e-12);
  const endTol = Math.max(1e-15, Math.abs(endS) * 1e-12);

  const winX: number[] = [startS];
  const winY: number[] = [startRes.value];
  for (let i = 0; i < axis.length; i++) {
    const t = axis[i]!;
    if (t > startS + startTol && t < endS - endTol) {
      winX.push(t);
      winY.push(values[i]!);
    }
  }
  winX.push(endS);
  winY.push(endRes.value);

  return { ok: true, xs: winX, ys: winY };
}

function extractPeriodicMetric(
  xs: readonly number[] | undefined,
  ys: readonly number[],
  metric: "period" | "frequency" | "duty-cycle"
): MetricExtractOutcome {
  if (!xs || xs.length !== ys.length) {
    return { ok: false, reason: `Metric "${metric}" requires a valid strictly increasing time axis.` };
  }
  if (xs.length < 3) {
    return { ok: false, reason: `Metric "${metric}" requires at least 3 time samples.` };
  }
  if (!isStrictlyIncreasing(xs)) {
    return { ok: false, reason: `Time axis must be strictly increasing to compute "${metric}".` };
  }

  let yMin = ys[0]!;
  let yMax = ys[0]!;
  for (let i = 1; i < ys.length; i++) {
    const v = ys[i]!;
    if (v < yMin) yMin = v;
    if (v > yMax) yMax = v;
  }

  const pkPk = yMax - yMin;
  if (!(pkPk > FLAT_SIGNAL_THRESHOLD)) {
    return {
      ok: false,
      reason: `Signal is effectively flat (peak-to-peak=${pkPk} <= ${FLAT_SIGNAL_THRESHOLD}); cannot compute "${metric}".`,
    };
  }

  const mid = 0.5 * (yMin + yMax);
  const halfHyst = 0.05 * pkPk; // 10% of pk-pk total hysteresis band around midpoint
  const lowThresh = mid - halfHyst;
  const highThresh = mid + halfHyst;

  type Edge = { readonly kind: "rising" | "falling"; readonly time: number };
  const edges: Edge[] = [];

  let state: "unknown" | "low" | "high" =
    ys[0]! <= lowThresh ? "low" : ys[0]! >= highThresh ? "high" : "unknown";
  let lastUpMidTime: number | undefined;
  let lastDownMidTime: number | undefined;

  for (let i = 0; i < ys.length - 1; i++) {
    const t0 = xs[i]!;
    const t1 = xs[i + 1]!;
    const y0 = ys[i]!;
    const y1 = ys[i + 1]!;

    if (y0 <= mid && y1 > mid) {
      const frac = (mid - y0) / (y1 - y0);
      lastUpMidTime = t0 + frac * (t1 - t0);
    } else if (y0 < mid && y1 >= mid) {
      const frac = (mid - y0) / (y1 - y0);
      lastUpMidTime = t0 + frac * (t1 - t0);
    }

    if (y0 >= mid && y1 < mid) {
      const frac = (mid - y0) / (y1 - y0);
      lastDownMidTime = t0 + frac * (t1 - t0);
    } else if (y0 > mid && y1 <= mid) {
      const frac = (mid - y0) / (y1 - y0);
      lastDownMidTime = t0 + frac * (t1 - t0);
    }

    if (state === "unknown") {
      if (y1 <= lowThresh) {
        state = "low";
        lastUpMidTime = undefined;
      } else if (y1 >= highThresh) {
        state = "high";
        lastDownMidTime = undefined;
      }
    } else if (state === "low") {
      if (y1 >= highThresh) {
        edges.push({ kind: "rising", time: lastUpMidTime ?? t1 });
        state = "high";
        lastDownMidTime = undefined;
      } else if (y1 <= lowThresh) {
        lastUpMidTime = undefined;
      }
    } else {
      if (y1 <= lowThresh) {
        edges.push({ kind: "falling", time: lastDownMidTime ?? t1 });
        state = "low";
        lastUpMidTime = undefined;
      } else if (y1 >= highThresh) {
        lastDownMidTime = undefined;
      }
    }
  }

  const risingTimes = edges.filter((e) => e.kind === "rising").map((e) => e.time);
  if (metric === "period" || metric === "frequency") {
    if (risingTimes.length < 2) {
      return {
        ok: false,
        reason: `Insufficient rising edges (found ${risingTimes.length}, need >= 2) to compute "${metric}".`,
      };
    }
    const avgPeriod =
      (risingTimes[risingTimes.length - 1]! - risingTimes[0]!) / (risingTimes.length - 1);
    if (!(avgPeriod > 0) || !Number.isFinite(avgPeriod)) {
      return { ok: false, reason: `Computed non-positive period (${String(avgPeriod)}).` };
    }
    return { ok: true, value: metric === "period" ? avgPeriod : 1 / avgPeriod };
  }

  // duty-cycle: requires at least 1 complete rising -> falling -> rising cycle
  const duties: number[] = [];
  for (let i = 0; i + 2 < edges.length; i++) {
    const e0 = edges[i]!;
    const e1 = edges[i + 1]!;
    const e2 = edges[i + 2]!;
    if (e0.kind === "rising" && e1.kind === "falling" && e2.kind === "rising") {
      const period = e2.time - e0.time;
      const highTime = e1.time - e0.time;
      if (period > 0 && highTime >= 0 && highTime <= period) {
        duties.push(highTime / period);
      }
    }
  }
  if (duties.length === 0) {
    return {
      ok: false,
      reason: 'Insufficient complete cycles (need at least 1 rising -> falling -> rising cycle) to compute "duty-cycle".',
    };
  }
  const avgDuty = duties.reduce((sum, d) => sum + d, 0) / duties.length;
  return { ok: true, value: avgDuty };
}

function extractRealMetric(
  resolved: Extract<ResolvedProbeSeries, { ok: true; dataType: "real" }>,
  limit: LimitSpec,
  metric: LimitMetric
): MetricExtractOutcome {
  if (metric === "value") {
    if (limit.atS !== undefined) {
      if (!resolved.axis) {
        return {
          ok: false,
          reason: `Limit requests value at atS=${limit.atS}s, but "${resolved.analysis}" result has no time axis.`,
        };
      }
      return interpolateRealLinear(resolved.axis, resolved.values, limit.atS, "time");
    }
    if (resolved.analysis === "op") {
      return { ok: true, value: resolved.values[0]! };
    }
    return { ok: true, value: resolved.values[resolved.values.length - 1]! };
  }

  const sliced = sliceRealWindow(resolved.axis, resolved.values, limit);
  if (!sliced.ok) {
    return { ok: false, reason: sliced.reason };
  }
  const { xs, ys } = sliced;
  if (ys.length === 0) {
    return { ok: false, reason: "Sliced signal window is empty." };
  }

  if (metric === "min" || metric === "max" || metric === "peak-to-peak" || metric === "ripple") {
    let minVal = ys[0]!;
    let maxVal = ys[0]!;
    for (let i = 1; i < ys.length; i++) {
      const v = ys[i]!;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    if (metric === "min") return { ok: true, value: minVal };
    if (metric === "max") return { ok: true, value: maxVal };
    return { ok: true, value: maxVal - minVal };
  }

  if (metric === "avg") {
    if (xs && xs.length >= 2 && isStrictlyIncreasing(xs) && xs[xs.length - 1]! > xs[0]!) {
      let area = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        area += 0.5 * (ys[i]! + ys[i + 1]!) * (xs[i + 1]! - xs[i]!);
      }
      return { ok: true, value: area / (xs[xs.length - 1]! - xs[0]!) };
    }
    let sum = 0;
    for (const y of ys) sum += y;
    return { ok: true, value: sum / ys.length };
  }

  if (metric === "rms") {
    if (xs && xs.length >= 2 && isStrictlyIncreasing(xs) && xs[xs.length - 1]! > xs[0]!) {
      let sqArea = 0;
      for (let i = 0; i < xs.length - 1; i++) {
        const y0 = ys[i]!;
        const y1 = ys[i + 1]!;
        sqArea += 0.5 * (y0 * y0 + y1 * y1) * (xs[i + 1]! - xs[i]!);
      }
      return { ok: true, value: Math.sqrt(Math.max(0, sqArea / (xs[xs.length - 1]! - xs[0]!))) };
    }
    let sqSum = 0;
    for (const y of ys) sqSum += y * y;
    return { ok: true, value: Math.sqrt(Math.max(0, sqSum / ys.length)) };
  }

  if (metric === "period" || metric === "frequency" || metric === "duty-cycle") {
    return extractPeriodicMetric(xs, ys, metric);
  }

  return {
    ok: false,
    reason: `AC metric "${metric}" is not supported on real-valued "${resolved.analysis}" data.`,
  };
}

function locateLogFreqBracket(
  freqs: readonly number[],
  targetHz: number
):
  | { readonly ok: true; readonly i0: number; readonly i1: number; readonly t: number }
  | { readonly ok: false; readonly reason: string } {
  if (!Number.isFinite(targetHz) || targetHz <= 0) {
    return { ok: false, reason: `Target frequency atHz (${String(targetHz)}) must be finite and > 0.` };
  }
  const fMin = freqs[0]!;
  const fMax = freqs[freqs.length - 1]!;
  const edgeTol = Math.max(1e-15, targetHz * 1e-12);

  if (targetHz < fMin - edgeTol || targetHz > fMax + edgeTol) {
    return {
      ok: false,
      reason: `Target frequency ${targetHz} Hz lies outside AC sweep range [${fMin}, ${fMax}] Hz.`,
    };
  }
  if (Math.abs(targetHz - fMin) <= edgeTol) {
    return { ok: true, i0: 0, i1: 0, t: 0 };
  }
  if (Math.abs(targetHz - fMax) <= edgeTol) {
    const last = freqs.length - 1;
    return { ok: true, i0: last, i1: last, t: 0 };
  }

  let lo = 0;
  let hi = freqs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (freqs[mid]! <= targetHz) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const log0 = Math.log10(freqs[lo]!);
  const log1 = Math.log10(freqs[hi]!);
  const logTarget = Math.log10(targetHz);
  const t = (logTarget - log0) / (log1 - log0);
  return { ok: true, i0: lo, i1: hi, t };
}

function normalizePhaseDeg(deg: number): number {
  let angle = deg;
  while (angle > 180) angle -= 360;
  while (angle < -180) angle += 360;
  return Object.is(angle, -0) ? 0 : angle;
}

function extractAcMetric(
  resolved: Extract<ResolvedProbeSeries, { ok: true; dataType: "complex" }>,
  limit: LimitSpec,
  metric: LimitMetric
): MetricExtractOutcome {
  const freqs = resolved.axis;
  if (!freqs || freqs.length !== resolved.values.length || freqs.length === 0) {
    return { ok: false, reason: `AC metric "${metric}" requires a valid non-empty frequency axis.` };
  }
  for (let i = 0; i < freqs.length; i++) {
    const f = freqs[i]!;
    if (!(f > 0) || !Number.isFinite(f)) {
      return { ok: false, reason: `AC frequency axis must be strictly positive (got ${String(f)} at index ${i}).` };
    }
    if (i > 0 && !(f > freqs[i - 1]!)) {
      return { ok: false, reason: `AC frequency axis must be strictly increasing (index ${i - 1}..${i}).` };
    }
  }

  const mags = resolved.values.map((c) => Math.hypot(c.real, c.img));

  if (metric === "cutoff-hz") {
    if (freqs.length < 2) {
      return { ok: false, reason: 'Metric "cutoff-hz" requires at least 2 AC frequency points.' };
    }
    const refMag = mags[0]!;
    if (!(refMag > 0) || !Number.isFinite(refMag)) {
      return {
        ok: false,
        reason: `Lowest-frequency reference magnitude (${String(refMag)}) must be > 0 to compute "cutoff-hz".`,
      };
    }
    const targetMag = refMag / Math.SQRT2;
    for (let j = 1; j < mags.length; j++) {
      const m1 = mags[j]!;
      if (m1 <= targetMag) {
        const m0 = mags[j - 1]!;
        const denom = m0 - m1;
        if (!(denom > 0)) {
          return { ok: true, value: freqs[j]! };
        }
        const frac = (m0 - targetMag) / denom;
        const log0 = Math.log10(freqs[j - 1]!);
        const log1 = Math.log10(freqs[j]!);
        const fc = 10 ** (log0 + frac * (log1 - log0));
        return Number.isFinite(fc)
          ? { ok: true, value: fc }
          : { ok: false, reason: 'Computed non-finite cutoff frequency for "cutoff-hz".' };
      }
    }
    return {
      ok: false,
      reason: `Magnitude never crosses below -3 dB target (${targetMag.toPrecision(6)}) within [${freqs[0]}, ${freqs[freqs.length - 1]}] Hz.`,
    };
  }

  if (metric !== "magnitude" && metric !== "gain-db" && metric !== "phase-deg") {
    return {
      ok: false,
      reason: `Metric "${metric}" requires real-valued simulation data, got complex AC data.`,
    };
  }

  let bracket: { readonly i0: number; readonly i1: number; readonly t: number };
  if (limit.atHz !== undefined) {
    const loc = locateLogFreqBracket(freqs, limit.atHz);
    if (!loc.ok) {
      return { ok: false, reason: loc.reason };
    }
    bracket = loc;
  } else if (freqs.length === 1) {
    bracket = { i0: 0, i1: 0, t: 0 };
  } else {
    return {
      ok: false,
      reason: `AC metric "${metric}" requires "atHz" when frequency sweep has multiple points.`,
    };
  }

  const { i0, i1, t } = bracket;
  if (metric === "magnitude") {
    const mag = i0 === i1 ? mags[i0]! : mags[i0]! + t * (mags[i1]! - mags[i0]!);
    return { ok: true, value: mag };
  }

  if (metric === "gain-db") {
    const m0 = mags[i0]!;
    const m1 = mags[i1]!;
    if (!(m0 > 0) || !(m1 > 0)) {
      return {
        ok: false,
        reason: `Cannot compute "gain-db" at ${String(limit.atHz ?? freqs[i0])} Hz: magnitude is <= 0.`,
      };
    }
    const db0 = 20 * Math.log10(m0);
    const db1 = 20 * Math.log10(m1);
    const gainDb = i0 === i1 ? db0 : db0 + t * (db1 - db0);
    return Number.isFinite(gainDb)
      ? { ok: true, value: gainDb }
      : { ok: false, reason: 'Computed non-finite "gain-db".' };
  }

  // phase-deg with shortest-angle unwrapping across adjacent points, returned in [-180, 180]
  if (!(mags[i0]! > 0) || !(mags[i1]! > 0)) {
    return {
      ok: false,
      reason: `Cannot compute "phase-deg" at ${String(limit.atHz ?? freqs[i0])} Hz: zero-magnitude response.`,
    };
  }
  const c0 = resolved.values[i0]!;
  const c1 = resolved.values[i1]!;
  const p0 = (Math.atan2(c0.img, c0.real) * 180) / Math.PI;
  if (i0 === i1) {
    return { ok: true, value: normalizePhaseDeg(p0) };
  }
  const p1 = (Math.atan2(c1.img, c1.real) * 180) / Math.PI;
  let delta = p1 - p0;
  while (delta > 180) delta -= 360;
  while (delta <= -180) delta += 360;
  return { ok: true, value: normalizePhaseDeg(p0 + t * delta) };
}

function buildLimitEvaluationBase(
  limitId: string,
  limit: LimitSpec,
  metric: LimitMetric
): {
  limitId: string;
  probe: string;
  metric: LimitMetric;
  status: CaseStatus;
  measuredValue?: number;
  min?: number;
  max?: number;
  unit?: string;
  margin?: number;
  reason?: string;
} {
  const minBound = limit.minV ?? limit.min;
  const maxBound = limit.maxV ?? limit.max;
  const unit = inferMetricUnit(limit, metric);

  const evaluation: {
    limitId: string;
    probe: string;
    metric: LimitMetric;
    status: CaseStatus;
    measuredValue?: number;
    min?: number;
    max?: number;
    unit?: string;
    margin?: number;
    reason?: string;
  } = {
    limitId,
    probe: limit.probe,
    metric,
    status: "unknown",
  };
  if (minBound !== undefined && Number.isFinite(minBound)) {
    evaluation.min = minBound;
  }
  if (maxBound !== undefined && Number.isFinite(maxBound)) {
    evaluation.max = maxBound;
  }
  if (unit !== undefined) {
    evaluation.unit = unit;
  }
  return evaluation;
}

/**
 * Extracts and checks a single `LimitSpec` metric against a `SpiceSimulationResult`,
 * returning `"pass"`, `"fail"`, or `"unknown"` (with explicit `reason` on failure/error).
 */
export function extractLimitMetric(
  simResult: SpiceSimulationResult,
  limit: LimitSpec,
  nodeMap?: CompiledNodeMap,
  explicitLimitId?: string
): LimitEvaluation {
  const metric = resolveDefaultMetric(limit, simResult.analysis);
  const limitId =
    explicitLimitId?.trim() ||
    limit.id?.trim() ||
    buildDefaultLimitId(limit, metric);
  const evaluation = buildLimitEvaluationBase(limitId, limit, metric);

  const minBound = limit.minV ?? limit.min;
  const maxBound = limit.maxV ?? limit.max;
  if (
    (minBound === undefined && maxBound === undefined) ||
    (minBound !== undefined && !Number.isFinite(minBound)) ||
    (maxBound !== undefined && !Number.isFinite(maxBound)) ||
    (minBound !== undefined && maxBound !== undefined && minBound > maxBound)
  ) {
    evaluation.status = "unknown";
    evaluation.reason = "Limit specification has missing or invalid bounds.";
    return evaluation;
  }

  const resolved = resolveProbeValues(simResult, limit.probe, nodeMap);
  if (!resolved.ok) {
    evaluation.status = "unknown";
    evaluation.reason = resolved.reason;
    return evaluation;
  }

  const extracted =
    resolved.dataType === "real"
      ? extractRealMetric(resolved, limit, metric)
      : extractAcMetric(resolved, limit, metric);

  if (!extracted.ok || !Number.isFinite(extracted.value)) {
    evaluation.status = "unknown";
    evaluation.reason = extracted.ok
      ? `Extracted non-finite metric value for "${metric}".`
      : extracted.reason;
    return evaluation;
  }

  const measuredValue = extracted.value;
  const margin =
    minBound !== undefined && maxBound !== undefined
      ? Math.min(measuredValue - minBound, maxBound - measuredValue)
      : minBound !== undefined
        ? measuredValue - minBound
        : maxBound! - measuredValue;

  if (!Number.isFinite(margin)) {
    evaluation.status = "unknown";
    evaluation.reason = `Computed non-finite margin for "${metric}".`;
    return evaluation;
  }

  evaluation.measuredValue = measuredValue;
  evaluation.margin = margin;
  evaluation.status = margin >= 0 ? "pass" : "fail";

  if (evaluation.status === "fail") {
    if (minBound !== undefined && measuredValue < minBound) {
      evaluation.reason = `Measured ${measuredValue} < min ${minBound}.`;
    } else if (maxBound !== undefined && measuredValue > maxBound) {
      evaluation.reason = `Measured ${measuredValue} > max ${maxBound}.`;
    }
  }

  return evaluation;
}

/**
 * Evaluates all `limits` against a `SpiceSimulationResult` for a given `SamplePlan`.
 * Case status is `"fail"` if any limit fails, else `"unknown"` if any limit is unknown (or empty),
 * else `"pass"` only when every limit passes.
 */
export function evaluateCase(
  plan: SamplePlan,
  simResult: SpiceSimulationResult,
  limits: readonly LimitSpec[],
  options: EvaluateCaseOptions = {}
): CaseEvaluation {
  const limitIds = resolveLimitIds(limits, simResult.analysis);
  const evaluations: LimitEvaluation[] = limits.map((limit, idx) =>
    extractLimitMetric(simResult, limit, options.nodeMap, limitIds[idx])
  );

  let status: CaseStatus;
  if (evaluations.length === 0) {
    status = "unknown";
  } else if (evaluations.some((ev) => ev.status === "fail")) {
    status = "fail";
  } else if (evaluations.some((ev) => ev.status === "unknown")) {
    status = "unknown";
  } else {
    status = "pass";
  }

  let worstMargin: number | undefined;
  for (const ev of evaluations) {
    if (ev.margin !== undefined && Number.isFinite(ev.margin)) {
      if (worstMargin === undefined || ev.margin < worstMargin) {
        worstMargin = ev.margin;
      }
    }
  }

  const durationMs =
    options.durationMs ??
    (Number.isFinite(simResult.durationMs) && simResult.durationMs >= 0
      ? simResult.durationMs
      : undefined);

  const result: {
    id: string;
    kind: SamplePlan["kind"];
    index: number;
    status: CaseStatus;
    parameters: SamplePlan;
    limits: readonly LimitEvaluation[];
    worstMargin?: number;
    durationMs?: number;
  } = {
    id: plan.id,
    kind: plan.kind,
    index: plan.index,
    status,
    parameters: plan,
    limits: evaluations,
  };

  if (worstMargin !== undefined) {
    result.worstMargin = worstMargin;
  }
  if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
    result.durationMs = durationMs;
  }

  return result;
}

/**
 * Produces an `"unknown"` `CaseEvaluation` when compilation or SPICE solving fails,
 * marking all limits `"unknown"` and preserving the solver error code and message.
 */
export function createFailedCaseEvaluation(
  plan: SamplePlan,
  limits: readonly LimitSpec[],
  error: FailedCaseErrorInfo
): CaseEvaluation {
  const limitIds = resolveLimitIds(limits, "unknown");
  const evaluations: LimitEvaluation[] = limits.map((limit, idx) => {
    const metric: LimitMetric = limit.metric ?? "value";
    const ev = buildLimitEvaluationBase(limitIds[idx] ?? `limit-${idx + 1}`, limit, metric);
    ev.status = "unknown";
    ev.reason = error.message;
    return ev;
  });

  const result: {
    id: string;
    kind: SamplePlan["kind"];
    index: number;
    status: CaseStatus;
    parameters: SamplePlan;
    limits: readonly LimitEvaluation[];
    durationMs?: number;
    solverErrorCode?: string;
    errorMessage?: string;
  } = {
    id: plan.id,
    kind: plan.kind,
    index: plan.index,
    status: "unknown",
    parameters: plan,
    limits: evaluations,
    errorMessage: error.message,
  };

  if (error.code !== undefined) {
    result.solverErrorCode = error.code;
  }
  if (error.durationMs !== undefined && Number.isFinite(error.durationMs) && error.durationMs >= 0) {
    result.durationMs = error.durationMs;
  }

  return result;
}

/**
 * Computes yield statistics strictly per project-plan Section 2.3:
 * `N = P + F + U`, `evaluated = P + F`, `effectiveYield = P/(P+F)` when `evaluated > 0`,
 * overall bounds `[P/N, (P+U)/N]`, and `allPassed = N > 0 && F === 0 && U === 0`.
 */
export function computeYieldStats(statuses: readonly CaseStatus[]): YieldStats {
  let passed = 0;
  let failed = 0;
  let unknown = 0;

  for (const status of statuses) {
    if (status === "pass") {
      passed += 1;
    } else if (status === "fail") {
      failed += 1;
    } else {
      unknown += 1;
    }
  }

  const planned = passed + failed + unknown;
  const evaluated = passed + failed;
  const overallYieldLowerBound = planned > 0 ? passed / planned : 0;
  const overallYieldUpperBound = planned > 0 ? (passed + unknown) / planned : 0;
  const allPassed = planned > 0 && failed === 0 && unknown === 0;

  const stats: {
    planned: number;
    passed: number;
    failed: number;
    unknown: number;
    evaluated: number;
    effectiveYield?: number;
    overallYieldLowerBound: number;
    overallYieldUpperBound: number;
    allPassed: boolean;
  } = {
    planned,
    passed,
    failed,
    unknown,
    evaluated,
    overallYieldLowerBound,
    overallYieldUpperBound,
    allPassed,
  };

  if (evaluated > 0) {
    stats.effectiveYield = passed / evaluated;
  }

  return stats;
}

/**
 * Computes the ascending order-statistic percentile (`ceil(quantile * n)` 1-based item)
 * over finite values, matching Section 2.3 (`1..200` at `0.95` -> `190`).
 */
export function computePercentileAscending(
  values: readonly number[],
  quantile: number
): number | undefined {
  if (!Number.isFinite(quantile) || quantile < 0 || quantile > 1) {
    return undefined;
  }
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return undefined;
  }
  const rawPos = quantile * n;
  const snappedPos = Math.abs(rawPos - Math.round(rawPos)) <= 1e-12 ? Math.round(rawPos) : rawPos;
  const oneBased = Math.ceil(snappedPos);
  const idx = Math.max(0, Math.min(n - 1, oneBased - 1));
  return sorted[idx];
}

function computeBasicSummary(valid: readonly number[]): {
  readonly min?: number;
  readonly max?: number;
  readonly mean?: number;
  readonly stdDev?: number;
} {
  const n = valid.length;
  if (n === 0) {
    return {};
  }
  let minVal = valid[0]!;
  let maxVal = valid[0]!;
  let sum = valid[0]!;
  for (let i = 1; i < n; i++) {
    const x = valid[i]!;
    if (x < minVal) minVal = x;
    if (x > maxVal) maxVal = x;
    sum += x;
  }

  if (minVal === maxVal) {
    return {
      min: minVal,
      max: maxVal,
      mean: minVal,
      ...(n >= 2 ? { stdDev: 0 } : {}),
    };
  }

  const mean = sum / n;
  if (n < 2) {
    return { min: minVal, max: maxVal, mean };
  }

  let sqDiffSum = 0;
  for (const x of valid) {
    const d = x - mean;
    sqDiffSum += d * d;
  }
  const stdDev = Math.sqrt(sqDiffSum / (n - 1));
  return { min: minVal, max: maxVal, mean, stdDev };
}

/**
 * Estimates process capability index `Cpk = min((USL - mean)/(3s), (mean - LSL)/(3s))`
 * when i.i.d. assumptions hold, both finite two-sided bounds exist (`LSL < USL`),
 * sample count meets `minSamples` (default 30), and sample stdDev `s > 0`.
 */
export function computeCpk(
  values: readonly number[],
  bounds: CpkBounds,
  options: CpkOptions = {}
): CpkStats {
  const valid = values.filter(Number.isFinite);
  const sampleCount = valid.length;
  const summary = computeBasicSummary(valid);

  const lsl = bounds.lsl !== undefined && Number.isFinite(bounds.lsl) ? bounds.lsl : undefined;
  const usl = bounds.usl !== undefined && Number.isFinite(bounds.usl) ? bounds.usl : undefined;

  const makeUnavailable = (reason: string): CpkStats => {
    const out: {
      available: false;
      mean?: number;
      stdDev?: number;
      lsl?: number;
      usl?: number;
      sampleCount: number;
      unavailableReason: string;
    } = {
      available: false,
      sampleCount,
      unavailableReason: reason,
    };
    if (summary.mean !== undefined && Number.isFinite(summary.mean)) out.mean = summary.mean;
    if (summary.stdDev !== undefined && Number.isFinite(summary.stdDev)) out.stdDev = summary.stdDev;
    if (lsl !== undefined) out.lsl = lsl;
    if (usl !== undefined) out.usl = usl;
    return out;
  };

  if (options.iidAssumed === false) {
    return makeUnavailable(
      "Cpk requires i.i.d. random samples; deterministic corner sweeps do not satisfy the i.i.d. stability/normality assumption."
    );
  }

  if (lsl === undefined || usl === undefined) {
    return makeUnavailable(
      "Cpk requires two-sided finite specification bounds (both LSL and USL)."
    );
  }

  if (!(lsl < usl)) {
    return makeUnavailable(`Cpk requires LSL < USL (got LSL=${lsl}, USL=${usl}).`);
  }

  const minSamples = Math.max(2, options.minSamples ?? DEFAULT_MIN_CPK_SAMPLES);
  if (sampleCount < minSamples) {
    return makeUnavailable(
      `Insufficient valid samples for Cpk estimation (got ${sampleCount}, require >= ${minSamples}).`
    );
  }

  const mean = summary.mean;
  const stdDev = summary.stdDev;
  if (mean === undefined || !Number.isFinite(mean) || stdDev === undefined || !Number.isFinite(stdDev)) {
    return makeUnavailable("Could not compute finite sample mean and standard deviation for Cpk.");
  }

  if (!(stdDev > 0)) {
    return makeUnavailable(
      "Sample standard deviation is zero (constant metric values); Cpk is undefined."
    );
  }

  const cpu = (usl - mean) / (3 * stdDev);
  const cpl = (mean - lsl) / (3 * stdDev);
  const value = Math.min(cpu, cpl);

  if (!Number.isFinite(cpu) || !Number.isFinite(cpl) || !Number.isFinite(value)) {
    return makeUnavailable("Computed non-finite Cpk value.");
  }

  return {
    available: true,
    value,
    cpu,
    cpl,
    mean,
    stdDev,
    lsl,
    usl,
    sampleCount,
    assumptions: [
      "Simulation estimate assuming independent identically distributed (i.i.d.) random samples.",
      "Assumes an approximately normal and stable metric distribution across two-sided bounds [LSL, USL].",
      "Computed using unbiased sample standard deviation s with (n - 1) denominator.",
    ],
  };
}

function findMatchingLimitEval(
  caseEval: CaseEvaluation,
  limit: LimitSpec,
  limitIndex: number,
  totalLimits: number,
  candidateIds: readonly string[]
): LimitEvaluation | undefined {
  for (const id of candidateIds) {
    const byId = caseEval.limits.find((ev) => ev.limitId === id);
    if (byId) return byId;
  }
  if (caseEval.limits.length === totalLimits) {
    const byPos = caseEval.limits[limitIndex];
    if (byPos && byPos.probe.trim().toLowerCase() === limit.probe.trim().toLowerCase()) {
      return byPos;
    }
  }
  return undefined;
}

/**
 * Aggregates per-limit distribution statistics (`min`, `max`, `mean`, `stdDev`, `p05`, `p50`, `p95`, `cpk`)
 * across evaluated cases.
 */
export function computeMetricDistributionStats(
  cases: readonly CaseEvaluation[],
  limits: readonly LimitSpec[],
  options: MetricDistributionOptions = {}
): readonly MetricDistributionStats[] {
  const realIds = resolveLimitIds(limits, "tran");
  const acIds = resolveLimitIds(limits, "ac");

  return limits.map((limit, idx) => {
    const candidateIds: string[] = [];
    if (limit.id?.trim()) candidateIds.push(limit.id.trim());
    const rId = realIds[idx];
    const aId = acIds[idx];
    if (rId && !candidateIds.includes(rId)) candidateIds.push(rId);
    if (aId && !candidateIds.includes(aId)) candidateIds.push(aId);
    const bareRealId = buildDefaultLimitId(limit, limit.metric ?? "value");
    const bareAcId = buildDefaultLimitId(limit, limit.metric ?? "magnitude");
    if (!candidateIds.includes(bareRealId)) candidateIds.push(bareRealId);
    if (!candidateIds.includes(bareAcId)) candidateIds.push(bareAcId);

    const values: number[] = [];
    let observedLimitId: string | undefined;
    let observedMetric: LimitMetric | undefined;
    let observedUnit: string | undefined;

    for (const c of cases) {
      const ev = findMatchingLimitEval(c, limit, idx, limits.length, candidateIds);
      if (!ev) continue;
      if (observedLimitId === undefined) observedLimitId = ev.limitId;
      if (observedMetric === undefined) observedMetric = ev.metric;
      if (observedUnit === undefined && ev.unit !== undefined) observedUnit = ev.unit;
      if (ev.measuredValue !== undefined && Number.isFinite(ev.measuredValue)) {
        values.push(ev.measuredValue);
      }
    }

    const metric: LimitMetric = limit.metric ?? observedMetric ?? "value";
    const limitId = limit.id?.trim() || observedLimitId || rId || `limit-${idx + 1}`;
    const unit = limit.unit ?? observedUnit ?? inferMetricUnit(limit, metric);
    const summary = computeBasicSummary(values);

    const cpkBounds: { lsl?: number; usl?: number } = {};
    const lsl = limit.minV ?? limit.min;
    const usl = limit.maxV ?? limit.max;
    if (lsl !== undefined) cpkBounds.lsl = lsl;
    if (usl !== undefined) cpkBounds.usl = usl;

    const cpkOptions: { iidAssumed?: boolean; minSamples?: number } = {};
    if (options.iidAssumed !== undefined) cpkOptions.iidAssumed = options.iidAssumed;
    if (options.minCpkSamples !== undefined) cpkOptions.minSamples = options.minCpkSamples;

    const cpk = computeCpk(values, cpkBounds, cpkOptions);

    const stat: {
      limitId: string;
      probe: string;
      metric: LimitMetric;
      unit?: string;
      validCount: number;
      min?: number;
      max?: number;
      mean?: number;
      stdDev?: number;
      p05?: number;
      p50?: number;
      p95?: number;
      cpk: CpkStats;
    } = {
      limitId,
      probe: limit.probe,
      metric,
      validCount: values.length,
      cpk,
    };

    if (unit !== undefined) stat.unit = unit;
    if (summary.min !== undefined) stat.min = summary.min;
    if (summary.max !== undefined) stat.max = summary.max;
    if (summary.mean !== undefined) stat.mean = summary.mean;
    if (summary.stdDev !== undefined) stat.stdDev = summary.stdDev;

    const p05 = computePercentileAscending(values, 0.05);
    const p50 = computePercentileAscending(values, 0.5);
    const p95 = computePercentileAscending(values, 0.95);
    if (p05 !== undefined) stat.p05 = p05;
    if (p50 !== undefined) stat.p50 = p50;
    if (p95 !== undefined) stat.p95 = p95;

    return stat;
  });
}

function findWorstMarginCase(cases: readonly CaseEvaluation[]): {
  readonly worstCaseId?: string;
  readonly worstMargin?: number;
} {
  let worstCaseId: string | undefined;
  let worstMargin: number | undefined;
  for (const c of cases) {
    if (c.worstMargin !== undefined && Number.isFinite(c.worstMargin)) {
      if (worstMargin === undefined || c.worstMargin < worstMargin) {
        worstMargin = c.worstMargin;
        worstCaseId = c.id;
      }
    }
  }
  const out: { worstCaseId?: string; worstMargin?: number } = {};
  if (worstCaseId !== undefined) out.worstCaseId = worstCaseId;
  if (worstMargin !== undefined) out.worstMargin = worstMargin;
  return out;
}

/**
 * Summarizes corner-sweep `CaseEvaluation[]` into a `CornerSummary`.
 * Sets `iidAssumed: false` so deterministic corners never produce invalid Cpk values.
 */
export function summarizeCasesToCornerSummary(
  totalPlanned: number,
  cases: readonly CaseEvaluation[],
  limits: readonly LimitSpec[]
): CornerSummary {
  const safePlanned = Math.max(cases.length, Math.max(0, Math.floor(totalPlanned)));
  const statuses: CaseStatus[] = cases.map((c) => c.status);
  while (statuses.length < safePlanned) {
    statuses.push("unknown");
  }

  const yieldStats = computeYieldStats(statuses);
  const metrics = computeMetricDistributionStats(cases, limits, { iidAssumed: false });
  const worst = findWorstMarginCase(cases);

  const summary: {
    totalPlanned: number;
    yield: YieldStats;
    cases: readonly CaseEvaluation[];
    worstCaseId?: string;
    worstMargin?: number;
    metrics: readonly MetricDistributionStats[];
  } = {
    totalPlanned: safePlanned,
    yield: yieldStats,
    cases,
    metrics,
  };

  if (worst.worstCaseId !== undefined) summary.worstCaseId = worst.worstCaseId;
  if (worst.worstMargin !== undefined) summary.worstMargin = worst.worstMargin;

  return summary;
}

/**
 * Summarizes Monte Carlo `CaseEvaluation[]` into a `MonteCarloSummary` with `iidAssumed: true`.
 */
export function summarizeCasesToMonteCarloSummary(
  meta: MonteCarloSummaryMeta,
  cases: readonly CaseEvaluation[],
  limits: readonly LimitSpec[]
): MonteCarloSummary {
  const yieldStats = computeYieldStats(cases.map((c) => c.status));
  const metrics = computeMetricDistributionStats(cases, limits, { iidAssumed: true });
  const worst = findWorstMarginCase(cases);

  const summary: {
    seed: number;
    algorithmVersion: string;
    temperatureC: number;
    varyRefs: readonly string[];
    yield: YieldStats;
    cases: readonly CaseEvaluation[];
    worstCaseId?: string;
    worstMargin?: number;
    metrics: readonly MetricDistributionStats[];
  } = {
    seed: meta.seed,
    algorithmVersion: meta.algorithmVersion,
    temperatureC: meta.temperatureC,
    varyRefs: [...meta.varyRefs],
    yield: yieldStats,
    cases,
    metrics,
  };

  if (worst.worstCaseId !== undefined) summary.worstCaseId = worst.worstCaseId;
  if (worst.worstMargin !== undefined) summary.worstMargin = worst.worstMargin;

  return summary;
}
