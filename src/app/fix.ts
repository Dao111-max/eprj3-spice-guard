import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  LcedaCliBridge,
  reconcileNetlists,
  writeChangeSetToCopy,
  type EdaBridge,
  type EdaNormalNetlistType,
} from "../cli-bridge/index.js";
import {
  createDiagnostic,
  validateSimSpec,
  type AnalysisExitCode,
  type AnalysisResult,
  type AnalysisStatus,
  type ChangeSet,
  type CopyWritebackResult,
  type Diagnostic,
  type FixProjectResult,
  type FixSeries,
  type FixVerificationComparison,
  type FixVerificationMetricDelta,
  type MetricDistributionStats,
  type NetlistReconciliationResult,
  type ParetoObjective,
  type ParetoOptimizationSpec,
  type ReportFixComparison,
  type SimSpec,
  type ValidationSummary,
} from "../core/index.js";
import { loadEprj3Manifest, parseEprj3Project } from "../parser/index.js";
import { renderHtmlReport as defaultRenderHtmlReport } from "../render/index.js";
import type { SpiceSolver } from "../spice/types.js";
import { analyzeProject, hashProjectFiles } from "./analyze.js";

export interface ReconcileProjectNetlistsOptions {
  readonly spec?: SimSpec;
  readonly specPath?: string;
  readonly bridge?: EdaBridge;
  readonly normalType?: EdaNormalNetlistType;
  readonly excludedRefs?: readonly string[];
  readonly groundAliases?: readonly string[];
  readonly requireNgspice?: boolean;
  readonly headless?: boolean;
  readonly timeoutMs?: number;
}

export interface ApplyToCopyOptions {
  readonly outProjectDir: string;
  readonly confirm: boolean;
  readonly bridge?: EdaBridge;
  readonly spec?: SimSpec;
  readonly specPath?: string;
  readonly blockOnFixedPartConflict?: boolean;
  readonly skipReconcile?: boolean;
  readonly requireNgspice?: boolean;
  readonly excludedRefs?: readonly string[];
  readonly headless?: boolean;
  readonly timeoutMs?: number;
  readonly verify?: boolean;
  readonly mcSamples?: number;
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly solverFactory?: () => SpiceSolver;
}

export interface ApplyToCopyResult {
  readonly ok: boolean;
  readonly writeback: CopyWritebackResult;
  readonly verified?: AnalysisResult;
  readonly diagnostics: readonly Diagnostic[];
}

export type FixHtmlReportRenderer = (
  result: AnalysisResult,
  options?: { readonly title?: string; readonly comparison?: ReportFixComparison }
) => string;

export interface FixProjectOptions {
  readonly spec?: SimSpec;
  readonly specPath?: string;
  readonly outProjectDir?: string;
  readonly confirm?: boolean;
  readonly verify?: boolean;
  readonly outDir?: string;
  readonly htmlPath?: string;
  readonly renderHtmlReport?: FixHtmlReportRenderer;
  readonly mcSamples?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly allowedRefs?: readonly string[];
  readonly fixSeries?: FixSeries;
  readonly fixMaxNeighbors?: number;
  readonly fixMaxChanges?: number;
  readonly fixMaxEvaluations?: number;
  readonly pareto?: boolean | ParetoOptimizationSpec;
  readonly paretoObjective?: ParetoObjective;
  readonly paretoBudget?: number;
  readonly blockOnFixedPartConflict?: boolean;
  readonly skipReconcile?: boolean;
  readonly requireNgspice?: boolean;
  readonly excludedRefs?: readonly string[];
  readonly headless?: boolean;
  readonly signal?: AbortSignal;
  readonly solverFactory?: () => SpiceSolver;
  readonly bridge?: EdaBridge;
}

const EMPTY_VALIDATION_SUMMARY: ValidationSummary = {
  sheetCount: 0,
  componentCount: 0,
  netCount: 0,
  unconnectedPinCount: 0,
  errorCount: 1,
  warningCount: 0,
  infoCount: 0,
  missingModelCount: 0,
  specValidated: false,
  netlistCompiled: false,
};

