import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  WasmSpiceSolver,
  extractLimitMetric,
  type AnalysisResult,
  type RunManifest,
  type SimSpec,
} from "../../src/index.js";
import {
  createDividerLoadProject,
  createRcLowpassProject,
} from "../helpers/golden-projects.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const CASE3_DIR = join(REPO_ROOT, "examples", "03-invalid-guards");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");

function runCli(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, ["--import", "tsx", CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test("CLI analyze RC lowpass (--mc-samples 10 --out <dir> --json): exit 0, exports reproducibility bundle, standalone nominal.cir re-runs in WasmSpiceSolver", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-cli-rc-"));
  try {
    const projectDir = join(tempDir, "project");
    const outDir = join(tempDir, "out");
    const fixture = await createRcLowpassProject(projectDir);

    const run = runCli([
      "analyze",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--mc-samples",
      "10",
      "--out",
      outDir,
      "--json",
    ]);

    assert.equal(run.status, 0, `CLI stderr: ${run.stderr}\nstdout: ${run.stdout}`);
    const parsed = JSON.parse(run.stdout) as AnalysisResult;
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, "pass");
    assert.equal(parsed.exitCode, 0);
    assert.ok(parsed.solverCalls >= 11);
    assert.ok(parsed.monteCarlo);
    assert.equal(parsed.monteCarlo.yield.planned, 10);
    assert.equal(parsed.monteCarlo.yield.passed, 10);
    assert.equal(parsed.monteCarlo.yield.unknown, 0);
    assert.equal(parsed.nominal?.netlistFile, "netlists/nominal.cir");

    // Verify all reproducibility bundle artifacts exist and parse cleanly
    for (const rel of [
      "spec.json",
      "samples.json",
      "manifest.json",
      "result.json",
      "netlists/nominal.cir",
    ]) {
      assert.equal(await fileExists(join(outDir, rel)), true, `Missing bundle file: ${rel}`);
    }

    const exportedSpec = JSON.parse(await readFile(join(outDir, "spec.json"), "utf8")) as SimSpec;
    assert.equal(exportedSpec.monteCarlo?.samples, 10);

    const exportedSamples = JSON.parse(await readFile(join(outDir, "samples.json"), "utf8")) as {
      seed?: number;
      algorithmVersion?: string;
      monteCarlo: unknown[];
      plans: unknown[];
    };
    assert.equal(exportedSamples.seed, 20261218);
    assert.equal(exportedSamples.algorithmVersion, "mulberry32-boxmuller-v1");
    assert.equal(exportedSamples.monteCarlo.length, 10);
    assert.equal(exportedSamples.plans.length, 11); // nominal + 10 MC

    const exportedManifest = JSON.parse(
      await readFile(join(outDir, "manifest.json"), "utf8")
    ) as RunManifest;
    assert.equal(exportedManifest.schemaVersion, 1);
    assert.equal(exportedManifest.totalSolverCalls, parsed.solverCalls);
    assert.ok(exportedManifest.exportedNetlists.some((n) => n.caseId === "nominal" && n.relativePath === "netlists/nominal.cir"));

    const exportedResult = JSON.parse(
      await readFile(join(outDir, "result.json"), "utf8")
    ) as AnalysisResult;
    assert.equal(exportedResult.exitCode, 0);
    assert.equal(exportedResult.nominal?.netlistFile, "netlists/nominal.cir");

    // Directly re-run exported netlists/nominal.cir in a fresh WasmSpiceSolver
    const nominalCir = await readFile(join(outDir, "netlists", "nominal.cir"), "utf8");
    const solver = new WasmSpiceSolver();
    try {
      const simResult = await solver.run(nominalCir);
      const rerunLimit = extractLimitMetric(simResult, fixture.spec.limits[0]!);
      assert.equal(rerunLimit.status, "pass");
      assert.ok(rerunLimit.measuredValue !== undefined);
      const origValue = parsed.nominal?.limits[0]?.measuredValue;
      assert.ok(origValue !== undefined);
      assert.ok(
        Math.abs(rerunLimit.measuredValue - origValue) < 1e-4,
        `Re-run nominal.cir mismatch: rerun=${rerunLimit.measuredValue}, orig=${origValue}`
      );
    } finally {
      await solver.dispose();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI analyze divider-load (--propose-fixes --out <dir> --json & human): exit 1, exports worst/failed .cir and recommends E24 910 Ohm", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-cli-divider-"));
  try {
    const projectDir = join(tempDir, "project");
    const outDir = join(tempDir, "out");
    const fixture = await createDividerLoadProject(projectDir);

    const jsonRun = runCli([
      "analyze",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--propose-fixes",
      "--out",
      outDir,
      "--json",
    ]);

    assert.equal(jsonRun.status, 1, `CLI stderr: ${jsonRun.stderr}\nstdout: ${jsonRun.stdout}`);
    const parsed = JSON.parse(jsonRun.stdout) as AnalysisResult;
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, "fail");
    assert.equal(parsed.exitCode, 1);
    assert.equal(parsed.corners?.yield.failed, 2);
    assert.equal(parsed.fixProposal?.feasible, true);
    assert.equal(parsed.fixProposal?.bestCandidate?.changeSet.changes[0]?.candidateValue, 910);
    assert.equal(
      parsed.fixProposal?.bestCandidate?.changeSet.changes[0]?.candidateFormatted,
      "910 Ω"
    );

    // Verify nominal, worst, and failed .cir files were exported and annotated
    const exportedNetlists = parsed.manifest?.exportedNetlists ?? [];
    assert.ok(exportedNetlists.some((n) => n.role === "nominal"));
    assert.ok(exportedNetlists.some((n) => n.role === "worst"));
    assert.ok(exportedNetlists.some((n) => n.role === "failed"));
    for (const rec of exportedNetlists) {
      assert.equal(
        await fileExists(join(outDir, rec.relativePath)),
        true,
        `Missing exported netlist ${rec.relativePath}`
      );
    }
    const failedCorner = parsed.corners?.cases.find((c) => c.status === "fail");
    assert.ok(failedCorner?.netlistFile?.startsWith("netlists/"));

    // Verify human-readable CLI output also exits 1 with key facts
    const humanRun = runCli([
      "analyze",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--propose-fixes",
    ]);
    assert.equal(humanRun.status, 1);
    assert.match(humanRun.stdout, /\[FAIL\] Analysis fail/);
    assert.match(humanRun.stdout, /Specification: fail \| Completeness: complete/);
    assert.match(humanRun.stdout, /load-boundary/);
    assert.match(humanRun.stdout, /910 Ω/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI analyze exit code 3 on solver timeout and exit code 2 on invalid CLI flags", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-cli-codes-"));
  try {
    const fixture = await createRcLowpassProject(tempDir);

    // Extremely small timeout (1ms) triggers WASM INIT_TIMEOUT / RUN_TIMEOUT -> exit 3
    const timeoutRun = runCli([
      "analyze",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--mc-samples",
      "2",
      "--timeout",
      "1",
      "--json",
    ]);
    assert.equal(timeoutRun.status, 3, `Expected timeout exit 3, got ${timeoutRun.status}: ${timeoutRun.stdout}`);
    const timeoutPayload = JSON.parse(timeoutRun.stdout) as AnalysisResult;
    assert.equal(timeoutPayload.status, "incomplete");
    assert.equal(timeoutPayload.exitCode, 3);
    assert.ok(timeoutPayload.diagnostics.some((d) => d.code === "SOLVER_TIMEOUT"));

    // Bad numeric flag -> exit 2, solverCalls === 0
    const badFlagRun = runCli([
      "analyze",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--mc-samples",
      "0",
      "--json",
    ]);
    assert.equal(badFlagRun.status, 2);
    const badFlagPayload = JSON.parse(badFlagRun.stdout) as AnalysisResult;
    assert.equal(badFlagPayload.status, "invalid");
    assert.equal(badFlagPayload.exitCode, 2);
    assert.equal(badFlagPayload.solverCalls, 0);

    // Missing --spec -> exit 2, solverCalls === 0
    const missingSpecRun = runCli(["analyze", fixture.manifestPath, "--json"]);
    assert.equal(missingSpecRun.status, 2);
    const missingSpecPayload = JSON.parse(missingSpecRun.stdout) as AnalysisResult;
    assert.equal(missingSpecPayload.status, "invalid");
    assert.equal(missingSpecPayload.exitCode, 2);
    assert.equal(missingSpecPayload.solverCalls, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Case 3 linkage: CLI analyze rejects all 3 examples/03-invalid-guards projects with exit 2 and solverCalls === 0", async () => {
  // 1. 01-missing-model-ic
  const c1Project = join(CASE3_DIR, "01-missing-model-ic", "missing-model-ic.eprj3");
  const c1Spec = join(CASE3_DIR, "01-missing-model-ic", "spec", "sim-spec.json");
  const c1Run = runCli(["analyze", c1Project, "--spec", c1Spec, "--json"]);
  assert.equal(c1Run.status, 2, `Case 3-1 stderr: ${c1Run.stderr}`);
  const c1Res = JSON.parse(c1Run.stdout) as AnalysisResult;
  assert.equal(c1Res.ok, false);
  assert.equal(c1Res.status, "invalid");
  assert.equal(c1Res.exitCode, 2);
  assert.equal(c1Res.solverCalls, 0);
  assert.ok(c1Res.diagnostics.some((d) => d.code === "UNMODELED_COMPONENT" && d.ref === "U1"));
  assert.equal(c1Res.missingModelTemplates.length, 1);

  // 2. 02-missing-gnd
  const c2Project = join(CASE3_DIR, "02-missing-gnd", "missing-gnd.eprj3");
  const c2Spec = join(CASE3_DIR, "02-missing-gnd", "spec", "sim-spec.json");
  const c2Run = runCli(["analyze", c2Project, "--spec", c2Spec, "--json"]);
  assert.equal(c2Run.status, 2, `Case 3-2 stderr: ${c2Run.stderr}`);
  const c2Res = JSON.parse(c2Run.stdout) as AnalysisResult;
  assert.equal(c2Res.ok, false);
  assert.equal(c2Res.status, "invalid");
  assert.equal(c2Res.exitCode, 2);
  assert.equal(c2Res.solverCalls, 0);
  assert.ok(c2Res.diagnostics.some((d) => d.code === "MISSING_GROUND"));

  // 3. 03-corrupted-dochead (both without --spec AND with a --spec)
  const c3Project = join(CASE3_DIR, "03-corrupted-dochead", "corrupted-dochead.eprj3");
  const c3NoSpecRun = runCli(["analyze", c3Project, "--json"]);
  assert.equal(c3NoSpecRun.status, 2, `Case 3-3 (no spec) stderr: ${c3NoSpecRun.stderr}`);
  const c3NoSpecRes = JSON.parse(c3NoSpecRun.stdout) as AnalysisResult;
  assert.equal(c3NoSpecRes.ok, false);
  assert.equal(c3NoSpecRes.status, "invalid");
  assert.equal(c3NoSpecRes.exitCode, 2);
  assert.equal(c3NoSpecRes.solverCalls, 0);
  const c3DiagNoSpec = c3NoSpecRes.diagnostics.find((d) => d.code === "CORRUPTED_DOCHEAD");
  assert.ok(c3DiagNoSpec);
  assert.equal(c3DiagNoSpec.location?.file, "sch/Schematic1/P1.esch2");
  assert.equal(c3DiagNoSpec.location?.line, 12);

  const c3WithSpecRun = runCli(["analyze", c3Project, "--spec", c2Spec, "--json"]);
  assert.equal(c3WithSpecRun.status, 2, `Case 3-3 (with spec) stderr: ${c3WithSpecRun.stderr}`);
  const c3WithSpecRes = JSON.parse(c3WithSpecRun.stdout) as AnalysisResult;
  assert.equal(c3WithSpecRes.ok, false);
  assert.equal(c3WithSpecRes.status, "invalid");
  assert.equal(c3WithSpecRes.exitCode, 2);
  assert.equal(c3WithSpecRes.solverCalls, 0);
  const c3DiagWithSpec = c3WithSpecRes.diagnostics.find((d) => d.code === "CORRUPTED_DOCHEAD");
  assert.ok(c3DiagWithSpec);
  assert.equal(c3DiagWithSpec.location?.file, "sch/Schematic1/P1.esch2");
  assert.equal(c3DiagWithSpec.location?.line, 12);
});
