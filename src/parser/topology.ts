import {
  createDiagnostic,
  type CircuitIR,
  type ComponentIR,
  type ComponentKind,
  type ComponentPinIR,
  type Diagnostic,
  type MlccDielectric,
  type NetIR,
  type NetPinRef,
  type ParsedQuantity,
  type PinConnectionKind,
  type SheetIR,
  type SourceLocation,
  type UnconnectedPinIR,
  type ValueProvenance,
} from "../core/index.js";
import type { DiscoveredSchematicSheet, LoadedManifest } from "./manifest.js";
import { recordsOfType, type StreamDocument } from "./records.js";
import {
  parseComponentValue,
  parseMlccDielectric,
  parseTempcoPpm,
  parseTolerance,
} from "./units.js";

export interface ParsedSheetStreams {
  readonly sheet: DiscoveredSchematicSheet;
  readonly documents: readonly StreamDocument[];
}

interface SymbolPinDef {
  readonly id: string;
  readonly partId: string;
  readonly x: number;
  readonly y: number;
  readonly pinNumber: string;
  readonly pinName: string;
  readonly pinType: string;
  readonly noConnect?: boolean;
  readonly spiceOrder?: number;
}

interface SymbolDef {
  readonly uuid: string;
  readonly title: string;
  readonly docType?: number;
  readonly tags: readonly string[];
  readonly partAttrs: ReadonlyMap<string, Readonly<Record<string, string>>>;
  readonly pins: readonly SymbolPinDef[];
}

interface DeviceDef {
  readonly uuid: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly attributes: Readonly<Record<string, string>>;
}

interface WireSegment {
  readonly id: string;
  readonly groupId: string;
  readonly sheetKey: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly netName: string;
}

interface NetFlagPin {
  readonly sheetKey: string;
  readonly x: number;
  readonly y: number;
  readonly netName: string;
  readonly isPowerFlag: boolean;
}

interface PlacedPinDraft {
  readonly pinNumber: string;
  readonly pinName: string;
  readonly spiceOrder?: number;
  readonly x: number;
  readonly y: number;
  readonly sheetKey: string;
  readonly isExplicitNc: boolean;
}

interface PlacedComponentDraft {
  readonly uniqueId: string;
  readonly primitiveId: string;
  readonly partId: string;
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
  readonly attributes: Record<string, string>;
  readonly transform: {
    readonly x: number;
    readonly y: number;
    readonly rotationDeg: number;
    readonly mirrorX: boolean;
    readonly mirrorY: boolean;
  };
  readonly pins: PlacedPinDraft[];
  readonly source: SourceLocation;
}

const COORD_EPS = 1e-3;

const GROUND_NET_NAMES = new Set<string>([
  "0",
  "GND",
  "AGND",
  "DGND",
  "PGND",
  "SGND",
  "GNDA",
  "GNDD",
  "GNDP",
  "EARTH",
]);

const GROUND_NET_REGEX = /^(?:[ADPS]?GND\d*|GND_[A-Z0-9_]+|[A-Z0-9_]+_GND)$/;

const POWER_NET_REGEX =
  /^(?:[+-]?\d+(?:\.\d+)?V\d*|V(?:CC|DD|BUS|BAT|IN|EE|PP|SYS|REF|OUT_PWR)(?:_[A-Z0-9_]+)?|[AD]?V(?:CC|DD)\d*|3V3|5V|12V|1V8|2V5)$/;

const DNP_VALUE_SET = new Set<string>(["DNP", "NC", "NM", "DNI", "DO NOT POPULATE", "NOT MOUNTED"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function roundCoord(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeY(y: number, yAxisDirection: unknown): number {
  const adjusted = yAxisDirection === "down" ? -y : y;
  return roundCoord(adjusted);
}

/**
 * Applies EasyEDA Pro schematic counter-clockwise rotation followed by mirror around
 * component anchor (compX, compY). Verified empirically against JLCEDA Pro 4.1.128
 * `SCH_SourcePin.getGeometry` and Protel2 netlist exports for combined rotation + mirror.
 */
export function transformLocalPoint(
  compX: number,
  compY: number,
  rotationDeg: number,
  mirrorX: boolean,
  mirrorY: boolean,
  localX: number,
  localY: number
): { readonly x: number; readonly y: number } {
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = localX * cos - localY * sin;
  const ry = localX * sin + localY * cos;
  const mx = mirrorX ? -rx : rx;
  const my = mirrorY ? -ry : ry;
  return {
    x: roundCoord(compX + mx),
    y: roundCoord(compY + my),
  };
}

function pointKey(sheetKey: string, x: number, y: number): string {
  return `${sheetKey}@${roundCoord(x)},${roundCoord(y)}`;
}

function pointOnSegmentStrictInterior(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= COORD_EPS * COORD_EPS) return false;
  if (Math.hypot(px - x1, py - y1) <= COORD_EPS || Math.hypot(px - x2, py - y2) <= COORD_EPS) {
    return false;
  }
  const t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  if (t <= 0 || t >= 1) return false;
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy) <= COORD_EPS;
}

function pointOnSegmentClosed(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): boolean {
  if (Math.hypot(px - x1, py - y1) <= COORD_EPS || Math.hypot(px - x2, py - y2) <= COORD_EPS) {
    return true;
  }
  return pointOnSegmentStrictInterior(px, py, x1, y1, x2, y2);
}

class UnionFind {
  private readonly parent = new Map<string, string>();

  public add(key: string): void {
    if (!this.parent.has(key)) {
      this.parent.set(key, key);
    }
  }

  public has(key: string): boolean {
    return this.parent.has(key);
  }

  public find(key: string): string {
    if (!this.parent.has(key)) {
      this.parent.set(key, key);
      return key;
    }
    let root = key;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root)!;
    }
    let cur = key;
    while (cur !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  public union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent.set(ra, rb);
    }
  }
}

