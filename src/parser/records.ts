import fs from "node:fs/promises";
import { createDiagnostic, hasErrorDiagnostics, type Diagnostic } from "../core/index.js";

export const VALID_DOCHEAD_TYPES = new Set<string>([
  "SCH",
  "SCH_PAGE",
  "PCB",
  "PANEL",
  "PANEL_LIB",
  "SYMBOL",
  "FOOTPRINT",
  "DEVICE",
  "BLOB",
  "INSTANCE",
  "CONFIG",
  "BOARD",
  "FONT",
  "VARIANT",
  "COMPONENT_GROUP",
  "COMPONENT_GROUP_DATA",
  "SIMULATION",
  "SIMULATION_SCH",
]);

export interface ParsedStreamRecord {
  readonly type: string;
  readonly id: string;
  readonly ticket: number;
  readonly client: string;
  readonly payload: Readonly<Record<string, unknown>> | unknown;
  readonly file: string;
  readonly line: number;
}

export interface StreamDocument {
  readonly docType: string;
  readonly uuid: string;
  readonly file: string;
  readonly docHeadLine: number;
  readonly headerMeta: Readonly<Record<string, unknown>>;
  readonly recordsByKey: Map<string, ParsedStreamRecord>;
  readonly tombstonesByKey: Map<string, { ticket: number; client: string }>;
}

export interface StreamParseResult {
  readonly ok: boolean;
  readonly file: string;
  readonly documents: readonly StreamDocument[];
  readonly diagnostics: readonly Diagnostic[];
}

