import { cp, lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { hashProjectFiles, computeProjectDigests } from "../app/analyze.js";
import {
  createDiagnostic,
  hasErrorDiagnostics,
  type ChangeSet,
  type ChangeSetEntry,
  type CircuitIR,
  type ComponentIR,
  type CopyWritebackItemResult,
  type CopyWritebackResult,
  type Diagnostic,
  type FormatValidateFileResult,
  type FormatValidateSummary,
  type NetlistReconciliationResult,
  type SimSpec,
} from "../core/index.js";
import { loadEprj3Manifest, parseEprj3Project, parseComponentValue } from "../parser/index.js";
import { reconcileNetlists } from "./compare.js";
import {
  formatValidateValueToFileResult,
  stripReservedComponentProperties,
  type EdaBridge,
  type EdaSourceIdentity,
} from "./lceda.js";

export interface ValidateCopyTargetResult {
  readonly ok: boolean;
  readonly resolvedTarget?: string;
  readonly originalRealPath?: string;
  readonly diagnostic?: Diagnostic;
}

export interface WriteChangeSetToCopyOptions {
  readonly outProjectDir: string;
  readonly confirm: boolean;
  readonly bridge: EdaBridge;
  readonly spec?: SimSpec;
  readonly blockOnFixedPartConflict?: boolean;
  readonly skipReconcile?: boolean;
  readonly requireNgspice?: boolean;
  readonly excludedRefs?: readonly string[];
  readonly headless?: boolean;
  readonly timeoutMs?: number;
}

function normalizePathForCompare(p: string): string {
  const normalized = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSameOrSubPath(parentPath: string, candidatePath: string): boolean {
  const parent = normalizePathForCompare(parentPath);
  const candidate = normalizePathForCompare(candidatePath);
  if (parent === candidate) return true;
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolves the canonical path of a non-existent target by realpath-ing its deepest existing ancestor
 * (detecting symlinks and Windows junctions anywhere along the parent chain).
 */
async function resolveCanonicalFuturePath(targetPath: string): Promise<{
  readonly canonicalPath: string;
  readonly ancestorSymlinkDetected: boolean;
}> {
  const absTarget = resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = absTarget;
  let ancestorSymlinkDetected = false;

  while (true) {
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) {
        ancestorSymlinkDetected = true;
      }
      const realBase = await realpath(cursor);
      const canonicalPath =
        missingSegments.length > 0 ? join(realBase, ...missingSegments.reverse()) : realBase;
      return { canonicalPath, ancestorSymlinkDetected };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw err;
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return { canonicalPath: absTarget, ancestorSymlinkDetected };
      }
      missingSegments.push(cursor.slice(parent.length).replace(/^[\\/]+/, ""));
      cursor = parent;
    }
  }
}

/**
 * Validates that an isolated copy destination path is strictly safe:
 * - Must not already exist (file, directory, symlink, or Windows junction)
 * - Must not equal or resolve through symlink/junction to the original project directory
 * - Must not be a subdirectory inside the original project directory
 * - Must not be a parent directory containing the original project directory
 */
export async function validateCopyTargetPath(
  originalProjectDir: string,
  targetCopyDir: string
): Promise<ValidateCopyTargetResult> {
  const trimmed = targetCopyDir.trim();
  if (!trimmed) {
    return {
      ok: false,
      diagnostic: createDiagnostic({
        code: "UNSAFE_WRITE_TARGET",
        severity: "error",
        stage: "writeback",
        message: "Copy target directory path must be a non-empty path.",
        suggestion: "Specify a brand-new isolated directory outside the original .eprj3 folder.",
      }),
    };
  }

  let originalRealPath: string;
  try {
    originalRealPath = await realpath(resolve(originalProjectDir));
  } catch (err) {
    return {
      ok: false,
      diagnostic: createDiagnostic({
        code: "UNSAFE_WRITE_TARGET",
        severity: "error",
        stage: "writeback",
        message: `Original project directory could not be resolved: ${(err as Error).message}`,
      }),
    };
  }

  const absTarget = resolve(trimmed);

  // Reject any pre-existing path (including files, directories, symlinks, and Windows junctions)
  let targetExists = false;
  let targetIsLink = false;
  try {
    const st = await lstat(absTarget);
    targetExists = true;
    targetIsLink = st.isSymbolicLink();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return {
        ok: false,
        diagnostic: createDiagnostic({
          code: "UNSAFE_WRITE_TARGET",
          severity: "error",
          stage: "writeback",
          message: `Cannot inspect target directory "${trimmed}": ${(err as Error).message}`,
        }),
      };
    }
  }

  if (targetExists) {
    let pointsToOriginal = false;
    try {
      const targetReal = await realpath(absTarget);
      pointsToOriginal =
        isSameOrSubPath(originalRealPath, targetReal) ||
        isSameOrSubPath(targetReal, originalRealPath);
    } catch {
      // Broken symlink/junction still rejected as pre-existing
    }

    return {
      ok: false,
      diagnostic: createDiagnostic({
        code: "UNSAFE_WRITE_TARGET",
        severity: "error",
        stage: "writeback",
        message: pointsToOriginal
          ? `Refusing to write to "${trimmed}": target ${
              targetIsLink ? "symlink/junction points back to" : "overlaps"
            } the original project directory.`
          : `Refusing to write to existing target "${trimmed}": copy destination must be a new, non-existent directory.`,
        suggestion:
          "Choose a brand-new directory path outside the original project directory.",
        details: {
          targetPath: absTarget,
          originalPath: originalRealPath,
          targetExists: true,
          targetIsLink,
          pointsToOriginal,
        },
      }),
    };
  }

  // Check logical & symlink/junction-resolved ancestor path against original project directory
  const { canonicalPath, ancestorSymlinkDetected } = await resolveCanonicalFuturePath(absTarget);

  if (
    isSameOrSubPath(originalRealPath, absTarget) ||
    isSameOrSubPath(originalRealPath, canonicalPath)
  ) {
    return {
      ok: false,
      diagnostic: createDiagnostic({
        code: "UNSAFE_WRITE_TARGET",
        severity: "error",
        stage: "writeback",
        message: `Refusing to write to "${trimmed}": target resolves ${
          ancestorSymlinkDetected ? "through a symlink/junction " : ""
        }into or onto the original project directory ("${originalRealPath}").`,
        suggestion: "Select a new directory strictly outside the original .eprj3 project folder.",
        details: {
          targetPath: absTarget,
          canonicalTargetPath: canonicalPath,
          originalPath: originalRealPath,
          ancestorSymlinkDetected,
        },
      }),
    };
  }

  if (
    isSameOrSubPath(absTarget, originalRealPath) ||
    isSameOrSubPath(canonicalPath, originalRealPath)
  ) {
    return {
      ok: false,
      diagnostic: createDiagnostic({
        code: "UNSAFE_WRITE_TARGET",
        severity: "error",
        stage: "writeback",
        message: `Refusing to write to "${trimmed}": target directory is an ancestor of the original project directory.`,
        suggestion: "Select a separate sibling or temporary directory for the isolated copy.",
      }),
    };
  }

  return {
    ok: true,
    resolvedTarget: absTarget,
    originalRealPath,
  };
}