function parseYesNo(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "yes" || lower === "true" || lower === "1") return true;
  if (lower === "no" || lower === "false" || lower === "0") return false;
  return undefined;
}

export function isGroundNetName(netName: string): boolean {
  const upper = netName.trim().toUpperCase();
  return GROUND_NET_NAMES.has(upper) || GROUND_NET_REGEX.test(upper);
}

export function isPowerNetName(netName: string): boolean {
  const upper = netName.trim().toUpperCase();
  if (isGroundNetName(upper)) return false;
  return POWER_NET_REGEX.test(upper);
}

function classifyComponentKind(
  ref: string,
  tags: readonly string[],
  title: string
): ComponentKind {
  const upperRef = ref.trim().toUpperCase();
  const tagText = `${tags.join(" ")} ${title}`.toLowerCase();

  if (/^LED\d*/.test(upperRef) || /发光二极管|\bled\b/.test(tagText)) return "led";
  if (/^(?:RN|RP|RV|R)\d/.test(upperRef) || /电阻|resistor/.test(tagText)) return "resistor";
  if (/^C\d/.test(upperRef) || /电容|capacitor|mlcc/.test(tagText)) return "capacitor";
  if (/^(?:L|FB)\d/.test(upperRef) || /电感|磁珠|inductor/.test(tagText)) return "inductor";
  if (/^(?:ZD|TVS|D)\d/.test(upperRef) || /二极管|diode|schottky|zener/.test(tagText)) return "diode";
  if (/^(?:Q|M)\d/.test(upperRef) || /三极管|晶体管|mosfet|bjt|transistor/.test(tagText)) return "transistor";
  if (/^(?:SW|S|KEY|BTN)\d/.test(upperRef) || /开关|按键|switch/.test(tagText)) return "switch";
  if (/^(?:U|IC)\d/.test(upperRef) || /芯片|运放|电源管理|稳压|定时器|pmic|opamp|amplifier|ic\b/.test(tagText)) {
    return "ic";
  }
  if (/^(?:J|P|CN|CON|USB|USBC)\d/.test(upperRef) || /连接器|接插件|connector|header|\busb\b/.test(tagText)) {
    return "connector";
  }
  if (/^[VI]\d/.test(upperRef)) return "source";
  return "unknown";
}

function buildAttrMap(doc: StreamDocument): Map<string, Record<string, string>> {
  const map = new Map<string, Record<string, string>>();
  for (const rec of recordsOfType(doc, "ATTR")) {
    if (!isPlainObject(rec.payload)) continue;
    const parentId = typeof rec.payload.parentId === "string" ? rec.payload.parentId : "";
    const key = typeof rec.payload.key === "string" ? rec.payload.key.trim() : "";
    if (!key) continue;
    const rawVal = rec.payload.value;
    if (rawVal === null || rawVal === undefined) continue;
    let bucket = map.get(parentId);
    if (!bucket) {
      bucket = {};
      map.set(parentId, bucket);
    }
    bucket[key] = String(rawVal);
  }
  return map;
}

function collectLibraryDefinitions(parsedSheets: readonly ParsedSheetStreams[]): {
  readonly symbols: Map<string, SymbolDef>;
  readonly devices: Map<string, DeviceDef>;
  readonly footprints: Map<string, string>;
} {
  const symbols = new Map<string, SymbolDef>();
  const devices = new Map<string, DeviceDef>();
  const footprints = new Map<string, string>();

  for (const sheetBundle of parsedSheets) {
    for (const doc of sheetBundle.documents) {
      if (doc.docType === "SYMBOL") {
        const metaRec = recordsOfType(doc, "META")[0];
        const meta = metaRec && isPlainObject(metaRec.payload) ? metaRec.payload : {};
        const title = typeof meta.title === "string" ? meta.title : "";
        const docType = typeof meta.docType === "number" ? meta.docType : undefined;
        const tags = Array.isArray(meta.tags)
          ? meta.tags.filter((t): t is string => typeof t === "string")
          : [];

        const attrsByParent = buildAttrMap(doc);
        const partAttrs = new Map<string, Record<string, string>>();
        for (const [parentId, rec] of attrsByParent.entries()) {
          partAttrs.set(parentId, rec);
        }

        const pins: SymbolPinDef[] = [];
        const pinRecs = recordsOfType(doc, "PIN");
        for (let i = 0; i < pinRecs.length; i++) {
          const pinRec = pinRecs[i]!;
          if (!isPlainObject(pinRec.payload)) continue;
          const p = pinRec.payload;
          const pinAttrs = attrsByParent.get(pinRec.id) ?? {};
          const pinNumber = (pinAttrs["Pin Number"] ?? pinAttrs["Pin Name"] ?? String(i + 1)).trim();
          const pinName = (pinAttrs["Pin Name"] ?? pinAttrs["Pin Number"] ?? String(i + 1)).trim();
          const pinType = (pinAttrs["Pin Type"] ?? "").trim();
          const noConnect = parseYesNo(pinAttrs["NO_CONNECT"]);
          const spiceOrderRaw = pinAttrs["Spice Order"] ?? pinAttrs["SPICE Order"];
          const spiceOrderParsed =
            spiceOrderRaw !== undefined && /^\d+$/.test(spiceOrderRaw.trim())
              ? Number.parseInt(spiceOrderRaw.trim(), 10)
              : undefined;

          pins.push({
            id: pinRec.id,
            partId: typeof p.partId === "string" ? p.partId : "",
            x: roundCoord(Number(p.x ?? 0)),
            y: normalizeY(Number(p.y ?? 0), p.yAxisDirection),
            pinNumber,
            pinName,
            pinType,
            ...(noConnect !== undefined ? { noConnect } : {}),
            ...(spiceOrderParsed !== undefined ? { spiceOrder: spiceOrderParsed } : {}),
          });
        }

        symbols.set(doc.uuid, {
          uuid: doc.uuid,
          title,
          ...(docType !== undefined ? { docType } : {}),
          tags,
          partAttrs,
          pins,
        });
      } else if (doc.docType === "DEVICE") {
        const metaRec = recordsOfType(doc, "META")[0];
        const meta = metaRec && isPlainObject(metaRec.payload) ? metaRec.payload : {};
        const title = typeof meta.title === "string" ? meta.title : "";
        const tags = Array.isArray(meta.tags)
          ? meta.tags.filter((t): t is string => typeof t === "string")
          : [];
        const rawAttrs = isPlainObject(meta.attributes) ? meta.attributes : {};
        const attributes: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawAttrs)) {
          if (v !== null && v !== undefined) {
            attributes[k] = String(v);
          }
        }
        devices.set(doc.uuid, { uuid: doc.uuid, title, tags, attributes });
      } else if (doc.docType === "FOOTPRINT") {
        const metaRec = recordsOfType(doc, "META")[0];
        const meta = metaRec && isPlainObject(metaRec.payload) ? metaRec.payload : {};
        let fpName = typeof meta.title === "string" ? meta.title.trim() : "";
        if (!fpName) {
          for (const attrRec of recordsOfType(doc, "ATTR")) {
            if (isPlainObject(attrRec.payload) && attrRec.payload.key === "Name" && typeof attrRec.payload.value === "string") {
              fpName = attrRec.payload.value.trim();
              break;
            }
          }
        }
        if (fpName) {
          footprints.set(doc.uuid, fpName);
        }
      }
    }
  }

  return { symbols, devices, footprints };
}

