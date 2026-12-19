import {
  createDiagnostic,
  resolveGroundSpec,
  type CircuitIR,
  type ComponentCornerExtremaSpec,
  type RelativeCornerExtremaSpec,
  type ComponentIR,
  type Diagnostic,
  type MonteCarloSpec,
  type SamplePlan,
  type SimSpec,
  type ToleranceTargetClass,
} from "../core/index.js";

export const MONTE_CARLO_ALGORITHM_VERSION = "mulberry32-boxmuller-v1";
export const DEFAULT_MAX_CORNER_CASES = 1024;
export const DEFAULT_MAX_MONTE_CARLO_SAMPLES = 10_000;

const DEFAULT_TEMPERATURE_C = 25;
const PREFERRED_LOAD_REFS = ["rl", "rload", "r_load"] as const;
const TOLERANCE_TARGET_CLASS_SET: ReadonlySet<string> = new Set<ToleranceTargetClass>([
  "resistor",
  "capacitor",
  "inductor",
  "source",
]);

export interface NominalPlanOptions {
  readonly temperatureC?: number;
  readonly supplyScale?: number;
  readonly loadRef?: string;
  readonly loadOhm?: number;
  readonly componentValues?: Readonly<Record<string, number>>;
}

export interface CornerExpandOptions {
  readonly maxCases?: number;
  readonly defaultTemperatureC?: number;
  readonly loadRef?: string;
  readonly includeToleranceExtrema?: boolean;
  readonly extraComponentExtrema?: readonly (ComponentCornerExtremaSpec | RelativeCornerExtremaSpec)[];
  readonly nominalOverrides?: Readonly<Record<string, number>>;
}

export interface CornerDimensionSummary {
  readonly temperatureC: readonly number[];
  readonly supplyScale: readonly number[];
  readonly loadRef?: string;
  readonly loadOhm: readonly number[];
  readonly componentExtrema: readonly ComponentCornerExtremaSpec[];
}

export type CornerPlanExpansionResult =
  | {
      readonly ok: true;
      readonly planned: number;
      readonly dimensions: CornerDimensionSummary;
      readonly plans: readonly SamplePlan[];
    }
  | {
      readonly ok: false;
      readonly planned: number;
      readonly budget: number;
      readonly diagnostic: Diagnostic;
    };

export interface MonteCarloPlanOptions {
  readonly maxSamples?: number;
  readonly defaultTemperatureC?: number;
  readonly supplyScale?: number;
  readonly nominalValues?: Readonly<Record<string, number>>;
  readonly nominalOverrides?: Readonly<Record<string, number>>;
  readonly loadRef?: string;
}

export type MonteCarloPlanResult =
  | {
      readonly ok: true;
      readonly algorithmVersion: string;
      readonly seed: number;
      readonly temperatureC: number;
      readonly varyRefs: readonly string[];
      readonly plans: readonly SamplePlan[];
    }
  | {
      readonly ok: false;
      readonly planned: number;
      readonly budget: number;
      readonly diagnostic: Diagnostic;
    };

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareRefsCanonical(a: string, b: string): number {
  const lowerCmp = compareAscii(a.toLowerCase(), b.toLowerCase());
  if (lowerCmp !== 0) {
    return lowerCmp;
  }
  return compareAscii(a, b);
}

function sortComponentValues(
  values: Readonly<Record<string, number>>
): Readonly<Record<string, number>> {
  const sortedKeys = Object.keys(values).sort(compareRefsCanonical);
  const out: Record<string, number> = {};
  for (const key of sortedKeys) {
    const val = values[key];
    if (val !== undefined && Number.isFinite(val)) {
      out[key] = val;
    }
  }
  return out;
}

function findComponentByRef(ir: CircuitIR | undefined, ref: string): ComponentIR | undefined {
  if (!ir) return undefined;
  const target = ref.trim().toLowerCase();
  if (!target) return undefined;
  for (const comp of ir.components) {
    if (comp.ref.trim().toLowerCase() === target) {
      return comp;
    }
  }
  return undefined;
}

