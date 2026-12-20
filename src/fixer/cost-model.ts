import type {
  ComponentIR,
  MlccDielectric,
  ParetoComponentUpgradeDetail,
  ParetoCostBasis,
  ParetoTc1UpgradeSource,
} from "../core/index.js";

export const OFFLINE_REFERENCE_COST_MODEL_ID = "offline-reference-estimate-v1" as const;

export const OFFLINE_REFERENCE_COST_DISCLAIMER =
  "离线参考估算模型（USD/片，非实时电商报价；仅用于多目标方案间的相对成本与增量权衡，可通过 fix.pareto.costOverrides 自定义覆盖）。";

export type NormalizedFootprintSize = "0402" | "0603" | "0805" | "1206" | "other";

export type CostableComponentKind = "resistor" | "capacitor" | "inductor";

export interface ComponentCostInput {
  readonly ref: string;
  readonly kind: CostableComponentKind;
  readonly value: number;
  readonly tolerance: number;
  readonly tc1Ppm?: number;
  readonly dielectric?: MlccDielectric;
  readonly footprint?: string;
}

export interface ComponentUpgradeComparisonInput {
  readonly ref: string;
  readonly kind: CostableComponentKind;
  readonly originalValue: number;
  readonly candidateValue: number;
  readonly originalTolerance: number;
  readonly candidateTolerance: number;
  readonly originalTc1Ppm?: number;
  readonly candidateTc1Ppm?: number;
  readonly tc1UpgradeSource?: ParetoTc1UpgradeSource;
  readonly originalDielectric?: MlccDielectric;
  readonly candidateDielectric?: MlccDielectric;
  readonly originalFootprint?: string;
  readonly candidateFootprint?: string;
}

export interface BomDeltaCostEstimate {
  readonly baselineComponentGroupUsd: number;
  readonly candidateComponentGroupUsd: number;
  readonly estimatedBomDeltaUsd: number;
  readonly relativeCostIndex: number;
  readonly upgrades: readonly ParetoComponentUpgradeDetail[];
  readonly costBasis: ParetoCostBasis;
}

const VALUE_REL_EPS = 1e-9;
const FLOAT_EPS = 1e-12;

const RESISTOR_SIZE_MULTIPLIER: Readonly<Record<NormalizedFootprintSize, number>> = {
  "0402": 1.0,
  "0603": 1.0,
  "0805": 1.15,
  "1206": 1.45,
  other: 1.2,
};

const CAPACITOR_SIZE_MULTIPLIER: Readonly<Record<NormalizedFootprintSize, number>> = {
  "0402": 0.95,
  "0603": 1.0,
  "0805": 1.25,
  "1206": 1.65,
  other: 1.2,
};

const DIELECTRIC_BASE_USD: Readonly<Record<MlccDielectric, number>> = {
  Y5V: 0.002,
  X5R: 0.004,
  X7R: 0.0065,
  C0G: 0.018,
  NP0: 0.018,
};

/** Strictly decreasing tolerance -> base USD knots (sorted ascending by tolerance). */
const RESISTOR_TOL_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0.0005, 0.065],
  [0.001, 0.032],
  [0.0025, 0.018],
  [0.005, 0.0085],
  [0.01, 0.002],
  [0.02, 0.0016],
  [0.05, 0.0012],
  [0.1, 0.001],
];

/** Strictly decreasing |tc1Ppm| -> incremental USD knots (sorted ascending by |tc1|). */
const RESISTOR_TC1_ADDER_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0.06],
  [10, 0.04],
  [15, 0.022],
  [25, 0.01],
  [50, 0.0035],
  [100, 0.0005],
  [200, 0.0],
  [5000, 0.0],
];

/** Strictly decreasing tolerance -> multiplier knots for MLCC/inductors. */
const CAPACITOR_TOL_MULTIPLIER_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0.005, 5.5],
  [0.01, 4.0],
  [0.02, 2.8],
  [0.05, 1.9],
  [0.1, 1.35],
  [0.2, 1.0],
  [0.5, 0.85],
];

