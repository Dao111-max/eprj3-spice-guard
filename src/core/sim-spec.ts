import { isMlccDielectric, type MlccDielectric } from "./circuit-ir.js";
import {
  createDiagnostic,
  hasErrorDiagnostics,
  type Diagnostic,
  type DiagnosticCode,
} from "./diagnostic.js";
import {
  validateJointAnalysisSpec,
  type JointAnalysisSpec,
} from "./joint-analysis.js";
import {
  validateParetoOptimizationSpec,
  type ParetoOptimizationSpec,
} from "./pareto.js";

export const SPEC_PROVENANCE_SOURCES = ["spec", "schematic", "default-class"] as const;
export type SpecProvenanceSource = (typeof SPEC_PROVENANCE_SOURCES)[number];

export const TOLERANCE_DISTRIBUTIONS = ["uniform", "gaussian"] as const;
export type ToleranceDistribution = (typeof TOLERANCE_DISTRIBUTIONS)[number];

export const TOLERANCE_TARGET_CLASSES = [
  "resistor",
  "capacitor",
  "inductor",
  "source",
] as const;
export type ToleranceTargetClass = (typeof TOLERANCE_TARGET_CLASSES)[number];

export const SUBSTITUTION_KINDS = [
  "subckt",
  "resistor",
  "source",
  "open",
  "short",
] as const;
export type SubstitutionKind = (typeof SUBSTITUTION_KINDS)[number];

export const LIMIT_METRICS = [
  "value",
  "min",
  "max",
  "avg",
  "rms",
  "peak-to-peak",
  "ripple",
  "period",
  "frequency",
  "duty-cycle",
  "magnitude",
  "gain-db",
  "phase-deg",
  "cutoff-hz",
] as const;
export type LimitMetric = (typeof LIMIT_METRICS)[number];

export const BOUNDARY_SEARCH_PARAMETER_KINDS = [
  "component",
  "temperature",
  "supplyScale",
] as const;
export type BoundarySearchParameterKind = (typeof BOUNDARY_SEARCH_PARAMETER_KINDS)[number];

export const FIX_SERIES = ["E24", "E96"] as const;
export type FixSeries = (typeof FIX_SERIES)[number];

export interface GroundObjectSpec {
  readonly net: string;
  readonly aliases?: readonly string[];
}

export type GroundSpec = string | GroundObjectSpec;

export interface TranAnalysisSpec {
  readonly kind: "tran";
  readonly stepS: number;
  readonly stopS: number;
  readonly startS?: number;
  readonly uic?: boolean;
}

export interface AcAnalysisSpec {
  readonly kind: "ac";
  readonly sweep: "dec" | "oct" | "lin";
  readonly points: number;
  readonly startHz: number;
  readonly stopHz: number;
}

export interface DcAnalysisSpec {
  readonly kind: "dc";
  readonly source: string;
  readonly start: number;
  readonly stop: number;
  readonly step: number;
}

export interface OpAnalysisSpec {
  readonly kind: "op";
}

export type AnalysisSpec =
  | TranAnalysisSpec
  | AcAnalysisSpec
  | DcAnalysisSpec
  | OpAnalysisSpec;

export interface DcWaveformSpec {
  readonly kind: "dc";
  readonly value: number;
}

export interface PulseWaveformSpec {
  readonly kind: "pulse";
  readonly initial: number;
  readonly pulsed: number;
  readonly delayS?: number;
  readonly riseS?: number;
  readonly fallS?: number;
  readonly widthS: number;
  readonly periodS: number;
}

export interface SinWaveformSpec {
  readonly kind: "sin";
  readonly offset: number;
  readonly amplitude: number;
  readonly freqHz: number;
  readonly delayS?: number;
  readonly dampingPerS?: number;
  readonly phaseDeg?: number;
}

export interface PwlPointSpec {
  readonly timeS: number;
  readonly value: number;
}

export interface PwlWaveformSpec {
  readonly kind: "pwl";
  readonly points: readonly PwlPointSpec[];
}

export interface AcWaveformSpec {
  readonly kind: "ac";
  readonly magnitude: number;
  readonly phaseDeg?: number;
  readonly dcOffset?: number;
}

export type SourceWaveformSpec =
  | DcWaveformSpec
  | PulseWaveformSpec
  | SinWaveformSpec
  | PwlWaveformSpec
  | AcWaveformSpec;

export interface SourceSpec {
  readonly name: string;
  readonly kind: "voltage" | "current";
  readonly posNet: string;
  readonly negNet: string;
  readonly waveform: SourceWaveformSpec;
  readonly acMag?: number;
  readonly acPhaseDeg?: number;
}

export interface SwitchSpec {
  readonly ref: string;
  readonly state: "closed" | "open";
  readonly onResistanceOhm?: number;
  readonly offResistanceOhm?: number;
}

export interface SubstitutionSpec {
  readonly ref: string;
  readonly kind: SubstitutionKind;
  readonly modelName?: string;
  readonly subcktDefinition?: string;
  readonly pinMap?: Readonly<Record<string, string>>;
  readonly value?: number | string;
  readonly reason?: string;
}

export interface ToleranceSpec {
  readonly ref?: string;
  readonly componentKind?: ToleranceTargetClass;
  readonly distribution: ToleranceDistribution;
  readonly relativeHalfWidth: number;
  readonly source: SpecProvenanceSource;
}

export interface ComponentTemperatureDriftSpec {
  readonly ref: string;
  readonly tc1Ppm?: number;
  readonly dielectric?: MlccDielectric;
  readonly source?: SpecProvenanceSource;
}

export interface TemperatureDriftSpec {
  readonly nominalTempC?: number;
  readonly defaultResistorTc1Ppm?: number;
  readonly components?: readonly ComponentTemperatureDriftSpec[];
}

export interface ComponentCornerExtremaSpec {
  readonly ref: string;
  readonly values: readonly number[];
}

export interface RelativeCornerExtremaSpec {
  readonly ref: string;
  readonly relativeHalfWidth: number;
}

export interface CornersSpec {
  readonly temperatureC?: readonly number[];
  readonly supplyScale?: readonly number[];
  readonly loadRef?: string;
  readonly loadOhm?: readonly number[];
  readonly includeToleranceExtrema?: boolean;
  readonly componentExtrema?: readonly (ComponentCornerExtremaSpec | RelativeCornerExtremaSpec)[];
}

export interface MonteCarloVarySpec {
  readonly ref: string;
  readonly distribution: ToleranceDistribution;
  readonly relativeHalfWidth: number;
  readonly source?: SpecProvenanceSource;
}

export interface MonteCarloSpec {
  readonly seed: number;
  readonly samples: number;
  readonly temperatureC?: number;
  readonly vary: readonly MonteCarloVarySpec[];
}

export type BoundarySearchParameterSpec =
  | { readonly kind: "component"; readonly ref: string }
  | { readonly kind: "temperature" }
  | { readonly kind: "supplyScale" };

export interface BoundarySearchSpec {
  readonly id?: string;
  readonly parameter: BoundarySearchParameterSpec;
  readonly min: number;
  readonly max: number;
  readonly coarseSteps?: number;
  readonly relativeTolerance?: number;
  readonly maxEvaluations?: number;
  readonly limitId?: string;
}

export interface FixComponentBoundsSpec {
  readonly min?: number;
  readonly max?: number;
}

export interface FixSearchSpec {
  /** Manual purchasing guidance only. Does not change simulation tolerances. */
  readonly recommendedToleranceByRef?: Readonly<Record<string, number>>;
  readonly allowedRefs?: readonly string[];
  readonly series?: "E24" | "E96";
  readonly maxNeighbors?: number;
  readonly maxChanges?: number;
  readonly boundsByRef?: Readonly<Record<string, FixComponentBoundsSpec>>;
  readonly pareto?: ParetoOptimizationSpec;
}

export interface LimitSpec {
  readonly id?: string;
  readonly probe: string;
  readonly metric?: LimitMetric;
  readonly atS?: number;
  readonly windowStartS?: number;
  readonly windowEndS?: number;
  readonly atHz?: number;
  readonly minV?: number;
  readonly maxV?: number;
  readonly min?: number;
  readonly max?: number;
  readonly unit?: string;
  readonly description?: string;
}

export interface SimSpec {
  readonly schemaVersion: 1;
  readonly ground: GroundSpec;
  readonly analysis: AnalysisSpec;
  readonly sources?: readonly SourceSpec[];
  readonly switches?: readonly SwitchSpec[];
  readonly substitutions?: readonly SubstitutionSpec[];
  readonly tolerances?: readonly ToleranceSpec[];
  readonly temperatureDrift?: TemperatureDriftSpec;
  readonly corners?: CornersSpec;
  readonly monteCarlo?: MonteCarloSpec;
  readonly boundarySearch?: readonly BoundarySearchSpec[];
  readonly jointAnalysis?: JointAnalysisSpec;
  readonly fix?: FixSearchSpec;
  readonly limits: readonly LimitSpec[];
}