function extractVoltageProbeNets(probe: string): readonly string[] {
  const trimmed = probe.trim();
  const match = /^v[mpdri]?b?\(\s*([^,\s)]+)(?:\s*,\s*([^,\s)]+))?\s*\)$/i.exec(trimmed);
  if (!match) {
    return [];
  }
  const nets: string[] = [];
  if (match[1]) nets.push(match[1].trim());
  if (match[2]) nets.push(match[2].trim());
  return nets;
}

function collectGroundNetKeys(ir: CircuitIR, spec: SimSpec): ReadonlySet<string> {
  const groundSpec = resolveGroundSpec(spec.ground);
  const keys = new Set<string>(["0", groundSpec.net.trim().toLowerCase()]);
  for (const alias of groundSpec.aliases) {
    const clean = alias.trim().toLowerCase();
    if (clean) keys.add(clean);
  }
  for (const net of ir.nets) {
    const netLower = net.name.trim().toLowerCase();
    const normLower = net.normalizedName.trim().toLowerCase();
    const matches =
      net.isGround ||
      keys.has(netLower) ||
      keys.has(normLower) ||
      net.labels.some((lbl) => keys.has(lbl.trim().toLowerCase()));
    if (matches) {
      keys.add(netLower);
      keys.add(normLower);
      for (const lbl of net.labels) {
        const clean = lbl.trim().toLowerCase();
        if (clean) keys.add(clean);
      }
    }
  }
  return keys;
}

function expandNetAliasKeys(ir: CircuitIR, targetNet: string): ReadonlySet<string> {
  const targetLower = targetNet.trim().toLowerCase();
  const keys = new Set<string>([targetLower]);
  for (const net of ir.nets) {
    const netLower = net.name.trim().toLowerCase();
    const normLower = net.normalizedName.trim().toLowerCase();
    const labelMatch = net.labels.some((lbl) => lbl.trim().toLowerCase() === targetLower);
    if (netLower === targetLower || normLower === targetLower || labelMatch) {
      keys.add(netLower);
      keys.add(normLower);
      for (const lbl of net.labels) {
        const clean = lbl.trim().toLowerCase();
        if (clean) keys.add(clean);
      }
    }
  }
  return keys;
}

function collectComponentConnectedNetKeys(ir: CircuitIR, comp: ComponentIR): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const pin of comp.pins) {
    if (pin.connection === "connected" && pin.netName?.trim()) {
      keys.add(pin.netName.trim().toLowerCase());
    }
  }
  const compRefLower = comp.ref.trim().toLowerCase();
  for (const net of ir.nets) {
    const attached = net.pins.some(
      (p) => p.uniqueId === comp.uniqueId || p.ref.trim().toLowerCase() === compRefLower
    );
    if (attached) {
      keys.add(net.name.trim().toLowerCase());
      keys.add(net.normalizedName.trim().toLowerCase());
      for (const lbl of net.labels) {
        const clean = lbl.trim().toLowerCase();
        if (clean) keys.add(clean);
      }
    }
  }
  return keys;
}

/**
 * Resolves the load resistor reference designator from explicit override, `SimSpec.corners.loadRef`,
 * or schematic heuristics (`RL`/`RLOAD`/`R_LOAD`, or resistor from primary limit probe net to ground).
 */
