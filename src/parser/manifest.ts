import fs from "node:fs/promises";
import path from "node:path";
import { createDiagnostic, hasErrorDiagnostics, type Diagnostic } from "../core/index.js";

export interface DiscoveredSchematicSheet {
  readonly id: string;
  readonly name: string;
  readonly schematicName: string;
  readonly schematicUuid?: string;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly pageIndex: number;
}

export interface DiscoveredSchematicConfig {
  readonly schematicName: string;
  readonly absolutePath: string;
  readonly relativePath: string;
}

export interface LoadedManifest {
  readonly projectName: string;
  readonly rootDir: string;
  readonly manifestPath: string;
  readonly manifestRelativePath: string;
  readonly schematicNames: readonly string[];
  readonly configs: readonly DiscoveredSchematicConfig[];
  readonly sheets: readonly DiscoveredSchematicSheet[];
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface ManifestLoadResult {
  readonly ok: boolean;
  readonly manifest?: LoadedManifest;
  readonly diagnostics: readonly Diagnostic[];
}

interface RawManifestSchematic {
  readonly uuid?: unknown;
  readonly name?: unknown;
  readonly board?: unknown;
}

interface RawManifestSheet {
  readonly uuid?: unknown;
  readonly title?: unknown;
  readonly schematic_uuid?: unknown;
  readonly zIndex?: unknown;
}

interface RawManifestJson {
  readonly name?: unknown;
  readonly profile?: {
    readonly schematics?: Record<string, RawManifestSchematic>;
    readonly sheets?: Record<string, RawManifestSheet>;
  };
  readonly config?: {
    readonly settings?: Record<string, unknown>;
  };
}

/**
 * Converts a file path into a POSIX-style path relative to rootDir.
 */
export function toPosixRelative(rootDir: string, targetPath: string): string {
  const rel = path.relative(rootDir, targetPath);
  return rel.split(path.sep).join("/");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasUnsafePathSegment(name: string): boolean {
  return name.length === 0 || name === "." || name === ".." || /[\\/]/.test(name);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function collectFilesRecursive(dir: string, extension: string): Promise<string[]> {
  if (!(await pathExists(dir))) {
    return [];
  }
  const results: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFilesRecursive(full, extension)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(extension.toLowerCase())) {
      results.push(full);
    }
  }
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

/**
 * Resolves and loads an EasyEDA Pro `.eprj3` project manifest from either a `.eprj3` file path
 * or a project directory containing exactly one `.eprj3` manifest.
 */
export async function loadEprj3Manifest(inputPath: string): Promise<ManifestLoadResult> {
  const diagnostics: Diagnostic[] = [];
  const absInput = path.resolve(inputPath);

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(absInput);
  } catch {
    diagnostics.push(
      createDiagnostic({
        code: "MANIFEST_NOT_FOUND",
        severity: "error",
        stage: "manifest",
        message: `Project path not found: "${inputPath}".`,
        suggestion: "Pass an existing .eprj3 manifest file or a directory containing one .eprj3 manifest.",
        location: { file: inputPath.replace(/\\/g, "/") },
      })
    );
    return { ok: false, diagnostics };
  }

  let rootDir: string;
  let manifestPath: string;

  if (stat.isDirectory()) {
    rootDir = absInput;
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    const manifests = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".eprj3"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    if (manifests.length === 0) {
      diagnostics.push(
        createDiagnostic({
          code: "MANIFEST_NOT_FOUND",
          severity: "error",
          stage: "manifest",
          message: `No .eprj3 manifest file found in directory "${absInput}".`,
          suggestion: "Ensure the folder is an EasyEDA Pro .eprj3 project directory or pass the .eprj3 file path directly.",
          location: { file: "." },
        })
      );
      return { ok: false, diagnostics };
    }

    if (manifests.length > 1) {
      diagnostics.push(
        createDiagnostic({
          code: "AMBIGUOUS_MANIFEST",
          severity: "error",
          stage: "manifest",
          message: `Multiple .eprj3 manifest files found in directory (${manifests.join(", ")}); refusing to guess by folder name.`,
          suggestion: "Specify the exact .eprj3 manifest file path explicitly.",
          location: { file: "." },
          details: { candidates: manifests },
        })
      );
      return { ok: false, diagnostics };
    }

    const chosen = manifests[0]!;
    manifestPath = path.join(rootDir, chosen);
  } else if (stat.isFile()) {
    if (!absInput.toLowerCase().endsWith(".eprj3")) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_MANIFEST",
          severity: "error",
          stage: "manifest",
          message: `Input file "${path.basename(absInput)}" is not a .eprj3 manifest file.`,
          suggestion: "Provide a .eprj3 manifest file or a directory containing exactly one .eprj3 file.",
          location: { file: path.basename(absInput) },
        })
      );
      return { ok: false, diagnostics };
    }
    manifestPath = absInput;
    rootDir = path.dirname(manifestPath);
  } else {
    diagnostics.push(
      createDiagnostic({
        code: "MANIFEST_NOT_FOUND",
        severity: "error",
        stage: "manifest",
        message: `Input path "${inputPath}" is neither a file nor a directory.`,
        location: { file: inputPath.replace(/\\/g, "/") },
      })
    );
    return { ok: false, diagnostics };
  }

  const manifestRelativePath = toPosixRelative(rootDir, manifestPath);

  let rawText: string;
  try {
    rawText = await fs.readFile(manifestPath, "utf-8");
  } catch (err) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_MANIFEST",
        severity: "error",
        stage: "manifest",
        message: `Failed to read manifest "${manifestRelativePath}": ${(err as Error).message}`,
        location: { file: manifestRelativePath },
      })
    );
    return { ok: false, diagnostics };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  } catch (err) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_MANIFEST",
        severity: "error",
        stage: "manifest",
        message: `Invalid JSON in manifest "${manifestRelativePath}": ${(err as Error).message}`,
        suggestion: "Verify that the .eprj3 manifest file is valid UTF-8 JSON.",
        location: { file: manifestRelativePath },
      })
    );
    return { ok: false, diagnostics };
  }

  if (!isPlainObject(parsedJson)) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_MANIFEST",
        severity: "error",
        stage: "manifest",
        message: `Manifest "${manifestRelativePath}" must contain a JSON object.`,
        location: { file: manifestRelativePath },
      })
    );
    return { ok: false, diagnostics };
  }

  const manifestObj = parsedJson as RawManifestJson;
  const projectName =
    typeof manifestObj.name === "string" && manifestObj.name.trim().length > 0
      ? manifestObj.name.trim()
      : path.basename(manifestPath, path.extname(manifestPath));

  const schRoot = path.join(rootDir, "sch");
  const schematicMap = new Map<string, { uuid: string; name: string }>();
  const schematicNameSet = new Set<string>();

  if (manifestObj.profile && isPlainObject(manifestObj.profile)) {
    const rawSchematics = manifestObj.profile.schematics;
    if (rawSchematics !== undefined && isPlainObject(rawSchematics)) {
      for (const [key, entry] of Object.entries(rawSchematics)) {
        if (!isPlainObject(entry)) {
          diagnostics.push(
            createDiagnostic({
              code: "INVALID_MANIFEST",
              severity: "error",
              stage: "manifest",
              message: `Invalid profile.schematics["${key}"] entry in "${manifestRelativePath}".`,
              location: { file: manifestRelativePath },
            })
          );
          continue;
        }
        const schName = typeof entry.name === "string" ? entry.name.trim() : "";
        if (hasUnsafePathSegment(schName)) {
          diagnostics.push(
            createDiagnostic({
              code: "INVALID_MANIFEST",
              severity: "error",
              stage: "manifest",
              message: `Invalid schematic name "${schName}" in profile.schematics["${key}"].`,
              location: { file: manifestRelativePath },
            })
          );
          continue;
        }
        const uuid = typeof entry.uuid === "string" && entry.uuid.trim() ? entry.uuid.trim() : key;
        schematicMap.set(uuid, { uuid, name: schName });
        schematicMap.set(key, { uuid, name: schName });
        schematicNameSet.add(schName);
      }
    }
  }

  const sheets: DiscoveredSchematicSheet[] = [];
  const seenSheetPaths = new Set<string>();

  // 1. Resolve sheets explicitly declared in manifest.profile.sheets
  const rawSheets =
    manifestObj.profile && isPlainObject(manifestObj.profile) && isPlainObject(manifestObj.profile.sheets)
      ? manifestObj.profile.sheets
      : undefined;

  if (rawSheets) {
    interface DeclaredSheetEntry {
      id: string;
      title: string;
      schematicName: string;
      schematicUuid?: string;
      zIndex: number;
    }
    const declaredEntries: DeclaredSheetEntry[] = [];
    let fallbackOrder = 1;

    for (const [key, entry] of Object.entries(rawSheets)) {
      if (!isPlainObject(entry)) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_MANIFEST",
            severity: "error",
            stage: "manifest",
            message: `Invalid profile.sheets["${key}"] entry in "${manifestRelativePath}".`,
            location: { file: manifestRelativePath },
          })
        );
        continue;
      }
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      if (hasUnsafePathSegment(title)) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_MANIFEST",
            severity: "error",
            stage: "manifest",
            message: `Invalid sheet title "${title}" in profile.sheets["${key}"].`,
            location: { file: manifestRelativePath },
          })
        );
        continue;
      }
      const schUuid = typeof entry.schematic_uuid === "string" ? entry.schematic_uuid.trim() : "";
      const schInfo = schematicMap.get(schUuid);
      const schematicName =
        schInfo?.name ??
        (schematicNameSet.size === 1 ? Array.from(schematicNameSet)[0]! : "Schematic1");
      const zIndex = typeof entry.zIndex === "number" && Number.isFinite(entry.zIndex) ? entry.zIndex : fallbackOrder;
      fallbackOrder += 1;
      declaredEntries.push({
        id: typeof entry.uuid === "string" && entry.uuid.trim() ? entry.uuid.trim() : key,
        title,
        schematicName,
        ...(schUuid ? { schematicUuid: schUuid } : {}),
        zIndex,
      });
    }

    declaredEntries.sort((a, b) => {
      if (a.schematicName !== b.schematicName) return a.schematicName.localeCompare(b.schematicName);
      if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
      return a.title.localeCompare(b.title);
    });

    for (let i = 0; i < declaredEntries.length; i++) {
      const entry = declaredEntries[i]!;
      const expectedPath = path.join(schRoot, entry.schematicName, `${entry.title}.esch2`);
      const relativePath = toPosixRelative(rootDir, expectedPath);
      if (!(await pathExists(expectedPath))) {
        diagnostics.push(
          createDiagnostic({
            code: "MISSING_SCHEMATIC_FILE",
            severity: "error",
            stage: "manifest",
            message: `Declared schematic sheet file not found: "${relativePath}".`,
            suggestion: "Restore the missing .esch2 file or update profile.sheets in the .eprj3 manifest.",
            location: { file: relativePath },
          })
        );
        continue;
      }
      seenSheetPaths.add(relativePath.toLowerCase());
      schematicNameSet.add(entry.schematicName);
      sheets.push({
        id: entry.id,
        name: entry.title,
        schematicName: entry.schematicName,
        ...(entry.schematicUuid ? { schematicUuid: entry.schematicUuid } : {}),
        absolutePath: expectedPath,
        relativePath,
        pageIndex: entry.zIndex,
      });
    }
  }

  // 2. Discover any additional .esch2 files under sch/ not already listed in profile.sheets
  const discoveredEsch2 = await collectFilesRecursive(schRoot, ".esch2");
  for (const absFile of discoveredEsch2) {
    const relativePath = toPosixRelative(rootDir, absFile);
    if (seenSheetPaths.has(relativePath.toLowerCase())) {
      continue;
    }
    seenSheetPaths.add(relativePath.toLowerCase());
    const relFromSch = path.relative(schRoot, absFile).split(path.sep);
    const schematicName = relFromSch.length >= 2 ? relFromSch[0]! : "Schematic1";
    const sheetName = path.basename(absFile, path.extname(absFile));
    schematicNameSet.add(schematicName);
    sheets.push({
      id: `${schematicName}/${sheetName}`,
      name: sheetName,
      schematicName,
      absolutePath: absFile,
      relativePath,
      pageIndex: sheets.length + 1,
    });
  }

  // 3. Locate .ecfg schematic config files
  const configs: DiscoveredSchematicConfig[] = [];
  const discoveredEcfg = await collectFilesRecursive(schRoot, ".ecfg");
  for (const absCfg of discoveredEcfg) {
    const relativePath = toPosixRelative(rootDir, absCfg);
    const relFromSch = path.relative(schRoot, absCfg).split(path.sep);
    const schematicName = relFromSch.length >= 2 ? relFromSch[0]! : path.basename(absCfg, path.extname(absCfg));
    schematicNameSet.add(schematicName);
    configs.push({
      schematicName,
      absolutePath: absCfg,
      relativePath,
    });
  }

  if (sheets.length === 0 && !hasErrorDiagnostics(diagnostics)) {
    diagnostics.push(
      createDiagnostic({
        code: "MISSING_SCHEMATIC_FILE",
        severity: "error",
        stage: "manifest",
        message: `No .esch2 schematic sheet files found under "sch/" for project "${projectName}".`,
        suggestion: "Verify that schematic sheets exist under sch/<SchematicName>/<SheetName>.esch2.",
        location: { file: manifestRelativePath },
      })
    );
  }

  if (hasErrorDiagnostics(diagnostics)) {
    return { ok: false, diagnostics };
  }

  const settings =
    manifestObj.config && isPlainObject(manifestObj.config) && isPlainObject(manifestObj.config.settings)
      ? manifestObj.config.settings
      : {};

  return {
    ok: true,
    manifest: {
      projectName,
      rootDir,
      manifestPath,
      manifestRelativePath,
      schematicNames: Array.from(schematicNameSet).sort((a, b) => a.localeCompare(b)),
      configs,
      sheets,
      settings,
    },
    diagnostics,
  };
}
