import {
  createDiagnostic,
  resolveGroundSpec,
  type CircuitIR,
  type ComponentIR,
  type Diagnostic,
  type NetlistReconciliationExclusion,
  type NetlistReconciliationMismatch,
  type NetlistReconciliationResult,
  type SimSpec,
} from "../core/index.js";
import { isNonSimulatableComponent } from "../spice/models.js";

const DEFAULT_GROUND_ALIASES = [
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
] as const;

const DNP_VALUE_SET = new Set<string>([
  "DNP",
  "NC",
  "NM",
  "DNI",
  "DO NOT POPULATE",
  "NOT MOUNTED",
]);

export interface ParsedNetPin {
  readonly ref: string;
  readonly pin: string;
}

export interface ParsedNormalNetlist {
  readonly format: "protel2" | "pads" | "json" | "generic" | "empty";
  readonly components: ReadonlySet<string>;
  readonly nets: ReadonlyMap<string, readonly ParsedNetPin[]>;
  readonly rawEmpty: boolean;
}

export interface ParsedSpiceElement {
  readonly rawName: string;
  readonly spiceType: string;
  readonly nodes: readonly string[];
  readonly modelOrValue?: string;
}

export interface ParsedNgspiceNetlist {
  readonly elements: readonly ParsedSpiceElement[];
  readonly nets: ReadonlyMap<string, readonly ParsedNetPin[]>;
  readonly rawEmpty: boolean;
}

export interface ReconcileNetlistsInput {
  readonly circuitIr: CircuitIR;
  readonly projectPath?: string;
  readonly normalNetlistText?: string;
  readonly normalNetlistFormat?: string;
  readonly ngspiceNetlistText?: string;
  readonly normalExportError?: string;
  readonly ngspiceExportError?: string;
}

export interface ReconcileNetlistsOptions {
  readonly spec?: SimSpec;
  readonly groundAliases?: readonly string[];
  readonly excludedRefs?: readonly string[];
  readonly requireNgspice?: boolean;
  readonly ignoreExtraSources?: boolean;
}

function normalizeRef(raw: string): string {
  return raw.trim().toUpperCase();
}

function normalizePin(raw: string): string {
  return raw.trim().toUpperCase();
}

function normalizeNetKey(raw: string, groundAliasSet: ReadonlySet<string>): string {
  const upper = raw.trim().toUpperCase();
  if (groundAliasSet.has(upper)) {
    return "0";
  }
  return upper;
}

function addNetPin(
  nets: Map<string, ParsedNetPin[]>,
  components: Set<string>,
  netName: string,
  ref: string,
  pin: string
): void {
  const cleanNet = netName.trim();
  const cleanRef = normalizeRef(ref);
  const cleanPin = normalizePin(pin);
  if (!cleanNet || !cleanRef || !cleanPin) return;
  components.add(cleanRef);
  let bucket = nets.get(cleanNet);
  if (!bucket) {
    bucket = [];
    nets.set(cleanNet, bucket);
  }
  if (!bucket.some((p) => p.ref === cleanRef && p.pin === cleanPin)) {
    bucket.push({ ref: cleanRef, pin: cleanPin });
  }
}

function parseProtel2Netlist(text: string): ParsedNormalNetlist | undefined {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const components = new Set<string>();
  const nets = new Map<string, ParsedNetPin[]>();

  let mode: "none" | "comp" | "net" = "none";
  let currentNet = "";
  let compLines: string[] = [];
  let sawBlock = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (mode === "none") {
      if (line === "[") {
        mode = "comp";
        compLines = [];
        sawBlock = true;
      } else if (line === "(") {
        mode = "net";
        currentNet = "";
        sawBlock = true;
      }
      continue;
    }

    if (mode === "comp") {
      if (line === "]") {
        // Real PROTEL NETLIST 2.0 uses key/value pairs: "DESIGNATOR" followed by "<ref>"
        let extractedRef: string | undefined;
        for (let i = 0; i < compLines.length - 1; i++) {
          if (compLines[i]!.toUpperCase() === "DESIGNATOR") {
            extractedRef = compLines[i + 1];
            break;
          }
        }
        // Fallback for compact Protel2 blocks where line 0 is directly the designator
        if (!extractedRef && compLines.length > 0) {
          extractedRef = compLines[0];
        }
        if (extractedRef) {
          components.add(normalizeRef(extractedRef));
        }
        mode = "none";
        compLines = [];
      } else {
        compLines.push(line);
      }
      continue;
    }

    if (mode === "net") {
      if (line === ")") {
        mode = "none";
        currentNet = "";
      } else if (!currentNet) {
        currentNet = line;
        if (!nets.has(currentNet)) {
          nets.set(currentNet, []);
        }
      } else {
        const token = line.split(/\s+/)[0] ?? "";
        const sep = token.lastIndexOf("-");
        if (sep > 0 && sep < token.length - 1) {
          const ref = token.slice(0, sep);
          const pin = token.slice(sep + 1);
          addNetPin(nets, components, currentNet, ref, pin);
        }
      }
    }
  }

  if (!sawBlock) return undefined;
  return { format: "protel2", components, nets, rawEmpty: false };
}

