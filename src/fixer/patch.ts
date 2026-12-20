import { createHash } from "node:crypto";
import type {
  ChangeSet,
  ChangeSetEntry,
  CircuitIR,
  ComponentIR,
  SimSpec,
} from "../core/index.js";
import { bomAction, bomRequirements, type BomRequirements } from "./bom.js";
import {
  formatStandardValue,
  type StandardComponentUnit,
  type StandardSeries,
} from "./series.js";

/**
 * Minimal immutable descriptor of a tunable passive component required to construct
 * a read-only `ChangeSet` preview without touching the filesystem or EDA project.
 */
export interface FixableComponentTarget {
  readonly bomRequirements?: BomRequirements;
  readonly ref: string;
  readonly uniqueId: string;
  readonly sheetName?: string;
  readonly file?: string;
  readonly line?: number;
  readonly originalValue: number;
  readonly originalRaw: string;
  readonly unit: StandardComponentUnit;
}

export interface BuildChangeSetEntryInput {
  readonly target: FixableComponentTarget;
  readonly candidateValue: number;
  readonly series: StandardSeries;
  readonly bomRequirementsOverride?: BomRequirements;
}

export interface BuildChangeSetItemInput {
  readonly target: FixableComponentTarget;
  readonly candidateValue: number;
  readonly bomRequirementsOverride?: BomRequirements;
  readonly specSignature?: string;
}

export interface BuildChangeSetInput {
  readonly id?: string;
  readonly projectPath: string;
  readonly inputDigest: string;
  readonly generatedAt?: string;
  readonly series: StandardSeries;
  readonly changes: readonly BuildChangeSetItemInput[];
}

/**
 * Deterministic canonical component designator comparator (ASCII case-insensitive,
 * then exact code-unit order).
 */
export function compareCanonicalRef(a: string, b: string): number {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA < lowerB) return -1;
  if (lowerA > lowerB) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function inferPassiveUnit(component: ComponentIR): StandardComponentUnit | undefined {
  const parsedUnit = component.parsedValue?.unit;
  if (parsedUnit === "ohm" || parsedUnit === "F" || parsedUnit === "H") {
    return parsedUnit;
  }
  switch (component.kind) {
    case "resistor":
      return "ohm";
    case "capacitor":
      return "F";
    case "inductor":
      return "H";
    default:
      return undefined;
  }
}

/**
 * Extracts a `FixableComponentTarget` from a `ComponentIR` if the component is a
 * passive R/C/L with a valid positive parsed nominal value and non-empty identity.
 */
export function extractFixableComponentTarget(
  component: ComponentIR,
  spec?: SimSpec
): FixableComponentTarget | undefined {
  const unit = inferPassiveUnit(component);
  if (!unit) {
    return undefined;
  }
  const value = component.parsedValue?.value;
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const ref = component.ref.trim();
  const uniqueId = component.uniqueId.trim();
  if (ref.length === 0 || uniqueId.length === 0) {
    return undefined;
  }

  const line =
    component.source.line !== undefined &&
    Number.isInteger(component.source.line) &&
    component.source.line >= 1
      ? component.source.line
      : undefined;

  const requirements = bomRequirements(component, spec);
  return Object.freeze({
    ref,
    uniqueId,
    ...(requirements && { bomRequirements: requirements }),
    ...(component.sheetName ? { sheetName: component.sheetName } : {}),
    ...(component.source.file ? { file: component.source.file } : {}),
    ...(line !== undefined ? { line } : {}),
    originalValue: value,
    originalRaw: component.valueRaw,
    unit,
  });
}

/**
 * Extracts all tunable passive component targets from a `CircuitIR`, optionally
 * filtered to `allowedRefs`, returned in canonical ref order.
 */
export function extractFixableTargets(
  ir: CircuitIR,
  allowedRefs?: readonly string[],
  spec?: SimSpec
): FixableComponentTarget[] {
  const allowedLower =
    allowedRefs !== undefined
      ? new Set(allowedRefs.map((ref) => ref.trim().toLowerCase()).filter((ref) => ref.length > 0))
      : undefined;

  const targets: FixableComponentTarget[] = [];
  for (const component of ir.components) {
    const target = extractFixableComponentTarget(component, spec);
    if (!target) {
      continue;
    }
    if (allowedLower !== undefined && !allowedLower.has(target.ref.toLowerCase())) {
      continue;
    }
    targets.push(target);
  }

  targets.sort((a, b) => compareCanonicalRef(a.ref, b.ref));
  return targets;
}

/**
 * Builds a single immutable `ChangeSetEntry` targeting only the `Value` property
 * (tolerance, temperature coefficient, and part numbers remain independent).
 */