function roundUsd(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function interpolateMonotonicKnots(
  x: number,
  knots: ReadonlyArray<readonly [number, number]>
): number {
  const first = knots[0]!;
  const last = knots[knots.length - 1]!;
  if (x <= first[0]) return first[1];
  if (x >= last[0]) return last[1];
  for (let i = 0; i < knots.length - 1; i++) {
    const [x0, y0] = knots[i]!;
    const [x1, y1] = knots[i + 1]!;
    if (x >= x0 && x <= x1) {
      const span = x1 - x0;
      if (span <= 0) return y0;
      const t = (x - x0) / span;
      return y0 + t * (y1 - y0);
    }
  }
  return last[1];
}

export function normalizeFootprintSize(footprint?: string): NormalizedFootprintSize {
  if (!footprint) return "other";
  const match = footprint.match(/(?:^|[^0-9])(0402|0603|0805|1206)(?:[^0-9]|$)/);
  const code = match?.[1];
  if (code === "0402" || code === "0603" || code === "0805" || code === "1206") {
    return code;
  }
  return "other";
}

/**
 * Physical manufacturability guard for automatic MLCC dielectric candidates:
 * C0G/NP0 is limited to realistic ceramic capacitance ceilings (<= 10 nF in 0402,
 * <= 33 nF in 0603, <= 100 nF in 0805/1206/unspecified), preventing unrealistic
 * proposals such as 47 uF C0G in C0805.
 */
export function isPhysicalDielectricAllowed(
  capacitanceF: number,
  dielectric: MlccDielectric,
  footprint?: string
): boolean {
  if (!Number.isFinite(capacitanceF) || capacitanceF <= 0) {
    return false;
  }
  if (dielectric === "C0G" || dielectric === "NP0") {
    const size = normalizeFootprintSize(footprint);
    const maxCapF =
      size === "0402" ? 10e-9 : size === "0603" ? 33e-9 : 100e-9;
    return capacitanceF <= maxCapF * (1 + VALUE_REL_EPS);
  }
  return capacitanceF <= 1e-3 * (1 + VALUE_REL_EPS);
}

export function createParetoCostBasis(
  costOverrides?: Readonly<Record<string, number>>
): ParetoCostBasis {
  const customOverridesApplied =
    costOverrides !== undefined && Object.keys(costOverrides).length > 0;
  return Object.freeze({
    model: OFFLINE_REFERENCE_COST_MODEL_ID,
    currency: "USD" as const,
    disclaimer: OFFLINE_REFERENCE_COST_DISCLAIMER,
    customOverridesApplied,
  });
}

function formatTolPctKey(tolerance: number): string {
  const pct = Number((tolerance * 100).toPrecision(4));
  return `${pct}%`;
}

function lookupCostOverride(
  input: ComponentCostInput,
  costOverrides: Readonly<Record<string, number>> | undefined
): number | undefined {
  if (!costOverrides) return undefined;
  const byLower = new Map<string, number>();
  for (const [k, v] of Object.entries(costOverrides)) {
    const clean = k.trim().toLowerCase();
    if (clean && Number.isFinite(v) && v >= 0) {
      byLower.set(clean, v);
    }
  }
  if (byLower.size === 0) return undefined;

  const ref = input.ref.trim().toLowerCase();
  const size = normalizeFootprintSize(input.footprint);
  const tolKey = formatTolPctKey(input.tolerance);
  const keys: string[] = [];

  if (input.kind === "resistor") {
    const tc1Key =
      input.tc1Ppm !== undefined && Number.isFinite(input.tc1Ppm)
        ? `${Math.round(Math.abs(input.tc1Ppm))}ppm`
        : undefined;
    if (tc1Key) keys.push(`${ref}:${tolKey}:${tc1Key}`);
    keys.push(`${ref}:${tolKey}`, ref);
    if (tc1Key) {
      keys.push(`resistor:${size}:${tolKey}:${tc1Key}`, `resistor:${tolKey}:${tc1Key}`);
    }
    keys.push(`resistor:${size}:${tolKey}`, `resistor:${tolKey}`);
  } else if (input.kind === "capacitor") {
    const diel = input.dielectric?.toLowerCase();
    if (diel) {
      keys.push(`${ref}:${diel}:${tolKey}`, `${ref}:${diel}`);
    }
    keys.push(`${ref}:${tolKey}`, ref);
    if (diel) {
      keys.push(
        `capacitor:${size}:${diel}:${tolKey}`,
        `capacitor:${diel}:${tolKey}`,
        `capacitor:${size}:${diel}`,
        `capacitor:${diel}`
      );
    }
    keys.push(`capacitor:${size}:${tolKey}`, `capacitor:${tolKey}`);
  } else {
    keys.push(`${ref}:${tolKey}`, ref, `inductor:${size}:${tolKey}`, `inductor:${tolKey}`);
  }

  for (const k of keys) {
    const hit = byLower.get(k);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function capacitanceScaleFactor(capacitanceF: number, dielectric?: MlccDielectric): number {
  const isClass1 = dielectric === "C0G" || dielectric === "NP0";
  if (capacitanceF <= 10e-9 * (1 + VALUE_REL_EPS)) return 1.0;
  if (capacitanceF <= 100e-9 * (1 + VALUE_REL_EPS)) return isClass1 ? 2.2 : 1.35;
  if (capacitanceF <= 1e-6 * (1 + VALUE_REL_EPS)) return isClass1 ? 4.5 : 2.0;
  if (capacitanceF <= 10e-6 * (1 + VALUE_REL_EPS)) return 3.5;
  return 6.0;
}

/**
 * Deterministic offline reference unit price (USD/pc) for passive SMD components.
 * Strictly monotonic with tighter tolerance, lower resistor tc1, and higher MLCC dielectric class.
 */
export function estimateComponentUnitCostUsd(
  input: ComponentCostInput,
  costOverrides?: Readonly<Record<string, number>>
): number {
  const overridden = lookupCostOverride(input, costOverrides);
  if (overridden !== undefined) {
    return roundUsd(overridden);
  }

  const tol = Number.isFinite(input.tolerance) && input.tolerance > 0 ? input.tolerance : 0.05;
  const size = normalizeFootprintSize(input.footprint);

  if (input.kind === "resistor") {
    const tolBase = interpolateMonotonicKnots(tol, RESISTOR_TOL_KNOTS);
    const absTc1 =
      input.tc1Ppm !== undefined && Number.isFinite(input.tc1Ppm)
        ? Math.abs(input.tc1Ppm)
        : 100;
    const tc1Adder = interpolateMonotonicKnots(absTc1, RESISTOR_TC1_ADDER_KNOTS);
    return roundUsd((tolBase + tc1Adder) * RESISTOR_SIZE_MULTIPLIER[size]);
  }

  if (input.kind === "capacitor") {
    const dielBase = input.dielectric ? DIELECTRIC_BASE_USD[input.dielectric] : 0.005;
    const capFactor = capacitanceScaleFactor(input.value, input.dielectric);
    const tolMult = interpolateMonotonicKnots(tol, CAPACITOR_TOL_MULTIPLIER_KNOTS);
    return roundUsd(dielBase * capFactor * tolMult * CAPACITOR_SIZE_MULTIPLIER[size]);
  }

  // Inductor fallback
  const tolMult = interpolateMonotonicKnots(tol, CAPACITOR_TOL_MULTIPLIER_KNOTS);
  return roundUsd(0.025 * tolMult * CAPACITOR_SIZE_MULTIPLIER[size]);
}

/**
 * Estimates baseline group cost, BOM delta (USD), relative cost index, and per-component upgrade details.
 */
export function estimateBomDeltaCost(
  baselineGroup: readonly ComponentCostInput[],
  modifiedComponents: readonly ComponentUpgradeComparisonInput[],
  costOverrides?: Readonly<Record<string, number>>
): BomDeltaCostEstimate {
  const baselineByLower = new Map<string, number>();
  let baselineGroupUsd = 0;

  for (const item of baselineGroup) {
    const unitUsd = estimateComponentUnitCostUsd(item, costOverrides);
    baselineByLower.set(item.ref.trim().toLowerCase(), unitUsd);
    baselineGroupUsd += unitUsd;
  }

  const upgrades: ParetoComponentUpgradeDetail[] = [];
  let deltaSum = 0;

  for (const mod of modifiedComponents) {
    const origInput: ComponentCostInput = {
      ref: mod.ref,
      kind: mod.kind,
      value: mod.originalValue,
      tolerance: mod.originalTolerance,
      ...(mod.originalTc1Ppm !== undefined ? { tc1Ppm: mod.originalTc1Ppm } : {}),
      ...(mod.originalDielectric !== undefined ? { dielectric: mod.originalDielectric } : {}),
      ...(mod.originalFootprint !== undefined ? { footprint: mod.originalFootprint } : {}),
    };
    const candInput: ComponentCostInput = {
      ref: mod.ref,
      kind: mod.kind,
      value: mod.candidateValue,
      tolerance: mod.candidateTolerance,
      ...(mod.candidateTc1Ppm !== undefined ? { tc1Ppm: mod.candidateTc1Ppm } : {}),
      ...(mod.candidateDielectric !== undefined ? { dielectric: mod.candidateDielectric } : {}),
      ...(mod.candidateFootprint !== undefined
        ? { footprint: mod.candidateFootprint }
        : mod.originalFootprint !== undefined
          ? { footprint: mod.originalFootprint }
          : {}),
    };

    const origUnitUsd =
      baselineByLower.get(mod.ref.trim().toLowerCase()) ??
      estimateComponentUnitCostUsd(origInput, costOverrides);
    if (!baselineByLower.has(mod.ref.trim().toLowerCase())) {
      baselineByLower.set(mod.ref.trim().toLowerCase(), origUnitUsd);
      baselineGroupUsd += origUnitUsd;
    }

    const candUnitUsd = estimateComponentUnitCostUsd(candInput, costOverrides);
    const deltaUnitUsd = roundUsd(candUnitUsd - origUnitUsd);
    deltaSum += deltaUnitUsd;

    const valueChanged =
      Math.abs(mod.candidateValue - mod.originalValue) / Math.max(mod.originalValue, 1e-18) >
      VALUE_REL_EPS;
    const toleranceUpgraded = mod.candidateTolerance < mod.originalTolerance - FLOAT_EPS;
    const dielectricUpgraded =
      mod.candidateDielectric !== undefined &&
      mod.candidateDielectric !== mod.originalDielectric;
    const tc1Upgraded =
      mod.candidateTc1Ppm !== undefined &&
      (mod.originalTc1Ppm === undefined ||
        Math.abs(mod.candidateTc1Ppm) < Math.abs(mod.originalTc1Ppm) - FLOAT_EPS);
    const tc1UpgradeSource: ParetoTc1UpgradeSource = tc1Upgraded
      ? (mod.tc1UpgradeSource ?? "explicit-tc1")
      : "none";

    upgrades.push(
      Object.freeze({
        ref: mod.ref,
        valueChanged,
        toleranceUpgraded,
        dielectricUpgraded,
        tc1Upgraded,
        tc1UpgradeSource,
        originalTolerance: mod.originalTolerance,
        candidateTolerance: mod.candidateTolerance,
        ...(mod.originalDielectric !== undefined ? { originalDielectric: mod.originalDielectric } : {}),
        ...(mod.candidateDielectric !== undefined
          ? { candidateDielectric: mod.candidateDielectric }
          : {}),
        ...(mod.originalTc1Ppm !== undefined ? { originalTc1Ppm: mod.originalTc1Ppm } : {}),
        ...(mod.candidateTc1Ppm !== undefined ? { candidateTc1Ppm: mod.candidateTc1Ppm } : {}),
        originalEstimatedUnitUsd: origUnitUsd,
        candidateEstimatedUnitUsd: candUnitUsd,
        deltaUnitUsd,
      })
    );
  }

  const roundedBase = roundUsd(baselineGroupUsd);
  const estimatedBomDeltaUsd = roundUsd(deltaSum);
  const candidateGroupUsd = roundUsd(Math.max(0, roundedBase + estimatedBomDeltaUsd));
  const relativeCostIndex =
    Math.abs(estimatedBomDeltaUsd) <= FLOAT_EPS
      ? 1
      : roundedBase > FLOAT_EPS
        ? Number((candidateGroupUsd / roundedBase).toFixed(6))
        : 1;

  return {
    baselineComponentGroupUsd: roundedBase,
    candidateComponentGroupUsd: candidateGroupUsd,
    estimatedBomDeltaUsd,
    relativeCostIndex,
    upgrades: Object.freeze(upgrades),
    costBasis: createParetoCostBasis(costOverrides),
  };
}

export function extractBaselineCostInput(
  component: ComponentIR,
  tolerance: number,
  tc1Ppm?: number,
  dielectric?: MlccDielectric
): ComponentCostInput | undefined {
  if (
    component.kind !== "resistor" &&
    component.kind !== "capacitor" &&
    component.kind !== "inductor"
  ) {
    return undefined;
  }
  const value = component.parsedValue?.value;
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return {
    ref: component.ref,
    kind: component.kind,
    value,
    tolerance,
    ...(tc1Ppm !== undefined ? { tc1Ppm } : {}),
    ...(dielectric !== undefined ? { dielectric } : {}),
    ...(component.footprint ? { footprint: component.footprint } : {}),
  };
}