export function resolveLoadResistorRef(
  ir: CircuitIR | undefined,
  spec: SimSpec,
  explicitLoadRef?: string
): string | undefined {
  const explicit = explicitLoadRef?.trim() || spec.corners?.loadRef?.trim();
  if (explicit) {
    const matched = findComponentByRef(ir, explicit);
    return matched ? matched.ref : explicit;
  }

  if (!ir) {
    return undefined;
  }

  const resistors = ir.components
    .filter((comp) => comp.kind === "resistor")
    .sort((a, b) => compareRefsCanonical(a.ref, b.ref));

  if (resistors.length === 0) {
    return undefined;
  }

  for (const preferred of PREFERRED_LOAD_REFS) {
    const hit = resistors.find((comp) => comp.ref.trim().toLowerCase() === preferred);
    if (hit) {
      return hit.ref;
    }
  }

  const groundKeys = collectGroundNetKeys(ir, spec);

  // Pick primary non-ground voltage probe net from spec.limits
  let primaryProbeNet: string | undefined;
  for (const limit of spec.limits) {
    const nets = extractVoltageProbeNets(limit.probe);
    for (const net of nets) {
      if (!groundKeys.has(net.toLowerCase())) {
        primaryProbeNet = net;
        break;
      }
    }
    if (primaryProbeNet !== undefined) {
      break;
    }
  }

  if (!primaryProbeNet) {
    return undefined;
  }

  const probeNetKeys = expandNetAliasKeys(ir, primaryProbeNet);

  for (const resistor of resistors) {
    const attachedNets = collectComponentConnectedNetKeys(ir, resistor);
    let hitsProbe = false;
    let hitsGround = false;
    for (const key of attachedNets) {
      if (groundKeys.has(key)) {
        hitsGround = true;
      } else if (probeNetKeys.has(key)) {
        hitsProbe = true;
      }
    }
    if (hitsProbe && hitsGround) {
      return resistor.ref;
    }
  }

  return undefined;
}

/**
 * Builds the deterministic baseline nominal `SamplePlan` (`id: "nominal"`, `kind: "nominal"`, `index: 0`).
 */
export function createNominalPlan(
  ir: CircuitIR | undefined,
  spec: SimSpec,
  options: NominalPlanOptions = {}
): SamplePlan {
  const temperatureC =
    options.temperatureC ?? spec.temperatureDrift?.nominalTempC ?? DEFAULT_TEMPERATURE_C;
  const supplyScale = options.supplyScale ?? 1;
  const loadRef = resolveLoadResistorRef(ir, spec, options.loadRef);

  const rawValues: Record<string, number> = {};
  if (options.componentValues) {
    for (const [ref, val] of Object.entries(options.componentValues)) {
      const cleanRef = ref.trim();
      if (cleanRef && Number.isFinite(val)) {
        rawValues[cleanRef] = val;
      }
    }
  }

  let resolvedLoadOhm: number | undefined;
  if (options.loadOhm !== undefined && Number.isFinite(options.loadOhm) && options.loadOhm > 0) {
    resolvedLoadOhm = options.loadOhm;
    if (loadRef !== undefined) {
      for (const existingKey of Object.keys(rawValues)) {
        if (existingKey.toLowerCase() === loadRef.toLowerCase() && existingKey !== loadRef) {
          delete rawValues[existingKey];
        }
      }
      rawValues[loadRef] = options.loadOhm;
    }
  } else if (loadRef !== undefined) {
    const lowerLoad = loadRef.toLowerCase();
    for (const [k, v] of Object.entries(rawValues)) {
      if (k.toLowerCase() === lowerLoad && v > 0) {
        resolvedLoadOhm = v;
        break;
      }
    }
    if (resolvedLoadOhm === undefined) {
      const compVal = findComponentByRef(ir, loadRef)?.parsedValue?.value;
      if (compVal !== undefined && Number.isFinite(compVal) && compVal > 0) {
        resolvedLoadOhm = compVal;
      }
    }
  }

  const plan: {
    id: string;
    kind: "nominal";
    index: number;
    temperatureC: number;
    supplyScale: number;
    loadRef?: string;
    loadOhm?: number;
    componentValues: Readonly<Record<string, number>>;
    labels: Readonly<Record<string, string | number | boolean>>;
  } = {
    id: "nominal",
    kind: "nominal",
    index: 0,
    temperatureC,
    supplyScale,
    componentValues: sortComponentValues(rawValues),
    labels: {
      role: "nominal",
      temperatureC,
      supplyScale,
    },
  };

  if (loadRef !== undefined) {
    plan.loadRef = loadRef;
  }
  if (resolvedLoadOhm !== undefined) {
    plan.loadOhm = resolvedLoadOhm;
  }

  return plan;
}

function buildCaseId(prefix: string, oneBasedIndex: number, totalCount: number): string {
  const width = Math.max(4, String(Math.max(1, totalCount)).length);
  return `${prefix}-${String(oneBasedIndex).padStart(width, "0")}`;
}