async function loadOptionalSpec(
  spec?: SimSpec,
  specPath?: string,
  mcSamples?: number
): Promise<{ readonly spec?: SimSpec; readonly diagnostics: readonly Diagnostic[] }> {
  let base: SimSpec | undefined;
  let diagnostics: readonly Diagnostic[] = [];

  if (spec !== undefined) {
    const res = validateSimSpec(spec);
    if (res.ok && res.spec !== undefined) base = res.spec;
    diagnostics = res.diagnostics;
  } else if (specPath !== undefined) {
    try {
      const raw = await readFile(resolve(specPath), "utf8");
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown;
      const res = validateSimSpec(parsed);
      if (res.ok && res.spec !== undefined) base = res.spec;
      diagnostics = res.diagnostics;
    } catch (err) {
      return {
        diagnostics: [
          createDiagnostic({
            code: "INVALID_SPEC_SCHEMA",
            severity: "error",
            stage: "spec",
            location: { file: specPath },
            message: `Failed to read/parse SimSpec "${specPath}": ${(err as Error).message}`,
          }),
        ],
      };
    }
  }

  if (
    base !== undefined &&
    mcSamples !== undefined &&
    Number.isInteger(mcSamples) &&
    mcSamples >= 1 &&
    base.monteCarlo !== undefined
  ) {
    const overridden: SimSpec = {
      ...base,
      monteCarlo: {
        ...base.monteCarlo,
        samples: mcSamples,
      },
    };
    const recheck = validateSimSpec(overridden);
    if (recheck.ok && recheck.spec !== undefined) {
      return { spec: recheck.spec, diagnostics: [...diagnostics, ...recheck.diagnostics] };
    }
  }

  return {
    ...(base !== undefined ? { spec: base } : {}),
    diagnostics,
  };
}

function getEffectiveMetricList(result: AnalysisResult): readonly MetricDistributionStats[] {
  if (result.monteCarlo && result.monteCarlo.metrics.length > 0) {
    return result.monteCarlo.metrics;
  }
  if (result.corners && result.corners.metrics.length > 0) {
    return result.corners.metrics;
  }
  return [];
}

function getRepresentativeWorstMargin(result: AnalysisResult): number | undefined {
  const margins: number[] = [];
  if (result.corners?.worstMargin !== undefined && Number.isFinite(result.corners.worstMargin)) {
    margins.push(result.corners.worstMargin);
  }
  if (
    result.monteCarlo?.worstMargin !== undefined &&
    Number.isFinite(result.monteCarlo.worstMargin)
  ) {
    margins.push(result.monteCarlo.worstMargin);
  }
  if (margins.length === 0 && result.nominal?.worstMargin !== undefined) {
    margins.push(result.nominal.worstMargin);
  }
  return margins.length > 0 ? Math.min(...margins) : undefined;
}

/**
 * Computes structured Before/After comparison statistics from two same-spec, same-seed
 * `AnalysisResult` runs.
 */