interface RawRecordHeader {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly ticket?: unknown;
  readonly client?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareConflictClock(
  prev: { ticket: number; client: string } | undefined,
  next: { ticket: number; client: string }
): boolean {
  if (!prev) return true;
  if (next.ticket !== prev.ticket) return next.ticket > prev.ticket;
  if (next.client !== prev.client) return next.client > prev.client;
  return true;
}

function looksLikeDocHeadLine(line: string): boolean {
  return /"type"\s*:\s*"DOCHEAD"|\bDOCHEAD\b/.test(line);
}

/**
 * Parses an EasyEDA Pro `.esch2` / `.ecfg` DOCHEAD-segmented record stream into sub-documents.
 * Strictly validates DOCHEAD headers, JSON payloads, tombstones, and (ticket, client) conflict rules,
 * reporting exact POSIX relative file path and 1-based line number on any corruption.
 */
export function parseEsch2Stream(content: string, relativeFile: string): StreamParseResult {
  const normalizedFile = relativeFile.replace(/\\/g, "/");
  const cleanText = content.replace(/^\uFEFF/, "");
  const lines = cleanText.split(/\r?\n/);

  const documents: StreamDocument[] = [];
  const diagnostics: Diagnostic[] = [];

  let currentDoc: StreamDocument | null = null;
  let seenAnyNonEmpty = false;
  let inCorruptedSection = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const lineNumber = i + 1;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const isFirstRecord = !seenAnyNonEmpty;
    seenAnyNonEmpty = true;

    const sep = rawLine.indexOf("||");
    if (sep === -1) {
      const code = isFirstRecord || looksLikeDocHeadLine(rawLine) ? "CORRUPTED_DOCHEAD" : "MALFORMED_RECORD";
      diagnostics.push(
        createDiagnostic({
          code,
          severity: "error",
          stage: "parse",
          message:
            code === "CORRUPTED_DOCHEAD"
              ? `Corrupted DOCHEAD record in "${normalizedFile}" at line ${lineNumber}: missing "||" record delimiter.`
              : `Malformed stream record in "${normalizedFile}" at line ${lineNumber}: missing "||" record delimiter.`,
          suggestion: 'Expected EasyEDA Pro record syntax `{"type":"..."}||{...}|`.',
          location: { file: normalizedFile, line: lineNumber },
        })
      );
      if (code === "CORRUPTED_DOCHEAD") {
        currentDoc = null;
        inCorruptedSection = true;
      }
      continue;
    }

    const headerRaw = rawLine.slice(0, sep).trim();
    let headerParsed: unknown;
    try {
      headerParsed = JSON.parse(headerRaw);
    } catch (err) {
      const code = isFirstRecord || looksLikeDocHeadLine(rawLine) ? "CORRUPTED_DOCHEAD" : "MALFORMED_RECORD";
      diagnostics.push(
        createDiagnostic({
          code,
          severity: "error",
          stage: "parse",
          message:
            code === "CORRUPTED_DOCHEAD"
              ? `Corrupted DOCHEAD header JSON in "${normalizedFile}" at line ${lineNumber}: ${(err as Error).message}`
              : `Malformed record header JSON in "${normalizedFile}" at line ${lineNumber}: ${(err as Error).message}`,
          location: { file: normalizedFile, line: lineNumber },
        })
      );
      if (code === "CORRUPTED_DOCHEAD") {
        currentDoc = null;
        inCorruptedSection = true;
      }
      continue;
    }

    if (!isPlainObject(headerParsed)) {
      const code = isFirstRecord || looksLikeDocHeadLine(rawLine) ? "CORRUPTED_DOCHEAD" : "MALFORMED_RECORD";
      diagnostics.push(
        createDiagnostic({
          code,
          severity: "error",
          stage: "parse",
          message:
            code === "CORRUPTED_DOCHEAD"
              ? `Corrupted DOCHEAD header in "${normalizedFile}" at line ${lineNumber}: header must be a JSON object.`
              : `Malformed record header in "${normalizedFile}" at line ${lineNumber}: header must be a JSON object.`,
          location: { file: normalizedFile, line: lineNumber },
        })
      );
      if (code === "CORRUPTED_DOCHEAD") {
        currentDoc = null;
        inCorruptedSection = true;
      }
      continue;
    }

    const header = headerParsed as RawRecordHeader;
    const recordType = typeof header.type === "string" ? header.type.trim() : "";

    if (!recordType) {
      const code = isFirstRecord ? "CORRUPTED_DOCHEAD" : "MALFORMED_RECORD";
      diagnostics.push(
        createDiagnostic({
          code,
          severity: "error",
          stage: "parse",
          message: `Record header missing string "type" field in "${normalizedFile}" at line ${lineNumber}.`,
          location: { file: normalizedFile, line: lineNumber },
        })
      );
      if (isFirstRecord) {
        currentDoc = null;
        inCorruptedSection = true;
      }
      continue;
    }

    let bodyRaw = rawLine.slice(sep + 2);
    if (bodyRaw.endsWith("|")) {
      bodyRaw = bodyRaw.slice(0, -1);
    }

    if (recordType === "DOCHEAD") {
      inCorruptedSection = false;
      if (bodyRaw.trim().length === 0) {
        currentDoc = null;
        inCorruptedSection = true;
        diagnostics.push(
          createDiagnostic({
            code: "CORRUPTED_DOCHEAD",
            severity: "error",
            stage: "parse",
            message: `Corrupted DOCHEAD payload in "${normalizedFile}" at line ${lineNumber}: payload is empty.`,
            location: { file: normalizedFile, line: lineNumber },
          })
        );
        continue;
      }

      let headBody: unknown;
      try {
        headBody = JSON.parse(bodyRaw);
      } catch (err) {
        currentDoc = null;
        inCorruptedSection = true;
        diagnostics.push(
          createDiagnostic({
            code: "CORRUPTED_DOCHEAD",
            severity: "error",
            stage: "parse",
            message: `Corrupted DOCHEAD payload JSON in "${normalizedFile}" at line ${lineNumber}: ${(err as Error).message}`,
            suggestion: "Inspect the DOCHEAD line for truncated or invalid JSON.",
            location: { file: normalizedFile, line: lineNumber },
          })
        );
        continue;
      }

      if (!isPlainObject(headBody)) {
        currentDoc = null;
        inCorruptedSection = true;
        diagnostics.push(
          createDiagnostic({
            code: "CORRUPTED_DOCHEAD",
            severity: "error",
            stage: "parse",
            message: `Corrupted DOCHEAD payload in "${normalizedFile}" at line ${lineNumber}: payload must be a JSON object.`,
            location: { file: normalizedFile, line: lineNumber },
          })
        );
        continue;
      }

      const docType = typeof headBody.docType === "string" ? headBody.docType.trim() : "";
      const uuid = typeof headBody.uuid === "string" ? headBody.uuid.trim() : "";

      if (!docType || !uuid) {
        currentDoc = null;
        inCorruptedSection = true;
        diagnostics.push(
          createDiagnostic({
            code: "CORRUPTED_DOCHEAD",
            severity: "error",
            stage: "parse",
            message: `Corrupted DOCHEAD payload in "${normalizedFile}" at line ${lineNumber}: required "docType" and "uuid" must be non-empty strings.`,
            location: { file: normalizedFile, line: lineNumber },
          })
        );
        continue;
      }

      if (!VALID_DOCHEAD_TYPES.has(docType)) {
        currentDoc = null;
        inCorruptedSection = true;
        diagnostics.push(
          createDiagnostic({
            code: "CORRUPTED_DOCHEAD",
            severity: "error",
            stage: "parse",
            message: `Corrupted DOCHEAD in "${normalizedFile}" at line ${lineNumber}: unrecognized docType "${docType}".`,
            location: { file: normalizedFile, line: lineNumber },
            details: { docType, uuid },
          })
        );
        continue;
      }

      currentDoc = {
        docType,
        uuid,
        file: normalizedFile,
        docHeadLine: lineNumber,
        headerMeta: headBody,
        recordsByKey: new Map(),
        tombstonesByKey: new Map(),
      };
      documents.push(currentDoc);
      continue;
    }

    if (isFirstRecord) {
      inCorruptedSection = true;
      diagnostics.push(
        createDiagnostic({
          code: "CORRUPTED_DOCHEAD",
          severity: "error",
          stage: "parse",
          message: `First non-empty record in "${normalizedFile}" at line ${lineNumber} must be DOCHEAD, got "${recordType}".`,
          suggestion: "Ensure the file starts with a valid DOCHEAD record.",
          location: { file: normalizedFile, line: lineNumber },
        })
      );
      continue;
    }

    if (recordType === "DELETE_DOC") {
      const targetUuid = typeof header.id === "string" ? header.id : "";
      const idx = documents.findIndex((doc) => doc.uuid === targetUuid);
      if (idx !== -1) {
        documents.splice(idx, 1);
      }
      if (currentDoc?.uuid === targetUuid) {
        currentDoc = null;
      }
      continue;
    }

    if (!currentDoc) {
      if (!inCorruptedSection) {
        diagnostics.push(
          createDiagnostic({
            code: "MALFORMED_RECORD",
            severity: "error",
            stage: "parse",
            message: `Record "${recordType}" appears outside any active DOCHEAD section in "${normalizedFile}" at line ${lineNumber}.`,
            location: { file: normalizedFile, line: lineNumber },
          })
        );
      }
      continue;
    }

    const recordId = typeof header.id === "string" ? header.id : "";
    if (!recordId) {
      diagnostics.push(
        createDiagnostic({
          code: "MALFORMED_RECORD",
          severity: "error",
          stage: "parse",
          message: `Record "${recordType}" missing required string "id" in "${normalizedFile}" at line ${lineNumber}.`,
          location: { file: normalizedFile, line: lineNumber },
        })
      );
      continue;
    }

    const ticket = typeof header.ticket === "number" && Number.isFinite(header.ticket) ? header.ticket : 0;
    const client = typeof header.client === "string" ? header.client : "";
    const clock = { ticket, client };
    const key = `${recordType}::${recordId}`;

    // Tombstone deletion (`{"type":"ATTR",...}|||`)
    if (bodyRaw === "") {
      const prevRecord = currentDoc.recordsByKey.get(key);
      const prevTombstone = currentDoc.tombstonesByKey.get(key);
      const prevClock = prevRecord ?? prevTombstone;
      if (compareConflictClock(prevClock, clock)) {
        currentDoc.recordsByKey.delete(key);
        currentDoc.tombstonesByKey.set(key, clock);
      }
      continue;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyRaw);
    } catch (err) {
      diagnostics.push(
        createDiagnostic({
          code: "MALFORMED_RECORD",
          severity: "error",
          stage: "parse",
          message: `Malformed JSON payload for "${recordType}" (id="${recordId}") in "${normalizedFile}" at line ${lineNumber}: ${(err as Error).message}`,
          location: { file: normalizedFile, line: lineNumber },
        })
      );
      continue;
    }