export function buildChangeSetEntry(input: BuildChangeSetEntryInput): ChangeSetEntry {
  const { target, candidateValue, series } = input;
  const ref = target.ref.trim();
  const uniqueId = target.uniqueId.trim();

  if (ref.length === 0) {
    throw new RangeError("ChangeSetEntry target.ref must be a non-empty string.");
  }
  if (uniqueId.length === 0) {
    throw new RangeError(`ChangeSetEntry target.uniqueId for "${ref}" must be a non-empty string.`);
  }
  if (!Number.isFinite(target.originalValue) || target.originalValue <= 0) {
    throw new RangeError(
      `ChangeSetEntry target.originalValue for "${ref}" must be a finite positive number (got ${target.originalValue}).`
    );
  }
  if (!Number.isFinite(candidateValue) || candidateValue <= 0) {
    throw new RangeError(
      `ChangeSetEntry candidateValue for "${ref}" must be a finite positive number (got ${candidateValue}).`
    );
  }

  const rawRelChange = (candidateValue - target.originalValue) / target.originalValue;
  const relativeChange = Object.is(rawRelChange, -0) ? 0 : rawRelChange;
  const candidateFormatted = formatStandardValue(candidateValue, target.unit);

  const line =
    target.line !== undefined && Number.isInteger(target.line) && target.line >= 1
      ? target.line
      : undefined;

  return Object.freeze({
    ref,
    uniqueId,
    ...(target.sheetName !== undefined && target.sheetName.length > 0
      ? { sheetName: target.sheetName }
      : {}),
    ...(target.file !== undefined && target.file.length > 0 ? { file: target.file } : {}),
    ...(line !== undefined ? { line } : {}),
    property: "Value" as const,
    originalValue: target.originalValue,
    originalRaw: target.originalRaw,
    candidateValue,
    candidateFormatted,
    series,
    relativeChange,
    unit: target.unit,
    ...bomAction(input.bomRequirementsOverride ?? target.bomRequirements, candidateValue, target.unit),
  });
}

function resolveItemSpecSignature(item: BuildChangeSetItemInput): string | undefined {
  const explicit = item.specSignature?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const ov = item.bomRequirementsOverride;
  if (!ov) {
    return undefined;
  }
  return JSON.stringify({
    recommendedTolerance: ov.recommendedTolerance,
    tc1Ppm: ov.tc1Ppm,
    dielectric: ov.dielectric,
    footprint: ov.footprint,
  });
}

function computeDeterministicChangeSetId(
  projectPath: string,
  inputDigest: string,
  series: StandardSeries,
  entries: readonly { readonly entry: ChangeSetEntry; readonly specSignature?: string }[]
): string {
  const payload = JSON.stringify({
    projectPath,
    inputDigest,
    series,
    changes: entries.map(({ entry, specSignature }) => ({
      ref: entry.ref,
      uniqueId: entry.uniqueId,
      candidateValue: entry.candidateValue,
      unit: entry.unit,
      ...(specSignature !== undefined ? { specSignature } : {}),
    })),
  });
  const digest = createHash("sha256").update(payload).digest("hex").slice(0, 12);
  return `chg-${digest}`;
}

/**
 * Builds an immutable, read-only preview `ChangeSet` (`schemaVersion: 1`,
 * `readOnlyPreview: true`) with canonical ref ordering and zero filesystem I/O.
 */
export function buildChangeSet(input: BuildChangeSetInput): ChangeSet {
  const projectPath = input.projectPath.trim();
  const inputDigest = input.inputDigest.trim();

  if (projectPath.length === 0) {
    throw new RangeError("ChangeSet projectPath must be a non-empty string.");
  }
  if (inputDigest.length === 0) {
    throw new RangeError("ChangeSet inputDigest must be a non-empty string.");
  }

  const keyedEntries: { readonly entry: ChangeSetEntry; readonly specSignature?: string }[] = [];
  const seenRefs = new Set<string>();

  for (const item of input.changes) {
    const entry = buildChangeSetEntry({
      target: item.target,
      candidateValue: item.candidateValue,
      series: input.series,
      ...(item.bomRequirementsOverride !== undefined
        ? { bomRequirementsOverride: item.bomRequirementsOverride }
        : {}),
    });
    const refKey = entry.ref.toLowerCase();
    if (seenRefs.has(refKey)) {
      throw new RangeError(`Duplicate component ref "${entry.ref}" in ChangeSet.`);
    }
    seenRefs.add(refKey);
    const specSignature = resolveItemSpecSignature(item);
    keyedEntries.push({
      entry,
      ...(specSignature !== undefined ? { specSignature } : {}),
    });
  }

  keyedEntries.sort((a, b) => compareCanonicalRef(a.entry.ref, b.entry.ref));
  const entries = keyedEntries.map((item) => item.entry);

  const id =
    input.id !== undefined && input.id.trim().length > 0
      ? input.id.trim()
      : computeDeterministicChangeSetId(projectPath, inputDigest, input.series, keyedEntries);

  const generatedAt =
    input.generatedAt !== undefined && input.generatedAt.trim().length > 0
      ? input.generatedAt.trim()
      : new Date().toISOString();

  return Object.freeze({
    schemaVersion: 1 as const,
    id,
    projectPath,
    inputDigest,
    generatedAt,
    changes: Object.freeze(entries),
    ...(entries.some(e => e.bomActionRequired) && { bomActionRequired: true }),
    readOnlyPreview: true as const,
  });
}