export function buildFixVerificationComparison(
  before: AnalysisResult,
  after: AnalysisResult
): FixVerificationComparison {
  const beforeSpecDigest = before.manifest?.specDigest;
  const afterSpecDigest = after.manifest?.specDigest;
  const sameSpecDigest =
    beforeSpecDigest !== undefined &&
    afterSpecDigest !== undefined &&
    beforeSpecDigest === afterSpecDigest;

  const sameMonteCarloSeed =
    before.monteCarlo === undefined && after.monteCarlo === undefined
      ? true
      : before.monteCarlo?.seed !== undefined &&
        before.monteCarlo.seed === after.monteCarlo?.seed;

  const beforeMetrics = getEffectiveMetricList(before);
  const afterMetrics = getEffectiveMetricList(after);
  const afterByLimitId = new Map<string, MetricDistributionStats>();
  for (const m of afterMetrics) {
    afterByLimitId.set(m.limitId, m);
  }

  const metricDeltas: FixVerificationMetricDelta[] = [];
  for (const bm of beforeMetrics) {
    const am = afterByLimitId.get(bm.limitId);
    const beforeCpk = bm.cpk.available ? bm.cpk.value : undefined;
    const afterCpk = am?.cpk.available ? am.cpk.value : undefined;
    const cpkDelta =
      beforeCpk !== undefined && afterCpk !== undefined
        ? Number((afterCpk - beforeCpk).toFixed(6))
        : undefined;

    metricDeltas.push({
      limitId: bm.limitId,
      probe: bm.probe,
      metric: bm.metric,
      ...(bm.unit !== undefined ? { unit: bm.unit } : {}),
      ...(bm.mean !== undefined ? { beforeMean: bm.mean } : {}),
      ...(am?.mean !== undefined ? { afterMean: am.mean } : {}),
      ...(bm.p50 !== undefined ? { beforeP50: bm.p50 } : {}),
      ...(am?.p50 !== undefined ? { afterP50: am.p50 } : {}),
      ...(bm.p95 !== undefined ? { beforeP95: bm.p95 } : {}),
      ...(am?.p95 !== undefined ? { afterP95: am.p95 } : {}),
      ...(beforeCpk !== undefined ? { beforeCpk } : {}),
      ...(afterCpk !== undefined ? { afterCpk } : {}),
      ...(cpkDelta !== undefined ? { cpkDelta } : {}),
    });
  }

  const beforeWorstMargin = getRepresentativeWorstMargin(before);
  const afterWorstMargin = getRepresentativeWorstMargin(after);
  const worstMarginDelta =
    beforeWorstMargin !== undefined && afterWorstMargin !== undefined
      ? Number((afterWorstMargin - beforeWorstMargin).toFixed(6))
      : undefined;

  const beforeCornersPassed = before.corners?.yield.passed;
  const beforeCornersPlanned = before.corners?.yield.planned;
  const afterCornersPassed = after.corners?.yield.passed;
  const afterCornersPlanned = after.corners?.yield.planned;

  const beforeMcPassed = before.monteCarlo?.yield.passed;
  const beforeMcPlanned = before.monteCarlo?.yield.planned;
  const afterMcPassed = after.monteCarlo?.yield.passed;
  const afterMcPlanned = after.monteCarlo?.yield.planned;

  const allPassedAfter = after.ok && after.status === "pass";
  const improved =
    (allPassedAfter && !before.ok) ||
    (beforeCornersPassed !== undefined &&
      afterCornersPassed !== undefined &&
      afterCornersPassed > beforeCornersPassed) ||
    (beforeMcPassed !== undefined &&
      afterMcPassed !== undefined &&
      afterMcPassed > beforeMcPassed) ||
    (worstMarginDelta !== undefined && worstMarginDelta > 0);

  return {
    sameSpecDigest,
    sameMonteCarloSeed,
    beforeStatus: before.status,
    afterStatus: after.status,
    ...(beforeCornersPassed !== undefined ? { beforeCornersPassed } : {}),
    ...(beforeCornersPlanned !== undefined ? { beforeCornersPlanned } : {}),
    ...(afterCornersPassed !== undefined ? { afterCornersPassed } : {}),
    ...(afterCornersPlanned !== undefined ? { afterCornersPlanned } : {}),
    ...(beforeMcPassed !== undefined ? { beforeMcPassed } : {}),
    ...(beforeMcPlanned !== undefined ? { beforeMcPlanned } : {}),
    ...(afterMcPassed !== undefined ? { afterMcPassed } : {}),
    ...(afterMcPlanned !== undefined ? { afterMcPlanned } : {}),
    ...(beforeWorstMargin !== undefined ? { beforeWorstMargin } : {}),
    ...(afterWorstMargin !== undefined ? { afterWorstMargin } : {}),
    ...(worstMarginDelta !== undefined ? { worstMarginDelta } : {}),
    metricDeltas,
    improved,
    allPassedAfter,
  };
}

/**
 * Builds the `ReportFixComparison` payload expected by `renderHtmlReport` from a `FixProjectResult`.
 */
export function buildReportFixComparison(
  fixResult: FixProjectResult
): ReportFixComparison | undefined {
  if (!fixResult.after) {
    return undefined;
  }
  return {
    after: fixResult.after,
    ...(fixResult.appliedChangeSet !== undefined
      ? { appliedChangeSet: fixResult.appliedChangeSet }
      : {}),
    mode: fixResult.mode,
    ...(fixResult.copyProjectPath !== undefined
      ? { copyProjectPath: fixResult.copyProjectPath }
      : {}),
    ...(fixResult.writeback?.reconciliation !== undefined
      ? { netlistReconciled: fixResult.writeback.reconciliation.ok }
      : {}),
    ...(fixResult.writeback?.formatValidate !== undefined
      ? { formatValidateSummary: fixResult.writeback.formatValidate }
      : {}),
    extraDiagnostics: fixResult.diagnostics,
  };
}

/**
 * Performs bidirectional netlist reconciliation against EasyEDA Pro by opening an isolated
 * temporary copy (never modifying or locking the original `.eprj3` directory).
 */