export interface SimSpecValidationResult {
  readonly ok: boolean;
  readonly spec?: SimSpec;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ResolvedGroundSpec {
  readonly net: string;
  readonly aliases: readonly string[];
}

export function resolveGroundSpec(ground: GroundSpec): ResolvedGroundSpec {
  if (typeof ground === "string") {
    return { net: ground, aliases: [] };
  }
  return { net: ground.net, aliases: ground.aliases ?? [] };
}

const UNSAFE_SPICE_DIRECTIVE_PATTERNS: ReadonlyArray<{
  readonly directive: string;
  readonly pattern: RegExp;
}> = [
  { directive: ".include", pattern: /^\.inc(?:lude)?(?:\s|$)/i },
  { directive: ".lib", pattern: /^\.lib(?:\s|$)/i },
  { directive: ".control", pattern: /^\.control(?:\s|$)/i },
  { directive: ".endc", pattern: /^\.endc(?:\s|$)/i },
  { directive: ".shell", pattern: /^\.shell(?:\s|$)/i },
  { directive: ".system", pattern: /^\.system(?:\s|$)/i },
  { directive: ".exec", pattern: /^\.exec(?:\s|$)/i },
  { directive: ".end", pattern: /^\.end(?:\s|$)/i },
];

/**
 * Detects unsafe SPICE directives inside user-supplied subcircuit or value fragments.
 * Ignores full-line `*` comments and inline `;` comments, and permits `.ends`.
 */
export function findUnsafeSpiceDirectives(spiceText: string): string[] {
  const found: string[] = [];
  const lines = spiceText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const trimmedStart = rawLine.trimStart();
    if (trimmedStart.startsWith("*")) {
      continue;
    }
    const stripped = trimmedStart.replace(/;.*$/, "").trim();
    if (!stripped) {
      continue;
    }
    for (const entry of UNSAFE_SPICE_DIRECTIVE_PATTERNS) {
      if (entry.pattern.test(stripped)) {
        if (!found.includes(entry.directive)) {
          found.push(entry.directive);
        }
      }
    }
  }
  return found;
}

const ABSOLUTE_ZERO_C = -273.15;

const PROVENANCE_SOURCE_SET: ReadonlySet<string> = new Set(SPEC_PROVENANCE_SOURCES);
const TOLERANCE_DIST_SET: ReadonlySet<string> = new Set(TOLERANCE_DISTRIBUTIONS);
const TOLERANCE_CLASS_SET: ReadonlySet<string> = new Set(TOLERANCE_TARGET_CLASSES);
const SUBSTITUTION_KIND_SET: ReadonlySet<string> = new Set(SUBSTITUTION_KINDS);
const LIMIT_METRIC_SET: ReadonlySet<string> = new Set(LIMIT_METRICS);
const FIX_SERIES_SET: ReadonlySet<string> = new Set(FIX_SERIES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

function hasWhitespace(value: string): boolean {
  return /\s/.test(value);
}

function pushDiag(
  diagnostics: Diagnostic[],
  code: DiagnosticCode,
  message: string,
  extra?: {
    readonly ref?: string;
    readonly net?: string;
    readonly suggestion?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  }
): void {
  diagnostics.push(
    createDiagnostic({
      code,
      severity: "error",
      stage: "spec",
      message,
      ...(extra ?? {}),
    })
  );
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  diagnostics: Diagnostic[]
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `Unknown property "${key}" at ${path}.`, {
        details: { path, property: key },
      });
    }
  }
}

function validateGround(raw: unknown, diagnostics: Diagnostic[]): GroundSpec | undefined {
  if (typeof raw === "string") {
    if (!isNonEmptyString(raw) || hasLineBreak(raw)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "ground must be a non-empty single-line net name.");
      return undefined;
    }
    return raw.trim();
  }
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "ground must be a net name string or { net, aliases? } object.");
    return undefined;
  }
  checkAllowedKeys(raw, new Set(["net", "aliases"]), "ground", diagnostics);
  if (!isNonEmptyString(raw.net) || hasLineBreak(raw.net)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "ground.net must be a non-empty single-line net name.");
    return undefined;
  }
  let aliases: string[] | undefined;
  if (raw.aliases !== undefined) {
    if (!Array.isArray(raw.aliases)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "ground.aliases must be an array of strings.");
    } else {
      aliases = [];
      for (let i = 0; i < raw.aliases.length; i++) {
        const entry = raw.aliases[i];
        if (!isNonEmptyString(entry) || hasLineBreak(entry)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SCHEMA",
            `ground.aliases[${i}] must be a non-empty single-line net name.`
          );
        } else {
          aliases.push(entry.trim());
        }
      }
    }
  }
  return aliases !== undefined ? { net: raw.net.trim(), aliases } : { net: raw.net.trim() };
}

function validateAnalysis(raw: unknown, diagnostics: Diagnostic[]): AnalysisSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis must be an object.");
    return undefined;
  }
  const kind = raw.kind;
  if (kind === "tran") {
    checkAllowedKeys(raw, new Set(["kind", "stepS", "stopS", "startS", "uic"]), "analysis", diagnostics);
    const { stepS, stopS, startS, uic } = raw;
    let validTypes = true;
    if (!isFiniteNumber(stepS)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.stepS must be a finite number.");
      validTypes = false;
    }
    if (!isFiniteNumber(stopS)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.stopS must be a finite number.");
      validTypes = false;
    }
    if (startS !== undefined && !isFiniteNumber(startS)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.startS must be a finite number when provided.");
      validTypes = false;
    }
    if (uic !== undefined && typeof uic !== "boolean") {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.uic must be a boolean when provided.");
      validTypes = false;
    }
    if (!validTypes || !isFiniteNumber(stepS) || !isFiniteNumber(stopS)) {
      return undefined;
    }
    if (stepS <= 0 || stopS <= 0 || stepS >= stopS) {
      pushDiag(
        diagnostics,
        "INVALID_ANALYSIS_WINDOW",
        `Transient analysis requires 0 < stepS < stopS (got stepS=${stepS}, stopS=${stopS}).`
      );
      return undefined;
    }
    if (isFiniteNumber(startS) && (startS < 0 || startS >= stopS)) {
      pushDiag(
        diagnostics,
        "INVALID_ANALYSIS_WINDOW",
        `Transient analysis requires 0 <= startS < stopS (got startS=${startS}, stopS=${stopS}).`
      );
      return undefined;
    }
    const result: { kind: "tran"; stepS: number; stopS: number; startS?: number; uic?: boolean } = {
      kind: "tran",
      stepS,
      stopS,
    };
    if (isFiniteNumber(startS)) result.startS = startS;
    if (typeof uic === "boolean") result.uic = uic;
    return result;
  }

  if (kind === "ac") {
    checkAllowedKeys(raw, new Set(["kind", "sweep", "points", "startHz", "stopHz"]), "analysis", diagnostics);
    const { sweep, points, startHz, stopHz } = raw;
    let validTypes = true;
    if (sweep !== "dec" && sweep !== "oct" && sweep !== "lin") {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", 'analysis.sweep must be "dec", "oct", or "lin".');
      validTypes = false;
    }
    if (!isFiniteNumber(points)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.points must be a finite number.");
      validTypes = false;
    }
    if (!isFiniteNumber(startHz)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.startHz must be a finite number.");
      validTypes = false;
    }
    if (!isFiniteNumber(stopHz)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.stopHz must be a finite number.");
      validTypes = false;
    }
    if (!validTypes || (sweep !== "dec" && sweep !== "oct" && sweep !== "lin") || !isFiniteNumber(points) || !isFiniteNumber(startHz) || !isFiniteNumber(stopHz)) {
      return undefined;
    }
    if (!Number.isInteger(points) || points < 1) {
      pushDiag(
        diagnostics,
        "INVALID_ANALYSIS_WINDOW",
        `AC analysis points must be an integer >= 1 (got ${points}).`
      );
      return undefined;
    }
    if (startHz <= 0 || stopHz <= 0 || startHz >= stopHz) {
      pushDiag(
        diagnostics,
        "INVALID_ANALYSIS_WINDOW",
        `AC analysis requires 0 < startHz < stopHz (got startHz=${startHz}, stopHz=${stopHz}).`
      );
      return undefined;
    }
    return { kind: "ac", sweep, points, startHz, stopHz };
  }

  if (kind === "dc") {
    checkAllowedKeys(raw, new Set(["kind", "source", "start", "stop", "step"]), "analysis", diagnostics);
    const { source, start, stop, step } = raw;
    let validTypes = true;
    if (!isNonEmptyString(source) || hasWhitespace(source.trim())) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.source must be a non-empty SPICE source identifier.");
      validTypes = false;
    }
    if (!isFiniteNumber(start) || !isFiniteNumber(stop) || !isFiniteNumber(step)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "analysis.start, stop, and step must be finite numbers.");
      validTypes = false;
    }
    if (!validTypes || !isNonEmptyString(source) || !isFiniteNumber(start) || !isFiniteNumber(stop) || !isFiniteNumber(step)) {
      return undefined;
    }
    if (step === 0 || (start === stop && step < 0) || (start !== stop && (stop - start) * step < 0)) {
      pushDiag(
        diagnostics,
        "INVALID_ANALYSIS_WINDOW",
        `DC sweep step (${step}) must be non-zero and move from start (${start}) toward stop (${stop}).`
      );
      return undefined;
    }
    return { kind: "dc", source: source.trim(), start, stop, step };
  }

  if (kind === "op") {
    checkAllowedKeys(raw, new Set(["kind"]), "analysis", diagnostics);
    return { kind: "op" };
  }

  pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", 'analysis.kind must be one of "tran", "ac", "dc", or "op".');
  return undefined;
}