function toleranceWidths(spec: SimSpec) {
  const refTolMap = new Map<string, number>();
  const classTolMap = new Map<ToleranceTargetClass, number>();
  for (const tol of spec.tolerances ?? []) {
    if (!Number.isFinite(tol.relativeHalfWidth) || tol.relativeHalfWidth <= 0 || tol.relativeHalfWidth >= 1) {
      continue;
    }
    if (tol.ref !== undefined) {
      refTolMap.set(tol.ref.trim().toLowerCase(), tol.relativeHalfWidth);
    } else if (tol.componentKind !== undefined) {
      classTolMap.set(tol.componentKind, tol.relativeHalfWidth);
    }
  }

  const mcVaryMap = new Map<string, number>();
  for (const vary of spec.monteCarlo?.vary ?? []) {
    if (Number.isFinite(vary.relativeHalfWidth) && vary.relativeHalfWidth > 0 && vary.relativeHalfWidth < 1) {
      mcVaryMap.set(vary.ref.trim().toLowerCase(), vary.relativeHalfWidth);
    }
  }
  return { refTolMap, classTolMap, mcVaryMap };
}

function explicitExtrema(
  entry: ComponentCornerExtremaSpec | RelativeCornerExtremaSpec,
  original: number | undefined,
  override: number | undefined
): readonly number[] | undefined {
  if ("relativeHalfWidth" in entry) {
    const center = override ?? original;
    if (!center || !Number.isFinite(center) || center <= 0) return undefined;
    return [center * (1 - entry.relativeHalfWidth), center * (1 + entry.relativeHalfWidth)];
  }
  const values = entry.values.filter(v => Number.isFinite(v) && v > 0);
  if (!override || !original || values.length < 2) return values;

  // Legacy specs store ±tolerance as absolute endpoints. Only move a sweep
  // centered on the old nominal. Independent absolute stress values stay fixed.
  let low = Infinity;
  let high = 0;
  for (const value of values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const center = low + (high - low) / 2;
  if (Math.abs(center - original) > 1e-12 * original) return values;
  return values.map(v => override * (v / original));
}

function resolveComponentExtrema(
  ir: CircuitIR | undefined,
  spec: SimSpec,
  options: CornerExpandOptions,
  sweptLoadRef: string | undefined,
  nominalOverrideMap: ReadonlyMap<string, number>
): ComponentCornerExtremaSpec[] | Diagnostic {
  const extremaMap = new Map<string, ComponentCornerExtremaSpec>();
  for (const entry of [...(spec.corners?.componentExtrema ?? []), ...(options.extraComponentExtrema ?? [])]) {
    const ref = entry.ref.trim();
    const key = ref.toLowerCase();
    const original = findComponentByRef(ir, ref)?.parsedValue?.value;
    const values = explicitExtrema(entry, original, nominalOverrideMap.get(key));
    if (!values) {
      return createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS", severity: "error", stage: "analysis", ref,
        message: `Cannot expand relative extrema without a positive nominal value for "${ref}".`,
      });
    }
    if (ref && values.length) extremaMap.set(key, { ref, values });
  }

  if (ir && (options.includeToleranceExtrema || spec.corners?.includeToleranceExtrema)) {
    const { refTolMap, classTolMap, mcVaryMap } = toleranceWidths(spec);

    const sweptLoadKey = sweptLoadRef?.trim().toLowerCase();

    for (const comp of ir.components) {
      const refKey = comp.ref.trim().toLowerCase();
      if (!refKey) continue;
      if (extremaMap.has(refKey)) continue;
      if (sweptLoadKey !== undefined && refKey === sweptLoadKey) continue;

      const classTol = TOLERANCE_TARGET_CLASS_SET.has(comp.kind)
        ? classTolMap.get(comp.kind as ToleranceTargetClass)
        : undefined;
      const halfWidth =
        refTolMap.get(refKey) ??
        mcVaryMap.get(refKey) ??
        comp.tolerance?.value ??
        classTol;

      if (halfWidth === undefined || !Number.isFinite(halfWidth) || halfWidth <= 0 || halfWidth >= 1) {
        continue;
      }

      const nominal = nominalOverrideMap.get(refKey) ?? comp.parsedValue?.value;
      if (nominal === undefined || !Number.isFinite(nominal) || nominal <= 0) {
        continue;
      }

      extremaMap.set(refKey, {
        ref: comp.ref,
        values: [nominal * (1 - halfWidth), nominal * (1 + halfWidth)],
      });
    }
  }

  return [...extremaMap.values()].sort((a, b) => compareRefsCanonical(a.ref, b.ref));
}