function parsePadsNetlist(text: string): ParsedNormalNetlist | undefined {
  if (!/\*SIGNAL\*|\*NET\*/i.test(text)) {
    return undefined;
  }
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const components = new Set<string>();
  const nets = new Map<string, ParsedNetPin[]>();

  let inParts = false;
  let currentNet = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^\*PART\*/i.test(line)) {
      inParts = true;
      currentNet = "";
      continue;
    }
    if (/^\*NET\*/i.test(line)) {
      inParts = false;
      currentNet = "";
      continue;
    }
    if (/^\*END\*/i.test(line)) {
      inParts = false;
      currentNet = "";
      continue;
    }
    const sigMatch = /^\*SIGNAL\*\s+(\S+)/i.exec(line);
    if (sigMatch && sigMatch[1]) {
      inParts = false;
      currentNet = sigMatch[1].trim();
      if (!nets.has(currentNet)) nets.set(currentNet, []);
      continue;
    }
    if (line.startsWith("*")) {
      inParts = false;
      continue;
    }

    if (inParts) {
      const ref = line.split(/\s+/)[0];
      if (ref) components.add(normalizeRef(ref));
      continue;
    }

    if (currentNet) {
      for (const token of line.split(/\s+/)) {
        const dotIdx = token.lastIndexOf(".");
        if (dotIdx > 0 && dotIdx < token.length - 1) {
          addNetPin(nets, components, currentNet, token.slice(0, dotIdx), token.slice(dotIdx + 1));
        }
      }
    }
  }

  return { format: "pads", components, nets, rawEmpty: false };
}

function parseJsonNetlist(text: string): ParsedNormalNetlist | undefined {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") {
    return undefined;
  }

  const components = new Set<string>();
  const nets = new Map<string, ParsedNetPin[]>();
  const obj = parsed as Record<string, unknown>;

  const ingestPinToken = (netName: string, entry: unknown): void => {
    if (typeof entry === "string") {
      const m = /^(.+?)[.\-:]([^.\-:]+)$/.exec(entry.trim());
      if (m && m[1] && m[2]) {
        addNetPin(nets, components, netName, m[1], m[2]);
      }
      return;
    }
    if (entry && typeof entry === "object") {
      const rec = entry as Record<string, unknown>;
      const ref = String(rec.ref ?? rec.designator ?? rec.component ?? "").trim();
      const pin = String(rec.pin ?? rec.pinNumber ?? rec.pad ?? "").trim();
      if (ref && pin) {
        addNetPin(nets, components, netName, ref, pin);
      }
    }
  };

  if (Array.isArray(obj.components)) {
    for (const comp of obj.components) {
      if (typeof comp === "string") {
        components.add(normalizeRef(comp));
      } else if (comp && typeof comp === "object") {
        const rec = comp as Record<string, unknown>;
        const ref = String(rec.ref ?? rec.designator ?? rec.name ?? "").trim();
        if (ref) components.add(normalizeRef(ref));
      }
    }
  } else if (obj.components && typeof obj.components === "object") {
    // Real JLCEDA / EasyEDA Pro v2.0.0 JSON netlist: components[uid] = { props: { Designator }, pinInfoMap: { pin: { number, net } } }
    for (const compVal of Object.values(obj.components as Record<string, unknown>)) {
      if (!compVal || typeof compVal !== "object") continue;
      const compRec = compVal as Record<string, unknown>;
      const props =
        compRec.props && typeof compRec.props === "object"
          ? (compRec.props as Record<string, unknown>)
          : undefined;
      const ref = String(
        props?.Designator ?? props?.designator ?? compRec.designator ?? compRec.ref ?? ""
      ).trim();
      if (!ref) continue;
      components.add(normalizeRef(ref));
      const pinMap = compRec.pinInfoMap;
      if (pinMap && typeof pinMap === "object") {
        for (const [pinKey, pinVal] of Object.entries(pinMap as Record<string, unknown>)) {
          if (!pinVal || typeof pinVal !== "object") continue;
          const pRec = pinVal as Record<string, unknown>;
          const netName = String(pRec.net ?? "").trim();
          const pinNum = String(pRec.number ?? pinKey).trim();
          if (netName && pinNum) {
            addNetPin(nets, components, netName, ref, pinNum);
          }
        }
      }
    }
  }

  const rawNets = obj.nets ?? obj.netlist;
  if (Array.isArray(rawNets)) {
    for (const netEntry of rawNets) {
      if (!netEntry || typeof netEntry !== "object") continue;
      const rec = netEntry as Record<string, unknown>;
      const netName = String(rec.name ?? rec.net ?? rec.netName ?? "").trim();
      if (!netName) continue;
      if (!nets.has(netName)) nets.set(netName, []);
      const pins = rec.pins ?? rec.nodes ?? rec.connections;
      if (Array.isArray(pins)) {
        for (const p of pins) ingestPinToken(netName, p);
      }
    }
  } else if (rawNets && typeof rawNets === "object") {
    for (const [netName, pins] of Object.entries(rawNets as Record<string, unknown>)) {
      if (!nets.has(netName)) nets.set(netName, []);
      if (Array.isArray(pins)) {
        for (const p of pins) ingestPinToken(netName, p);
      }
    }
  }

  if (components.size === 0 && nets.size === 0) {
    return undefined;
  }
  return { format: "json", components, nets, rawEmpty: false };
}

