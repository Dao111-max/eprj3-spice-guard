import type { Diagnostic, SourceLocation } from "./diagnostic.js";

export const MLCC_DIELECTRICS = ["C0G", "NP0", "X7R", "X5R", "Y5V"] as const;

export type MlccDielectric = (typeof MLCC_DIELECTRICS)[number];

const MLCC_DIELECTRIC_SET: ReadonlySet<string> = new Set(MLCC_DIELECTRICS);

export function isMlccDielectric(value: unknown): value is MlccDielectric {
  return typeof value === "string" && MLCC_DIELECTRIC_SET.has(value);
}

export type QuantityUnit =
  | "ohm"
  | "F"
  | "H"
  | "V"
  | "A"
  | "Hz"
  | "s"
  | "W"
  | "degC"
  | "percent"
  | "ppm"
  | "dimensionless";

export type QuantitySyntax = "eda" | "spice";

export interface ParsedQuantity {
  readonly value: number;
  readonly unit: QuantityUnit;
  readonly syntax: QuantitySyntax;
  readonly raw: string;
}

export type ProvenanceSource = "schematic" | "spec" | "default-class" | "inferred";

export interface ValueProvenance<T> {
  readonly value: T;
  readonly source: ProvenanceSource;
}

export type ComponentKind =
  | "resistor"
  | "capacitor"
  | "inductor"
  | "diode"
  | "led"
  | "transistor"
  | "ic"
  | "source"
  | "switch"
  | "connector"
  | "power"
  | "ground"
  | "unknown";

export type PinConnectionKind = "connected" | "explicit-nc" | "floating";

export interface ComponentTransform {
  readonly x: number;
  readonly y: number;
  readonly rotationDeg: number;
  readonly mirrorX: boolean;
  readonly mirrorY: boolean;
}

export interface ComponentPinIR {
  readonly pinNumber: string;
  readonly pinName: string;
  readonly spiceOrder?: number;
  readonly x: number;
  readonly y: number;
  readonly netName?: string;
  readonly connection: PinConnectionKind;
}

export interface ComponentIR {
  readonly uniqueId: string;
  readonly primitiveId: string;
  readonly ref: string;
  readonly sheetId: string;
  readonly sheetName: string;
  readonly kind: ComponentKind;
  readonly name: string;
  readonly valueRaw: string;
  readonly parsedValue?: ParsedQuantity;
  readonly deviceName?: string;
  readonly modelName?: string;
  readonly footprint?: string;
  readonly tolerance?: ValueProvenance<number>;
  readonly tempcoPpm?: ValueProvenance<number>;
  readonly dielectric?: ValueProvenance<MlccDielectric>;
  readonly attributes: Readonly<Record<string, string>>;
  readonly transform: ComponentTransform;
  readonly pins: readonly ComponentPinIR[];
  readonly source: SourceLocation;
}

export interface NetPinRef {
  readonly ref: string;
  readonly uniqueId: string;
  readonly pinNumber: string;
  readonly pinName: string;
}

export interface NetIR {
  readonly name: string;
  readonly normalizedName: string;
  readonly isGround: boolean;
  readonly isPower: boolean;
  readonly pins: readonly NetPinRef[];
  readonly labels: readonly string[];
  readonly wireSegments: number;
}

export interface UnconnectedPinIR {
  readonly ref: string;
  readonly uniqueId: string;
  readonly pinNumber: string;
  readonly pinName: string;
  readonly sheetId: string;
  readonly sheetName: string;
  readonly x: number;
  readonly y: number;
  readonly connection: Exclude<PinConnectionKind, "connected">;
  readonly source?: SourceLocation;
}

export interface SheetIR {
  readonly id: string;
  readonly name: string;
  readonly schematicName: string;
  readonly file: string;
  readonly pageIndex?: number;
}

export interface ProjectMetaIR {
  readonly name: string;
  readonly manifestPath: string;
  readonly rootDir: string;
  readonly schematicNames: readonly string[];
  readonly sheets: readonly SheetIR[];
}

export interface CircuitIR {
  readonly schemaVersion: 1;
  readonly project: ProjectMetaIR;
  readonly components: readonly ComponentIR[];
  readonly nets: readonly NetIR[];
  readonly unconnectedPins: readonly UnconnectedPinIR[];
  readonly diagnostics: readonly Diagnostic[];
}