function validateWaveform(
  raw: unknown,
  path: string,
  diagnostics: Diagnostic[]
): SourceWaveformSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be a waveform object.`);
    return undefined;
  }
  const kind = raw.kind;
  if (kind === "dc") {
    checkAllowedKeys(raw, new Set(["kind", "value"]), path, diagnostics);
    if (!isFiniteNumber(raw.value)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.value must be a finite number.`);
      return undefined;
    }
    return { kind: "dc", value: raw.value };
  }
  if (kind === "pulse") {
    checkAllowedKeys(
      raw,
      new Set(["kind", "initial", "pulsed", "delayS", "riseS", "fallS", "widthS", "periodS"]),
      path,
      diagnostics
    );
    const { initial, pulsed, delayS, riseS, fallS, widthS, periodS } = raw;
    if (
      !isFiniteNumber(initial) ||
      !isFiniteNumber(pulsed) ||
      !isFiniteNumber(widthS) ||
      !isFiniteNumber(periodS) ||
      (delayS !== undefined && !isFiniteNumber(delayS)) ||
      (riseS !== undefined && !isFiniteNumber(riseS)) ||
      (fallS !== undefined && !isFiniteNumber(fallS))
    ) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} pulse parameters must be finite numbers.`);
      return undefined;
    }
    if (
      widthS <= 0 ||
      periodS <= 0 ||
      widthS > periodS ||
      (delayS !== undefined && delayS < 0) ||
      (riseS !== undefined && riseS < 0) ||
      (fallS !== undefined && fallS < 0)
    ) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path} pulse timing requires widthS > 0, periodS >= widthS, and non-negative delayS/riseS/fallS.`
      );
      return undefined;
    }
    const wf: {
      kind: "pulse";
      initial: number;
      pulsed: number;
      delayS?: number;
      riseS?: number;
      fallS?: number;
      widthS: number;
      periodS: number;
    } = { kind: "pulse", initial, pulsed, widthS, periodS };
    if (delayS !== undefined) wf.delayS = delayS;
    if (riseS !== undefined) wf.riseS = riseS;
    if (fallS !== undefined) wf.fallS = fallS;
    return wf;
  }
  if (kind === "sin") {
    checkAllowedKeys(
      raw,
      new Set(["kind", "offset", "amplitude", "freqHz", "delayS", "dampingPerS", "phaseDeg"]),
      path,
      diagnostics
    );
    const { offset, amplitude, freqHz, delayS, dampingPerS, phaseDeg } = raw;
    if (
      !isFiniteNumber(offset) ||
      !isFiniteNumber(amplitude) ||
      !isFiniteNumber(freqHz) ||
      (delayS !== undefined && !isFiniteNumber(delayS)) ||
      (dampingPerS !== undefined && !isFiniteNumber(dampingPerS)) ||
      (phaseDeg !== undefined && !isFiniteNumber(phaseDeg))
    ) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} sin parameters must be finite numbers.`);
      return undefined;
    }
    if (amplitude < 0 || freqHz <= 0 || (delayS !== undefined && delayS < 0)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path} sin requires amplitude >= 0, freqHz > 0, and delayS >= 0.`
      );
      return undefined;
    }
    const wf: {
      kind: "sin";
      offset: number;
      amplitude: number;
      freqHz: number;
      delayS?: number;
      dampingPerS?: number;
      phaseDeg?: number;
    } = { kind: "sin", offset, amplitude, freqHz };
    if (delayS !== undefined) wf.delayS = delayS;
    if (dampingPerS !== undefined) wf.dampingPerS = dampingPerS;
    if (phaseDeg !== undefined) wf.phaseDeg = phaseDeg;
    return wf;
  }
  if (kind === "pwl") {
    checkAllowedKeys(raw, new Set(["kind", "points"]), path, diagnostics);
    if (!Array.isArray(raw.points) || raw.points.length < 2) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.points must be an array with at least 2 points.`);
      return undefined;
    }
    const points: PwlPointSpec[] = [];
    let prevTime = -1;
    for (let i = 0; i < raw.points.length; i++) {
      const pt = raw.points[i];
      if (!isRecord(pt)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.points[${i}] must be an object.`);
        return undefined;
      }
      checkAllowedKeys(pt, new Set(["timeS", "value"]), `${path}.points[${i}]`, diagnostics);
      if (!isFiniteNumber(pt.timeS) || !isFiniteNumber(pt.value)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.points[${i}] timeS and value must be finite numbers.`);
        return undefined;
      }
      if (pt.timeS < 0 || pt.timeS < prevTime) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path}.points[${i}].timeS (${pt.timeS}) must be >= 0 and non-decreasing.`
        );
        return undefined;
      }
      prevTime = pt.timeS;
      points.push({ timeS: pt.timeS, value: pt.value });
    }
    return { kind: "pwl", points };
  }
  if (kind === "ac") {
    checkAllowedKeys(raw, new Set(["kind", "magnitude", "phaseDeg", "dcOffset"]), path, diagnostics);
    const { magnitude, phaseDeg, dcOffset } = raw;
    if (
      !isFiniteNumber(magnitude) ||
      (phaseDeg !== undefined && !isFiniteNumber(phaseDeg)) ||
      (dcOffset !== undefined && !isFiniteNumber(dcOffset))
    ) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} ac parameters must be finite numbers.`);
      return undefined;
    }
    if (magnitude < 0) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.magnitude must be >= 0.`);
      return undefined;
    }
    const wf: { kind: "ac"; magnitude: number; phaseDeg?: number; dcOffset?: number } = {
      kind: "ac",
      magnitude,
    };
    if (phaseDeg !== undefined) wf.phaseDeg = phaseDeg;
    if (dcOffset !== undefined) wf.dcOffset = dcOffset;
    return wf;
  }
  pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.kind must be "dc", "pulse", "sin", "pwl", or "ac".`);
  return undefined;
}

function validateSources(raw: unknown, diagnostics: Diagnostic[]): readonly SourceSpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "sources must be an array.");
    return undefined;
  }
  const sources: SourceSpec[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const path = `sources[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set(["name", "kind", "posNet", "negNet", "waveform", "acMag", "acPhaseDeg"]),
      path,
      diagnostics
    );
    const { name, kind, posNet, negNet, waveform, acMag, acPhaseDeg } = item;
    if (!isNonEmptyString(name) || hasWhitespace(name.trim())) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.name must be a non-empty identifier without spaces.`);
      continue;
    }
    const cleanName = name.trim();
    const key = cleanName.toLowerCase();
    if (seenNames.has(key)) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate source name "${cleanName}".`, {
        ref: cleanName,
      });
    }
    seenNames.add(key);

    if (kind !== "voltage" && kind !== "current") {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.kind must be "voltage" or "current".`, {
        ref: cleanName,
      });
      continue;
    }
    if (!isNonEmptyString(posNet) || hasLineBreak(posNet) || !isNonEmptyString(negNet) || hasLineBreak(negNet)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.posNet and negNet must be non-empty single-line net names.`, {
        ref: cleanName,
      });
      continue;
    }
    const cleanPos = posNet.trim();
    const cleanNeg = negNet.trim();
    if (cleanPos.toLowerCase() === cleanNeg.toLowerCase()) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `Source "${cleanName}" connects posNet and negNet to the same net "${cleanPos}".`,
        { ref: cleanName, net: cleanPos }
      );
    }
    const parsedWaveform = validateWaveform(waveform, `${path}.waveform`, diagnostics);
    if (acMag !== undefined && (!isFiniteNumber(acMag) || acMag < 0)) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.acMag must be a finite number >= 0.`, {
        ref: cleanName,
      });
    }
    if (acPhaseDeg !== undefined && !isFiniteNumber(acPhaseDeg)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.acPhaseDeg must be a finite number.`, {
        ref: cleanName,
      });
    }
    if (!parsedWaveform) {
      continue;
    }
    const src: {
      name: string;
      kind: "voltage" | "current";
      posNet: string;
      negNet: string;
      waveform: SourceWaveformSpec;
      acMag?: number;
      acPhaseDeg?: number;
    } = { name: cleanName, kind, posNet: cleanPos, negNet: cleanNeg, waveform: parsedWaveform };
    if (isFiniteNumber(acMag)) src.acMag = acMag;
    if (isFiniteNumber(acPhaseDeg)) src.acPhaseDeg = acPhaseDeg;
    sources.push(src);
  }
  return sources;
}