/**
 * Parses an EasyEDA Pro normal netlist (Protel2, PADS, JSON, or generic `NET: REF-PIN ...` text).
 */
export function parseNormalNetlist(text: string): ParsedNormalNetlist {
  const cleaned = text.replace(/^\uFEFF/, "").trim();
  if (!cleaned) {
    return { format: "empty", components: new Set(), nets: new Map(), rawEmpty: true };
  }

  return (
    parseProtel2Netlist(cleaned) ??
    parseJsonNetlist(cleaned) ??
    parsePadsNetlist(cleaned) ??
    (() => {
      const components = new Set<string>();
      const nets = new Map<string, ParsedNetPin[]>();
      for (const rawLine of cleaned.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("*") || line.startsWith("#")) continue;
        const colonIdx = line.indexOf(":");
        if (colonIdx > 0) {
          const netName = line.slice(0, colonIdx).trim();
          const rest = line.slice(colonIdx + 1).trim();
          if (!nets.has(netName)) nets.set(netName, []);
          for (const tok of rest.split(/[\s,]+/)) {
            const sep = Math.max(tok.lastIndexOf("-"), tok.lastIndexOf("."));
            if (sep > 0 && sep < tok.length - 1) {
              addNetPin(nets, components, netName, tok.slice(0, sep), tok.slice(sep + 1));
            }
          }
        }
      }
      return { format: "generic" as const, components, nets, rawEmpty: false };
    })()
  );
}

function tokenizeSpiceLine(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuote: string | null = null;
  let parenDepth = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote) {
      current += ch;
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (/\s/.test(ch) && parenDepth === 0) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function looksLikeSpiceCard(line: string): boolean {
  const tokens = tokenizeSpiceLine(line);
  if (tokens.length < 4) return false;
  const first = tokens[0] ?? "";
  return /^[RCLDVIQJMEXFGH][A-Za-z0-9_$-]*$/i.test(first);
}

/**
 * Parses an Ngspice simulation netlist into top-level elements (skipping `.subckt ... .ends`
 * definitions and dot directives) and pin-to-net bindings.
 */
export function parseNgspiceNetlist(text: string): ParsedNgspiceNetlist {
  const cleaned = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!cleaned) {
    return { elements: [], nets: new Map(), rawEmpty: true };
  }

  const rawLines = cleaned.split("\n");
  const logicalLines: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Skip SPICE title line (line 0) unless it is explicitly a comment, directive, or valid card
    if (i === 0 && !trimmed.startsWith("*") && !trimmed.startsWith(".") && !looksLikeSpiceCard(trimmed)) {
      continue;
    }
    if (trimmed.startsWith("*")) continue;
    const withoutInlineComment = trimmed.replace(/;.*$/, "").trim();
    if (!withoutInlineComment) continue;

    if (withoutInlineComment.startsWith("+") && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += ` ${withoutInlineComment.slice(1).trim()}`;
    } else {
      logicalLines.push(withoutInlineComment);
    }
  }

  const elements: ParsedSpiceElement[] = [];
  const nets = new Map<string, ParsedNetPin[]>();
  const dummyComps = new Set<string>();
  let subcktDepth = 0;

  for (const line of logicalLines) {
    const lower = line.toLowerCase();
    if (/^\.subckt\b/.test(lower)) {
      subcktDepth += 1;
      continue;
    }
    if (/^\.ends\b/.test(lower)) {
      subcktDepth = Math.max(0, subcktDepth - 1);
      continue;
    }
    if (/^\.end\b/.test(lower)) {
      break;
    }
    if (line.startsWith(".") || subcktDepth > 0) {
      continue;
    }

    const tokens = tokenizeSpiceLine(line);
    if (tokens.length < 3) continue;
    const rawName = tokens[0]!;
    const spiceType = rawName[0]!.toUpperCase();

    let nodes: string[] = [];
    let modelOrValue: string | undefined;

    if (spiceType === "X") {
      // X<name> n1 n2 ... nk <subcktName> [params:] [k=v ...]
      const body = tokens.slice(1);
      let endIdx = body.length;
      for (let idx = 0; idx < body.length; idx++) {
        const tok = body[idx]!;
        if (tok.toLowerCase() === "params:" || tok.includes("=")) {
          endIdx = idx;
          break;
        }
      }
      if (endIdx >= 2) {
        modelOrValue = body[endIdx - 1];
        nodes = body.slice(0, endIdx - 1);
      }
    } else if (
      spiceType === "R" ||
      spiceType === "C" ||
      spiceType === "L" ||
      spiceType === "D" ||
      spiceType === "V" ||
      spiceType === "I"
    ) {
      if (tokens.length >= 4) {
        nodes = [tokens[1]!, tokens[2]!];
        modelOrValue = tokens[3];
      }
    } else if (spiceType === "Q" || spiceType === "J") {
      if (tokens.length >= 5) {
        nodes = [tokens[1]!, tokens[2]!, tokens[3]!];
        modelOrValue = tokens[4];
      }
    } else if (spiceType === "M" || spiceType === "E" || spiceType === "G") {
      if (tokens.length >= 6) {
        nodes = [tokens[1]!, tokens[2]!, tokens[3]!, tokens[4]!];
        modelOrValue = tokens[5];
      }
    } else if (spiceType === "F" || spiceType === "H") {
      if (tokens.length >= 5) {
        nodes = [tokens[1]!, tokens[2]!];
        modelOrValue = tokens[3];
      }
    } else {
      continue;
    }

    if (nodes.length === 0) continue;
    elements.push({
      rawName,
      spiceType,
      nodes,
      ...(modelOrValue !== undefined ? { modelOrValue } : {}),
    });

    for (let pinIdx = 0; pinIdx < nodes.length; pinIdx++) {
      const nodeName = nodes[pinIdx]!;
      addNetPin(nets, dummyComps, nodeName, rawName, String(pinIdx + 1));
    }
  }

  return { elements, nets, rawEmpty: false };
}