function hashesEqual(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
): boolean {
  const beforeKeys = Object.keys(before);
  const afterKeys = Object.keys(after);
  if (beforeKeys.length !== afterKeys.length) return false;
  for (const key of beforeKeys) {
    if (before[key] !== after[key]) return false;
  }
  return true;
}

function detectFixedPartBinding(attrs: Readonly<Record<string, string>>): {
  readonly hasFixedPart: boolean;
  readonly lcscPart?: string;
  readonly manufacturerPart?: string;
  readonly partName?: string;
} {
  const lcscPart = (
    attrs["Supplier Part"] ??
    attrs["LCSC Part"] ??
    attrs["LCSC"] ??
    ""
  ).trim();
  const manufacturerPart = (
    attrs["Manufacturer Part"] ??
    attrs["MPN"] ??
    ""
  ).trim();
  const partName = (attrs["LCSC Part Name"] ?? "").trim();

  const hasFixedPart = lcscPart.length > 0 || manufacturerPart.length > 0 || partName.length > 0;
  return {
    hasFixedPart,
    ...(lcscPart ? { lcscPart } : {}),
    ...(manufacturerPart ? { manufacturerPart } : {}),
    ...(partName ? { partName } : {}),
  };
}

function valuesMatch(
  rawActual: string | undefined,
  expectedRaw: string,
  expectedNumeric: number,
  kind: ComponentIR["kind"]
): boolean {
  if (rawActual === undefined) return true;
  const trimmedActual = rawActual.trim();
  if (trimmedActual === expectedRaw.trim()) return true;
  if (trimmedActual.toLowerCase() === expectedRaw.trim().toLowerCase()) return true;
  const parsed = parseComponentValue(trimmedActual, { kind });
  if (parsed.ok && parsed.quantity !== undefined && expectedNumeric > 0) {
    const rel = Math.abs(parsed.quantity.value - expectedNumeric) / expectedNumeric;
    return rel <= 1e-3;
  }
  return false;
}

function buildNetPartitionMap(ir: CircuitIR): Map<string, Set<string>> {
  const pinToPeers = new Map<string, Set<string>>();
  for (const net of ir.nets) {
    const pinKeys = new Set<string>(
      net.pins.map((p) => `${p.ref.trim().toUpperCase()}.${p.pinNumber.trim().toUpperCase()}`)
    );
    for (const pk of pinKeys) {
      pinToPeers.set(pk, pinKeys);
    }
  }
  return pinToPeers;
}

function verifyTopologyUnchanged(beforeIr: CircuitIR, afterIr: CircuitIR): string | undefined {
  const beforeMap = buildNetPartitionMap(beforeIr);
  const afterMap = buildNetPartitionMap(afterIr);
  if (beforeMap.size !== afterMap.size) {
    return `Connected pin count changed after writeback (${beforeMap.size} -> ${afterMap.size}).`;
  }
  for (const [pinKey, beforePeers] of beforeMap.entries()) {
    const afterPeers = afterMap.get(pinKey);
    if (!afterPeers || afterPeers.size !== beforePeers.size) {
      return `Net connectivity changed on pin ${pinKey}.`;
    }
    for (const peer of beforePeers) {
      if (!afterPeers.has(peer)) {
        return `Net connectivity changed on pin ${pinKey} (missing peer ${peer}).`;
      }
    }
  }
  return undefined;
}

function resolveComponentIdentity(
  entry: ChangeSetEntry,
  comp: ComponentIR,
  ir: CircuitIR,
  projectId: string,
  schematics: readonly {
    readonly uuid: string;
    readonly name: string;
    readonly pages: readonly { readonly uuid: string; readonly name: string }[];
  }[]
): EdaSourceIdentity | undefined {
  const sheet =
    ir.project.sheets.find((s) => s.id === comp.sheetId) ??
    ir.project.sheets.find((s) => s.name === comp.sheetName) ??
    (entry.sheetName ? ir.project.sheets.find((s) => s.name === entry.sheetName) : undefined);

  const expectedSchName = sheet?.schematicName;
  const expectedPageName = sheet?.name ?? comp.sheetName;

  if (expectedSchName && expectedPageName) {
    const matchedSch = schematics.find(
      (s) => s.name.toLowerCase() === expectedSchName.toLowerCase()
    );
    const matchedPage = matchedSch?.pages.find(
      (p) =>
        p.name.toLowerCase() === expectedPageName.toLowerCase() ||
        (sheet?.id !== undefined && p.uuid === sheet.id)
    );
    if (matchedSch && matchedPage) {
      return {
        projectId,
        schematicName: matchedSch.name,
        pageName: matchedPage.name,
      };
    }
  }

  for (const sch of schematics) {
    for (const page of sch.pages) {
      if (
        (sheet?.id !== undefined && page.uuid === sheet.id) ||
        page.name.toLowerCase() === expectedPageName.toLowerCase()
      ) {
        return {
          projectId,
          schematicName: sch.name,
          pageName: page.name,
        };
      }
    }
  }

  const fallbackSch = schematics[0];
  const fallbackPage = fallbackSch?.pages[0];
  if (fallbackSch && fallbackPage) {
    return {
      projectId,
      schematicName: fallbackSch.name,
      pageName: fallbackPage.name,
    };
  }
  return undefined;
}