function validateSwitches(raw: unknown, diagnostics: Diagnostic[]): readonly SwitchSpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "switches must be an array.");
    return undefined;
  }
  const switches: SwitchSpec[] = [];
  const seenRefs = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const path = `switches[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
      continue;
    }
    checkAllowedKeys(item, new Set(["ref", "state", "onResistanceOhm", "offResistanceOhm"]), path, diagnostics);
    const { ref, state, onResistanceOhm, offResistanceOhm } = item;
    if (!isNonEmptyString(ref) || hasLineBreak(ref)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.ref must be a non-empty component designator.`);
      continue;
    }
    const cleanRef = ref.trim();
    const refKey = cleanRef.toLowerCase();
    if (seenRefs.has(refKey)) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate switch declaration for "${cleanRef}".`, {
        ref: cleanRef,
      });
    }
    seenRefs.add(refKey);
    if (state !== "closed" && state !== "open") {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.state must be "closed" or "open".`, {
        ref: cleanRef,
      });
      continue;
    }
    if (onResistanceOhm !== undefined && (!isFiniteNumber(onResistanceOhm) || onResistanceOhm <= 0)) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.onResistanceOhm must be > 0.`, { ref: cleanRef });
    }
    if (offResistanceOhm !== undefined && (!isFiniteNumber(offResistanceOhm) || offResistanceOhm <= 0)) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.offResistanceOhm must be > 0.`, { ref: cleanRef });
    }
    if (
      isFiniteNumber(onResistanceOhm) &&
      isFiniteNumber(offResistanceOhm) &&
      onResistanceOhm >= offResistanceOhm
    ) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.onResistanceOhm (${onResistanceOhm}) must be < offResistanceOhm (${offResistanceOhm}).`,
        { ref: cleanRef }
      );
    }
    const sw: { ref: string; state: "closed" | "open"; onResistanceOhm?: number; offResistanceOhm?: number } = {
      ref: cleanRef,
      state,
    };
    if (isFiniteNumber(onResistanceOhm)) sw.onResistanceOhm = onResistanceOhm;
    if (isFiniteNumber(offResistanceOhm)) sw.offResistanceOhm = offResistanceOhm;
    switches.push(sw);
  }
  return switches;
}

function hasSubcktBlock(spiceText: string): boolean {
  let hasStart = false;
  let hasEnds = false;
  const lines = spiceText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const trimmedStart = rawLine.trimStart();
    if (trimmedStart.startsWith("*")) continue;
    const stripped = trimmedStart.replace(/;.*$/, "").trim();
    if (/^\.subckt(?:\s|$)/i.test(stripped)) hasStart = true;
    if (/^\.ends(?:\s|$)/i.test(stripped)) hasEnds = true;
  }
  return hasStart && hasEnds;
}

function validateSubstitutions(
  raw: unknown,
  diagnostics: Diagnostic[]
): readonly SubstitutionSpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "substitutions must be an array.");
    return undefined;
  }
  const substitutions: SubstitutionSpec[] = [];
  const seenRefs = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const path = `substitutions[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set(["ref", "kind", "modelName", "subcktDefinition", "pinMap", "value", "reason"]),
      path,
      diagnostics
    );
    const { ref, kind, modelName, subcktDefinition, pinMap, value, reason } = item;
    if (!isNonEmptyString(ref) || hasLineBreak(ref)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.ref must be a non-empty component designator.`);
      continue;
    }
    const cleanRef = ref.trim();
    const refKey = cleanRef.toLowerCase();
    if (seenRefs.has(refKey)) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate substitution declaration for "${cleanRef}".`, {
        ref: cleanRef,
      });
    }
    seenRefs.add(refKey);
    if (typeof kind !== "string" || !SUBSTITUTION_KIND_SET.has(kind)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${path}.kind must be one of ${SUBSTITUTION_KINDS.join(", ")}.`,
        { ref: cleanRef }
      );
      continue;
    }
    const typedKind = kind as SubstitutionKind;

    let cleanModelName: string | undefined;
    if (modelName !== undefined) {
      if (!isNonEmptyString(modelName) || hasWhitespace(modelName.trim())) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.modelName must be a single token without spaces.`, {
          ref: cleanRef,
        });
      } else {
        cleanModelName = modelName.trim();
      }
    }
    if (typedKind === "subckt" && cleanModelName === undefined) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path} with kind "subckt" requires modelName.`, {
        ref: cleanRef,
      });
    }

    let cleanSubckt: string | undefined;
    if (subcktDefinition !== undefined) {
      if (!isNonEmptyString(subcktDefinition)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.subcktDefinition must be a non-empty string.`, {
          ref: cleanRef,
        });
      } else {
        const unsafe = findUnsafeSpiceDirectives(subcktDefinition);
        if (unsafe.length > 0) {
          pushDiag(
            diagnostics,
            "UNSAFE_SPICE_DIRECTIVE",
            `Substitution for "${cleanRef}" contains forbidden SPICE directive(s): ${unsafe.join(", ")}.`,
            {
              ref: cleanRef,
              suggestion: "Remove external file, control, shell, or .end directives and keep only self-contained .subckt/.ends primitives.",
              details: { directives: unsafe, path: `${path}.subcktDefinition` },
            }
          );
        } else if (!hasSubcktBlock(subcktDefinition)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `${path}.subcktDefinition must contain matching .subckt and .ends statements.`,
            { ref: cleanRef }
          );
        } else {
          cleanSubckt = subcktDefinition;
        }
      }
    }

    let cleanPinMap: Record<string, string> | undefined;
    if (pinMap !== undefined) {
      if (!isRecord(pinMap)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.pinMap must be a string-to-string map.`, {
          ref: cleanRef,
        });
      } else {
        cleanPinMap = {};
        for (const [pinKey, mapped] of Object.entries(pinMap)) {
          if (!isNonEmptyString(pinKey) || !isNonEmptyString(mapped) || hasLineBreak(mapped)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.pinMap["${pinKey}"] must map non-empty strings.`, {
              ref: cleanRef,
            });
          } else {
            cleanPinMap[pinKey.trim()] = mapped.trim();
          }
        }
      }
    }

    let cleanValue: number | string | undefined;
    if (value !== undefined) {
      if (isFiniteNumber(value)) {
        if (typedKind === "resistor" && value <= 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.value for resistor substitution must be > 0.`, {
            ref: cleanRef,
          });
        } else {
          cleanValue = value;
        }
      } else if (isNonEmptyString(value)) {
        const unsafeInVal = findUnsafeSpiceDirectives(value);
        if (hasLineBreak(value) || unsafeInVal.length > 0) {
          pushDiag(
            diagnostics,
            "UNSAFE_SPICE_DIRECTIVE",
            `Substitution "${cleanRef}" value contains line breaks or forbidden SPICE directives.`,
            { ref: cleanRef, details: { directives: unsafeInVal, path: `${path}.value` } }
          );
        } else {
          cleanValue = value.trim();
        }
      } else {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.value must be a finite number or non-empty string.`, {
          ref: cleanRef,
        });
      }
    } else if (typedKind === "resistor") {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path} with kind "resistor" requires value.`, {
        ref: cleanRef,
      });
    }

    let cleanReason: string | undefined;
    if (reason !== undefined) {
      if (typeof reason !== "string") {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.reason must be a string.`, { ref: cleanRef });
      } else {
        cleanReason = reason;
      }
    }

    const sub: {
      ref: string;
      kind: SubstitutionKind;
      modelName?: string;
      subcktDefinition?: string;
      pinMap?: Readonly<Record<string, string>>;
      value?: number | string;
      reason?: string;
    } = { ref: cleanRef, kind: typedKind };
    if (cleanModelName !== undefined) sub.modelName = cleanModelName;
    if (cleanSubckt !== undefined) sub.subcktDefinition = cleanSubckt;
    if (cleanPinMap !== undefined) sub.pinMap = cleanPinMap;
    if (cleanValue !== undefined) sub.value = cleanValue;
    if (cleanReason !== undefined) sub.reason = cleanReason;
    substitutions.push(sub);
  }
  return substitutions;
}

function validateTolerances(
  raw: unknown,
  diagnostics: Diagnostic[]
): readonly ToleranceSpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "tolerances must be an array.");
    return undefined;
  }
  const tolerances: ToleranceSpec[] = [];
  const seenRefs = new Set<string>();
  const seenClasses = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const path = `tolerances[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set(["ref", "componentKind", "distribution", "relativeHalfWidth", "source"]),
      path,
      diagnostics
    );
    const { ref, componentKind, distribution, relativeHalfWidth, source } = item;
    const hasRef = ref !== undefined;
    const hasKind = componentKind !== undefined;
    if (hasRef === hasKind) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path} must specify exactly one of "ref" or "componentKind".`
      );
      continue;
    }
    let cleanRef: string | undefined;
    let cleanKind: ToleranceTargetClass | undefined;
    if (hasRef) {
      if (!isNonEmptyString(ref) || hasLineBreak(ref)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.ref must be a non-empty string.`);
        continue;
      }
      cleanRef = ref.trim();
      const key = cleanRef.toLowerCase();
      if (seenRefs.has(key)) {
        pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate tolerance entry for "${cleanRef}".`, {
          ref: cleanRef,
        });
      }
      seenRefs.add(key);
    } else if (typeof componentKind !== "string" || !TOLERANCE_CLASS_SET.has(componentKind)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${path}.componentKind must be one of ${TOLERANCE_TARGET_CLASSES.join(", ")}.`
      );
      continue;
    } else {
      cleanKind = componentKind as ToleranceTargetClass;
      if (seenClasses.has(cleanKind)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `Duplicate class-level tolerance for "${cleanKind}".`
        );
      }
      seenClasses.add(cleanKind);
    }

    if (typeof distribution !== "string" || !TOLERANCE_DIST_SET.has(distribution)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.distribution must be "uniform" or "gaussian".`);
      continue;
    }
    if (!isFiniteNumber(relativeHalfWidth)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.relativeHalfWidth must be a finite number.`);
      continue;
    }
    if (relativeHalfWidth <= 0 || relativeHalfWidth >= 1) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SEMANTICS",
        `${path}.relativeHalfWidth must be in (0, 1) (got ${relativeHalfWidth}).`,
        cleanRef ? { ref: cleanRef } : undefined
      );
      continue;
    }
    if (typeof source !== "string" || !PROVENANCE_SOURCE_SET.has(source)) {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${path}.source must be one of ${SPEC_PROVENANCE_SOURCES.join(", ")}.`
      );
      continue;
    }
    const tol: {
      ref?: string;
      componentKind?: ToleranceTargetClass;
      distribution: ToleranceDistribution;
      relativeHalfWidth: number;
      source: SpecProvenanceSource;
    } = {
      distribution: distribution as ToleranceDistribution,
      relativeHalfWidth,
      source: source as SpecProvenanceSource,
    };
    if (cleanRef !== undefined) tol.ref = cleanRef;
    if (cleanKind !== undefined) tol.componentKind = cleanKind;
    tolerances.push(tol);
  }
  return tolerances;
}