function buildGroundAliasSet(spec?: SimSpec, extraAliases?: readonly string[]): Set<string> {
  const aliases = new Set<string>(DEFAULT_GROUND_ALIASES);
  if (spec?.ground !== undefined) {
    const resolved = resolveGroundSpec(spec.ground);
    aliases.add(resolved.net.trim().toUpperCase());
    for (const alias of resolved.aliases) {
      if (alias.trim()) aliases.add(alias.trim().toUpperCase());
    }
  }
  for (const alias of extraAliases ?? []) {
    if (alias.trim()) aliases.add(alias.trim().toUpperCase());
  }
  return aliases;
}

function isDnpComponent(comp: ComponentIR): boolean {
  const val = comp.valueRaw.trim().toUpperCase();
  if (DNP_VALUE_SET.has(val)) return true;
  const bom = (comp.attributes["Add into BOM"] ?? "").trim().toLowerCase();
  const pcb = (comp.attributes["Convert to PCB"] ?? "").trim().toLowerCase();
  if (bom === "no" && pcb === "no") return true;
  return false;
}

function resolveIrNetCanonicalKey(
  netName: string,
  irGroundNets: ReadonlySet<string>,
  groundAliasSet: ReadonlySet<string>
): string {
  const upper = netName.trim().toUpperCase();
  if (irGroundNets.has(upper) || groundAliasSet.has(upper)) {
    return "0";
  }
  return upper;
}

function resolveSpiceElementToIrRef(
  rawName: string,
  irCompByUpper: ReadonlyMap<string, ComponentIR>
): string | undefined {
  const upper = normalizeRef(rawName);
  if (irCompByUpper.has(upper)) {
    return upper;
  }
  // EasyEDA / SpiceGuard subcircuit prefix: XU1 -> U1, XLED1 -> LED1, XQ1 -> Q1
  if (upper.startsWith("X") && upper.length > 1) {
    const strippedX = upper.slice(1);
    if (irCompByUpper.has(strippedX)) {
      return strippedX;
    }
  }
  // Duplicated SPICE type prefix: RR_TOP -> R_TOP, DLED1 -> LED1
  if (upper.length > 2) {
    const strippedFirst = upper.slice(1);
    if (irCompByUpper.has(strippedFirst)) {
      return strippedFirst;
    }
  }
  return undefined;
}

function sortComponentPinsForSpice(comp: ComponentIR): readonly ComponentIR["pins"][number][] {
  const pins = [...comp.pins];
  const allHaveSpiceOrder = pins.length > 0 && pins.every((p) => p.spiceOrder !== undefined);
  if (allHaveSpiceOrder) {
    pins.sort((a, b) => (a.spiceOrder ?? 0) - (b.spiceOrder ?? 0));
    return pins;
  }
  pins.sort((a, b) => {
    const na = Number(a.pinNumber);
    const nb = Number(b.pinNumber);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) {
      return na - nb;
    }
    return a.pinNumber.localeCompare(b.pinNumber);
  });
  return pins;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * Reconciles static `CircuitIR` connectivity against EasyEDA Pro exported normal netlist
 * (`SCH_ManufactureData.getNetlistFile`) and Ngspice simulation netlist
 * (`SCH_ManufactureData.getSimulationNetlistFile(undefined, ESCH_SimulationNetlistType.NGSPICE)`).
 */