function resolveTemplateExpr(value: string, attrs: Readonly<Record<string, string>>): string {
  const match = /^=\{([^}]+)\}$/.exec(value.trim());
  if (!match || !match[1]) return value;
  const target = attrs[match[1].trim()];
  return target !== undefined && target.trim().length > 0 ? target.trim() : value;
}

function mergeComponentAttributes(
  symbol: SymbolDef | undefined,
  partId: string,
  device: DeviceDef | undefined,
  compAttrs: Readonly<Record<string, string>>
): Record<string, string> {
  const merged: Record<string, string> = {};

  if (symbol) {
    const symPartAttrs = symbol.partAttrs.get(partId) ?? symbol.partAttrs.get("");
    if (symPartAttrs) {
      for (const [k, v] of Object.entries(symPartAttrs)) {
        if (k === "Designator" || k === "Symbol") continue;
        if (v.trim().length > 0) {
          merged[k] = v;
        }
      }
    }
  }

  if (device) {
    for (const [k, v] of Object.entries(device.attributes)) {
      if (k === "Designator") continue;
      if (v.trim().length > 0) {
        merged[k] = v;
      }
    }
  }

  for (const [k, v] of Object.entries(compAttrs)) {
    if (k === "Designator" || k === "Unique ID" || k === "Symbol" || k === "Device") {
      merged[k] = v;
      continue;
    }
    if (v.trim().length > 0 || merged[k] === undefined) {
      merged[k] = v;
    }
  }

  for (const [k, v] of Object.entries(merged)) {
    if (v.startsWith("={") && v.endsWith("}")) {
      merged[k] = resolveTemplateExpr(v, merged);
    }
  }

  return merged;
}

function extractDeviceNameFromCompPayload(
  payload: Readonly<Record<string, unknown>>,
  device: DeviceDef | undefined,
  attrs: Readonly<Record<string, string>>
): string | undefined {
  if (device && device.title.trim().length > 0) {
    return device.title.trim();
  }
  const rawCompAttrs = isPlainObject(payload.attrs) ? payload.attrs : undefined;
  const rawDevName = rawCompAttrs?.DeviceName;
  if (typeof rawDevName === "string" && rawDevName.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawDevName) as { name?: unknown };
      if (typeof parsed.name === "string" && parsed.name.trim().length > 0) {
        return parsed.name.trim();
      }
    } catch {
      return rawDevName.trim();
    }
  }
  const mpn = attrs["Manufacturer Part"]?.trim();
  if (mpn) return mpn;
  return undefined;
}

function selectSymbolPinsForPart(symbol: SymbolDef, partId: string): readonly SymbolPinDef[] {
  if (!partId || partId === "-1") {
    return symbol.pins;
  }
  const matching = symbol.pins.filter((pin) => pin.partId === partId);
  return matching.length > 0 ? matching : symbol.pins;
}

function isExplicitNcMarkerSymbol(symbol: SymbolDef | undefined, attrs: Readonly<Record<string, string>>): boolean {
  const title = (symbol?.title ?? attrs["Name"] ?? "").trim().toUpperCase();
  return title === "NC" || title === "NO_CONNECT" || title === "NO-CONNECT" || title === "NOCONNECT";
}

