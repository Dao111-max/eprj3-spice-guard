import {
  isMlccDielectric,
  type BomTarget,
  type ComponentIR,
  type MlccDielectric,
  type SimSpec,
} from "../core/index.js";
import { resolveCapacitorDielectric, resolveResistorTc1Ppm } from "../spice/models.js";

export type BomRequirements = Omit<BomTarget, "targetValue" | "unit">;

export interface BomRequirementOverrides {
  readonly recommendedTolerance?: number;
  readonly tc1Ppm?: number;
  readonly dielectric?: MlccDielectric;
  readonly footprint?: string;
  /** Emit a BOM target even if the schematic component carries no LCSC/MPN part binding. */
  readonly forceInclude?: boolean;
}

/** Keep the original binding for review. Never derive a part number or tolerance from E24/E96. */
export function bomRequirements(component: ComponentIR, spec?: SimSpec): BomRequirements | undefined {
  const attrs = component.attributes;
  const first = (...keys: string[]) => keys.map(k => attrs[k]?.trim()).find(Boolean);
  const lcscPart = first("Supplier Part", "LCSC Part", "LCSC");
  const manufacturerPart = first("Manufacturer Part", "MPN");
  const partName = first("LCSC Part Name");
  if (!lcscPart && !manufacturerPart && !partName) return;

  const key = component.ref.toLowerCase();
  const originalTolerance = component.tolerance?.value;
  const recommendedTolerance = Object.entries(spec?.fix?.recommendedToleranceByRef ?? {})
    .find(([ref]) => ref.toLowerCase() === key)?.[1]
    ?? spec?.tolerances?.find(t => t.ref?.toLowerCase() === key)?.relativeHalfWidth
    ?? spec?.monteCarlo?.vary.find(t => t.ref.toLowerCase() === key)?.relativeHalfWidth
    ?? originalTolerance;
  const footprint = component.footprint || first("Supplier Footprint");
  const tc1Ppm = component.kind === "resistor" ? resolveResistorTc1Ppm(component, spec).value : undefined;
  const dielectric = component.kind === "capacitor" ? resolveCapacitorDielectric(component, spec)?.value : undefined;
  return Object.freeze({
    ...(lcscPart && { lcscPart }),
    ...(manufacturerPart && { manufacturerPart }),
    ...(partName && { partName }),
    ...(footprint && { footprint }),
    ...(originalTolerance !== undefined && { originalTolerance }),
    ...(recommendedTolerance !== undefined && { recommendedTolerance }),
    ...(tc1Ppm !== undefined && { tc1Ppm }),
    ...(dielectric && { dielectric }),
  });
}

/**
 * Builds purchasing BOM requirements with explicit candidate-level specification overrides
 * (tolerance, tc1Ppm, dielectric, footprint). Never infers tolerance from E24/E96 series
 * and never fabricates replacement LCSC/MPN part numbers.
 */
export function bomRequirementsWithOverrides(
  component: ComponentIR,
  spec?: SimSpec,
  overrides?: BomRequirementOverrides
): BomRequirements | undefined {
  const attrs = component.attributes;
  const first = (...keys: string[]) => keys.map(k => attrs[k]?.trim()).find(Boolean);
  const lcscPart = first("Supplier Part", "LCSC Part", "LCSC");
  const manufacturerPart = first("Manufacturer Part", "MPN");
  const partName = first("LCSC Part Name");

  if (
    overrides?.recommendedTolerance !== undefined &&
    (!Number.isFinite(overrides.recommendedTolerance) ||
      overrides.recommendedTolerance <= 0 ||
      overrides.recommendedTolerance >= 1)
  ) {
    throw new RangeError(
      `BOM override recommendedTolerance must be in (0, 1) (got ${String(overrides.recommendedTolerance)}).`
    );
  }
  if (overrides?.tc1Ppm !== undefined && !Number.isFinite(overrides.tc1Ppm)) {
    throw new RangeError(`BOM override tc1Ppm must be a finite number (got ${String(overrides.tc1Ppm)}).`);
  }
  if (overrides?.dielectric !== undefined && !isMlccDielectric(overrides.dielectric)) {
    throw new RangeError(`BOM override dielectric must be a valid MLCC dielectric (got ${String(overrides.dielectric)}).`);
  }

  if (!lcscPart && !manufacturerPart && !partName && !overrides?.forceInclude) {
    return undefined;
  }

  const key = component.ref.toLowerCase();
  const originalTolerance = component.tolerance?.value;
  const recommendedTolerance =
    overrides?.recommendedTolerance
    ?? Object.entries(spec?.fix?.recommendedToleranceByRef ?? {})
      .find(([ref]) => ref.toLowerCase() === key)?.[1]
    ?? spec?.tolerances?.find(t => t.ref?.toLowerCase() === key)?.relativeHalfWidth
    ?? spec?.monteCarlo?.vary.find(t => t.ref.toLowerCase() === key)?.relativeHalfWidth
    ?? originalTolerance;

  const overrideFootprint = overrides?.footprint?.trim();
  const footprint = overrideFootprint || component.footprint || first("Supplier Footprint");
  const tc1Ppm =
    overrides?.tc1Ppm !== undefined
      ? overrides.tc1Ppm
      : component.kind === "resistor"
        ? resolveResistorTc1Ppm(component, spec).value
        : undefined;
  const dielectric =
    overrides?.dielectric !== undefined
      ? overrides.dielectric
      : component.kind === "capacitor"
        ? resolveCapacitorDielectric(component, spec)?.value
        : undefined;

  return Object.freeze({
    ...(lcscPart && { lcscPart }),
    ...(manufacturerPart && { manufacturerPart }),
    ...(partName && { partName }),
    ...(footprint && { footprint }),
    ...(originalTolerance !== undefined && { originalTolerance }),
    ...(recommendedTolerance !== undefined && { recommendedTolerance }),
    ...(tc1Ppm !== undefined && { tc1Ppm }),
    ...(dielectric && { dielectric }),
  });
}

export function bomAction(requirements: BomRequirements | undefined, targetValue: number, unit: BomTarget["unit"]) {
  if (!requirements) return {};
  return {
    bomActionRequired: true,
    bomTarget: Object.freeze({ ...requirements, targetValue, unit }),
  };
}