export function reconcileNetlists(
  input: ReconcileNetlistsInput,
  options: ReconcileNetlistsOptions = {}
): NetlistReconciliationResult {
  const { circuitIr } = input;
  const projectPath = input.projectPath ?? circuitIr.project.manifestPath;
  const requireNgspice = options.requireNgspice !== false;
  const groundAliasSet = buildGroundAliasSet(options.spec, options.groundAliases);
  const callerExcluded = new Set(
    (options.excludedRefs ?? []).map((r) => normalizeRef(r)).filter(Boolean)
  );
  const substitutionRefs = new Set(
    (options.spec?.substitutions ?? []).map((s) => normalizeRef(s.ref)).filter(Boolean)
  );
  const specSourceNames = new Set(
    (options.spec?.sources ?? []).map((s) => normalizeRef(s.name)).filter(Boolean)
  );

  const exclusions: NetlistReconciliationExclusion[] = [];
  const mismatches: NetlistReconciliationMismatch[] = [];
  const diagnostics: Diagnostic[] = [];

  const pushExclusion = (ref: string, reason: string, scope: "normal" | "ngspice" | "both"): void => {
    if (!exclusions.some((e) => e.ref === ref && e.scope === scope)) {
      exclusions.push({ ref, reason, scope });
    }
  };

  const irGroundNets = new Set<string>();
  for (const net of circuitIr.nets) {
    if (net.isGround || groundAliasSet.has(net.normalizedName.toUpperCase())) {
      irGroundNets.add(net.name.trim().toUpperCase());
      irGroundNets.add(net.normalizedName.trim().toUpperCase());
    }
  }

  const irCompByUpper = new Map<string, ComponentIR>();
  for (const comp of circuitIr.components) {
    irCompByUpper.set(normalizeRef(comp.ref), comp);
  }

  // 1. Parse and check Normal netlist export
  const normalParsed = parseNormalNetlist(input.normalNetlistText ?? "");
  const normalExported = !normalParsed.rawEmpty && (normalParsed.nets.size > 0 || normalParsed.components.size > 0);
  if (!normalExported) {
    const reason = input.normalExportError
      ? `Normal netlist export failed: ${input.normalExportError}`
      : "Normal netlist export is missing or empty.";
    mismatches.push({
      source: "normal",
      kind: "export-empty",
      message: reason,
    });
    diagnostics.push(
      createDiagnostic({
        code: "NETLIST_EXPORT_FAILED",
        severity: "error",
        stage: "reconcile",
        message: reason,
        suggestion:
          "Ensure a schematic page is open and consistent (waitForAllDocsConsistent) before exporting getNetlistFile.",
      })
    );
  }

  // 2. Parse and check Ngspice simulation netlist export
  const ngspiceParsed = parseNgspiceNetlist(input.ngspiceNetlistText ?? "");
  const ngspiceExported = !ngspiceParsed.rawEmpty && ngspiceParsed.elements.length > 0;
  if (!ngspiceExported) {
    if (requireNgspice) {
      const reason = input.ngspiceExportError
        ? `Ngspice simulation netlist export failed: ${input.ngspiceExportError}`
        : "Ngspice simulation netlist export is missing or empty.";
      mismatches.push({
        source: "ngspice",
        kind: "export-empty",
        message: reason,
      });
      diagnostics.push(
        createDiagnostic({
          code: "NETLIST_EXPORT_FAILED",
          severity: "error",
          stage: "reconcile",
          message: reason,
          suggestion:
            "Verify getSimulationNetlistFile(undefined, ESCH_SimulationNetlistType.NGSPICE) returns a non-empty Ngspice deck.",
        })
      );
    } else {
      diagnostics.push(
        createDiagnostic({
          code: "NETLIST_EXPORT_FAILED",
          severity: "info",
          stage: "reconcile",
          message:
            "Ngspice simulation netlist export returned empty (expected on standard non-simulation-mode PCB schematics); reconciled against normal EDA netlist.",
        })
      );
    }
  }

  // 3. Classify exclusions for Normal vs Ngspice scopes
  const normalExcludedRefs = new Set<string>();
  const ngspiceExcludedRefs = new Set<string>();

  for (const [upperRef, comp] of irCompByUpper.entries()) {
    if (callerExcluded.has(upperRef)) {
      normalExcludedRefs.add(upperRef);
      ngspiceExcludedRefs.add(upperRef);
      pushExclusion(comp.ref, "explicitly excluded by caller options", "both");
      continue;
    }
    if (isDnpComponent(comp)) {
      normalExcludedRefs.add(upperRef);
      ngspiceExcludedRefs.add(upperRef);
      pushExclusion(comp.ref, "DNP / non-populated component", "both");
      continue;
    }
    const nonSim = isNonSimulatableComponent(comp);
    if (nonSim.excluded) {
      ngspiceExcludedRefs.add(upperRef);
      if (normalExported && !normalParsed.components.has(upperRef)) {
        normalExcludedRefs.add(upperRef);
        pushExclusion(
          comp.ref,
          nonSim.reason ?? `mechanical / non-electrical component (${comp.kind})`,
          "both"
        );
      } else {
        pushExclusion(
          comp.ref,
          nonSim.reason ?? `non-simulatable component (${comp.kind})`,
          "ngspice"
        );
      }
      continue;
    }
    if (substitutionRefs.has(upperRef)) {
      ngspiceExcludedRefs.add(upperRef);
      pushExclusion(comp.ref, "substituted in SimSpec.substitutions", "ngspice");
    }
  }

  let comparedComponentCount = 0;
  let comparedNetCount = 0;

  // 4. Reconcile CircuitIR vs Normal netlist (exact normalized pin-set equivalence classes)
  if (normalExported) {
    const irNormalComps = new Map<string, ComponentIR>();
    for (const [upperRef, comp] of irCompByUpper.entries()) {
      if (!normalExcludedRefs.has(upperRef)) {
        irNormalComps.set(upperRef, comp);
      }
    }

    const extNormalComps = new Set<string>();
    for (const ref of normalParsed.components) {
      if (!normalExcludedRefs.has(ref)) {
        extNormalComps.add(ref);
      }
    }

    for (const [upperRef, comp] of irNormalComps.entries()) {
      if (!extNormalComps.has(upperRef)) {
        mismatches.push({
          source: "normal",
          kind: "missing-component",
          ref: comp.ref,
          message: `Component "${comp.ref}" exists in CircuitIR but is missing from normal netlist.`,
        });
      }
    }
    for (const extRef of extNormalComps) {
      if (!irNormalComps.has(extRef)) {
        mismatches.push({
          source: "normal",
          kind: "extra-component",
          ref: extRef,
          message: `Component "${extRef}" exists in normal netlist but is missing from CircuitIR.`,
        });
      }
    }

    const irPinToNet = new Map<string, string>();
    const irNetToPins = new Map<string, Set<string>>();
    for (const [upperRef, comp] of irNormalComps.entries()) {
      for (const pin of comp.pins) {
        if (pin.connection !== "connected" || !pin.netName) continue;
        const pinKey = `${upperRef}.${normalizePin(pin.pinNumber)}`;
        const netKey = resolveIrNetCanonicalKey(pin.netName, irGroundNets, groundAliasSet);
        irPinToNet.set(pinKey, netKey);
        let bucket = irNetToPins.get(netKey);
        if (!bucket) {
          bucket = new Set();
          irNetToPins.set(netKey, bucket);
        }
        bucket.add(pinKey);
      }
    }

    const extPinToNet = new Map<string, string>();
    const extNetToPins = new Map<string, Set<string>>();
    for (const [rawNetName, pins] of normalParsed.nets.entries()) {
      const netKey = normalizeNetKey(rawNetName, groundAliasSet);
      for (const p of pins) {
        if (normalExcludedRefs.has(p.ref) || !irNormalComps.has(p.ref)) continue;
        const pinKey = `${p.ref}.${p.pin}`;
        extPinToNet.set(pinKey, netKey);
        let bucket = extNetToPins.get(netKey);
        if (!bucket) {
          bucket = new Set();
          extNetToPins.set(netKey, bucket);
        }
        bucket.add(pinKey);
      }
    }

    const allPinKeys = new Set<string>([...irPinToNet.keys(), ...extPinToNet.keys()]);
    const reportedPinMismatches = new Set<string>();

    for (const pinKey of Array.from(allPinKeys).sort((a, b) => a.localeCompare(b))) {
      const irNet = irPinToNet.get(pinKey);
      const extNet = extPinToNet.get(pinKey);
      const [ref = "", pin = ""] = pinKey.split(".");

      // Ignore 1-pin unnamed dangling net if omitted by external netlist
      if (irNet !== undefined && extNet === undefined) {
        const irPeers = irNetToPins.get(irNet);
        if (irPeers && irPeers.size <= 1 && irNet.startsWith("NET_")) {
          continue;
        }
      }

      if ((irNet === "0") !== (extNet === "0")) {
        const dedupeKey = `normal:gnd:${pinKey}`;
        if (!reportedPinMismatches.has(dedupeKey)) {
          reportedPinMismatches.add(dedupeKey);
          mismatches.push({
            source: "normal",
            kind: "ground-mismatch",
            ref,
            pin,
            ...(irNet !== undefined ? { irNet } : {}),
            ...(extNet !== undefined ? { externalNet: extNet } : {}),
            message: `Ground mismatch on ${ref} pin ${pin}: CircuitIR net="${irNet ?? "(unconnected)"}" vs normal netlist net="${extNet ?? "(unconnected)"}".`,
          });
        }
        continue;
      }

      const irPeers = irNet !== undefined ? irNetToPins.get(irNet) ?? new Set<string>() : new Set<string>();
      const extPeers = extNet !== undefined ? extNetToPins.get(extNet) ?? new Set<string>() : new Set<string>();
      if (!setsEqual(irPeers, extPeers)) {
        const dedupeKey = `normal:pin:${pinKey}`;
        if (!reportedPinMismatches.has(dedupeKey)) {
          reportedPinMismatches.add(dedupeKey);
          const missingInExt = [...irPeers].filter((x) => !extPeers.has(x));
          const extraInExt = [...extPeers].filter((x) => !irPeers.has(x));
          mismatches.push({
            source: "normal",
            kind: "pin-net-mismatch",
            ref,
            pin,
            ...(irNet !== undefined ? { irNet } : {}),
            ...(extNet !== undefined ? { externalNet: extNet } : {}),
            message: `Pin-net connectivity mismatch on ${ref} pin ${pin} (IR="${irNet ?? "none"}" vs normal="${extNet ?? "none"}"): missing=[${missingInExt.join(", ")}], extra=[${extraInExt.join(", ")}].`,
          });
        }
      }
    }

    comparedComponentCount = Math.max(comparedComponentCount, irNormalComps.size);
    comparedNetCount = Math.max(comparedNetCount, irNetToPins.size);
  }

  // 5. Reconcile CircuitIR vs Ngspice simulation netlist
  if (ngspiceExported) {
    const matchedElements = new Map<string, ParsedSpiceElement>();
    for (const elem of ngspiceParsed.elements) {
      const upperElem = normalizeRef(elem.rawName);
      const irRef = resolveSpiceElementToIrRef(elem.rawName, irCompByUpper);
      if (irRef !== undefined) {
        if (!ngspiceExcludedRefs.has(irRef)) {
          matchedElements.set(irRef, elem);
        }
        continue;
      }
      const isDeclaredSource =
        specSourceNames.has(upperElem) ||
        (options.ignoreExtraSources === true && (elem.spiceType === "V" || elem.spiceType === "I"));
      if (isDeclaredSource) {
        pushExclusion(elem.rawName, "external simulation stimulus source", "ngspice");
        continue;
      }
      mismatches.push({
        source: "ngspice",
        kind: "extra-component",
        ref: elem.rawName,
        message: `Element "${elem.rawName}" exists in Ngspice netlist but has no matching component in CircuitIR.`,
      });
    }

    for (const [upperRef, comp] of irCompByUpper.entries()) {
      if (ngspiceExcludedRefs.has(upperRef)) continue;
      if (!matchedElements.has(upperRef)) {
        mismatches.push({
          source: "ngspice",
          kind: "missing-component",
          ref: comp.ref,
          message: `Component "${comp.ref}" exists in CircuitIR but is missing from Ngspice netlist.`,
        });
      }
    }

    // Build consistent net bijection irNet <-> spNet
    const irToSp = new Map<string, string>([["0", "0"]]);
    const spToIr = new Map<string, string>([["0", "0"]]);

    const tryBindNet = (irNet: string, spNet: string): boolean => {
      const curSp = irToSp.get(irNet);
      const curIr = spToIr.get(spNet);
      if (curSp !== undefined && curSp !== spNet) return false;
      if (curIr !== undefined && curIr !== irNet) return false;
      irToSp.set(irNet, spNet);
      spToIr.set(spNet, irNet);
      return true;
    };

    const isCompatibleBinding = (irNet: string, spNet: string): boolean => {
      const curSp = irToSp.get(irNet);
      const curIr = spToIr.get(spNet);
      if (curSp !== undefined && curSp !== spNet) return false;
      if (curIr !== undefined && curIr !== irNet) return false;
      return true;
    };

    // Pre-bind explicitly named nets that match identically (excluding auto-generated NET_* names)
    const allSpNets = new Set<string>();
    for (const elem of matchedElements.values()) {
      for (const n of elem.nodes) {
        allSpNets.add(normalizeNetKey(n, groundAliasSet));
      }
    }
    for (const net of circuitIr.nets) {
      const irKey = resolveIrNetCanonicalKey(net.name, irGroundNets, groundAliasSet);
      if (irKey !== "0" && !irKey.startsWith("NET_") && allSpNets.has(irKey)) {
        tryBindNet(irKey, irKey);
      }
    }

    interface TwoPinPending {
      readonly comp: ComponentIR;
      readonly irNets: readonly [string, string];
      readonly spNets: readonly [string, string];
      readonly pinNums: readonly [string, string];
    }
    const pendingTwoPins: TwoPinPending[] = [];

    for (const [upperRef, elem] of matchedElements.entries()) {
      const comp = irCompByUpper.get(upperRef)!;
      const orderedPins = sortComponentPinsForSpice(comp);
      const connectedPins = orderedPins.filter((p) => p.connection === "connected" && p.netName);

      const isSymmetricPassive =
        (comp.kind === "resistor" || comp.kind === "capacitor" || comp.kind === "inductor") &&
        connectedPins.length === 2 &&
        elem.nodes.length === 2;

      if (isSymmetricPassive) {
        const irA = resolveIrNetCanonicalKey(connectedPins[0]!.netName!, irGroundNets, groundAliasSet);
        const irB = resolveIrNetCanonicalKey(connectedPins[1]!.netName!, irGroundNets, groundAliasSet);
        const spA = normalizeNetKey(elem.nodes[0]!, groundAliasSet);
        const spB = normalizeNetKey(elem.nodes[1]!, groundAliasSet);
        pendingTwoPins.push({
          comp,
          irNets: [irA, irB],
          spNets: [spA, spB],
          pinNums: [connectedPins[0]!.pinNumber, connectedPins[1]!.pinNumber],
        });
        continue;
      }

      // Multi-pin or polarized component: match ordered pins directly
      const count = Math.min(orderedPins.length, elem.nodes.length);
      if (orderedPins.length !== elem.nodes.length && connectedPins.length !== elem.nodes.length) {
        mismatches.push({
          source: "ngspice",
          kind: "pin-net-mismatch",
          ref: comp.ref,
          message: `Pin count mismatch on "${comp.ref}": CircuitIR has ${orderedPins.length} pin(s) (${connectedPins.length} connected), Ngspice has ${elem.nodes.length} node(s).`,
        });
        continue;
      }

      const irPinsToMatch = orderedPins.length === elem.nodes.length ? orderedPins : connectedPins;
      for (let i = 0; i < count; i++) {
        const pin = irPinsToMatch[i]!;
        const spNet = normalizeNetKey(elem.nodes[i]!, groundAliasSet);
        const irNet = pin.netName
          ? resolveIrNetCanonicalKey(pin.netName, irGroundNets, groundAliasSet)
          : "";
        if (!irNet) continue;

        if ((irNet === "0") !== (spNet === "0")) {
          mismatches.push({
            source: "ngspice",
            kind: "ground-mismatch",
            ref: comp.ref,
            pin: pin.pinNumber,
            irNet,
            externalNet: spNet,
            message: `Ngspice ground mismatch on ${comp.ref} pin ${pin.pinNumber}: CircuitIR net="${irNet}" vs Ngspice node="${spNet}".`,
          });
          continue;
        }
        if (!tryBindNet(irNet, spNet)) {
          mismatches.push({
            source: "ngspice",
            kind: "pin-net-mismatch",
            ref: comp.ref,
            pin: pin.pinNumber,
            irNet,
            externalNet: spNet,
            message: `Ngspice connectivity mismatch on ${comp.ref} pin ${pin.pinNumber}: CircuitIR net="${irNet}" conflicts with Ngspice node="${spNet}" (mapped to "${irToSp.get(irNet) ?? spToIr.get(spNet) ?? "?"}").`,
          });
        }
      }
    }

    // Fixed-point resolution for 2-pin symmetric passives (allows swapped pin order while enforcing exact graph isomorphism)
    let remaining = pendingTwoPins;
    while (remaining.length > 0) {
      const nextRemaining: TwoPinPending[] = [];
      let progressed = false;

      for (const item of remaining) {
        const [irA, irB] = item.irNets;
        const [spA, spB] = item.spNets;

        const directOk =
          isCompatibleBinding(irA, spA) &&
          isCompatibleBinding(irB, spB) &&
          (irA === irB ? spA === spB : spA !== spB);
        const swappedOk =
          isCompatibleBinding(irA, spB) &&
          isCompatibleBinding(irB, spA) &&
          (irA === irB ? spA === spB : spA !== spB);

        if (!directOk && !swappedOk) {
          const isGndConflict = (irA === "0" || irB === "0") !== (spA === "0" || spB === "0");
          mismatches.push({
            source: "ngspice",
            kind: isGndConflict ? "ground-mismatch" : "pin-net-mismatch",
            ref: item.comp.ref,
            pin: `${item.pinNums[0]},${item.pinNums[1]}`,
            irNet: `${irA}/${irB}`,
            externalNet: `${spA}/${spB}`,
            message: `Ngspice connectivity mismatch on ${item.comp.ref}: CircuitIR nets {${irA}, ${irB}} cannot consistently map to Ngspice nodes {${spA}, ${spB}}.`,
          });
          progressed = true;
          continue;
        }

        if (directOk && !swappedOk) {
          tryBindNet(irA, spA);
          tryBindNet(irB, spB);
          progressed = true;
          continue;
        }

        if (!directOk && swappedOk) {
          tryBindNet(irA, spB);
          tryBindNet(irB, spA);
          progressed = true;
          continue;
        }

        // Both orientations currently possible: check if already fully bound identically
        if (irToSp.has(irA) && irToSp.has(irB)) {
          progressed = true;
          continue;
        }
        nextRemaining.push(item);
      }

      if (!progressed && nextRemaining.length > 0) {
        // Commit the first unconstrained passive directly and continue propagation
        const seed = nextRemaining.shift()!;
        tryBindNet(seed.irNets[0], seed.spNets[0]);
        tryBindNet(seed.irNets[1], seed.spNets[1]);
      }
      remaining = nextRemaining;
    }

    comparedComponentCount = Math.max(comparedComponentCount, matchedElements.size);
    comparedNetCount = Math.max(comparedNetCount, irToSp.size);
  }

  for (const mm of mismatches) {
    if (mm.kind === "export-empty") continue;
    diagnostics.push(
      createDiagnostic({
        code: "NETLIST_MISMATCH",
        severity: "error",
        stage: "reconcile",
        ...(mm.ref !== undefined ? { ref: mm.ref } : {}),
        ...(mm.irNet !== undefined ? { net: mm.irNet } : {}),
        message: mm.message,
        suggestion:
          "Resolve the schematic connectivity or pin-order discrepancy between static CircuitIR and EasyEDA Pro netlists before proceeding with writeback.",
        details: {
          source: mm.source,
          kind: mm.kind,
          ...(mm.pin !== undefined ? { pin: mm.pin } : {}),
          ...(mm.irNet !== undefined ? { irNet: mm.irNet } : {}),
          ...(mm.externalNet !== undefined ? { externalNet: mm.externalNet } : {}),
        },
      })
    );
  }

  return {
    ok: mismatches.length === 0 && diagnostics.every((d) => d.severity !== "error"),
    projectPath,
    ...(normalExported ? { normalFormat: input.normalNetlistFormat ?? normalParsed.format } : {}),
    normalExported,
    ngspiceExported,
    comparedComponentCount,
    comparedNetCount,
    groundAliases: Array.from(groundAliasSet).sort((a, b) => a.localeCompare(b)),
    exclusions,
    mismatches,
    diagnostics,
  };
}