/**
 * Safely applies a `ChangeSet` to a brand-new isolated copy of an `.eprj3` project via `EdaBridge`.
 * Strictly enforces path safety, original SHA-256 immutability, inputDigest/value drift checks,
 * pre-write netlist reconciliation, reserved-key stripping, fixed-part conflict handling,
 * async wait barriers (`waitForPersistReady` + `waitForAllDocsConsistent`), `format validate` 0-Error gate,
 * and independent post-write disk re-parse verification.
 */
export async function writeChangeSetToCopy(
  originalProjectPath: string,
  changeSet: ChangeSet,
  options: WriteChangeSetToCopyOptions
): Promise<CopyWritebackResult> {
  const diagnostics: Diagnostic[] = [];
  const items: CopyWritebackItemResult[] = [];

  const failEarly = (overrides?: Partial<CopyWritebackResult>): CopyWritebackResult => ({
    ok: false,
    originalProjectPath,
    inputDigest: changeSet.inputDigest,
    originalUnchanged: true,
    items,
    persistReady: false,
    docsConsistent: false,
    diskReparseVerified: false,
    diagnostics,
    ...overrides,
  });

  // 0. Require explicit confirmation & non-empty ChangeSet
  if (options.confirm !== true) {
    diagnostics.push(
      createDiagnostic({
        code: "UNSAFE_WRITE_TARGET",
        severity: "error",
        stage: "writeback",
        message: "Writeback refused: explicit user confirmation (`confirm: true` / `--confirm`) is required.",
        suggestion: "Preview the ChangeSet first, then re-run with `--out-project <copy> --confirm`.",
      })
    );
    return failEarly();
  }

  if (changeSet.changes.length === 0) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "writeback",
        message: "ChangeSet contains no component value changes to write.",
      })
    );
    return failEarly();
  }

  // 1. Load original project manifest, hash files, and parse original CircuitIR
  const origManifestRes = await loadEprj3Manifest(originalProjectPath);
  if (!origManifestRes.ok || !origManifestRes.manifest) {
    diagnostics.push(...origManifestRes.diagnostics);
    return failEarly();
  }
  const origManifest = origManifestRes.manifest;
  const originalHashesBefore = await hashProjectFiles(origManifest);

  const origParse = await parseEprj3Project(origManifest.manifestPath);
  if (!origParse.ok || !origParse.circuitIr) {
    diagnostics.push(...origParse.diagnostics);
    return failEarly({ originalHashesBefore });
  }
  const origIr = origParse.circuitIr;

  // 2. Verify inputDigest drift before touching disk or bridge
  if (options.spec !== undefined) {
    const currentDigests = await computeProjectDigests(origManifest, options.spec);
    if (currentDigests.inputDigest !== changeSet.inputDigest) {
      diagnostics.push(
        createDiagnostic({
          code: "INPUT_DRIFT_DETECTED",
          severity: "error",
          stage: "writeback",
          message: `Project/spec inputDigest drifted (expected "${changeSet.inputDigest}", current "${currentDigests.inputDigest}").`,
          suggestion: "Re-run analysis and generate a fresh ChangeSet before applying writeback.",
          details: {
            expectedInputDigest: changeSet.inputDigest,
            actualInputDigest: currentDigests.inputDigest,
          },
        })
      );
      return failEarly({ originalHashesBefore });
    }
  }

  // 3. Validate target copy directory safety (rejects original, symlinks/junctions, subdirs, existing dirs)
  const targetCheck = await validateCopyTargetPath(origManifest.rootDir, options.outProjectDir);
  if (!targetCheck.ok || !targetCheck.resolvedTarget || !targetCheck.originalRealPath) {
    if (targetCheck.diagnostic) diagnostics.push(targetCheck.diagnostic);
    return failEarly({ originalHashesBefore });
  }
  const resolvedCopyDir = targetCheck.resolvedTarget;
  const originalRealPath = targetCheck.originalRealPath;

  // 4. Pre-validate every ChangeSetEntry against original CircuitIR (identity, value drift, fixed-part conflict)
  const origCompByRefLower = new Map<string, ComponentIR>();
  for (const comp of origIr.components) {
    origCompByRefLower.set(comp.ref.trim().toLowerCase(), comp);
  }

  const resolvedTargets: Array<{
    readonly entry: ChangeSetEntry;
    readonly comp: ComponentIR;
    readonly fixedPart: ReturnType<typeof detectFixedPartBinding>;
  }> = [];

  for (const entry of changeSet.changes) {
    const comp = origCompByRefLower.get(entry.ref.trim().toLowerCase());
    if (!comp) {
      diagnostics.push(
        createDiagnostic({
          code: "INPUT_DRIFT_DETECTED",
          severity: "error",
          stage: "writeback",
          ref: entry.ref,
          message: `Target component "${entry.ref}" in ChangeSet no longer exists in original schematic.`,
        })
      );
      return failEarly({ originalHashesBefore });
    }
    if (entry.uniqueId && comp.uniqueId && comp.uniqueId !== entry.uniqueId) {
      diagnostics.push(
        createDiagnostic({
          code: "INPUT_DRIFT_DETECTED",
          severity: "error",
          stage: "writeback",
          ref: entry.ref,
          message: `Component "${entry.ref}" Unique ID drifted (expected "${entry.uniqueId}", found "${comp.uniqueId}").`,
        })
      );
      return failEarly({ originalHashesBefore });
    }
    if (!valuesMatch(comp.valueRaw, entry.originalRaw, entry.originalValue, comp.kind)) {
      diagnostics.push(
        createDiagnostic({
          code: "INPUT_DRIFT_DETECTED",
          severity: "error",
          stage: "writeback",
          ref: entry.ref,
          message: `Component "${entry.ref}" Value drifted before writeback (expected "${entry.originalRaw}", found "${comp.valueRaw}").`,
        })
      );
      return failEarly({ originalHashesBefore });
    }

    const fixedPart = detectFixedPartBinding(comp.attributes);
    if (fixedPart.hasFixedPart) {
      const partLabel = [fixedPart.lcscPart, fixedPart.manufacturerPart]
        .filter(Boolean)
        .join(" / ");
      if (options.blockOnFixedPartConflict === true) {
        diagnostics.push(
          createDiagnostic({
            code: "FIXED_PART_VALUE_CONFLICT",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            location: comp.source,
            message: `Blocked automatic Value update on "${entry.ref}" (${entry.originalRaw} -> ${entry.candidateFormatted}) because it is bound to fixed-value part (${partLabel}).`,
            suggestion:
              "Replace the component using SCH_SourcePrimitiveComponent.replace for production BOM alignment, or omit --strict-part-match to update Value on the simulation copy with a BOM mismatch warning.",
            details: {
              lcscPart: fixedPart.lcscPart,
              manufacturerPart: fixedPart.manufacturerPart,
              partName: fixedPart.partName,
            },
          })
        );
        return failEarly({ originalHashesBefore });
      }
      diagnostics.push(
        createDiagnostic({
          code: "FIXED_PART_VALUE_CONFLICT",
          severity: "warning",
          stage: "writeback",
          ref: entry.ref,
          location: comp.source,
          message: `Component "${entry.ref}" Value updated (${entry.originalRaw} -> ${entry.candidateFormatted}) while bound to fixed-value part (${partLabel}); 值已更新、料号需同步核对。`,
          suggestion:
            "All existing non-Value attributes (including Supplier Part / Manufacturer Part) were preserved untouched; select a matching LCSC part via SCH_SourcePrimitiveComponent.replace before PCB/BOM ordering.",
          details: {
            lcscPart: fixedPart.lcscPart,
            manufacturerPart: fixedPart.manufacturerPart,
            partName: fixedPart.partName,
          },
        })
      );
    }

    resolvedTargets.push({ entry, comp, fixedPart });
  }

  // 5. Probe EDA bridge BEFORE creating copy on disk so degraded offline mode leaves zero writes
  const doctor = await options.bridge.probeDoctor();
  if (!doctor.available || doctor.versionSupported === false || doctor.versionMatch === false) {
    const reason = !doctor.available
      ? doctor.error ?? "JLCEDA Pro / EasyEDA Pro desktop CLI is not installed or unavailable."
      : doctor.versionSupported === false
        ? `Detected EDA CLI version (${doctor.version ?? "unknown"}) does not meet minimum Source API requirement.`
        : "EDA CLI version does not match running editor bridge version.";
    diagnostics.push(
      createDiagnostic({
        code: "EDA_CLIENT_UNAVAILABLE",
        severity: "warning",
        stage: "writeback",
        message: `${reason} Degrading gracefully to read-only ChangeSet preview (zero files written).`,
        suggestion:
          "Install/start JLCEDA Pro / EasyEDA Pro v4.1.118+ on desktop to apply copy writeback, or apply the ChangeSet manually.",
        details: { doctor },
      })
    );
    return failEarly({ degraded: true, originalHashesBefore });
  }

  // 6. Create isolated copy of the project directory
  try {
    await cp(origManifest.rootDir, resolvedCopyDir, {
      recursive: true,
      errorOnExist: true,
      force: false,
      dereference: false,
    });
  } catch (err) {
    diagnostics.push(
      createDiagnostic({
        code: "UNSAFE_WRITE_TARGET",
        severity: "error",
        stage: "writeback",
        message: `Failed to copy original project to "${resolvedCopyDir}": ${(err as Error).message}`,
      })
    );
    return failEarly({ originalHashesBefore });
  }

  const copyManifestPath = join(resolvedCopyDir, origManifest.manifestRelativePath);
  const copyManifestRes = await loadEprj3Manifest(copyManifestPath);
  if (!copyManifestRes.ok || !copyManifestRes.manifest) {
    diagnostics.push(...copyManifestRes.diagnostics);
    return failEarly({
      copyProjectPath: resolvedCopyDir,
      copyManifestPath,
      originalHashesBefore,
    });
  }
  const copyManifest = copyManifestRes.manifest;

  let sessionId: string | undefined;
  let reconciliation: NetlistReconciliationResult | undefined;
  let persistReady = false;
  let docsConsistent = false;
  let formatValidate: FormatValidateSummary | undefined;
  let diskReparseVerified = false;
  const expectedPreservedByRef = new Map<string, Record<string, string>>();

  try {
    // 7. Open isolated copy session and verify it does NOT point to original
    const openEnv = await options.bridge.openProject(copyManifestPath, {
      headless: options.headless ?? true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!openEnv.ok || !openEnv.value?.sessionId) {
      diagnostics.push(
        createDiagnostic({
          code: "EDA_BRIDGE_ERROR",
          severity: "error",
          stage: "writeback",
          message: openEnv.ok
            ? "EDA bridge openProject succeeded without returning a sessionId."
            : `Failed to open isolated project copy in EDA bridge (${openEnv.error.code}): ${openEnv.error.message}`,
        })
      );
      return failEarly({
        copyProjectPath: resolvedCopyDir,
        copyManifestPath,
        originalHashesBefore,
      });
    }
    sessionId = String(openEnv.value.sessionId);

    if (openEnv.value.path && isSameOrSubPath(originalRealPath, openEnv.value.path)) {
      diagnostics.push(
        createDiagnostic({
          code: "UNSAFE_WRITE_TARGET",
          severity: "error",
          stage: "writeback",
          message: `Opened EDA session path "${openEnv.value.path}" points to the original project directory; aborting immediately with zero writes.`,
        })
      );
      return failEarly({
        copyProjectPath: resolvedCopyDir,
        copyManifestPath,
        originalHashesBefore,
      });
    }

    // 8. Fetch project context & activate first schematic page for canvas-backed operations
    const ctxEnv = await options.bridge.getProjectContext(sessionId, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!ctxEnv.ok || !ctxEnv.value?.projectId) {
      diagnostics.push(
        createDiagnostic({
          code: "EDA_BRIDGE_ERROR",
          severity: "error",
          stage: "writeback",
          message: ctxEnv.ok
            ? "EDA bridge returned empty project context."
            : `Failed to read project context (${ctxEnv.error.code}): ${ctxEnv.error.message}`,
        })
      );
      return failEarly({
        copyProjectPath: resolvedCopyDir,
        copyManifestPath,
        originalHashesBefore,
      });
    }
    const projectCtx = ctxEnv.value;
    const firstPageUuid = projectCtx.schematics[0]?.pages[0]?.uuid;

    if (firstPageUuid) {
      const actEnv = await options.bridge.activateSchematicPage(sessionId, firstPageUuid, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (!actEnv.ok || !actEnv.value?.ready) {
        diagnostics.push(
          createDiagnostic({
            code: "EDA_BRIDGE_ERROR",
            severity: "warning",
            stage: "writeback",
            message: actEnv.ok
              ? `Schematic page "${firstPageUuid}" did not report ready after openDocument.`
              : `activateSchematicPage failed (${actEnv.error.code}): ${actEnv.error.message}`,
          })
        );
      }
    }

    // 9. Pre-writeback netlist reconciliation on the isolated copy
    if (options.skipReconcile !== true) {
      const preConsistent = await options.bridge.waitForAllDocsConsistent(sessionId, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (!preConsistent.ok || !preConsistent.value?.ok) {
        diagnostics.push(
          createDiagnostic({
            code: "PERSIST_WAIT_FAILED",
            severity: "error",
            stage: "reconcile",
            message: preConsistent.ok
              ? `Pre-reconciliation waitForAllDocsConsistent failed (timeout=${String(
                  preConsistent.value.timeout
                )}).`
              : `Pre-reconciliation waitForAllDocsConsistent CLI error (${preConsistent.error.code}): ${preConsistent.error.message}`,
          })
        );
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
        });
      }

      const exportedEnv = await options.bridge.exportNetlists(sessionId, {
        normalType: "Protel2",
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (!exportedEnv.ok) {
        diagnostics.push(
          createDiagnostic({
            code: "NETLIST_EXPORT_FAILED",
            severity: "error",
            stage: "reconcile",
            message: `Failed to export netlists from EDA bridge (${exportedEnv.error.code}): ${exportedEnv.error.message}`,
          })
        );
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
        });
      }

      reconciliation = reconcileNetlists(
        {
          circuitIr: origIr,
          projectPath: copyManifestPath,
          ...(exportedEnv.value.normal?.text !== undefined
            ? { normalNetlistText: exportedEnv.value.normal.text }
            : {}),
          ...(exportedEnv.value.normal?.format !== undefined
            ? { normalNetlistFormat: exportedEnv.value.normal.format }
            : {}),
          ...(exportedEnv.value.ngspice?.text !== undefined
            ? { ngspiceNetlistText: exportedEnv.value.ngspice.text }
            : {}),
          ...(exportedEnv.value.normalError !== undefined
            ? { normalExportError: exportedEnv.value.normalError }
            : {}),
          ...(exportedEnv.value.ngspiceError !== undefined
            ? { ngspiceExportError: exportedEnv.value.ngspiceError }
            : {}),
        },
        {
          ...(options.spec !== undefined ? { spec: options.spec } : {}),
          ...(options.excludedRefs !== undefined ? { excludedRefs: options.excludedRefs } : {}),
          ...(options.requireNgspice !== undefined ? { requireNgspice: options.requireNgspice } : {}),
        }
      );

      if (!reconciliation.ok) {
        diagnostics.push(...reconciliation.diagnostics);
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
          reconciliation,
        });
      }
    }

    // 10. Apply approved Value updates safely (get -> verify -> strip reserved -> preserve non-Value -> update)
    for (const target of resolvedTargets) {
      const { entry, comp, fixedPart } = target;
      const identity = resolveComponentIdentity(
        entry,
        comp,
        origIr,
        projectCtx.projectId,
        projectCtx.schematics
      );
      if (!identity) {
        diagnostics.push(
          createDiagnostic({
            code: "EDA_BRIDGE_ERROR",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            message: `Could not resolve (projectId, schematicName, pageName) identity for component "${entry.ref}".`,
          })
        );
        items.push({
          ref: entry.ref,
          uniqueId: entry.uniqueId,
          property: "Value",
          originalRaw: entry.originalRaw,
          candidateFormatted: entry.candidateFormatted,
          applied: false,
          errorMessage: "Unable to resolve schematic/page identity.",
        });
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
          ...(reconciliation !== undefined ? { reconciliation } : {}),
        });
      }

      const getEnv = await options.bridge.getComponent(
        sessionId,
        identity,
        { primitiveId: comp.primitiveId },
        { ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) }
      );
      if (!getEnv.ok || !getEnv.value.ok) {
        const msg = !getEnv.ok
          ? `CLI error (${getEnv.error.code}): ${getEnv.error.message}`
          : !getEnv.value.ok
            ? `Source API error (${getEnv.value.error.code}): ${getEnv.value.error.message}`
            : "Unknown Source API error";
        diagnostics.push(
          createDiagnostic({
            code: "EDA_BRIDGE_ERROR",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            message: `SCH_SourcePrimitiveComponent.get failed for "${entry.ref}" (${comp.primitiveId}): ${msg}`,
          })
        );
        items.push({
          ref: entry.ref,
          uniqueId: entry.uniqueId,
          primitiveId: comp.primitiveId,
          sheetName: identity.pageName,
          ...(entry.file !== undefined ? { file: entry.file } : {}),
          property: "Value",
          originalRaw: entry.originalRaw,
          candidateFormatted: entry.candidateFormatted,
          applied: false,
          errorMessage: msg,
        });
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
          ...(reconciliation !== undefined ? { reconciliation } : {}),
        });
      }

      const detail = getEnv.value.value;
      if (detail.designator.trim().toUpperCase() !== entry.ref.trim().toUpperCase()) {
        const msg = `Live component designator mismatch for primitiveId "${comp.primitiveId}": expected "${entry.ref}", got "${detail.designator}".`;
        diagnostics.push(
          createDiagnostic({
            code: "INPUT_DRIFT_DETECTED",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            message: msg,
          })
        );
        items.push({
          ref: entry.ref,
          uniqueId: entry.uniqueId,
          primitiveId: detail.primitiveId,
          sheetName: identity.pageName,
          property: "Value",
          originalRaw: entry.originalRaw,
          candidateFormatted: entry.candidateFormatted,
          applied: false,
          errorMessage: msg,
        });
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
          ...(reconciliation !== undefined ? { reconciliation } : {}),
        });
      }

      const liveRawVal = detail.properties["Value"];
      if (
        liveRawVal !== undefined &&
        !valuesMatch(liveRawVal, entry.originalRaw, entry.originalValue, comp.kind)
      ) {
        const msg = `Live Value for "${entry.ref}" drifted in EDA session (expected "${entry.originalRaw}", got "${liveRawVal}").`;
        diagnostics.push(
          createDiagnostic({
            code: "INPUT_DRIFT_DETECTED",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            message: msg,
          })
        );
        items.push({
          ref: entry.ref,
          uniqueId: entry.uniqueId,
          primitiveId: detail.primitiveId,
          sheetName: identity.pageName,
          property: "Value",
          originalRaw: entry.originalRaw,
          candidateFormatted: entry.candidateFormatted,
          applied: false,
          errorMessage: msg,
        });
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
          ...(reconciliation !== undefined ? { reconciliation } : {}),
        });
      }

      const cleanedBusinessProps = stripReservedComponentProperties(detail.properties);
      const preservedKeys = Object.keys(cleanedBusinessProps)
        .filter((k) => k !== "Value")
        .sort((a, b) => a.localeCompare(b));
      const preservedSnapshot: Record<string, string> = {};
      for (const key of preservedKeys) {
        preservedSnapshot[key] = cleanedBusinessProps[key]!;
      }
      expectedPreservedByRef.set(entry.ref.trim().toUpperCase(), preservedSnapshot);

      const nextProperties: Record<string, string> = {
        ...cleanedBusinessProps,
        Value: entry.candidateFormatted,
      };

      const updEnv = await options.bridge.updateComponentProperties(
        sessionId,
        identity,
        detail.primitiveId,
        nextProperties,
        { ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) }
      );
      if (!updEnv.ok || !updEnv.value.ok) {
        const msg = !updEnv.ok
          ? `CLI error (${updEnv.error.code}): ${updEnv.error.message}`
          : !updEnv.value.ok
            ? `Source API error (${updEnv.value.error.code}): ${updEnv.value.error.message}`
            : "Unknown Source API error";
        diagnostics.push(
          createDiagnostic({
            code: "EDA_BRIDGE_ERROR",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            message: `SCH_SourcePrimitiveComponent.update failed for "${entry.ref}": ${msg}`,
          })
        );
        items.push({
          ref: entry.ref,
          uniqueId: entry.uniqueId,
          primitiveId: detail.primitiveId,
          sheetName: identity.pageName,
          ...(entry.file !== undefined ? { file: entry.file } : {}),
          property: "Value",
          originalRaw: entry.originalRaw,
          candidateFormatted: entry.candidateFormatted,
          applied: false,
          fixedPartConflict: fixedPart.hasFixedPart,
          preservedProperties: preservedKeys,
          ...(fixedPart.lcscPart !== undefined ? { lcscPart: fixedPart.lcscPart } : {}),
          ...(fixedPart.manufacturerPart !== undefined
            ? { manufacturerPart: fixedPart.manufacturerPart }
            : {}),
          errorMessage: msg,
        });
        return failEarly({
          copyProjectPath: resolvedCopyDir,
          copyManifestPath,
          originalHashesBefore,
          ...(reconciliation !== undefined ? { reconciliation } : {}),
        });
      }

      items.push({
        ref: entry.ref,
        uniqueId: entry.uniqueId,
        primitiveId: detail.primitiveId,
        sheetName: identity.pageName,
        ...(entry.file !== undefined ? { file: entry.file } : {}),
        property: "Value",
        originalRaw: entry.originalRaw,
        candidateFormatted: entry.candidateFormatted,
        applied: true,
        fixedPartConflict: fixedPart.hasFixedPart,
        preservedProperties: preservedKeys,
        ...(fixedPart.lcscPart !== undefined ? { lcscPart: fixedPart.lcscPart } : {}),
        ...(fixedPart.manufacturerPart !== undefined
          ? { manufacturerPart: fixedPart.manufacturerPart }
          : {}),
      });
    }

    // 11. Wait barrier 1: SCH_SourceDocument.waitForPersistReady (disk freshness)
    const persistEnv = await options.bridge.waitForPersistReady(sessionId, projectCtx.projectId, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!persistEnv.ok || !persistEnv.value.ok) {
      const stateEnv = await options.bridge
        .getPersistState(sessionId, projectCtx.projectId)
        .catch(() => undefined);
      const errMsg = !persistEnv.ok
        ? `CLI error (${persistEnv.error.code}): ${persistEnv.error.message}`
        : !persistEnv.value.ok
          ? `Persist barrier failed (${persistEnv.value.error.code}): ${persistEnv.value.error.message}`
          : "Unknown persist barrier failure";
      diagnostics.push(
        createDiagnostic({
          code: "PERSIST_WAIT_FAILED",
          severity: "error",
          stage: "writeback",
          message: `SCH_SourceDocument.waitForPersistReady failed: ${errMsg}`,
          suggestion:
            "Inspect the persist state before retrying; do not blindly re-issue writes without verifying disk contents.",
          details: {
            persistState: stateEnv?.ok && stateEnv.value.ok ? stateEnv.value.value : undefined,
          },
        })
      );
      return failEarly({
        copyProjectPath: resolvedCopyDir,
        copyManifestPath,
        originalHashesBefore,
        ...(reconciliation !== undefined ? { reconciliation } : {}),
        persistReady: false,
      });
    }
    persistReady = true;

    // 12. Wait barrier 2: SCH_Document.waitForAllDocsConsistent (canvas/read-model freshness)
    const consistentEnv = await options.bridge.waitForAllDocsConsistent(sessionId, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!consistentEnv.ok || !consistentEnv.value?.ok) {
      const detailMsg = !consistentEnv.ok
        ? `CLI error (${consistentEnv.error.code}): ${consistentEnv.error.message}`
        : consistentEnv.value.timeout
          ? `waitForAllDocsConsistent timed out after ${
              consistentEnv.value.endTime - consistentEnv.value.startTime
            } ms.`
          : "waitForAllDocsConsistent returned ok=false, timeout=false (schematic editor not active or unavailable).";
      diagnostics.push(
        createDiagnostic({
          code: "PERSIST_WAIT_FAILED",
          severity: "error",
          stage: "writeback",
          message: `SCH_Document.waitForAllDocsConsistent failed: ${detailMsg}`,
          details: consistentEnv.ok ? { result: consistentEnv.value } : undefined,
        })
      );
      return failEarly({
        copyProjectPath: resolvedCopyDir,
        copyManifestPath,
        originalHashesBefore,
        ...(reconciliation !== undefined ? { reconciliation } : {}),
        persistReady,
        docsConsistent: false,
      });
    }
    docsConsistent = true;
  } finally {
    // Always destroy our CLI-opened session so no editor window leaks
    if (sessionId !== undefined) {
      await options.bridge.closeSession(sessionId, { destroy: true }).catch(() => undefined);
    }
  }

  // 13. Run `format validate` on every modified .esch2 file (require top-level ok, value.ok, error === 0)
  const modifiedRelFiles = new Set<string>();
  for (const item of items) {
    if (item.file && item.file.toLowerCase().endsWith(".esch2")) {
      modifiedRelFiles.add(item.file);
    }
  }
  const filesToValidate =
    modifiedRelFiles.size > 0
      ? copyManifest.sheets.filter((s) =>
          Array.from(modifiedRelFiles).some(
            (rel) => rel.toLowerCase() === s.relativePath.toLowerCase()
          )
        )
      : copyManifest.sheets;
  const effectiveSheets = filesToValidate.length > 0 ? filesToValidate : copyManifest.sheets;

  const validateFileResults: FormatValidateFileResult[] = [];
  let totalFormatErrors = 0;
  let totalFormatWarnings = 0;
  let totalFormatInfos = 0;
  let allFormatsOk = true;

  for (const sheet of effectiveSheets) {
    const valEnv = await options.bridge.validateFormatFile(sheet.absolutePath, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!valEnv.ok) {
      allFormatsOk = false;
      totalFormatErrors += 1;
      validateFileResults.push({
        file: sheet.relativePath,
        ok: false,
        errorCount: 1,
        warningCount: 0,
        problems: [
          {
            severity: "error",
            code: valEnv.error.code,
            message: valEnv.error.message,
            file: sheet.relativePath,
          },
        ],
      });
      diagnostics.push(
        createDiagnostic({
          code: "FORMAT_VALIDATE_FAILED",
          severity: "error",
          stage: "writeback",
          location: { file: sheet.relativePath },
          message: `format validate CLI failed on "${sheet.relativePath}" (${valEnv.error.code}): ${valEnv.error.message}`,
        })
      );
      continue;
    }

    const fileRes = formatValidateValueToFileResult(sheet.relativePath, valEnv.value);
    validateFileResults.push(fileRes);
    totalFormatErrors += fileRes.errorCount;
    totalFormatWarnings += fileRes.warningCount;
    totalFormatInfos += fileRes.infoCount ?? 0;

    if (!fileRes.ok || fileRes.errorCount > 0) {
      allFormatsOk = false;
      diagnostics.push(
        createDiagnostic({
          code: "FORMAT_VALIDATE_FAILED",
          severity: "error",
          stage: "writeback",
          location: { file: sheet.relativePath },
          message: `format validate reported ${fileRes.errorCount} error(s) in "${sheet.relativePath}".`,
          details: { problems: fileRes.problems },
        })
      );
    }
  }

  formatValidate = {
    ok: allFormatsOk && totalFormatErrors === 0,
    errorCount: totalFormatErrors,
    warningCount: totalFormatWarnings,
    infoCount: totalFormatInfos,
    files: validateFileResults,
  };

  // 14. Re-hash original project files -> assert zero mutation of original
  const originalHashesAfter = await hashProjectFiles(origManifest);
  const originalUnchanged = hashesEqual(originalHashesBefore, originalHashesAfter);
  if (!originalUnchanged) {
    diagnostics.push(
      createDiagnostic({
        code: "INPUT_DRIFT_DETECTED",
        severity: "error",
        stage: "writeback",
        message: "Original project file SHA-256 hash changed during writeback!",
        details: { originalHashesBefore, originalHashesAfter },
      })
    );
  }

  // 15. Independent disk re-parse verification of the isolated copy
  const copyReparse = await parseEprj3Project(copyManifestPath);
  if (!copyReparse.ok || !copyReparse.circuitIr) {
    diagnostics.push(...copyReparse.diagnostics);
    diagnostics.push(
      createDiagnostic({
        code: "WRITEBACK_VERIFY_FAILED",
        severity: "error",
        stage: "writeback",
        message: "Independent disk re-parse of the written copy failed.",
      })
    );
  } else {
    const copyIr = copyReparse.circuitIr;
    const copyCompByRefLower = new Map<string, ComponentIR>();
    for (const comp of copyIr.components) {
      copyCompByRefLower.set(comp.ref.trim().toLowerCase(), comp);
    }
    const approvedRefsLower = new Set(
      changeSet.changes.map((c) => c.ref.trim().toLowerCase())
    );

    let reparseAllGood = true;

    // 15a. Verify every approved change took effect and preserved non-Value business attributes
    for (const entry of changeSet.changes) {
      const key = entry.ref.trim().toLowerCase();
      const updatedComp = copyCompByRefLower.get(key);
      if (!updatedComp) {
        reparseAllGood = false;
        diagnostics.push(
          createDiagnostic({
            code: "WRITEBACK_VERIFY_FAILED",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            message: `Modified component "${entry.ref}" disappeared on disk after writeback.`,
          })
        );
        continue;
      }

      if (!valuesMatch(updatedComp.valueRaw, entry.candidateFormatted, entry.candidateValue, updatedComp.kind)) {
        reparseAllGood = false;
        diagnostics.push(
          createDiagnostic({
            code: "WRITEBACK_VERIFY_FAILED",
            severity: "error",
            stage: "writeback",
            ref: entry.ref,
            message: `Disk re-parse Value mismatch for "${entry.ref}": expected "${entry.candidateFormatted}" (${entry.candidateValue}), found "${updatedComp.valueRaw}".`,
          })
        );
      }

      const expectedPreserved = expectedPreservedByRef.get(entry.ref.trim().toUpperCase());
      if (expectedPreserved) {
        for (const [attrKey, attrVal] of Object.entries(expectedPreserved)) {
          const actualVal = updatedComp.attributes[attrKey];
          // EasyEDA Pro static parser evaluates `={TargetKey}` template expressions (e.g. Name="={Value}")
          const tplMatch = /^=\{([^}]+)\}$/.exec(attrVal.trim());
          const resolvedExpected =
            tplMatch && tplMatch[1]
              ? updatedComp.attributes[tplMatch[1].trim()] ?? attrVal
              : attrVal;
          // Ignore empty-string optional EDA metadata keys (e.g. Group ID / Channel ID / Reuse Block) omitted from ATTR records
          if (attrVal === "" && actualVal === undefined) {
            continue;
          }
          if (actualVal !== attrVal && actualVal !== resolvedExpected) {
            reparseAllGood = false;
            diagnostics.push(
              createDiagnostic({
                code: "WRITEBACK_VERIFY_FAILED",
                severity: "error",
                stage: "writeback",
                ref: entry.ref,
                message: `Non-Value attribute "${attrKey}" on "${entry.ref}" was not preserved on disk (expected "${resolvedExpected}", got "${actualVal ?? "(missing)"}").`,
              })
            );
          }
        }
      }
    }

    // 15b. Verify no unapproved component had its Value altered
    for (const origComp of origIr.components) {
      const key = origComp.ref.trim().toLowerCase();
      if (approvedRefsLower.has(key)) continue;
      const copyComp = copyCompByRefLower.get(key);
      if (!copyComp) {
        reparseAllGood = false;
        diagnostics.push(
          createDiagnostic({
            code: "WRITEBACK_VERIFY_FAILED",
            severity: "error",
            stage: "writeback",
            ref: origComp.ref,
            message: `Unapproved component "${origComp.ref}" is missing from copy after writeback.`,
          })
        );
      } else if (copyComp.valueRaw !== origComp.valueRaw) {
        reparseAllGood = false;
        diagnostics.push(
          createDiagnostic({
            code: "WRITEBACK_VERIFY_FAILED",
            severity: "error",
            stage: "writeback",
            ref: origComp.ref,
            message: `Unapproved component "${origComp.ref}" Value changed unexpectedly ("${origComp.valueRaw}" -> "${copyComp.valueRaw}").`,
          })
        );
      }
    }

    // 15c. Verify net topology remained 100% identical
    const topoErr = verifyTopologyUnchanged(origIr, copyIr);
    if (topoErr !== undefined) {
      reparseAllGood = false;
      diagnostics.push(
        createDiagnostic({
          code: "WRITEBACK_VERIFY_FAILED",
          severity: "error",
          stage: "writeback",
          message: `Topology verification failed on written copy: ${topoErr}`,
        })
      );
    }

    diskReparseVerified = reparseAllGood;
  }

  const ok =
    !hasErrorDiagnostics(diagnostics) &&
    persistReady &&
    docsConsistent &&
    Boolean(formatValidate?.ok) &&
    originalUnchanged &&
    diskReparseVerified &&
    items.length === changeSet.changes.length &&
    items.every((i) => i.applied);

  return {
    ok,
    originalProjectPath,
    copyProjectPath: resolvedCopyDir,
    copyManifestPath,
    inputDigest: changeSet.inputDigest,
    originalHashesBefore,
    originalHashesAfter,
    originalUnchanged,
    ...(reconciliation !== undefined ? { reconciliation } : {}),
    items,
    persistReady,
    docsConsistent,
    formatValidate,
    diskReparseVerified,
    diagnostics,
  };
}
