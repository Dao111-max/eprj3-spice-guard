import { hasErrorDiagnostics, type CircuitIR, type Diagnostic } from "../core/index.js";
import { loadEprj3Manifest } from "./manifest.js";
import { parseEsch2File } from "./records.js";
import { buildCircuitIR, type ParsedSheetStreams } from "./topology.js";

export interface ParseEprj3ProjectResult {
  readonly ok: boolean;
  readonly circuitIr?: CircuitIR;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Parses an EasyEDA Pro `.eprj3` project (manifest file or folder containing exactly one `.eprj3` file)
 * into a readonly `CircuitIR` along with structured parse diagnostics.
 */
export async function parseEprj3Project(inputPath: string): Promise<ParseEprj3ProjectResult> {
  const manifestRes = await loadEprj3Manifest(inputPath);
  if (!manifestRes.ok || !manifestRes.manifest) {
    return {
      ok: false,
      diagnostics: manifestRes.diagnostics,
    };
  }

  const manifest = manifestRes.manifest;
  const diagnostics: Diagnostic[] = [...manifestRes.diagnostics];

  // Validate discovered .ecfg schematic config streams
  for (const cfg of manifest.configs) {
    const cfgStream = await parseEsch2File(cfg.absolutePath, cfg.relativePath);
    diagnostics.push(...cfgStream.diagnostics);
  }

  // Parse all discovered .esch2 sheet files
  const parsedSheets: ParsedSheetStreams[] = [];
  for (const sheet of manifest.sheets) {
    const sheetStream = await parseEsch2File(sheet.absolutePath, sheet.relativePath);
    diagnostics.push(...sheetStream.diagnostics);
    if (sheetStream.ok) {
      parsedSheets.push({ sheet, documents: sheetStream.documents });
    }
  }

  // Do not build a partial CircuitIR if fatal manifest or DOCHEAD/stream errors occurred
  if (hasErrorDiagnostics(diagnostics)) {
    return {
      ok: false,
      diagnostics,
    };
  }

  const circuitIr = buildCircuitIR(manifest, parsedSheets, diagnostics);
  return {
    ok: !hasErrorDiagnostics(circuitIr.diagnostics),
    circuitIr,
    diagnostics: circuitIr.diagnostics,
  };
}

export {
  parseComponentValue,
  parseEdaQuantity,
  parseMlccDielectric,
  parseSpiceQuantity,
  parseTempcoPpm,
  parseTolerance,
  type ComponentValueParseOptions,
  type ComponentValueParseResult,
  type QuantityParseError,
  type QuantityParseOptions,
  type QuantityParseResult,
} from "./units.js";

export {
  loadEprj3Manifest,
  toPosixRelative,
  type DiscoveredSchematicConfig,
  type DiscoveredSchematicSheet,
  type LoadedManifest,
  type ManifestLoadResult,
} from "./manifest.js";

export {
  VALID_DOCHEAD_TYPES,
  parseEsch2File,
  parseEsch2Stream,
  recordsOfType,
  type ParsedStreamRecord,
  type StreamDocument,
  type StreamParseResult,
} from "./records.js";

export {
  buildCircuitIR,
  isGroundNetName,
  isPowerNetName,
  roundCoord,
  transformLocalPoint,
  type ParsedSheetStreams,
} from "./topology.js";