function validateTemperatureDrift(
  raw: unknown,
  diagnostics: Diagnostic[]
): TemperatureDriftSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "temperatureDrift must be an object.");
    return undefined;
  }
  checkAllowedKeys(raw, new Set(["nominalTempC", "defaultResistorTc1Ppm", "components"]), "temperatureDrift", diagnostics);
  const { nominalTempC, defaultResistorTc1Ppm, components } = raw;
  const result: {
    nominalTempC?: number;
    defaultResistorTc1Ppm?: number;
    components?: ComponentTemperatureDriftSpec[];
  } = {};

  if (nominalTempC !== undefined) {
    if (!isFiniteNumber(nominalTempC)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "temperatureDrift.nominalTempC must be a finite number.");
    } else if (nominalTempC <= ABSOLUTE_ZERO_C) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `temperatureDrift.nominalTempC (${nominalTempC}) must be > -273.15°C.`);
    } else {
      result.nominalTempC = nominalTempC;
    }
  }
  if (defaultResistorTc1Ppm !== undefined) {
    if (!isFiniteNumber(defaultResistorTc1Ppm)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "temperatureDrift.defaultResistorTc1Ppm must be a finite number.");
    } else {
      result.defaultResistorTc1Ppm = defaultResistorTc1Ppm;
    }
  }
  if (components !== undefined) {
    if (!Array.isArray(components)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "temperatureDrift.components must be an array.");
    } else {
      const parsed: ComponentTemperatureDriftSpec[] = [];
      const seenRefs = new Set<string>();
      for (let i = 0; i < components.length; i++) {
        const entry = components[i];
        const path = `temperatureDrift.components[${i}]`;
        if (!isRecord(entry)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
          continue;
        }
        checkAllowedKeys(entry, new Set(["ref", "tc1Ppm", "dielectric", "source"]), path, diagnostics);
        const { ref, tc1Ppm, dielectric, source } = entry;
        if (!isNonEmptyString(ref) || hasLineBreak(ref)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.ref must be a non-empty string.`);
          continue;
        }
        const cleanRef = ref.trim();
        const key = cleanRef.toLowerCase();
        if (seenRefs.has(key)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate temperatureDrift entry for "${cleanRef}".`, {
            ref: cleanRef,
          });
        }
        seenRefs.add(key);

        if (tc1Ppm === undefined && dielectric === undefined) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `${path} must specify at least one of tc1Ppm or dielectric.`,
            { ref: cleanRef }
          );
          continue;
        }
        const comp: {
          ref: string;
          tc1Ppm?: number;
          dielectric?: MlccDielectric;
          source?: SpecProvenanceSource;
        } = { ref: cleanRef };
        if (tc1Ppm !== undefined) {
          if (!isFiniteNumber(tc1Ppm)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.tc1Ppm must be a finite number.`, { ref: cleanRef });
          } else {
            comp.tc1Ppm = tc1Ppm;
          }
        }
        if (dielectric !== undefined) {
          if (!isMlccDielectric(dielectric)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.dielectric must be C0G, NP0, X7R, X5R, or Y5V.`, {
              ref: cleanRef,
            });
          } else {
            comp.dielectric = dielectric;
          }
        }
        if (source !== undefined) {
          if (typeof source !== "string" || !PROVENANCE_SOURCE_SET.has(source)) {
            pushDiag(
              diagnostics,
              "INVALID_SPEC_SCHEMA",
              `${path}.source must be one of ${SPEC_PROVENANCE_SOURCES.join(", ")}.`,
              { ref: cleanRef }
            );
          } else {
            comp.source = source as SpecProvenanceSource;
          }
        }
        parsed.push(comp);
      }
      result.components = parsed;
    }
  }
  return result;
}

function validateCorners(raw: unknown, diagnostics: Diagnostic[]): CornersSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "corners must be an object.");
    return undefined;
  }
  checkAllowedKeys(
    raw,
    new Set([
      "temperatureC",
      "supplyScale",
      "loadRef",
      "loadOhm",
      "includeToleranceExtrema",
      "componentExtrema",
    ]),
    "corners",
    diagnostics
  );
  const result: {
    temperatureC?: number[];
    supplyScale?: number[];
    loadRef?: string;
    loadOhm?: number[];
    includeToleranceExtrema?: boolean;
    componentExtrema?: (ComponentCornerExtremaSpec | RelativeCornerExtremaSpec)[];
  } = {};

  if (raw.temperatureC !== undefined) {
    if (!Array.isArray(raw.temperatureC) || raw.temperatureC.length === 0) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "corners.temperatureC must be a non-empty number array.");
    } else {
      const temps: number[] = [];
      for (let i = 0; i < raw.temperatureC.length; i++) {
        const val = raw.temperatureC[i];
        if (!isFiniteNumber(val)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `corners.temperatureC[${i}] must be a finite number.`);
        } else if (val <= ABSOLUTE_ZERO_C) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `corners.temperatureC[${i}] (${val}) must be > -273.15°C.`);
        } else {
          temps.push(val);
        }
      }
      result.temperatureC = temps;
    }
  }
  if (raw.supplyScale !== undefined) {
    if (!Array.isArray(raw.supplyScale) || raw.supplyScale.length === 0) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "corners.supplyScale must be a non-empty number array.");
    } else {
      const scales: number[] = [];
      for (let i = 0; i < raw.supplyScale.length; i++) {
        const val = raw.supplyScale[i];
        if (!isFiniteNumber(val)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `corners.supplyScale[${i}] must be a finite number.`);
        } else if (val <= 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `corners.supplyScale[${i}] (${val}) must be > 0.`);
        } else {
          scales.push(val);
        }
      }
      result.supplyScale = scales;
    }
  }
  if (raw.loadRef !== undefined) {
    if (!isNonEmptyString(raw.loadRef) || hasLineBreak(raw.loadRef)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "corners.loadRef must be a non-empty component designator.");
    } else {
      result.loadRef = raw.loadRef.trim();
    }
  }
  if (raw.loadOhm !== undefined) {
    if (!Array.isArray(raw.loadOhm) || raw.loadOhm.length === 0) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "corners.loadOhm must be a non-empty number array.");
    } else {
      const loads: number[] = [];
      for (let i = 0; i < raw.loadOhm.length; i++) {
        const val = raw.loadOhm[i];
        if (!isFiniteNumber(val)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `corners.loadOhm[${i}] must be a finite number.`);
        } else if (val <= 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `corners.loadOhm[${i}] (${val}) must be > 0.`);
        } else {
          loads.push(val);
        }
      }
      result.loadOhm = loads;
    }
  }
  if (raw.includeToleranceExtrema !== undefined) {
    if (typeof raw.includeToleranceExtrema !== "boolean") {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "corners.includeToleranceExtrema must be a boolean.");
    } else {
      result.includeToleranceExtrema = raw.includeToleranceExtrema;
    }
  }
  if (raw.componentExtrema !== undefined) {
    if (!Array.isArray(raw.componentExtrema)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "corners.componentExtrema must be an array.");
    } else {
      const extrema: (ComponentCornerExtremaSpec | RelativeCornerExtremaSpec)[] = [];
      const seenRefs = new Set<string>();
      for (let i = 0; i < raw.componentExtrema.length; i++) {
        const entry = raw.componentExtrema[i];
        const path = `corners.componentExtrema[${i}]`;
        if (!isRecord(entry)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
          continue;
        }
        checkAllowedKeys(entry, new Set(["ref", "values", "relativeHalfWidth"]), path, diagnostics);
        const { ref, values } = entry;
        if (!isNonEmptyString(ref) || hasLineBreak(ref)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.ref must be a non-empty component designator.`);
          continue;
        }
        const cleanRef = ref.trim();
        const refKey = cleanRef.toLowerCase();
        if (seenRefs.has(refKey)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `Duplicate corners.componentExtrema entry for "${cleanRef}".`,
            { ref: cleanRef }
          );
        }
        seenRefs.add(refKey);

        if (entry.relativeHalfWidth !== undefined) {
          const width = entry.relativeHalfWidth;
          if (values !== undefined || !isFiniteNumber(width) || width <= 0 || width >= 1) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA",
              `${path} requires either values or relativeHalfWidth in (0, 1).`, { ref: cleanRef });
          } else {
            extrema.push({ ref: cleanRef, relativeHalfWidth: width });
          }
          continue;
        }
        if (!Array.isArray(values) || values.length === 0) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.values must be a non-empty number array.`, {
            ref: cleanRef,
          });
          continue;
        }
        const parsedValues: number[] = [];
        for (let j = 0; j < values.length; j++) {
          const val = values[j];
          if (!isFiniteNumber(val)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.values[${j}] must be a finite number.`, {
              ref: cleanRef,
            });
          } else if (val <= 0) {
            pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.values[${j}] (${val}) must be > 0.`, {
              ref: cleanRef,
            });
          } else {
            parsedValues.push(val);
          }
        }
        extrema.push({ ref: cleanRef, values: parsedValues });
      }
      result.componentExtrema = extrema;
    }
  }
  return result;
}