    const prevRecord = currentDoc.recordsByKey.get(key);
    const prevTombstone = currentDoc.tombstonesByKey.get(key);
    if (prevTombstone && !compareConflictClock(prevTombstone, clock)) {
      continue;
    }
    if (compareConflictClock(prevRecord, clock)) {
      currentDoc.tombstonesByKey.delete(key);
      currentDoc.recordsByKey.set(key, {
        type: recordType,
        id: recordId,
        ticket,
        client,
        payload,
        file: normalizedFile,
        line: lineNumber,
      });
    }
  }

  if (!seenAnyNonEmpty) {
    diagnostics.push(
      createDiagnostic({
        code: "CORRUPTED_DOCHEAD",
        severity: "error",
        stage: "parse",
        message: `Stream file "${normalizedFile}" is empty; missing required DOCHEAD record.`,
        location: { file: normalizedFile, line: 1 },
      })
    );
  }

  return {
    ok: !hasErrorDiagnostics(diagnostics),
    file: normalizedFile,
    documents,
    diagnostics,
  };
}

/**
 * Reads a `.esch2` or `.ecfg` file from disk and parses its DOCHEAD record stream.
 */
export async function parseEsch2File(
  absolutePath: string,
  relativeFile: string
): Promise<StreamParseResult> {
  const normalizedFile = relativeFile.replace(/\\/g, "/");
  let content: string;
  try {
    content = await fs.readFile(absolutePath, "utf-8");
  } catch (err) {
    return {
      ok: false,
      file: normalizedFile,
      documents: [],
      diagnostics: [
        createDiagnostic({
          code: "MISSING_SCHEMATIC_FILE",
          severity: "error",
          stage: "parse",
          message: `Unable to read schematic stream file "${normalizedFile}": ${(err as Error).message}`,
          location: { file: normalizedFile },
        }),
      ],
    };
  }
  return parseEsch2Stream(content, normalizedFile);
}

/**
 * Returns all active (non-tombstoned) records of a given type inside a sub-document.
 */
export function recordsOfType(doc: StreamDocument, type: string): ParsedStreamRecord[] {
  const result: ParsedStreamRecord[] = [];
  for (const record of doc.recordsByKey.values()) {
    if (record.type === type) {
      result.push(record);
    }
  }
  result.sort((a, b) => a.line - b.line);
  return result;
}