/**
 * Expands the deterministic Cartesian product of corner axes (temperature, supply scale,
 * load resistance, and component extrema), checking the case budget before allocating plans.
 */
export function expandCornerPlans(
  ir: CircuitIR | undefined,
  spec: SimSpec,
  options: CornerExpandOptions = {}
): CornerPlanExpansionResult {
  const maxCases = options.maxCases ?? DEFAULT_MAX_CORNER_CASES;
  const defaultTemp =
    options.defaultTemperatureC ?? spec.temperatureDrift?.nominalTempC ?? DEFAULT_TEMPERATURE_C;

  const temperatures =
    spec.corners?.temperatureC && spec.corners.temperatureC.length > 0
      ? [...spec.corners.temperatureC]
      : [defaultTemp];

  const supplyScales =
    spec.corners?.supplyScale && spec.corners.supplyScale.length > 0
      ? [...spec.corners.supplyScale]
      : [1];

  const hasLoadSweep = spec.corners?.loadOhm !== undefined && spec.corners.loadOhm.length > 0;
  const loadValues = hasLoadSweep ? [...spec.corners!.loadOhm!] : [];
  const loadRef = resolveLoadResistorRef(ir, spec, options.loadRef);

  const overrides = new Map<string, number>();
  for (const [ref, value] of Object.entries(options.nominalOverrides ?? {})) {
    if (ref.trim() && Number.isFinite(value) && value > 0) overrides.set(ref.trim().toLowerCase(), value);
  }
  const sortedExtrema = resolveComponentExtrema(ir, spec, options, hasLoadSweep ? loadRef : undefined, overrides);
  if (!Array.isArray(sortedExtrema)) {
    return { ok: false, planned: 0, budget: maxCases, diagnostic: sortedExtrema };
  }
  // Expand each swept axis once, then include non-swept nominal overrides in every plan.
  for (const axis of sortedExtrema) overrides.delete(axis.ref.toLowerCase());
  if (hasLoadSweep && loadRef) overrides.delete(loadRef.toLowerCase());
  const fixedValues: Record<string, number> = {};
  for (const [ref, value] of Object.entries(options.nominalOverrides ?? {})) {
    if (overrides.has(ref.trim().toLowerCase())) fixedValues[ref.trim()] = value;
  }

  // Compute total Cartesian product cardinality BEFORE allocating plans.
  let totalPlanned = temperatures.length * supplyScales.length * (hasLoadSweep ? loadValues.length : 1);
  for (const ext of sortedExtrema) {
    totalPlanned *= ext.values.length;
  }

  if (!Number.isFinite(maxCases) || maxCases < 1 || !Number.isFinite(totalPlanned) || totalPlanned > maxCases) {
    const safeBudget = Number.isFinite(maxCases) ? Math.max(0, Math.floor(maxCases)) : DEFAULT_MAX_CORNER_CASES;
    const safePlanned = Number.isFinite(totalPlanned) ? totalPlanned : Number.MAX_SAFE_INTEGER;
    return {
      ok: false,
      planned: safePlanned,
      budget: safeBudget,
      diagnostic: createDiagnostic({
        code: "BUDGET_EXCEEDED",
        severity: "error",
        stage: "analysis",
        message: `Corner Cartesian product requires ${safePlanned} cases, exceeding the budget limit of ${safeBudget}.`,
        suggestion:
          "Reduce corners.temperatureC, corners.supplyScale, corners.loadOhm, or corners.componentExtrema ranges, disable includeToleranceExtrema, or use Monte Carlo sampling for high-dimensional sweeps.",
        details: {
          planned: safePlanned,
          budget: safeBudget,
          temperatureCount: temperatures.length,
          supplyScaleCount: supplyScales.length,
          loadCount: loadValues.length,
          componentExtremaCount: sortedExtrema.length,
        },
      }),
    };
  }

  const plans: SamplePlan[] = [];
  const loadAxis: ReadonlyArray<number | undefined> = hasLoadSweep ? loadValues : [undefined];

  let comboIndex = 0;

  const emitPlan = (
    temp: number,
    supply: number,
    loadOhm: number | undefined,
    extremaValues: Readonly<Record<string, number>>
  ): void => {
    const rawCompValues: Record<string, number> = { ...fixedValues, ...extremaValues };
    if (loadOhm !== undefined && loadRef !== undefined) {
      rawCompValues[loadRef] = loadOhm;
    }
    const sortedValues = sortComponentValues(rawCompValues);

    const labels: Record<string, string | number | boolean> = {
      temperatureC: temp,
      supplyScale: supply,
    };
    const summaryParts: string[] = [`T=${temp}C`, `V=${supply}x`];
    if (loadOhm !== undefined) {
      labels.loadOhm = loadOhm;
      if (loadRef !== undefined) {
        labels.loadRef = loadRef;
        summaryParts.push(`${loadRef}=${loadOhm}ohm`);
      } else {
        summaryParts.push(`load=${loadOhm}ohm`);
      }
    }
    for (const ext of sortedExtrema) {
      const val = extremaValues[ext.ref];
      if (val !== undefined) {
        labels[ext.ref] = val;
        summaryParts.push(`${ext.ref}=${val}`);
      }
    }
    labels.summary = summaryParts.join(", ");

    const plan: {
      id: string;
      kind: "corner";
      index: number;
      temperatureC: number;
      supplyScale: number;
      loadRef?: string;
      loadOhm?: number;
      componentValues: Readonly<Record<string, number>>;
      labels: Readonly<Record<string, string | number | boolean>>;
    } = {
      id: buildCaseId("corner", comboIndex + 1, totalPlanned),
      kind: "corner",
      index: comboIndex,
      temperatureC: temp,
      supplyScale: supply,
      componentValues: sortedValues,
      labels,
    };

    if (loadOhm !== undefined) {
      plan.loadOhm = loadOhm;
      if (loadRef !== undefined) {
        plan.loadRef = loadRef;
      }
    }

    plans.push(plan);
    comboIndex += 1;
  };

  const recurseExtrema = (
    temp: number,
    supply: number,
    loadOhm: number | undefined,
    depth: number,
    acc: Record<string, number>
  ): void => {
    if (depth >= sortedExtrema.length) {
      emitPlan(temp, supply, loadOhm, acc);
      return;
    }
    const ext = sortedExtrema[depth]!;
    for (const val of ext.values) {
      acc[ext.ref] = val;
      recurseExtrema(temp, supply, loadOhm, depth + 1, acc);
    }
    delete acc[ext.ref];
  };

  for (const temp of temperatures) {
    for (const supply of supplyScales) {
      for (const loadOhm of loadAxis) {
        recurseExtrema(temp, supply, loadOhm, 0, {});
      }
    }
  }

  const dimensions: {
    temperatureC: readonly number[];
    supplyScale: readonly number[];
    loadRef?: string;
    loadOhm: readonly number[];
    componentExtrema: readonly ComponentCornerExtremaSpec[];
  } = {
    temperatureC: temperatures,
    supplyScale: supplyScales,
    loadOhm: loadValues,
    componentExtrema: sortedExtrema,
  };
  if (loadRef !== undefined) {
    dimensions.loadRef = loadRef;
  }

  return {
    ok: true,
    planned: totalPlanned,
    dimensions,
    plans,
  };
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createBoxMullerNormal(rng: () => number): () => number {
  let spare: number | undefined;
  return (): number => {
    if (spare !== undefined) {
      const value = spare;
      spare = undefined;
      return value;
    }
    let u1 = rng();
    while (u1 <= 0) {
      u1 = rng();
    }
    const u2 = rng();
    const radius = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    spare = radius * Math.sin(theta);
    return radius * Math.cos(theta);
  };
}

/**
 * Synchronously pre-generates deterministic Monte Carlo `SamplePlan[]` using `mulberry32` + Box-Muller
 * with canonical ASCII-sorted component order so input ordering and execution concurrency never alter samples.
 */
export function generateMonteCarloPlans(
  ir: CircuitIR | undefined,
  mcSpec: MonteCarloSpec,
  options: MonteCarloPlanOptions = {}
): MonteCarloPlanResult {
  const maxSamples = options.maxSamples ?? DEFAULT_MAX_MONTE_CARLO_SAMPLES;
  const safeBudget = Number.isFinite(maxSamples)
    ? Math.max(0, Math.floor(maxSamples))
    : DEFAULT_MAX_MONTE_CARLO_SAMPLES;

  if (!Number.isInteger(mcSpec.samples) || mcSpec.samples < 1) {
    return {
      ok: false,
      planned: Number.isFinite(mcSpec.samples) ? mcSpec.samples : 0,
      budget: safeBudget,
      diagnostic: createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "analysis",
        message: `Monte Carlo sample count must be a positive integer (got ${String(mcSpec.samples)}).`,
        suggestion: "Set monteCarlo.samples to an integer >= 1.",
      }),
    };
  }

  if (!Number.isFinite(maxSamples) || maxSamples < 1 || mcSpec.samples > maxSamples) {
    return {
      ok: false,
      planned: mcSpec.samples,
      budget: safeBudget,
      diagnostic: createDiagnostic({
        code: "BUDGET_EXCEEDED",
        severity: "error",
        stage: "analysis",
        message: `Monte Carlo plan requires ${mcSpec.samples} samples, exceeding the budget limit of ${safeBudget}.`,
        suggestion: `Reduce monteCarlo.samples to <= ${safeBudget} or increase the Monte Carlo sample budget explicitly.`,
        details: {
          planned: mcSpec.samples,
          budget: safeBudget,
        },
      }),
    };
  }

  if (mcSpec.vary.length === 0) {
    return {
      ok: false,
      planned: mcSpec.samples,
      budget: safeBudget,
      diagnostic: createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "analysis",
        message: "Monte Carlo specification requires at least one entry in monteCarlo.vary.",
        suggestion: "Add one or more component tolerance entries to monteCarlo.vary.",
      }),
    };
  }

  // Sort vary entries canonically by ASCII ref order so input order never affects PRNG draw sequence.
  const sortedVary = [...mcSpec.vary]
    .map((entry) => ({
      ...entry,
      ref: entry.ref.trim(),
    }))
    .sort((a, b) => compareRefsCanonical(a.ref, b.ref));

  const nominalMap = new Map<string, number>();
  if (ir) {
    for (const comp of ir.components) {
      const val = comp.parsedValue?.value;
      if (val !== undefined && Number.isFinite(val)) {
        nominalMap.set(comp.ref.trim().toLowerCase(), val);
      }
    }
  }
  if (options.nominalValues) {
    for (const [ref, val] of Object.entries(options.nominalValues)) {
      const key = ref.trim().toLowerCase();
      if (key && Number.isFinite(val)) {
        nominalMap.set(key, val);
      }
    }
  }
  if (options.nominalOverrides) {
    for (const [ref, val] of Object.entries(options.nominalOverrides)) {
      const key = ref.trim().toLowerCase();
      if (key) {
        nominalMap.set(key, val);
      }
    }
  }

  const resolvedEntries: Array<{
    readonly ref: string;
    readonly distribution: "uniform" | "gaussian";
    readonly relativeHalfWidth: number;
    readonly nominal: number;
  }> = [];

  for (const entry of sortedVary) {
    if (
      !Number.isFinite(entry.relativeHalfWidth) ||
      entry.relativeHalfWidth <= 0 ||
      entry.relativeHalfWidth >= 1
    ) {
      return {
        ok: false,
        planned: mcSpec.samples,
        budget: safeBudget,
        diagnostic: createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "analysis",
          ref: entry.ref,
          message: `Monte Carlo relativeHalfWidth for "${entry.ref}" must be in (0, 1) (got ${String(entry.relativeHalfWidth)}).`,
          suggestion: "Specify relativeHalfWidth as a fractional tolerance in (0, 1), e.g. 0.01 for ±1%.",
        }),
      };
    }

    const nominal = nominalMap.get(entry.ref.toLowerCase());
    if (nominal === undefined || !Number.isFinite(nominal) || nominal <= 0) {
      const compExists = findComponentByRef(ir, entry.ref) !== undefined;
      return {
        ok: false,
        planned: mcSpec.samples,
        budget: safeBudget,
        diagnostic: createDiagnostic({
          code: compExists ? "INVALID_UNIT_VALUE" : "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "analysis",
          ref: entry.ref,
          message: `Cannot generate Monte Carlo samples for "${entry.ref}": missing positive numeric nominal value.`,
          suggestion: `Provide a valid numeric nominal value for "${entry.ref}" in CircuitIR, options.nominalValues, or options.nominalOverrides.`,
          details: { ref: entry.ref, nominal },
        }),
      };
    }

    resolvedEntries.push({
      ref: entry.ref,
      distribution: entry.distribution,
      relativeHalfWidth: entry.relativeHalfWidth,
      nominal,
    });
  }

  const normalizedSeed = mcSpec.seed >>> 0;
  const rng = createMulberry32(normalizedSeed);
  const nextNormal = createBoxMullerNormal(rng);

  const temperatureC = mcSpec.temperatureC ?? options.defaultTemperatureC ?? DEFAULT_TEMPERATURE_C;
  const supplyScale = options.supplyScale ?? 1;
  const varyRefs = resolvedEntries.map((e) => e.ref);
  const plans: SamplePlan[] = [];
  const loadRefClean = options.loadRef?.trim();
  const loadRefLower = loadRefClean?.toLowerCase();

  for (let i = 0; i < mcSpec.samples; i++) {
    const componentValues: Record<string, number> = {};
    let sampleLoadOhm: number | undefined;

    for (const entry of resolvedEntries) {
      let factor: number;
      if (entry.distribution === "uniform") {
        const u = rng();
        factor = 1 + (2 * u - 1) * entry.relativeHalfWidth;
      } else {
        const sigma = entry.relativeHalfWidth / 3;
        let attempts = 0;
        factor = 0;
        do {
          const z = nextNormal();
          factor = 1 + z * sigma;
          attempts += 1;
        } while ((!(factor > 0) || !Number.isFinite(factor)) && attempts < 1024);
        if (!(factor > 0) || !Number.isFinite(factor)) {
          factor = 1e-6;
        }
      }
      const sampledValue = entry.nominal * factor;
      componentValues[entry.ref] = sampledValue;
      if (loadRefLower !== undefined && entry.ref.toLowerCase() === loadRefLower) {
        sampleLoadOhm = sampledValue;
      }
    }

    const plan: {
      id: string;
      kind: "monte-carlo";
      index: number;
      temperatureC: number;
      supplyScale: number;
      loadRef?: string;
      loadOhm?: number;
      componentValues: Readonly<Record<string, number>>;
      labels: Readonly<Record<string, string | number | boolean>>;
    } = {
      id: buildCaseId("mc", i + 1, mcSpec.samples),
      kind: "monte-carlo",
      index: i,
      temperatureC,
      supplyScale,
      componentValues,
      labels: {
        seed: normalizedSeed,
        sample: i + 1,
        algorithm: MONTE_CARLO_ALGORITHM_VERSION,
      },
    };

    if (loadRefClean !== undefined && sampleLoadOhm !== undefined && sampleLoadOhm > 0) {
      plan.loadRef = loadRefClean;
      plan.loadOhm = sampleLoadOhm;
    }

    plans.push(plan);
  }

  return {
    ok: true,
    algorithmVersion: MONTE_CARLO_ALGORITHM_VERSION,
    seed: mcSpec.seed,
    temperatureC,
    varyRefs,
    plans,
  };
}
