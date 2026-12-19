import type { BomTarget, ComponentIR, SimSpec } from "../core/index.js";
import { resolveCapacitorDielectric, resolveResistorTc1Ppm } from "../spice/models.js";

export type BomRequirements = Omit<BomTarget, "targetValue" | "unit">;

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

export function bomAction(requirements: BomRequirements | undefined, targetValue: number, unit: BomTarget["unit"]) {
  if (!requirements) return {};
  return {
    bomActionRequired: true,
    bomTarget: Object.freeze({ ...requirements, targetValue, unit }),
  };
}