function validateMonteCarlo(raw: unknown, diagnostics: Diagnostic[]): MonteCarloSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "monteCarlo must be an object.");
    return undefined;
  }
  checkAllowedKeys(raw, new Set(["seed", "samples", "temperatureC", "vary"]), "monteCarlo", diagnostics);
  const { seed, samples, temperatureC, vary } = raw;
  if (!isFiniteNumber(seed) || !Number.isInteger(seed)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "monteCarlo.seed must be an integer.");
  }
  if (!isFiniteNumber(samples) || !Number.isInteger(samples)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "monteCarlo.samples must be an integer.");
  } else if (samples < 1) {
    pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `monteCarlo.samples must be >= 1 (got ${samples}).`);
  }
  if (temperatureC !== undefined) {
    if (!isFiniteNumber(temperatureC)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "monteCarlo.temperatureC must be a finite number.");
    } else if (temperatureC <= ABSOLUTE_ZERO_C) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `monteCarlo.temperatureC (${temperatureC}) must be > -273.15°C.`);
    }
  }
  const parsedVary: MonteCarloVarySpec[] = [];
  if (!Array.isArray(vary) || vary.length === 0) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "monteCarlo.vary must be a non-empty array.");
  } else {
    const seenRefs = new Set<string>();
    for (let i = 0; i < vary.length; i++) {
      const entry = vary[i];
      const path = `monteCarlo.vary[${i}]`;
      if (!isRecord(entry)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
        continue;
      }
      checkAllowedKeys(entry, new Set(["ref", "distribution", "relativeHalfWidth", "source"]), path, diagnostics);
      const { ref, distribution, relativeHalfWidth, source } = entry;
      if (!isNonEmptyString(ref) || hasLineBreak(ref)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.ref must be a non-empty string.`);
        continue;
      }
      const cleanRef = ref.trim();
      const key = cleanRef.toLowerCase();
      if (seenRefs.has(key)) {
        pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate monteCarlo.vary entry for "${cleanRef}".`, {
          ref: cleanRef,
        });
      }
      seenRefs.add(key);
      if (typeof distribution !== "string" || !TOLERANCE_DIST_SET.has(distribution)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.distribution must be "uniform" or "gaussian".`, {
          ref: cleanRef,
        });
        continue;
      }
      if (!isFiniteNumber(relativeHalfWidth)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.relativeHalfWidth must be a finite number.`, {
          ref: cleanRef,
        });
        continue;
      }
      if (relativeHalfWidth <= 0 || relativeHalfWidth >= 1) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path}.relativeHalfWidth must be in (0, 1) (got ${relativeHalfWidth}).`,
          { ref: cleanRef }
        );
        continue;
      }
      const item: {
        ref: string;
        distribution: ToleranceDistribution;
        relativeHalfWidth: number;
        source?: SpecProvenanceSource;
      } = {
        ref: cleanRef,
        distribution: distribution as ToleranceDistribution,
        relativeHalfWidth,
      };
      if (source !== undefined) {
        if (typeof source !== "string" || !PROVENANCE_SOURCE_SET.has(source)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SCHEMA",
            `${path}.source must be one of ${SPEC_PROVENANCE_SOURCES.join(", ")}.`,
            { ref: cleanRef }
          );
        } else {
          item.source = source as SpecProvenanceSource;
        }
      }
      parsedVary.push(item);
    }
  }
  if (!isFiniteNumber(seed) || !Number.isInteger(seed) || !isFiniteNumber(samples) || !Number.isInteger(samples)) {
    return undefined;
  }
  const mc: { seed: number; samples: number; temperatureC?: number; vary: readonly MonteCarloVarySpec[] } = {
    seed,
    samples,
    vary: parsedVary,
  };
  if (isFiniteNumber(temperatureC)) mc.temperatureC = temperatureC;
  return mc;
}

function validateLimits(
  raw: unknown,
  analysis: AnalysisSpec | undefined,
  diagnostics: Diagnostic[]
): readonly LimitSpec[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "limits must be a non-empty array of acceptance windows.");
    return undefined;
  }
  const limits: LimitSpec[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const path = `limits[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set([
        "id",
        "probe",
        "metric",
        "atS",
        "windowStartS",
        "windowEndS",
        "atHz",
        "minV",
        "maxV",
        "min",
        "max",
        "unit",
        "description",
      ]),
      path,
      diagnostics
    );

    const {
      id,
      probe,
      metric,
      atS,
      windowStartS,
      windowEndS,
      atHz,
      minV,
      maxV,
      min,
      max,
      unit,
      description,
    } = item;

    if (!isNonEmptyString(probe) || hasLineBreak(probe)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.probe must be a non-empty single-line expression.`);
      continue;
    }

    let cleanId: string | undefined;
    if (id !== undefined) {
      if (!isNonEmptyString(id) || hasLineBreak(id)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.id must be a non-empty single-line string.`);
      } else {
        cleanId = id.trim();
        if (seenIds.has(cleanId)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate limit id "${cleanId}".`);
        }
        seenIds.add(cleanId);
      }
    }

    let cleanMetric: LimitMetric | undefined;
    if (metric !== undefined) {
      if (typeof metric !== "string" || !LIMIT_METRIC_SET.has(metric)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SCHEMA",
          `${path}.metric must be one of ${LIMIT_METRICS.join(", ")}.`
        );
      } else {
        cleanMetric = metric as LimitMetric;
      }
    }

    const checkOptionalNumber = (val: unknown, field: string): number | undefined => {
      if (val === undefined) return undefined;
      if (!isFiniteNumber(val)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.${field} must be a finite number.`);
        return undefined;
      }
      return val;
    };

    const numAtS = checkOptionalNumber(atS, "atS");
    const numWinStart = checkOptionalNumber(windowStartS, "windowStartS");
    const numWinEnd = checkOptionalNumber(windowEndS, "windowEndS");
    const numAtHz = checkOptionalNumber(atHz, "atHz");
    const numMinV = checkOptionalNumber(minV, "minV");
    const numMaxV = checkOptionalNumber(maxV, "maxV");
    const numMin = checkOptionalNumber(min, "min");
    const numMax = checkOptionalNumber(max, "max");

    const hasWinStart = windowStartS !== undefined;
    const hasWinEnd = windowEndS !== undefined;
    if (hasWinStart !== hasWinEnd) {
      pushDiag(
        diagnostics,
        "INVALID_ANALYSIS_WINDOW",
        `${path} must provide both windowStartS and windowEndS together.`
      );
    }
    if (atS !== undefined && (hasWinStart || hasWinEnd)) {
      pushDiag(
        diagnostics,
        "INVALID_ANALYSIS_WINDOW",
        `${path} cannot specify both atS and windowStartS/windowEndS.`
      );
    }
    if (numAtS !== undefined) {
      if (numAtS < 0) {
        pushDiag(diagnostics, "INVALID_ANALYSIS_WINDOW", `${path}.atS (${numAtS}) must be >= 0.`);
      } else if (analysis?.kind === "tran") {
        if (numAtS > analysis.stopS || (analysis.startS !== undefined && numAtS < analysis.startS)) {
          pushDiag(
            diagnostics,
            "INVALID_ANALYSIS_WINDOW",
            `${path}.atS (${numAtS}) lies outside transient analysis range [${analysis.startS ?? 0}, ${analysis.stopS}].`
          );
        }
      }
    }
    if (numWinStart !== undefined && numWinEnd !== undefined) {
      if (numWinStart < 0 || numWinEnd <= numWinStart) {
        pushDiag(
          diagnostics,
          "INVALID_ANALYSIS_WINDOW",
          `${path} requires 0 <= windowStartS < windowEndS (got [${numWinStart}, ${numWinEnd}]).`
        );
      } else if (analysis?.kind === "tran") {
        if (
          numWinEnd > analysis.stopS ||
          (analysis.startS !== undefined && numWinStart < analysis.startS)
        ) {
          pushDiag(
            diagnostics,
            "INVALID_ANALYSIS_WINDOW",
            `${path} window [${numWinStart}, ${numWinEnd}] lies outside transient analysis range [${analysis.startS ?? 0}, ${analysis.stopS}].`
          );
        }
      }
    }
    if (numAtHz !== undefined) {
      if (numAtHz <= 0) {
        pushDiag(diagnostics, "INVALID_ANALYSIS_WINDOW", `${path}.atHz (${numAtHz}) must be > 0.`);
      } else if (analysis?.kind === "ac" && (numAtHz < analysis.startHz || numAtHz > analysis.stopHz)) {
        pushDiag(
          diagnostics,
          "INVALID_ANALYSIS_WINDOW",
          `${path}.atHz (${numAtHz}) lies outside AC sweep [${analysis.startHz}, ${analysis.stopHz}] Hz.`
        );
      }
    }

    const hasVoltageBounds = minV !== undefined || maxV !== undefined;
    const hasGenericBounds = min !== undefined || max !== undefined;
    if (!hasVoltageBounds && !hasGenericBounds) {
      pushDiag(
        diagnostics,
        "INVALID_LIMIT_BOUNDS",
        `${path} must specify at least one bound (minV/maxV or min/max).`
      );
    } else if (hasVoltageBounds && hasGenericBounds) {
      pushDiag(
        diagnostics,
        "INVALID_LIMIT_BOUNDS",
        `${path} cannot mix voltage bounds (minV/maxV) with generic bounds (min/max).`
      );
    }
    if (numMinV !== undefined && numMaxV !== undefined && numMinV > numMaxV) {
      pushDiag(
        diagnostics,
        "INVALID_LIMIT_BOUNDS",
        `${path}.minV (${numMinV}) must be <= maxV (${numMaxV}).`
      );
    }
    if (numMin !== undefined && numMax !== undefined && numMin > numMax) {
      pushDiag(
        diagnostics,
        "INVALID_LIMIT_BOUNDS",
        `${path}.min (${numMin}) must be <= max (${numMax}).`
      );
    }

    if (unit !== undefined && !isNonEmptyString(unit)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.unit must be a non-empty string.`);
    }
    if (description !== undefined && typeof description !== "string") {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.description must be a string.`);
    }

    const limit: {
      id?: string;
      probe: string;
      metric?: LimitMetric;
      atS?: number;
      windowStartS?: number;
      windowEndS?: number;
      atHz?: number;
      minV?: number;
      maxV?: number;
      min?: number;
      max?: number;
      unit?: string;
      description?: string;
    } = { probe: probe.trim() };
    if (cleanId !== undefined) limit.id = cleanId;
    if (cleanMetric !== undefined) limit.metric = cleanMetric;
    if (numAtS !== undefined) limit.atS = numAtS;
    if (numWinStart !== undefined) limit.windowStartS = numWinStart;
    if (numWinEnd !== undefined) limit.windowEndS = numWinEnd;
    if (numAtHz !== undefined) limit.atHz = numAtHz;
    if (numMinV !== undefined) limit.minV = numMinV;
    if (numMaxV !== undefined) limit.maxV = numMaxV;
    if (numMin !== undefined) limit.min = numMin;
    if (numMax !== undefined) limit.max = numMax;
    if (isNonEmptyString(unit)) limit.unit = unit.trim();
    if (typeof description === "string") limit.description = description;
    limits.push(limit);
  }

  return limits;
}