export async function reconcileProjectNetlists(
  projectPath: string,
  options: ReconcileProjectNetlistsOptions = {}
): Promise<NetlistReconciliationResult> {
  const diagnostics: Diagnostic[] = [];
  const manifestRes = await loadEprj3Manifest(projectPath);
  if (!manifestRes.ok || !manifestRes.manifest) {
    return {
      ok: false,
      projectPath,
      normalExported: false,
      ngspiceExported: false,
      comparedComponentCount: 0,
      comparedNetCount: 0,
      groundAliases: [],
      exclusions: [],
      mismatches: [],
      diagnostics: manifestRes.diagnostics,
    };
  }
  const manifest = manifestRes.manifest;
  const parseRes = await parseEprj3Project(manifest.manifestPath);
  if (!parseRes.ok || !parseRes.circuitIr) {
    return {
      ok: false,
      projectPath: manifest.manifestPath,
      normalExported: false,
      ngspiceExported: false,
      comparedComponentCount: 0,
      comparedNetCount: 0,
      groundAliases: [],
      exclusions: [],
      mismatches: [],
      diagnostics: parseRes.diagnostics,
    };
  }

  const loadedSpec = await loadOptionalSpec(options.spec, options.specPath);
  diagnostics.push(...loadedSpec.diagnostics);

  const bridge = options.bridge ?? new LcedaCliBridge();
  const doctor = await bridge.probeDoctor();
  if (!doctor.available || doctor.versionSupported === false || doctor.versionMatch === false) {
    diagnostics.push(
      createDiagnostic({
        code: "EDA_CLIENT_UNAVAILABLE",
        severity: "error",
        stage: "reconcile",
        message:
          doctor.error ??
          "JLCEDA Pro / EasyEDA Pro desktop CLI is unavailable or unsupported for netlist reconciliation.",
        details: { doctor },
      })
    );
    return {
      ok: false,
      projectPath: manifest.manifestPath,
      normalExported: false,
      ngspiceExported: false,
      comparedComponentCount: 0,
      comparedNetCount: 0,
      groundAliases: [],
      exclusions: [],
      mismatches: [],
      diagnostics,
    };
  }

  const hashesBefore = await hashProjectFiles(manifest);
  const tempRoot = await mkdtemp(join(tmpdir(), "spice-guard-reconcile-"));
  const tempProjectDir = join(tempRoot, "project-copy");
  let sessionId: string | undefined;

  try {
    await cp(manifest.rootDir, tempProjectDir, { recursive: true, dereference: false });
    const tempManifestPath = join(tempProjectDir, manifest.manifestRelativePath);

    const openEnv = await bridge.openProject(tempManifestPath, {
      headless: options.headless ?? true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!openEnv.ok || !openEnv.value?.sessionId) {
      diagnostics.push(
        createDiagnostic({
          code: "EDA_BRIDGE_ERROR",
          severity: "error",
          stage: "reconcile",
          message: openEnv.ok
            ? "openProject returned no sessionId."
            : `openProject failed (${openEnv.error.code}): ${openEnv.error.message}`,
        })
      );
      return {
        ok: false,
        projectPath: manifest.manifestPath,
        normalExported: false,
        ngspiceExported: false,
        comparedComponentCount: 0,
        comparedNetCount: 0,
        groundAliases: [],
        exclusions: [],
        mismatches: [],
        diagnostics,
      };
    }
    sessionId = String(openEnv.value.sessionId);

    const ctxEnv = await bridge.getProjectContext(sessionId, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const firstPageUuid = ctxEnv.ok ? ctxEnv.value.schematics[0]?.pages[0]?.uuid : undefined;
    if (firstPageUuid) {
      await bridge.activateSchematicPage(sessionId, firstPageUuid, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
    }

    const consistentEnv = await bridge.waitForAllDocsConsistent(sessionId, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!consistentEnv.ok || !consistentEnv.value?.ok) {
      diagnostics.push(
        createDiagnostic({
          code: "PERSIST_WAIT_FAILED",
          severity: "error",
          stage: "reconcile",
          message: consistentEnv.ok
            ? `waitForAllDocsConsistent failed before netlist export (timeout=${String(
                consistentEnv.value.timeout
              )}).`
            : `waitForAllDocsConsistent CLI error (${consistentEnv.error.code}): ${consistentEnv.error.message}`,
        })
      );
      return {
        ok: false,
        projectPath: manifest.manifestPath,
        normalExported: false,
        ngspiceExported: false,
        comparedComponentCount: 0,
        comparedNetCount: 0,
        groundAliases: [],
        exclusions: [],
        mismatches: [],
        diagnostics,
      };
    }

    const exportEnv = await bridge.exportNetlists(sessionId, {
      normalType: options.normalType ?? "Protel2",
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (!exportEnv.ok) {
      diagnostics.push(
        createDiagnostic({
          code: "NETLIST_EXPORT_FAILED",
          severity: "error",
          stage: "reconcile",
          message: `exportNetlists failed (${exportEnv.error.code}): ${exportEnv.error.message}`,
        })
      );
      return {
        ok: false,
        projectPath: manifest.manifestPath,
        normalExported: false,
        ngspiceExported: false,
        comparedComponentCount: 0,
        comparedNetCount: 0,
        groundAliases: [],
        exclusions: [],
        mismatches: [],
        diagnostics,
      };
    }

    const result = reconcileNetlists(
      {
        circuitIr: parseRes.circuitIr,
        projectPath: manifest.manifestPath,
        ...(exportEnv.value.normal?.text !== undefined
          ? { normalNetlistText: exportEnv.value.normal.text }
          : {}),
        ...(exportEnv.value.normal?.format !== undefined
          ? { normalNetlistFormat: exportEnv.value.normal.format }
          : {}),
        ...(exportEnv.value.ngspice?.text !== undefined
          ? { ngspiceNetlistText: exportEnv.value.ngspice.text }
          : {}),
        ...(exportEnv.value.normalError !== undefined
          ? { normalExportError: exportEnv.value.normalError }
          : {}),
        ...(exportEnv.value.ngspiceError !== undefined
          ? { ngspiceExportError: exportEnv.value.ngspiceError }
          : {}),
      },
      {
        ...(loadedSpec.spec !== undefined ? { spec: loadedSpec.spec } : {}),
        ...(options.excludedRefs !== undefined ? { excludedRefs: options.excludedRefs } : {}),
        ...(options.groundAliases !== undefined ? { groundAliases: options.groundAliases } : {}),
        ...(options.requireNgspice !== undefined ? { requireNgspice: options.requireNgspice } : {}),
      }
    );

    const hashesAfter = await hashProjectFiles(manifest);
    const unchanged = Object.keys(hashesBefore).every((k) => hashesBefore[k] === hashesAfter[k]);
    if (!unchanged) {
      diagnostics.push(
        createDiagnostic({
          code: "INPUT_DRIFT_DETECTED",
          severity: "error",
          stage: "reconcile",
          message: "Original project files changed unexpectedly during read-only reconciliation.",
        })
      );
      return {
        ...result,
        ok: false,
        diagnostics: [...diagnostics, ...result.diagnostics],
      };
    }

    return {
      ...result,
      diagnostics: [...diagnostics, ...result.diagnostics],
    };
  } finally {
    if (sessionId !== undefined) {
      await bridge.closeSession(sessionId, { destroy: true }).catch(() => undefined);
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Explicit SDK entry point to write a `ChangeSet` to a brand-new isolated copy of an `.eprj3` project
 * via `EdaBridge`, with optional post-write independent simulation verification.
 */
export async function applyToCopy(
  projectPath: string,
  changeSet: ChangeSet,
  options: ApplyToCopyOptions
): Promise<ApplyToCopyResult> {
  const loadedSpec = await loadOptionalSpec(options.spec, options.specPath, options.mcSamples);
  const bridge = options.bridge ?? new LcedaCliBridge();

  const writeback = await writeChangeSetToCopy(projectPath, changeSet, {
    outProjectDir: options.outProjectDir,
    confirm: options.confirm,
    bridge,
    ...(loadedSpec.spec !== undefined ? { spec: loadedSpec.spec } : {}),
    ...(options.blockOnFixedPartConflict !== undefined
      ? { blockOnFixedPartConflict: options.blockOnFixedPartConflict }
      : {}),
    ...(options.skipReconcile !== undefined ? { skipReconcile: options.skipReconcile } : {}),
    ...(options.requireNgspice !== undefined ? { requireNgspice: options.requireNgspice } : {}),
    ...(options.excludedRefs !== undefined ? { excludedRefs: options.excludedRefs } : {}),
    ...(options.headless !== undefined ? { headless: options.headless } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  const diagnostics: Diagnostic[] = [...loadedSpec.diagnostics, ...writeback.diagnostics];
  if (!writeback.ok || !writeback.copyManifestPath) {
    return { ok: false, writeback, diagnostics };
  }

  let verified: AnalysisResult | undefined;
  if (options.verify !== false && (loadedSpec.spec !== undefined || options.specPath !== undefined)) {
    verified = await analyzeProject(writeback.copyManifestPath, {
      ...(loadedSpec.spec !== undefined ? { spec: loadedSpec.spec } : {}),
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      ...(options.mcSamples !== undefined ? { mcSamples: options.mcSamples } : {}),
      ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      proposeFixes: false,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.solverFactory !== undefined ? { solverFactory: options.solverFactory } : {}),
    });
    diagnostics.push(...verified.diagnostics);
  }

  return {
    ok: writeback.ok && (verified === undefined || verified.ok),
    writeback,
    ...(verified !== undefined ? { verified } : {}),
    diagnostics,
  };
}

function classifyWritebackFailure(
  writeback: CopyWritebackResult
): { readonly status: AnalysisStatus; readonly exitCode: AnalysisExitCode } {
  if (writeback.degraded) {
    return { status: "incomplete", exitCode: 3 };
  }
  const hasGuardOrInputError = writeback.diagnostics.some(
    (d) =>
      d.severity === "error" &&
      (d.code === "UNSAFE_WRITE_TARGET" ||
        d.code === "INPUT_DRIFT_DETECTED" ||
        d.code === "NETLIST_MISMATCH" ||
        d.code === "FIXED_PART_VALUE_CONFLICT" ||
        d.code === "INVALID_MANIFEST" ||
        d.code === "MANIFEST_NOT_FOUND")
  );
  if (hasGuardOrInputError) {
    return { status: "invalid", exitCode: 2 };
  }
  return { status: "incomplete", exitCode: 3 };
}

async function emitFixArtifacts(
  result: FixProjectResult,
  options: FixProjectOptions
): Promise<string | undefined> {
  let writtenHtmlPath: string | undefined;

  if (options.outDir !== undefined) {
    const resolvedOut = resolve(options.outDir);
    await mkdir(resolvedOut, { recursive: true });
    const writes: Promise<void>[] = [
      writeFile(
        join(resolvedOut, "fix-result.json"),
        `${JSON.stringify(result, null, 2)}\n`,
        "utf8"
      ),
    ];
    if (result.before !== undefined) {
      writes.push(
        writeFile(
          join(resolvedOut, "before.json"),
          `${JSON.stringify(result.before, null, 2)}\n`,
          "utf8"
        )
      );
    }
    if (result.after !== undefined) {
      writes.push(
        writeFile(
          join(resolvedOut, "after.json"),
          `${JSON.stringify(result.after, null, 2)}\n`,
          "utf8"
        )
      );
    }
    const cs = result.appliedChangeSet ?? result.fixProposal?.bestCandidate?.changeSet;
    if (cs !== undefined) {
      writes.push(
        writeFile(
          join(resolvedOut, "change-set.json"),
          `${JSON.stringify(cs, null, 2)}\n`,
          "utf8"
        )
      );
    }
    await Promise.all(writes);
  }

  const targetHtmlPath =
    options.htmlPath !== undefined
      ? resolve(options.htmlPath)
      : options.outDir !== undefined
        ? join(resolve(options.outDir), "report.html")
        : undefined;

  const renderer = options.renderHtmlReport ?? defaultRenderHtmlReport;
  if (targetHtmlPath !== undefined && result.before !== undefined) {
    const comparison = buildReportFixComparison(result);
    const html = renderer(result.before, {
      ...(comparison !== undefined ? { comparison } : {}),
    });
    await mkdir(dirname(targetHtmlPath), { recursive: true });
    await writeFile(targetHtmlPath, html, "utf8");
    writtenHtmlPath = targetHtmlPath;
  }

  return writtenHtmlPath;
}

/**
 * End-to-end `fix` workflow:
 * - Default (preview mode): analyzes project, generates read-only E24/E96 `ChangeSet`, zero project writes.
 * - Confirmed apply mode (`outProjectDir` + `confirm: true`): safely writes `ChangeSet` to a brand-new
 *   isolated copy via `EdaBridge`, validates `.esch2` format (0 Error), verifies original SHA-256 unchanged,
 *   independently re-parses from disk, and re-runs same-spec same-seed Corners + Monte Carlo verification.
 */
export async function fixProject(
  projectPath: string,
  options: FixProjectOptions = {}
): Promise<FixProjectResult> {
  const hasOutProject = options.outProjectDir !== undefined;
  const hasConfirm = options.confirm === true;

  // Fail-closed flag pairing guard (per PR 4B contract)
  if (hasOutProject && !hasConfirm) {
    const diag = createDiagnostic({
      code: "UNSAFE_WRITE_TARGET",
      severity: "error",
      stage: "writeback",
      message: "Refusing to write copy: `--out-project <copy>` requires explicit `--confirm` (`confirm: true`).",
      suggestion: "Run preview first without `--out-project`, then re-run with `--out-project <copy> --confirm`.",
    });
    return {
      schemaVersion: 1,
      ok: false,
      status: "invalid",
      exitCode: 2,
      mode: "preview",
      degraded: false,
      solverCalls: 0,
      projectPath,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      validation: EMPTY_VALIDATION_SUMMARY,
      missingModelTemplates: [],
      diagnostics: [diag],
    };
  }

  if (hasConfirm && !hasOutProject) {
    const diag = createDiagnostic({
      code: "UNSAFE_WRITE_TARGET",
      severity: "error",
      stage: "writeback",
      message: "Refusing to apply writeback: `--confirm` requires an explicit isolated target `--out-project <copy>`.",
      suggestion: "Original projects are strictly read-only; specify a new copy directory via `--out-project <copy>`.",
    });
    return {
      schemaVersion: 1,
      ok: false,
      status: "invalid",
      exitCode: 2,
      mode: "preview",
      degraded: false,
      solverCalls: 0,
      projectPath,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      validation: EMPTY_VALIDATION_SUMMARY,
      missingModelTemplates: [],
      diagnostics: [diag],
    };
  }

  const loadedSpec = await loadOptionalSpec(options.spec, options.specPath, options.mcSamples);

  // 1. Run baseline (Before) analysis with read-only fix proposal
  const before = await analyzeProject(projectPath, {
    ...(options.spec !== undefined ? { spec: options.spec } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    ...(options.mcSamples !== undefined ? { mcSamples: options.mcSamples } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    proposeFixes: true,
    ...(options.allowedRefs !== undefined ? { allowedRefs: options.allowedRefs } : {}),
    ...(options.fixSeries !== undefined ? { fixSeries: options.fixSeries } : {}),
    ...(options.fixMaxNeighbors !== undefined ? { fixMaxNeighbors: options.fixMaxNeighbors } : {}),
    ...(options.fixMaxChanges !== undefined ? { fixMaxChanges: options.fixMaxChanges } : {}),
    ...(options.fixMaxEvaluations !== undefined
      ? { fixMaxEvaluations: options.fixMaxEvaluations }
      : {}),
    ...(options.pareto !== undefined ? { pareto: options.pareto } : {}),
    ...(options.paretoObjective !== undefined ? { paretoObjective: options.paretoObjective } : {}),
    ...(options.paretoBudget !== undefined ? { paretoBudget: options.paretoBudget } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.solverFactory !== undefined ? { solverFactory: options.solverFactory } : {}),
  });

  const diagnostics: Diagnostic[] = [...before.diagnostics];

  if (before.status === "invalid" || before.status === "incomplete") {
    const earlyRes: FixProjectResult = {
      schemaVersion: 1,
      ok: false,
      status: before.status,
      exitCode: before.exitCode,
      mode: "preview",
      degraded: false,
      solverCalls: before.solverCalls,
      projectPath,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
      ...(before.manifest?.inputDigest !== undefined
        ? { inputDigest: before.manifest.inputDigest }
        : {}),
      validation: before.validation,
      missingModelTemplates: before.missingModelTemplates,
      before,
      diagnostics,
    };
    const htmlReportPath = await emitFixArtifacts(earlyRes, options);
    return htmlReportPath !== undefined ? { ...earlyRes, htmlReportPath } : earlyRes;
  }

  const fixProposal = before.fixProposal;
  const bestChangeSet = fixProposal?.bestCandidate?.changeSet;

  // 2. Preview-only mode (no --out-project, no --confirm)
  if (!hasOutProject) {
    const previewOk = Boolean(fixProposal?.feasible) || before.ok;
    const previewStatus: AnalysisStatus = previewOk ? "pass" : "fail";
    const previewExitCode: AnalysisExitCode = previewOk ? 0 : 1;

    const previewRes: FixProjectResult = {
      schemaVersion: 1,
      ok: previewOk,
      status: previewStatus,
      exitCode: previewExitCode,
      mode: "preview",
      degraded: false,
      solverCalls: before.solverCalls,
      projectPath,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
      ...(before.manifest?.inputDigest !== undefined
        ? { inputDigest: before.manifest.inputDigest }
        : {}),
      validation: before.validation,
      missingModelTemplates: before.missingModelTemplates,
      before,
      ...(fixProposal !== undefined ? { fixProposal } : {}),
      diagnostics,
    };
    const htmlReportPath = await emitFixArtifacts(previewRes, options);
    return htmlReportPath !== undefined ? { ...previewRes, htmlReportPath } : previewRes;
  }

  // 3. Apply + Verify mode: require feasible ChangeSet
  if (!fixProposal?.feasible || !bestChangeSet) {
    diagnostics.push(
      createDiagnostic({
        code: "NO_FEASIBLE_FIX",
        severity: "error",
        stage: "fix",
        message:
          fixProposal?.failureReason ??
          "No feasible E24/E96 ChangeSet found; refusing to write isolated copy.",
      })
    );
    const infeasibleRes: FixProjectResult = {
      schemaVersion: 1,
      ok: false,
      status: "fail",
      exitCode: 1,
      mode: "preview",
      degraded: false,
      solverCalls: before.solverCalls,
      projectPath,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
      ...(before.manifest?.inputDigest !== undefined
        ? { inputDigest: before.manifest.inputDigest }
        : {}),
      validation: before.validation,
      missingModelTemplates: before.missingModelTemplates,
      before,
      ...(fixProposal !== undefined ? { fixProposal } : {}),
      diagnostics,
    };
    const htmlReportPath = await emitFixArtifacts(infeasibleRes, options);
    return htmlReportPath !== undefined ? { ...infeasibleRes, htmlReportPath } : infeasibleRes;
  }

  // 4. Write ChangeSet to isolated copy via EdaBridge
  const bridge = options.bridge ?? new LcedaCliBridge();
  const writeback = await writeChangeSetToCopy(projectPath, bestChangeSet, {
    outProjectDir: options.outProjectDir!,
    confirm: true,
    bridge,
    ...(loadedSpec.spec !== undefined ? { spec: loadedSpec.spec } : {}),
    ...(options.blockOnFixedPartConflict !== undefined
      ? { blockOnFixedPartConflict: options.blockOnFixedPartConflict }
      : {}),
    ...(options.skipReconcile !== undefined ? { skipReconcile: options.skipReconcile } : {}),
    ...(options.requireNgspice !== undefined ? { requireNgspice: options.requireNgspice } : {}),
    ...(options.excludedRefs !== undefined ? { excludedRefs: options.excludedRefs } : {}),
    ...(options.headless !== undefined ? { headless: options.headless } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  diagnostics.push(...writeback.diagnostics);

  if (!writeback.ok || !writeback.copyManifestPath) {
    const failure = classifyWritebackFailure(writeback);
    const failedRes: FixProjectResult = {
      schemaVersion: 1,
      ok: false,
      status: failure.status,
      exitCode: failure.exitCode,
      mode: "preview",
      degraded: writeback.degraded === true,
      solverCalls: before.solverCalls,
      projectPath,
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
      ...(writeback.copyProjectPath !== undefined
        ? { copyProjectPath: writeback.copyProjectPath }
        : {}),
      ...(before.manifest?.inputDigest !== undefined
        ? { inputDigest: before.manifest.inputDigest }
        : {}),
      validation: before.validation,
      missingModelTemplates: before.missingModelTemplates,
      before,
      fixProposal,
      writeback,
      diagnostics,
    };
    const htmlReportPath = await emitFixArtifacts(failedRes, options);
    return htmlReportPath !== undefined ? { ...failedRes, htmlReportPath } : failedRes;
  }

  // 5. Mandatory independent post-write simulation verification (same spec, same MC seed)
  const after = await analyzeProject(writeback.copyManifestPath, {
    ...(options.spec !== undefined ? { spec: options.spec } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    ...(options.mcSamples !== undefined ? { mcSamples: options.mcSamples } : {}),
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    proposeFixes: false,
    pareto: false,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.solverFactory !== undefined ? { solverFactory: options.solverFactory } : {}),
  });
  diagnostics.push(...after.diagnostics);

  const comparison = buildFixVerificationComparison(before, after);
  if (!after.ok) {
    diagnostics.push(
      createDiagnostic({
        code: "WRITEBACK_VERIFY_FAILED",
        severity: after.status === "fail" ? "warning" : "error",
        stage: "writeback",
        message: `Post-writeback independent simulation verification finished with status="${after.status}" (exitCode=${after.exitCode}).`,
      })
    );
  }

  const finalResult: FixProjectResult = {
    schemaVersion: 1,
    ok: after.ok && writeback.ok,
    status: after.status,
    exitCode: after.exitCode,
    mode: "applied",
    degraded: false,
    solverCalls: before.solverCalls + after.solverCalls,
    projectPath,
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
    ...(writeback.copyProjectPath !== undefined
      ? { copyProjectPath: writeback.copyProjectPath }
      : {}),
    ...(before.manifest?.inputDigest !== undefined
      ? { inputDigest: before.manifest.inputDigest }
      : {}),
    validation: before.validation,
    missingModelTemplates: before.missingModelTemplates,
    before,
    after,
    fixProposal,
    appliedChangeSet: bestChangeSet,
    writeback,
    comparison,
    diagnostics,
  };

  const htmlReportPath = await emitFixArtifacts(finalResult, options);
  return htmlReportPath !== undefined ? { ...finalResult, htmlReportPath } : finalResult;
}