function resolvePinNoConnectOverride(
  overrides: ReadonlyMap<string, boolean>,
  compId: string,
  pin: SymbolPinDef
): boolean | undefined {
  const candidates = [
    `${pin.id}-${compId}`,
    `${compId}-${pin.id}`,
    `${compId}.${pin.id}`,
    `${compId}:${pin.pinNumber}`,
    `${pin.id}_${compId}`,
    `${compId}_${pin.id}`,
  ];
  for (const key of candidates) {
    const found = overrides.get(key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Reconstructs electrical topology, component attributes, and connectivity into a readonly CircuitIR.
 */
export function buildCircuitIR(
  manifest: LoadedManifest,
  parsedSheets: readonly ParsedSheetStreams[],
  initialDiagnostics: readonly Diagnostic[] = []
): CircuitIR {
  const diagnostics: Diagnostic[] = [...initialDiagnostics];
  const { symbols, devices, footprints } = collectLibraryDefinitions(parsedSheets);

  const sheetIRs: SheetIR[] = [];
  const allWireSegments: WireSegment[] = [];
  const wireSegmentsBySheet = new Map<string, WireSegment[]>();
  const junctionsBySheet = new Map<string, Array<{ x: number; y: number }>>();
  const floatingLabelsBySheet = new Map<string, Array<{ x: number; y: number; name: string }>>();
  const netFlagsBySheet = new Map<string, NetFlagPin[]>();
  const shortPinGroups: Array<readonly string[]> = [];
  const componentDrafts: PlacedComponentDraft[] = [];

  for (const bundle of parsedSheets) {
    const schPages = bundle.documents.filter((doc) => doc.docType === "SCH_PAGE");
    if (schPages.length === 0) {
      diagnostics.push(
        createDiagnostic({
          code: "CORRUPTED_DOCHEAD",
          severity: "error",
          stage: "parse",
          message: `Schematic file "${bundle.sheet.relativePath}" contains no SCH_PAGE document section.`,
          suggestion: 'Ensure the .esch2 file contains a DOCHEAD section with `"docType":"SCH_PAGE"`.',
          location: { file: bundle.sheet.relativePath, line: 1 },
        })
      );
      continue;
    }

    for (let pageIdx = 0; pageIdx < schPages.length; pageIdx++) {
      const schDoc = schPages[pageIdx]!;
      const metaRec = recordsOfType(schDoc, "META")[0];
      const meta = metaRec && isPlainObject(metaRec.payload) ? metaRec.payload : {};
      const sheetName =
        typeof meta.title === "string" && meta.title.trim().length > 0
          ? meta.title.trim()
          : bundle.sheet.name;
      const sheetId = schDoc.uuid || bundle.sheet.id;
      const sheetKey = `${bundle.sheet.relativePath}#${sheetId}`;

      sheetIRs.push({
        id: sheetId,
        name: sheetName,
        schematicName: bundle.sheet.schematicName,
        file: bundle.sheet.relativePath,
        pageIndex: bundle.sheet.pageIndex + pageIdx,
      });

      const attrsByParent = buildAttrMap(schDoc);
      const busIds = new Set<string>(recordsOfType(schDoc, "BUS").map((r) => r.id));

      const sheetWires: WireSegment[] = [];
      wireSegmentsBySheet.set(sheetKey, sheetWires);
      const sheetJunctions: Array<{ x: number; y: number }> = [];
      junctionsBySheet.set(sheetKey, sheetJunctions);
      const sheetLabels: Array<{ x: number; y: number; name: string }> = [];
      floatingLabelsBySheet.set(sheetKey, sheetLabels);
      const sheetFlags: NetFlagPin[] = [];
      netFlagsBySheet.set(sheetKey, sheetFlags);

      const explicitNcCoords = new Set<string>();
      const pinNoConnectOverrides = new Map<string, boolean>();
      const compIds = new Set<string>(recordsOfType(schDoc, "COMPONENT").map((r) => r.id));

      // Scan ATTR records for floating net labels, coordinate NC markers, and pin-level NO_CONNECT overrides
      for (const attrRec of recordsOfType(schDoc, "ATTR")) {
        if (!isPlainObject(attrRec.payload)) continue;
        const p = attrRec.payload;
        const parentId = typeof p.parentId === "string" ? p.parentId : "";
        const key = typeof p.key === "string" ? p.key.trim() : "";
        const val = p.value === null || p.value === undefined ? "" : String(p.value).trim();

        if ((parentId === "" || parentId === "$$root") && (key === "_NETLABEL_" || key === "NET" || key === "Net")) {
          if (val && typeof p.x === "number" && typeof p.y === "number") {
            sheetLabels.push({
              x: roundCoord(p.x),
              y: normalizeY(p.y, p.yAxisDirection),
              name: val,
            });
          }
          continue;
        }

        if (key === "NO_CONNECT") {
          const parsedBool = parseYesNo(val);
          if ((parentId === "" || parentId === "$$root") && parsedBool === true && typeof p.x === "number" && typeof p.y === "number") {
            explicitNcCoords.add(pointKey(sheetKey, p.x, normalizeY(p.y, p.yAxisDirection)));
          } else if (parentId && !compIds.has(parentId) && parsedBool !== undefined) {
            pinNoConnectOverrides.set(parentId, parsedBool);
          }
        }
      }

      // Collect optional explicit NETLABEL / JUNCTION / NO_CONNECT / NC records
      for (const rec of recordsOfType(schDoc, "NETLABEL")) {
        if (!isPlainObject(rec.payload)) continue;
        const p = rec.payload;
        const name = String(p.name ?? p.value ?? p.net ?? "").trim();
        if (name && typeof p.x === "number" && typeof p.y === "number") {
          sheetLabels.push({ x: roundCoord(p.x), y: normalizeY(p.y, p.yAxisDirection), name });
        }
      }
      for (const rec of recordsOfType(schDoc, "JUNCTION")) {
        if (!isPlainObject(rec.payload)) continue;
        const p = rec.payload;
        if (typeof p.x === "number" && typeof p.y === "number") {
          sheetJunctions.push({ x: roundCoord(p.x), y: normalizeY(p.y, p.yAxisDirection) });
        }
      }
      for (const ncType of ["NO_CONNECT", "NC"]) {
        for (const rec of recordsOfType(schDoc, ncType)) {
          if (!isPlainObject(rec.payload)) continue;
          const p = rec.payload;
          if (typeof p.x === "number" && typeof p.y === "number") {
            explicitNcCoords.add(pointKey(sheetKey, p.x, normalizeY(p.y, p.yAxisDirection)));
          }
        }
      }

      // Collect wire LINE segments (excluding BUS lines)
      for (const lineRec of recordsOfType(schDoc, "LINE")) {
        if (!isPlainObject(lineRec.payload)) continue;
        const p = lineRec.payload;
        const groupId = typeof p.lineGroup === "string" && p.lineGroup.length > 0 ? p.lineGroup : lineRec.id;
        if (busIds.has(groupId)) continue;
        const x1 = roundCoord(Number(p.startX ?? 0));
        const y1 = normalizeY(Number(p.startY ?? 0), p.yAxisDirection);
        const x2 = roundCoord(Number(p.endX ?? 0));
        const y2 = normalizeY(Number(p.endY ?? 0), p.yAxisDirection);
        const wireAttrs = attrsByParent.get(groupId) ?? {};
        const netName = (wireAttrs["NET"] ?? wireAttrs["Net"] ?? "").trim();
        const seg: WireSegment = { id: lineRec.id, groupId, sheetKey, x1, y1, x2, y2, netName };
        sheetWires.push(seg);
        allWireSegments.push(seg);
      }

      // Collect placed COMPONENT records on this SCH_PAGE
      for (const compRec of recordsOfType(schDoc, "COMPONENT")) {
        if (!isPlainObject(compRec.payload)) continue;
        const p = compRec.payload;
        const rawChildAttrs = attrsByParent.get(compRec.id) ?? {};
        const symUuid = (rawChildAttrs["Symbol"] ?? "").trim();
        const devUuid = (rawChildAttrs["Device"] ?? "").trim();
        const symbol = symUuid ? symbols.get(symUuid) : undefined;
        const device = devUuid ? devices.get(devUuid) : undefined;
        const partId = typeof p.partId === "string" ? p.partId : "";

        const compX = roundCoord(Number(p.x ?? 0));
        const compY = normalizeY(Number(p.y ?? 0), p.yAxisDirection);
        const rotationDeg = Number.isFinite(Number(p.rotation)) ? Number(p.rotation) : 0;
        const mirrorX = Boolean(p.isMirror || p.mirrorX);
        const mirrorY = Boolean(p.mirrorY);

        const mergedAttrs = mergeComponentAttributes(symbol, partId, device, rawChildAttrs);
        const ref = (mergedAttrs["Designator"] ?? "").trim();

        // Drawing border / title block (docType === 20)
        if (symbol?.docType === 20) {
          continue;
        }

        // Coordinate NC marker placed as a non-electrical symbol
        if (!ref && isExplicitNcMarkerSymbol(symbol, mergedAttrs)) {
          const ncPins = symbol ? selectSymbolPinsForPart(symbol, partId) : [];
          if (ncPins.length > 0) {
            for (const pin of ncPins) {
              const world = transformLocalPoint(compX, compY, rotationDeg, mirrorX, mirrorY, pin.x, pin.y);
              explicitNcCoords.add(pointKey(sheetKey, world.x, world.y));
            }
          } else {
            explicitNcCoords.add(pointKey(sheetKey, compX, compY));
          }
          continue;
        }

        // Non-electrical graphic / mechanical symbol (docType === 21)
        if (symbol?.docType === 21) {
          continue;
        }

        // Net flag (18) or Net port (19) or untyped global net flag without designator
        const isNetFlagOrPort =
          symbol?.docType === 18 ||
          symbol?.docType === 19 ||
          (!ref &&
            (Boolean(mergedAttrs["Global Net Name"]) ||
              (symbol?.tags.some((t) => t === "网络标识" || t === "网络端口") ?? false)));

        if (isNetFlagOrPort) {
          const flagNet = (
            mergedAttrs["Global Net Name"] ??
            mergedAttrs["Name"] ??
            device?.attributes["Global Net Name"] ??
            device?.attributes["Name"] ??
            symbol?.title ??
            ""
          ).trim();
          if (flagNet) {
            const flagPins = symbol ? selectSymbolPinsForPart(symbol, partId) : [];
            if (flagPins.length > 0) {
              for (const pin of flagPins) {
                const world = transformLocalPoint(compX, compY, rotationDeg, mirrorX, mirrorY, pin.x, pin.y);
                sheetFlags.push({
                  sheetKey,
                  x: world.x,
                  y: world.y,
                  netName: flagNet,
                  isPowerFlag: symbol?.docType === 18 && !isGroundNetName(flagNet),
                });
              }
            } else {
              sheetFlags.push({
                sheetKey,
                x: compX,
                y: compY,
                netName: flagNet,
                isPowerFlag: symbol?.docType === 18 && !isGroundNetName(flagNet),
              });
            }
          }
          continue;
        }

        // Short / Net-tie symbol (docType === 22)
        if (symbol?.docType === 22) {
          const shortPins = selectSymbolPinsForPart(symbol, partId);
          if (shortPins.length >= 2) {
            const keys = shortPins.map((pin) => {
              const world = transformLocalPoint(compX, compY, rotationDeg, mirrorX, mirrorY, pin.x, pin.y);
              return pointKey(sheetKey, world.x, world.y);
            });
            shortPinGroups.push(keys);
          }
          continue;
        }

        // Skip pinless title blocks / annotations that lack a designator
        const symbolPins = symbol ? selectSymbolPinsForPart(symbol, partId) : [];
        if (!ref && symbolPins.length === 0) {
          continue;
        }

        const effectiveRef = ref || compRec.id;
        const uniqueId = (mergedAttrs["Unique ID"] ?? "").trim() || compRec.id;
        const deviceName = extractDeviceNameFromCompPayload(p, device, mergedAttrs);
        const allTags = [...(device?.tags ?? []), ...(symbol?.tags ?? [])];
        const kind = classifyComponentKind(effectiveRef, allTags, deviceName ?? symbol?.title ?? "");

        const rawFpAttr = (mergedAttrs["Footprint"] ?? "").trim();
        const footprint =
          (rawFpAttr ? footprints.get(rawFpAttr) ?? rawFpAttr : undefined) ??
          (mergedAttrs["Supplier Footprint"]?.trim() || undefined);

        const explicitModel =
          mergedAttrs["Spice Model"]?.trim() ||
          mergedAttrs["SPICE Model"]?.trim() ||
          mergedAttrs["Model"]?.trim() ||
          undefined;

        const valueRaw = (
          mergedAttrs["Value"] ??
          (kind === "resistor" || kind === "capacitor" || kind === "inductor" ? mergedAttrs["Name"] : undefined) ??
          mergedAttrs["Name"] ??
          deviceName ??
          ""
        ).trim();

        const displayName = (mergedAttrs["Name"] ?? valueRaw ?? deviceName ?? effectiveRef).trim();
        const source: SourceLocation = { file: compRec.file, line: compRec.line };

        let parsedValue: ParsedQuantity | undefined;
        let tolerance: ValueProvenance<number> | undefined;
        let tempcoPpm: ValueProvenance<number> | undefined;
        let dielectric: ValueProvenance<MlccDielectric> | undefined;

        const isPassive = kind === "resistor" || kind === "capacitor" || kind === "inductor";
        if (valueRaw && (isPassive || kind === "source")) {
          const isDnp = DNP_VALUE_SET.has(valueRaw.toUpperCase());
          if (!isDnp) {
            const parsedValRes = parseComponentValue(valueRaw, {
              kind,
              file: source.file,
              line: source.line,
              ref: effectiveRef,
            });
            if (parsedValRes.ok && parsedValRes.quantity) {
              parsedValue = parsedValRes.quantity;
              if (parsedValRes.tolerance !== undefined) {
                tolerance = { value: parsedValRes.tolerance, source: "schematic" };
              }
              if (parsedValRes.tempcoPpm !== undefined) {
                tempcoPpm = { value: parsedValRes.tempcoPpm, source: "schematic" };
              }
              if (parsedValRes.dielectric !== undefined) {
                dielectric = { value: parsedValRes.dielectric, source: "schematic" };
              }
            } else if (isPassive) {
              diagnostics.push(...parsedValRes.diagnostics);
            }
          }
        }

        // Extract tolerance / tempco / dielectric from schematic attributes (attribute wins over embedded text)
        const attrTol = parseTolerance(mergedAttrs["Tolerance"] ?? "");
        if (attrTol !== undefined) {
          tolerance = { value: attrTol, source: "schematic" };
        } else if (!tolerance) {
          const descTol = parseTolerance(mergedAttrs["Description"] ?? mergedAttrs["LCSC Part Name"] ?? "");
          if (descTol !== undefined) {
            tolerance = { value: descTol, source: "schematic" };
          }
        }

        const tcRaw = mergedAttrs["Temperature Coefficient"] ?? "";
        const attrTc = parseTempcoPpm(tcRaw);
        if (attrTc !== undefined) {
          tempcoPpm = { value: attrTc, source: "schematic" };
        } else if (!tempcoPpm) {
          const descTc = parseTempcoPpm(mergedAttrs["Description"] ?? "");
          if (descTc !== undefined) {
            tempcoPpm = { value: descTc, source: "schematic" };
          }
        }

        const attrDiel =
          parseMlccDielectric(tcRaw) ??
          parseMlccDielectric(mergedAttrs["Dielectric"] ?? "") ??
          parseMlccDielectric(mergedAttrs["Description"] ?? "");
        if (attrDiel !== undefined) {
          dielectric = { value: attrDiel, source: "schematic" };
        } else if (!dielectric && kind === "capacitor") {
          const inferredDiel = parseMlccDielectric(deviceName ?? mergedAttrs["Manufacturer Part"] ?? "");
          if (inferredDiel !== undefined) {
            dielectric = { value: inferredDiel, source: "inferred" };
          }
        }

        const pins: PlacedPinDraft[] = symbolPins.map((pin) => {
          const world = transformLocalPoint(compX, compY, rotationDeg, mirrorX, mirrorY, pin.x, pin.y);
          const overrideNc = resolvePinNoConnectOverride(pinNoConnectOverrides, compRec.id, pin);
          const coordNc = explicitNcCoords.has(pointKey(sheetKey, world.x, world.y));
          const isExplicitNc = overrideNc !== undefined ? overrideNc : Boolean(pin.noConnect || coordNc);
          return {
            pinNumber: pin.pinNumber,
            pinName: pin.pinName,
            ...(pin.spiceOrder !== undefined ? { spiceOrder: pin.spiceOrder } : {}),
            x: world.x,
            y: world.y,
            sheetKey,
            isExplicitNc,
          };
        });

        componentDrafts.push({
          uniqueId,
          primitiveId: compRec.id,
          partId,
          ref: effectiveRef,
          sheetId,
          sheetName,
          kind,
          name: displayName,
          valueRaw,
          ...(parsedValue ? { parsedValue } : {}),
          ...(deviceName ? { deviceName } : {}),
          ...(explicitModel ? { modelName: explicitModel } : {}),
          ...(footprint ? { footprint } : {}),
          ...(tolerance ? { tolerance } : {}),
          ...(tempcoPpm ? { tempcoPpm } : {}),
          ...(dielectric ? { dielectric } : {}),
          attributes: mergedAttrs,
          transform: { x: compX, y: compY, rotationDeg, mirrorX, mirrorY },
          pins,
          source,
        });
      }
    }
  }

  // Merge multi-part units sharing uniqueId + different partId, and detect DUPLICATE_DESIGNATOR
  const mergedDrafts: PlacedComponentDraft[] = [];
  const byUniqueId = new Map<string, PlacedComponentDraft>();
  const seenDesignators = new Map<string, PlacedComponentDraft>();

  for (const draft of componentDrafts) {
    const existingByUid = byUniqueId.get(draft.uniqueId);
    if (
      existingByUid &&
      existingByUid.ref === draft.ref &&
      draft.partId &&
      existingByUid.partId !== draft.partId
    ) {
      existingByUid.pins.push(...draft.pins);
      continue;
    }

    const refKey = draft.ref.toUpperCase();
    const firstWithRef = seenDesignators.get(refKey);
    if (firstWithRef) {
      diagnostics.push(
        createDiagnostic({
          code: "DUPLICATE_DESIGNATOR",
          severity: "error",
          stage: "parse",
          message: `Duplicate designator "${draft.ref}" found at ${draft.source.file}:${draft.source.line ?? 0} (first defined at ${firstWithRef.source.file}:${firstWithRef.source.line ?? 0}).`,
          suggestion: "Ensure each distinct physical component has a unique Designator.",
          location: draft.source,
          ref: draft.ref,
          details: {
            firstLocation: firstWithRef.source,
            secondLocation: draft.source,
            primitiveIds: [firstWithRef.primitiveId, draft.primitiveId],
          },
        })
      );
    } else {
      seenDesignators.set(refKey, draft);
    }

    byUniqueId.set(draft.uniqueId, draft);
    mergedDrafts.push(draft);
  }

  // Build electrical connectivity graph via Union-Find
  const uf = new UnionFind();
  const netNamesByRoot = new Map<string, Set<string>>();
  const flagNamesByRoot = new Map<string, Set<string>>();
  const powerRoots = new Set<string>();

  for (const seg of allWireSegments) {
    const grpKey = `wire:${seg.sheetKey}:${seg.groupId}`;
    const p1 = pointKey(seg.sheetKey, seg.x1, seg.y1);
    const p2 = pointKey(seg.sheetKey, seg.x2, seg.y2);
    uf.union(p1, grpKey);
    uf.union(p2, grpKey);
    if (seg.netName) {
      uf.union(grpKey, `net:${seg.netName}`);
    }
  }

  // T-junctions: wire endpoint lying strictly inside another wire segment on the same sheet
  for (const [sheetKey, segs] of wireSegmentsBySheet.entries()) {
    for (let i = 0; i < segs.length; i++) {
      const s1 = segs[i]!;
      const endpoints: ReadonlyArray<readonly [number, number]> = [
        [s1.x1, s1.y1],
        [s1.x2, s1.y2],
      ];
      for (let j = 0; j < segs.length; j++) {
        if (i === j) continue;
        const s2 = segs[j]!;
        if (s1.groupId === s2.groupId) continue;
        for (const [ex, ey] of endpoints) {
          if (pointOnSegmentStrictInterior(ex, ey, s2.x1, s2.y1, s2.x2, s2.y2)) {
            uf.union(`wire:${sheetKey}:${s1.groupId}`, `wire:${sheetKey}:${s2.groupId}`);
          }
        }
      }
    }

    // Explicit JUNCTION markers connect all wire segments passing through the junction point
    for (const junc of junctionsBySheet.get(sheetKey) ?? []) {
      const jKey = pointKey(sheetKey, junc.x, junc.y);
      for (const seg of segs) {
        if (pointOnSegmentClosed(junc.x, junc.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
          uf.union(jKey, `wire:${sheetKey}:${seg.groupId}`);
        }
      }
    }

    // Floating net labels bind to their coordinate and any wire segment passing through it
    for (const label of floatingLabelsBySheet.get(sheetKey) ?? []) {
      const lKey = pointKey(sheetKey, label.x, label.y);
      uf.union(lKey, `net:${label.name}`);
      for (const seg of segs) {
        if (pointOnSegmentClosed(label.x, label.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
          uf.union(lKey, `wire:${sheetKey}:${seg.groupId}`);
        }
      }
    }

    // Net flags & net ports bind to their pin coordinate and any touching wire segment
    for (const flag of netFlagsBySheet.get(sheetKey) ?? []) {
      const fKey = pointKey(sheetKey, flag.x, flag.y);
      uf.union(fKey, `net:${flag.netName}`);
      for (const seg of segs) {
        if (pointOnSegmentClosed(flag.x, flag.y, seg.x1, seg.y1, seg.x2, seg.y2)) {
          uf.union(fKey, `wire:${sheetKey}:${seg.groupId}`);
        }
      }
    }
  }

  // Short symbols (net ties)
  for (const group of shortPinGroups) {
    for (let i = 1; i < group.length; i++) {
      uf.union(group[0]!, group[i]!);
    }
  }

  // Register component pin coordinates so direct pin-to-pin abutment merges automatically
  const pinCountByRoot = new Map<string, number>();
  for (const draft of mergedDrafts) {
    for (const pin of draft.pins) {
      const pk = pointKey(pin.sheetKey, pin.x, pin.y);
      uf.add(pk);
    }
  }

  // Tally wire segments, labels, flags, and component pin counts per root
  const wireCountByRoot = new Map<string, number>();
  for (const seg of allWireSegments) {
    const root = uf.find(`wire:${seg.sheetKey}:${seg.groupId}`);
    wireCountByRoot.set(root, (wireCountByRoot.get(root) ?? 0) + 1);
    if (seg.netName) {
      let set = netNamesByRoot.get(root);
      if (!set) {
        set = new Set();
        netNamesByRoot.set(root, set);
      }
      set.add(seg.netName);
    }
  }

  for (const labels of floatingLabelsBySheet.values()) {
    for (const label of labels) {
      const root = uf.find(`net:${label.name}`);
      let set = netNamesByRoot.get(root);
      if (!set) {
        set = new Set();
        netNamesByRoot.set(root, set);
      }
      set.add(label.name);
    }
  }

  for (const flags of netFlagsBySheet.values()) {
    for (const flag of flags) {
      const root = uf.find(`net:${flag.netName}`);
      let set = netNamesByRoot.get(root);
      if (!set) {
        set = new Set();
        netNamesByRoot.set(root, set);
      }
      set.add(flag.netName);

      let fset = flagNamesByRoot.get(root);
      if (!fset) {
        fset = new Set();
        flagNamesByRoot.set(root, fset);
      }
      fset.add(flag.netName);

      if (flag.isPowerFlag) {
        powerRoots.add(root);
      }
    }
  }

  const pinsByRoot = new Map<string, NetPinRef[]>();
  for (const draft of mergedDrafts) {
    for (const pin of draft.pins) {
      const root = uf.find(pointKey(pin.sheetKey, pin.x, pin.y));
      pinCountByRoot.set(root, (pinCountByRoot.get(root) ?? 0) + 1);
      let list = pinsByRoot.get(root);
      if (!list) {
        list = [];
        pinsByRoot.set(root, list);
      }
      list.push({
        ref: draft.ref,
        uniqueId: draft.uniqueId,
        pinNumber: pin.pinNumber,
        pinName: pin.pinName,
      });
    }
  }

  // Determine canonical name for every connected cluster
  const clusterNetName = new Map<string, string>();
  const connectedRoots = new Set<string>();

  const allRoots = new Set<string>([
    ...wireCountByRoot.keys(),
    ...netNamesByRoot.keys(),
    ...pinsByRoot.keys(),
  ]);

  for (const root of allRoots) {
    const wireCount = wireCountByRoot.get(root) ?? 0;
    const labels = netNamesByRoot.get(root);
    const pinCount = pinCountByRoot.get(root) ?? 0;
    const isConnectedCluster = wireCount > 0 || (labels !== undefined && labels.size > 0) || pinCount >= 2;
    if (!isConnectedCluster) continue;

    connectedRoots.add(root);

    const allLabelList = labels ? Array.from(labels).sort((a, b) => a.localeCompare(b)) : [];
    const flagList = flagNamesByRoot.get(root)
      ? Array.from(flagNamesByRoot.get(root)!).sort((a, b) => a.localeCompare(b))
      : [];

    const groundCandidate =
      flagList.find((n) => isGroundNetName(n)) ?? allLabelList.find((n) => isGroundNetName(n));

    let resolvedName: string;
    if (groundCandidate) {
      resolvedName = groundCandidate;
    } else if (flagList.length > 0) {
      resolvedName = flagList[0]!;
    } else if (allLabelList.length > 0) {
      resolvedName = allLabelList[0]!;
    } else {
      const pins = (pinsByRoot.get(root) ?? []).slice().sort((a, b) => {
        if (a.ref !== b.ref) return a.ref.localeCompare(b.ref);
        return a.pinNumber.localeCompare(b.pinNumber);
      });
      const first = pins[0];
      resolvedName = first ? `NET_${first.ref}_${first.pinNumber}` : `NET_${connectedRoots.size}`;
    }

    clusterNetName.set(root, resolvedName);
  }

  // Assemble final ComponentIR[] and UnconnectedPinIR[]
  const components: ComponentIR[] = [];
  const unconnectedPins: UnconnectedPinIR[] = [];

  for (const draft of mergedDrafts) {
    const finalPins: ComponentPinIR[] = draft.pins.map((pin) => {
      const root = uf.find(pointKey(pin.sheetKey, pin.x, pin.y));
      if (connectedRoots.has(root)) {
        const netName = clusterNetName.get(root)!;
        return {
          pinNumber: pin.pinNumber,
          pinName: pin.pinName,
          ...(pin.spiceOrder !== undefined ? { spiceOrder: pin.spiceOrder } : {}),
          x: pin.x,
          y: pin.y,
          netName,
          connection: "connected" satisfies PinConnectionKind,
        };
      }

      const connection: Exclude<PinConnectionKind, "connected"> = pin.isExplicitNc
        ? "explicit-nc"
        : "floating";

      unconnectedPins.push({
        ref: draft.ref,
        uniqueId: draft.uniqueId,
        pinNumber: pin.pinNumber,
        pinName: pin.pinName,
        sheetId: draft.sheetId,
        sheetName: draft.sheetName,
        x: pin.x,
        y: pin.y,
        connection,
        source: draft.source,
      });

      return {
        pinNumber: pin.pinNumber,
        pinName: pin.pinName,
        ...(pin.spiceOrder !== undefined ? { spiceOrder: pin.spiceOrder } : {}),
        x: pin.x,
        y: pin.y,
        connection,
      };
    });

    components.push({
      uniqueId: draft.uniqueId,
      primitiveId: draft.primitiveId,
      ref: draft.ref,
      sheetId: draft.sheetId,
      sheetName: draft.sheetName,
      kind: draft.kind,
      name: draft.name,
      valueRaw: draft.valueRaw,
      ...(draft.parsedValue ? { parsedValue: draft.parsedValue } : {}),
      ...(draft.deviceName ? { deviceName: draft.deviceName } : {}),
      ...(draft.modelName ? { modelName: draft.modelName } : {}),
      ...(draft.footprint ? { footprint: draft.footprint } : {}),
      ...(draft.tolerance ? { tolerance: draft.tolerance } : {}),
      ...(draft.tempcoPpm ? { tempcoPpm: draft.tempcoPpm } : {}),
      ...(draft.dielectric ? { dielectric: draft.dielectric } : {}),
      attributes: draft.attributes,
      transform: draft.transform,
      pins: finalPins,
      source: draft.source,
    });
  }

  // Assemble final NetIR[]
  const nets: NetIR[] = [];
  for (const root of connectedRoots) {
    const name = clusterNetName.get(root)!;
    const normalizedName = name.trim().toUpperCase();
    const isGround = isGroundNetName(name);
    const isPower = !isGround && (powerRoots.has(root) || isPowerNetName(name));
    const labels = Array.from(netNamesByRoot.get(root) ?? []).sort((a, b) => a.localeCompare(b));
    const pins = (pinsByRoot.get(root) ?? []).slice().sort((a, b) => {
      if (a.ref !== b.ref) return a.ref.localeCompare(b.ref);
      return a.pinNumber.localeCompare(b.pinNumber);
    });
    nets.push({
      name,
      normalizedName,
      isGround,
      isPower,
      pins,
      labels,
      wireSegments: wireCountByRoot.get(root) ?? 0,
    });
  }

  nets.sort((a, b) => {
    if (a.isGround !== b.isGround) return a.isGround ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    schemaVersion: 1,
    project: {
      name: manifest.projectName,
      manifestPath: manifest.manifestRelativePath,
      rootDir: manifest.rootDir,
      schematicNames: manifest.schematicNames,
      sheets: sheetIRs,
    },
    components,
    nets,
    unconnectedPins,
    diagnostics,
  };
}