function validateBoundarySearches(
  raw: unknown,
  diagnostics: Diagnostic[]
): readonly BoundarySearchSpec[] | undefined {
  if (!Array.isArray(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "boundarySearch must be an array.");
    return undefined;
  }
  const searches: BoundarySearchSpec[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const path = `boundarySearch[${i}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`);
      continue;
    }
    checkAllowedKeys(
      item,
      new Set([
        "id",
        "parameter",
        "min",
        "max",
        "coarseSteps",
        "relativeTolerance",
        "maxEvaluations",
        "limitId",
      ]),
      path,
      diagnostics
    );

    const { id, parameter, min, max, coarseSteps, relativeTolerance, maxEvaluations, limitId } = item;

    let cleanId: string | undefined;
    if (id !== undefined) {
      if (!isNonEmptyString(id) || hasLineBreak(id)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.id must be a non-empty single-line string.`);
      } else {
        cleanId = id.trim();
        if (seenIds.has(cleanId)) {
          pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `Duplicate boundarySearch id "${cleanId}".`);
        }
        seenIds.add(cleanId);
      }
    }

    let parsedParam: BoundarySearchParameterSpec | undefined;
    if (!isRecord(parameter)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.parameter must be an object.`);
    } else if (parameter.kind === "component") {
      checkAllowedKeys(parameter, new Set(["kind", "ref"]), `${path}.parameter`, diagnostics);
      if (!isNonEmptyString(parameter.ref) || hasLineBreak(parameter.ref)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SCHEMA",
          `${path}.parameter.ref must be a non-empty component designator.`
        );
      } else {
        parsedParam = { kind: "component", ref: parameter.ref.trim() };
      }
    } else if (parameter.kind === "temperature") {
      checkAllowedKeys(parameter, new Set(["kind"]), `${path}.parameter`, diagnostics);
      parsedParam = { kind: "temperature" };
    } else if (parameter.kind === "supplyScale") {
      checkAllowedKeys(parameter, new Set(["kind"]), `${path}.parameter`, diagnostics);
      parsedParam = { kind: "supplyScale" };
    } else {
      pushDiag(
        diagnostics,
        "INVALID_SPEC_SCHEMA",
        `${path}.parameter.kind must be "component", "temperature", or "supplyScale".`
      );
    }

    const refExtra =
      parsedParam?.kind === "component" ? { ref: parsedParam.ref } : undefined;

    if (!isFiniteNumber(min)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.min must be a finite number.`, refExtra);
    }
    if (!isFiniteNumber(max)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.max must be a finite number.`, refExtra);
    }
    if (isFiniteNumber(min) && isFiniteNumber(max)) {
      if (min >= max) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path} requires min < max (got min=${min}, max=${max}).`,
          refExtra
        );
      }
      if (parsedParam) {
        if (
          (parsedParam.kind === "component" || parsedParam.kind === "supplyScale") &&
          min <= 0
        ) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `${path}.min (${min}) must be > 0 for ${parsedParam.kind} boundary search.`,
            refExtra
          );
        } else if (parsedParam.kind === "temperature" && min <= ABSOLUTE_ZERO_C) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `${path}.min (${min}) must be > -273.15°C for temperature boundary search.`
          );
        }
      }
    }

    let cleanCoarseSteps: number | undefined;
    if (coarseSteps !== undefined) {
      if (!isFiniteNumber(coarseSteps) || !Number.isInteger(coarseSteps)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.coarseSteps must be an integer.`, refExtra);
      } else if (coarseSteps < 2) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path}.coarseSteps must be >= 2 (got ${coarseSteps}).`,
          refExtra
        );
      } else {
        cleanCoarseSteps = coarseSteps;
      }
    }

    let cleanRelTol: number | undefined;
    if (relativeTolerance !== undefined) {
      if (!isFiniteNumber(relativeTolerance)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SCHEMA",
          `${path}.relativeTolerance must be a finite number.`,
          refExtra
        );
      } else if (relativeTolerance <= 0 || relativeTolerance >= 1) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path}.relativeTolerance must be in (0, 1) (got ${relativeTolerance}).`,
          refExtra
        );
      } else {
        cleanRelTol = relativeTolerance;
      }
    }

    let cleanMaxEval: number | undefined;
    if (maxEvaluations !== undefined) {
      if (!isFiniteNumber(maxEvaluations) || !Number.isInteger(maxEvaluations)) {
        pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.maxEvaluations must be an integer.`, refExtra);
      } else if (maxEvaluations < 2) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SEMANTICS",
          `${path}.maxEvaluations must be >= 2 (got ${maxEvaluations}).`,
          refExtra
        );
      } else {
        cleanMaxEval = maxEvaluations;
      }
    }

    let cleanLimitId: string | undefined;
    if (limitId !== undefined) {
      if (!isNonEmptyString(limitId) || hasLineBreak(limitId)) {
        pushDiag(
          diagnostics,
          "INVALID_SPEC_SCHEMA",
          `${path}.limitId must be a non-empty single-line string.`,
          refExtra
        );
      } else {
        cleanLimitId = limitId.trim();
      }
    }

    if (parsedParam === undefined || !isFiniteNumber(min) || !isFiniteNumber(max)) {
      continue;
    }

    const entry: {
      id?: string;
      parameter: BoundarySearchParameterSpec;
      min: number;
      max: number;
      coarseSteps?: number;
      relativeTolerance?: number;
      maxEvaluations?: number;
      limitId?: string;
    } = {
      parameter: parsedParam,
      min,
      max,
    };
    if (cleanId !== undefined) entry.id = cleanId;
    if (cleanCoarseSteps !== undefined) entry.coarseSteps = cleanCoarseSteps;
    if (cleanRelTol !== undefined) entry.relativeTolerance = cleanRelTol;
    if (cleanMaxEval !== undefined) entry.maxEvaluations = cleanMaxEval;
    if (cleanLimitId !== undefined) entry.limitId = cleanLimitId;
    searches.push(entry);
  }
  return searches;
}

function validateFixSearch(raw: unknown, diagnostics: Diagnostic[]): FixSearchSpec | undefined {
  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "fix must be an object.");
    return undefined;
  }
  checkAllowedKeys(
    raw,
    new Set([
      "allowedRefs",
      "series",
      "maxNeighbors",
      "maxChanges",
      "boundsByRef",
      "recommendedToleranceByRef",
      "pareto",
    ]),
    "fix",
    diagnostics
  );
  const { allowedRefs, series, maxNeighbors, maxChanges, boundsByRef } = raw;
  const result: {
    allowedRefs?: string[];
    series?: FixSeries;
    maxNeighbors?: number;
    maxChanges?: number;
    boundsByRef?: Record<string, FixComponentBoundsSpec>;
    recommendedToleranceByRef?: Record<string, number>;
    pareto?: ParetoOptimizationSpec;
  } = {};

  if (allowedRefs !== undefined) {
    if (!Array.isArray(allowedRefs)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "fix.allowedRefs must be an array of component designators.");
    } else {
      const refs: string[] = [];
      for (let i = 0; i < allowedRefs.length; i++) {
        const entry = allowedRefs[i];
        if (!isNonEmptyString(entry) || hasLineBreak(entry)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SCHEMA",
            `fix.allowedRefs[${i}] must be a non-empty component designator.`
          );
        } else {
          refs.push(entry.trim());
        }
      }
      result.allowedRefs = refs;
    }
  }

  if (series !== undefined) {
    if (typeof series !== "string" || !FIX_SERIES_SET.has(series)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", 'fix.series must be "E24" or "E96".');
    } else {
      result.series = series as FixSeries;
    }
  }

  if (maxNeighbors !== undefined) {
    if (!isFiniteNumber(maxNeighbors) || !Number.isInteger(maxNeighbors)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "fix.maxNeighbors must be an integer.");
    } else if (maxNeighbors < 1) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `fix.maxNeighbors must be >= 1 (got ${maxNeighbors}).`);
    } else {
      result.maxNeighbors = maxNeighbors;
    }
  }

  if (maxChanges !== undefined) {
    if (!isFiniteNumber(maxChanges) || !Number.isInteger(maxChanges)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "fix.maxChanges must be an integer.");
    } else if (maxChanges < 1) {
      pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `fix.maxChanges must be >= 1 (got ${maxChanges}).`);
    } else {
      result.maxChanges = maxChanges;
    }
  }

  if (raw.recommendedToleranceByRef !== undefined) {
    if (!isRecord(raw.recommendedToleranceByRef)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "fix.recommendedToleranceByRef must map refs to fractional tolerances.");
    } else {
      const seen = new Set<string>();
      result.recommendedToleranceByRef = Object.create(null) as Record<string, number>;
      for (const [ref, width] of Object.entries(raw.recommendedToleranceByRef)) {
        const key = ref.trim().toLowerCase();
        if (!key || hasLineBreak(ref) || seen.has(key) || !isFiniteNumber(width) || width <= 0 || width >= 1) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "Each BOM tolerance needs a unique ref and a value in (0, 1).");
          continue;
        }
        seen.add(key);
        result.recommendedToleranceByRef[ref.trim()] = width;
      }
    }
  }

  if (boundsByRef !== undefined) {
    if (!isRecord(boundsByRef)) {
      pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "fix.boundsByRef must be an object mapping component refs to bounds.");
    } else {
      const parsedBounds: Record<string, FixComponentBoundsSpec> = {};
      const seenRefs = new Set<string>();
      for (const [refKey, rawBound] of Object.entries(boundsByRef)) {
        const path = `fix.boundsByRef["${refKey}"]`;
        if (!isNonEmptyString(refKey) || hasLineBreak(refKey)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} key must be a non-empty component designator.`);
          continue;
        }
        const cleanRef = refKey.trim();
        const lowerKey = cleanRef.toLowerCase();
        if (seenRefs.has(lowerKey)) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `Duplicate fix.boundsByRef entry for "${cleanRef}".`,
            { ref: cleanRef }
          );
        }
        seenRefs.add(lowerKey);

        if (!isRecord(rawBound)) {
          pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path} must be an object.`, { ref: cleanRef });
          continue;
        }
        checkAllowedKeys(rawBound, new Set(["min", "max"]), path, diagnostics);
        const { min, max } = rawBound;
        const boundObj: { min?: number; max?: number } = {};
        if (min !== undefined) {
          if (!isFiniteNumber(min)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.min must be a finite number.`, { ref: cleanRef });
          } else if (min <= 0) {
            pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.min (${min}) must be > 0.`, { ref: cleanRef });
          } else {
            boundObj.min = min;
          }
        }
        if (max !== undefined) {
          if (!isFiniteNumber(max)) {
            pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", `${path}.max must be a finite number.`, { ref: cleanRef });
          } else if (max <= 0) {
            pushDiag(diagnostics, "INVALID_SPEC_SEMANTICS", `${path}.max (${max}) must be > 0.`, { ref: cleanRef });
          } else {
            boundObj.max = max;
          }
        }
        if (isFiniteNumber(min) && isFiniteNumber(max) && min > max) {
          pushDiag(
            diagnostics,
            "INVALID_SPEC_SEMANTICS",
            `${path}.min (${min}) must be <= max (${max}).`,
            { ref: cleanRef }
          );
        }
        parsedBounds[cleanRef] = boundObj;
      }
      result.boundsByRef = parsedBounds;
    }
  }

  if (raw.pareto !== undefined) {
    const paretoRes = validateParetoOptimizationSpec(raw.pareto, "fix.pareto");
    diagnostics.push(...paretoRes.diagnostics);
    if (paretoRes.ok && paretoRes.spec !== undefined) {
      result.pareto = paretoRes.spec;
    }
  }

  return result;
}

const TOP_LEVEL_SPEC_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "ground",
  "analysis",
  "sources",
  "switches",
  "substitutions",
  "tolerances",
  "temperatureDrift",
  "corners",
  "monteCarlo",
  "boundarySearch",
  "jointAnalysis",
  "fix",
  "limits",
]);

/**
 * Validates raw JSON/object input against SimSpec v1 structural and semantic rules.
 */
export function validateSimSpec(raw: unknown): SimSpecValidationResult {
  const diagnostics: Diagnostic[] = [];

  if (!isRecord(raw)) {
    pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", "SimSpec root must be a JSON object.");
    return { ok: false, diagnostics };
  }

  checkAllowedKeys(raw, TOP_LEVEL_SPEC_KEYS, "SimSpec", diagnostics);

  if (raw.schemaVersion !== 1) {
    pushDiag(
      diagnostics,
      "INVALID_SPEC_SCHEMA",
      `Unsupported or missing schemaVersion (expected 1, got ${JSON.stringify(raw.schemaVersion)}).`
    );
  }

  const ground =
    raw.ground === undefined
      ? (pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", 'Missing required property "ground".'), undefined)
      : validateGround(raw.ground, diagnostics);

  const analysis =
    raw.analysis === undefined
      ? (pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", 'Missing required property "analysis".'), undefined)
      : validateAnalysis(raw.analysis, diagnostics);

  const sources = raw.sources !== undefined ? validateSources(raw.sources, diagnostics) : undefined;
  const switches = raw.switches !== undefined ? validateSwitches(raw.switches, diagnostics) : undefined;
  const substitutions =
    raw.substitutions !== undefined ? validateSubstitutions(raw.substitutions, diagnostics) : undefined;
  const tolerances =
    raw.tolerances !== undefined ? validateTolerances(raw.tolerances, diagnostics) : undefined;
  const temperatureDrift =
    raw.temperatureDrift !== undefined
      ? validateTemperatureDrift(raw.temperatureDrift, diagnostics)
      : undefined;
  const corners = raw.corners !== undefined ? validateCorners(raw.corners, diagnostics) : undefined;
  const monteCarlo =
    raw.monteCarlo !== undefined ? validateMonteCarlo(raw.monteCarlo, diagnostics) : undefined;
  const boundarySearch =
    raw.boundarySearch !== undefined ? validateBoundarySearches(raw.boundarySearch, diagnostics) : undefined;
  const jointAnalysis =
    raw.jointAnalysis !== undefined
      ? validateJointAnalysisSpec(raw.jointAnalysis, "jointAnalysis", diagnostics)
      : undefined;
  const fix = raw.fix !== undefined ? validateFixSearch(raw.fix, diagnostics) : undefined;

  const limits =
    raw.limits === undefined
      ? (pushDiag(diagnostics, "INVALID_SPEC_SCHEMA", 'Missing required property "limits".'), undefined)
      : validateLimits(raw.limits, analysis, diagnostics);

  if (hasErrorDiagnostics(diagnostics) || ground === undefined || analysis === undefined || limits === undefined) {
    return { ok: false, diagnostics };
  }

  const spec: {
    schemaVersion: 1;
    ground: GroundSpec;
    analysis: AnalysisSpec;
    sources?: readonly SourceSpec[];
    switches?: readonly SwitchSpec[];
    substitutions?: readonly SubstitutionSpec[];
    tolerances?: readonly ToleranceSpec[];
    temperatureDrift?: TemperatureDriftSpec;
    corners?: CornersSpec;
    monteCarlo?: MonteCarloSpec;
    boundarySearch?: readonly BoundarySearchSpec[];
    jointAnalysis?: JointAnalysisSpec;
    fix?: FixSearchSpec;
    limits: readonly LimitSpec[];
  } = {
    schemaVersion: 1,
    ground,
    analysis,
    limits,
  };
  if (sources !== undefined) spec.sources = sources;
  if (switches !== undefined) spec.switches = switches;
  if (substitutions !== undefined) spec.substitutions = substitutions;
  if (tolerances !== undefined) spec.tolerances = tolerances;
  if (temperatureDrift !== undefined) spec.temperatureDrift = temperatureDrift;
  if (corners !== undefined) spec.corners = corners;
  if (monteCarlo !== undefined) spec.monteCarlo = monteCarlo;
  if (boundarySearch !== undefined) spec.boundarySearch = boundarySearch;
  if (jointAnalysis !== undefined) spec.jointAnalysis = jointAnalysis;
  if (fix !== undefined) spec.fix = fix;

  return { ok: true, spec, diagnostics };
}
