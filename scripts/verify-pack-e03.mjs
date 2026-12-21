import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_BUFFER = 64 * 1024 * 1024;
const REQUIRED_SCHEMAS = [
  "sim-spec.v1.schema.json",
  "result.v1.schema.json",
  "fault-injection.v1.schema.json",
];

function resolveNpmCliJs() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (candidate && /\.[cm]?js$/i.test(candidate) && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function runNpm(args, cwd) {
  const npmCliJs = resolveNpmCliJs();
  if (npmCliJs) {
    return spawnSync(process.execPath, [npmCliJs, ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
    });
  }
  if (process.platform === "win32") {
    return spawnSync("npm.cmd", args, {
      cwd,
      encoding: "utf8",
      shell: true,
      maxBuffer: MAX_BUFFER,
    });
  }
  return spawnSync("npm", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
}

function runNode(args, cwd, extraEnv = {}) {
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, ...extraEnv },
  });
}

function formatProcDiag(label, proc) {
  const parts = [`${label} failed (status=${String(proc.status)})`];
  if (proc.error) parts.push(`error=${proc.error.message}`);
  if (proc.stderr?.trim()) parts.push(`stderr:\n${proc.stderr.trim().slice(0, 2000)}`);
  if (proc.stdout?.trim()) parts.push(`stdout:\n${proc.stdout.trim().slice(0, 2000)}`);
  return parts.join("\n");
}

function parseJsonStdout(label, proc) {
  try {
    return JSON.parse(proc.stdout);
  } catch (err) {
    throw new Error(`${label} produced invalid JSON: ${err.message}\n${formatProcDiag(label, proc)}`);
  }
}

function cleanupDirWithRetry(targetDir) {
  if (!targetDir || !existsSync(targetDir)) return;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      rmSync(targetDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
      if (!existsSync(targetDir)) return;
    } catch {
      // Retry on transient Windows EBUSY / EPERM locks
    }
    const until = Date.now() + 200 * (attempt + 1);
    while (Date.now() < until) {
      // Short synchronous backoff only during final cleanup retry
    }
  }
}

function buildSdkVerificationScript() {
  return `import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  WasmSpiceSolver,
  analyzeProject,
  loadModelAsset,
  loadReportAsset,
  renderHtmlReport,
  resolveModelAssetsDir,
  resolveReportAssetsDir,
  runFaultInjection,
} from "eprj3-spice-guard";

const installedPkgDir = path.resolve(process.env.E03_INSTALLED_PKG_DIR);
const repoRoot = path.resolve(process.env.E03_REPO_ROOT);
const case1Project = process.env.E03_CASE1_PROJECT;
const case1Spec = process.env.E03_CASE1_SPEC;
const norm = (p) => path.resolve(p).toLowerCase();
const isInside = (child, parent) => {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p + path.sep);
};

// 1. Verify dist/worker.js exists and executes real WASM simulation
const workerPath = path.join(installedPkgDir, "dist", "worker.js");
assert.equal(existsSync(workerPath), true, "Missing installed dist/worker.js");
const solver = new WasmSpiceSolver();
let workerPoints = 0;
try {
  const sim = await solver.run([
    "E03 Worker Smoke",
    "V1 in 0 PULSE(0 5 0 1u 1u 10m 20m)",
    "R1 in out 1k",
    "C1 out 0 1u",
    ".tran 0.1m 5m uic",
    ".end",
  ].join("\\n"));
  assert.equal(sim.dataType, "real");
  assert.ok(sim.numPoints > 0, "Worker simulation returned 0 points");
  workerPoints = sim.numPoints;
} finally {
  await solver.dispose();
}

// 2. Verify all 12 built-in models + manifest.json resolve from installed package
const modelDir = resolveModelAssetsDir();
assert.equal(isInside(modelDir, installedPkgDir), true, "Model assets dir not inside installed package: " + modelDir);
assert.equal(isInside(modelDir, repoRoot), false, "Model assets dir leaked back to repo root: " + modelDir);
assert.equal(isInside(modelDir, path.join(installedPkgDir, "dist")), false, "Installed package unexpectedly resolved dist/assets");

const manifestPath = path.join(modelDir, "manifest.json");
assert.equal(existsSync(manifestPath), true, "Missing installed assets/models/manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
assert.equal(Array.isArray(manifest.models), true);
assert.equal(manifest.models.length, 12, "Expected 12 built-in models, got " + manifest.models.length);
for (const entry of manifest.models) {
  const modelFile = path.join(modelDir, entry.file);
  assert.equal(existsSync(modelFile), true, "Missing installed model file: " + entry.file);
  const loaded = loadModelAsset(entry.file);
  assert.ok(loaded.length > 0, "Empty model asset: " + entry.file);
}

// 3. Verify report assets resolve from installed package with zero external URLs
const reportDir = resolveReportAssetsDir();
assert.equal(isInside(reportDir, installedPkgDir), true, "Report assets dir not inside installed package: " + reportDir);
assert.equal(isInside(reportDir, repoRoot), false, "Report assets dir leaked back to repo root: " + reportDir);
for (const assetName of ["styles.css", "workbench.js"]) {
  const content = loadReportAsset(assetName);
  assert.ok(content.length > 0, "Empty report asset: " + assetName);
  assert.equal(/https?:\\/\\//i.test(content), false, "External URL found in report asset: " + assetName);
}

// 4. Verify all 3 JSON Schemas exist and parse cleanly
const schemasDir = path.join(installedPkgDir, "schemas");
const requiredSchemas = [
  "sim-spec.v1.schema.json",
  "result.v1.schema.json",
  "fault-injection.v1.schema.json",
];
for (const schemaName of requiredSchemas) {
  const schemaPath = path.join(schemasDir, schemaName);
  assert.equal(existsSync(schemaPath), true, "Missing installed schema: " + schemaName);
  const parsed = JSON.parse(readFileSync(schemaPath, "utf8"));
  assert.equal(typeof parsed, "object");
  assert.ok(parsed && typeof parsed.$schema === "string", "Invalid JSON Schema $schema in " + schemaName);
}

// 5. Run real analyzeProject + runFaultInjection + renderHtmlReport
const analysis = await analyzeProject(case1Project, {
  specPath: case1Spec,
  mcSamples: 4,
  concurrency: 2,
});
assert.equal(analysis.schemaVersion, 1);
assert.equal(analysis.completeness, "complete");
assert.ok(analysis.solverCalls > 0, "SDK analyzeProject solverCalls must be > 0");
assert.equal(analysis.monteCarlo?.yield.planned, 4);

const fault = await runFaultInjection(case1Project, {
  specPath: case1Spec,
  auto: true,
  maxFaults: 3,
  concurrency: 2,
});
assert.equal(fault.schemaVersion, 1);
assert.ok(fault.totalFaults > 0 && fault.totalFaults <= 3);
assert.equal(fault.readOnlyGuaranteed, true);
assert.ok(fault.solverCalls > 0, "SDK runFaultInjection solverCalls must be > 0");

const html = renderHtmlReport(analysis, { faultInjection: fault });
assert.ok(html.length > 1000, "Rendered HTML report is unexpectedly short");
assert.match(html, /<!doctype html>/i);
assert.equal(/https?:\\/\\//i.test(html), false, "SDK rendered HTML report must contain 0 http(s):// URLs");

console.log(JSON.stringify({
  ok: true,
  workerPoints,
  modelCount: manifest.models.length,
  modelDir,
  reportDir,
  schemaCount: requiredSchemas.length,
  analysisStatus: analysis.status,
  analysisSolverCalls: analysis.solverCalls,
  faultStatus: fault.status,
  faultCount: fault.totalFaults,
  faultSolverCalls: fault.solverCalls,
  htmlBytes: Buffer.byteLength(html, "utf8"),
}));
`;
}

function main() {
  const startedAt = Date.now();
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));

  for (const rel of ["dist/cli.js", "dist/index.js", "dist/index.d.ts", "dist/worker.js"]) {
    assert.equal(
      existsSync(path.join(REPO_ROOT, rel)),
      true,
      `Missing built artifact "${rel}". Run "npm run build" before "npm run verify:e03".`
    );
  }

  let packTempDir = "";
  let workDir = "";

  try {
    // Step 1: npm pack into temporary directory (keep repo root completely clean)
    packTempDir = mkdtempSync(path.join(tmpdir(), "spice-guard-e03-pack-"));
    const packProc = runNpm(["pack", "--json", "--pack-destination", packTempDir], REPO_ROOT);
    assert.equal(packProc.status, 0, formatProcDiag("npm pack", packProc));

    const packArray = parseJsonStdout("npm pack --json", packProc);
    assert.ok(Array.isArray(packArray) && packArray.length === 1, "Unexpected npm pack --json shape");
    const packInfo = packArray[0];
    const tarballPath = path.join(packTempDir, packInfo.filename);
    assert.equal(existsSync(tarballPath), true, `Packed tarball missing: ${tarballPath}`);
    assert.equal(
      existsSync(path.join(REPO_ROOT, packInfo.filename)),
      false,
      `Tarball leaked into repo root: ${packInfo.filename}`
    );

    const packedPaths = packInfo.files.map((f) => f.path);
    assert.equal(
      packedPaths.some((p) => p.endsWith(".map")),
      false,
      `Tarball must exclude sourcemaps (.map): ${packedPaths.filter((p) => p.endsWith(".map")).join(", ")}`
    );
    assert.equal(
      packedPaths.some((p) => p.startsWith("dist/assets/") || p.startsWith("dist/schemas/")),
      false,
      "Tarball must exclude duplicate dist/assets/ and dist/schemas/ directories"
    );
    for (const required of [
      "dist/cli.js",
      "dist/index.js",
      "dist/index.d.ts",
      "dist/worker.js",
      "assets/models/manifest.json",
      "assets/report/styles.css",
      "assets/report/workbench.js",
      ...REQUIRED_SCHEMAS.map((s) => `schemas/${s}`),
    ]) {
      assert.equal(packedPaths.includes(required), true, `Tarball missing required file: ${required}`);
    }

    // Step 2: Create isolated work dir outside repo with BOTH Chinese characters AND spaces
    workDir = path.join(
      tmpdir(),
      `SpiceGuard E03 干净测试-${Date.now()}-${randomBytes(4).toString("hex")}`
    );
    mkdirSync(workDir, { recursive: true });
    assert.match(workDir, /[\u4e00-\u9fff]/, "Isolated work dir must contain Chinese characters");
    assert.ok(workDir.includes(" "), "Isolated work dir must contain spaces");
    assert.equal(
      path.resolve(workDir).toLowerCase().startsWith(path.resolve(REPO_ROOT).toLowerCase() + path.sep),
      false,
      "Isolated work dir must be outside repo root"
    );

    writeFileSync(
      path.join(workDir, "package.json"),
      JSON.stringify({ name: "spice-guard-e03-consumer", private: true, type: "module" }, null, 2)
    );

    // Clean install packed tarball
    let installMode = "prefer-offline";
    let installProc = runNpm(["install", "--no-audit", "--no-fund", "--prefer-offline", tarballPath], workDir);
    if (installProc.status !== 0) {
      const localEngineDir = path.join(REPO_ROOT, "node_modules", "eecircuit-engine");
      if (existsSync(localEngineDir)) {
        const enginePack = runNpm(["pack", "--json", "--pack-destination", packTempDir], localEngineDir);
        if (enginePack.status === 0) {
          const engineInfo = parseJsonStdout("npm pack eecircuit-engine", enginePack)[0];
          const engineTgz = path.join(packTempDir, engineInfo.filename);
          installProc = runNpm(["install", "--no-audit", "--no-fund", "--offline", engineTgz, tarballPath], workDir);
          installMode = "offline-tarball-fallback";
        }
      }
    }
    assert.equal(installProc.status, 0, formatProcDiag("npm install tarball", installProc));

    // Verify installed package layout & bin shim
    const installedPkgDir = path.join(workDir, "node_modules", pkg.name);
    const installedCliJs = path.join(installedPkgDir, "dist", "cli.js");
    assert.equal(existsSync(installedCliJs), true, `Installed CLI missing: ${installedCliJs}`);
    assert.ok(readFileSync(installedCliJs, "utf8").startsWith("#!/usr/bin/env node"), "dist/cli.js missing shebang");
    assert.equal(existsSync(path.join(installedPkgDir, "dist", "assets")), false, "Installed pkg should not contain dist/assets");
    assert.equal(existsSync(path.join(installedPkgDir, "dist", "schemas")), false, "Installed pkg should not contain dist/schemas");
    const installedDistEntries = readdirSync(path.join(installedPkgDir, "dist"));
    assert.equal(
      installedDistEntries.some((name) => name.endsWith(".map")),
      false,
      "Installed pkg dist/ should not contain .map files"
    );
    const binPath = path.join(
      workDir,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "spice-guard.cmd" : "spice-guard"
    );
    assert.equal(existsSync(binPath), true, `Installed CLI bin shim missing: ${binPath}`);

    // Step 3: Copy minimal test fixtures into isolated workDir (100% decoupled from repo paths)
    const fixturesDir = path.join(workDir, "fixtures");
    cpSync(
      path.join(REPO_ROOT, "examples", "01-555-breathing", "project"),
      path.join(fixturesDir, "01-555-breathing", "project"),
      { recursive: true }
    );
    cpSync(
      path.join(REPO_ROOT, "examples", "01-555-breathing", "spec"),
      path.join(fixturesDir, "01-555-breathing", "spec"),
      { recursive: true }
    );
    cpSync(
      path.join(REPO_ROOT, "examples", "03-invalid-guards", "01-missing-model-ic"),
      path.join(fixturesDir, "03-invalid-guards", "01-missing-model-ic"),
      { recursive: true }
    );

    const case1Project = path.join(fixturesDir, "01-555-breathing", "project", "typec-555-breathing-led.eprj3");
    const case1Spec = path.join(fixturesDir, "01-555-breathing", "spec", "sim-spec.json");
    const case3Project = path.join(fixturesDir, "03-invalid-guards", "01-missing-model-ic", "missing-model-ic.eprj3");
    const case3Spec = path.join(fixturesDir, "03-invalid-guards", "01-missing-model-ic", "spec", "sim-spec.json");
    const cliHtmlOut = path.join(workDir, "cli-analyze-report.html");

    const runCli = (args) => runNode([installedCliJs, ...args], workDir);

    // Step 4.1: CLI --version & doctor --json
    const versionProc = runCli(["--version"]);
    assert.equal(versionProc.status, 0, formatProcDiag("CLI --version", versionProc));
    assert.equal(versionProc.stdout.trim(), pkg.version, `Unexpected --version output: ${versionProc.stdout}`);
    if (process.platform !== "win32") {
      const binVersionProc = spawnSync(binPath, ["--version"], {
        cwd: workDir,
        encoding: "utf8",
        maxBuffer: MAX_BUFFER,
      });
      assert.equal(binVersionProc.status, 0, formatProcDiag("bin/spice-guard --version", binVersionProc));
      assert.equal(binVersionProc.stdout.trim(), pkg.version);
    }

    const doctorProc = runCli(["doctor", "--json"]);
    assert.equal(doctorProc.status, 0, formatProcDiag("CLI doctor --json", doctorProc));
    const doctorJson = parseJsonStdout("CLI doctor --json", doctorProc);
    assert.equal(doctorJson.ok, true, "doctor --json ok must be true");
    assert.match(String(doctorJson.spiceEngine), /wasm/i);
    assert.ok(doctorJson.selfTest?.numPoints > 0, "doctor selfTest numPoints must be > 0");
    assert.ok(
      doctorJson.selfTest?.vOutAt5ms >= 4.85 && doctorJson.selfTest?.vOutAt5ms <= 5.05,
      `doctor selfTest vOutAt5ms out of range: ${doctorJson.selfTest?.vOutAt5ms}`
    );

    // Step 4.2: CLI validate Case 1 (valid -> exit 0) & Case 3 (invalid -> exit 2, solverCalls === 0)
    const valCase1Proc = runCli(["validate", case1Project, "--spec", case1Spec, "--json"]);
    assert.equal(valCase1Proc.status, 0, formatProcDiag("CLI validate Case 1", valCase1Proc));
    const valCase1Json = parseJsonStdout("CLI validate Case 1", valCase1Proc);
    assert.equal(valCase1Json.ok, true);
    assert.equal(valCase1Json.exitCode, 0);
    assert.equal(valCase1Json.solverCalls, 0);
    assert.equal(valCase1Json.summary?.missingModelCount, 0);

    const valCase3Proc = runCli(["validate", case3Project, "--spec", case3Spec, "--json"]);
    assert.equal(valCase3Proc.status, 2, formatProcDiag("CLI validate Case 3", valCase3Proc));
    const valCase3Json = parseJsonStdout("CLI validate Case 3", valCase3Proc);
    assert.equal(valCase3Json.ok, false);
    assert.equal(valCase3Json.exitCode, 2);
    assert.equal(valCase3Json.solverCalls, 0);
    assert.equal(
      Array.isArray(valCase3Json.diagnostics) &&
        valCase3Json.diagnostics.some((d) => d.code === "UNMODELED_COMPONENT"),
      true,
      "Case 3 validate must emit UNMODELED_COMPONENT"
    );

    // Step 4.3: CLI analyze --joint --pareto --mc-samples 16 --html <out.html> --json
    const analyzeProc = runCli([
      "analyze",
      case1Project,
      "--spec",
      case1Spec,
      "--joint",
      "--pareto",
      "--pareto-budget",
      "6",
      "--mc-samples",
      "16",
      "--concurrency",
      "2",
      "--html",
      cliHtmlOut,
      "--json",
    ]);
    assert.ok(
      analyzeProc.status === 0 || analyzeProc.status === 1,
      formatProcDiag("CLI analyze Case 1", analyzeProc)
    );
    const analyzeJson = parseJsonStdout("CLI analyze Case 1", analyzeProc);
    assert.equal(analyzeJson.schemaVersion, 1);
    assert.equal(analyzeJson.completeness, "complete");
    assert.ok(analyzeJson.solverCalls > 0, "CLI analyze solverCalls must be > 0");
    assert.equal(analyzeJson.monteCarlo?.yield?.planned, 16);
    assert.ok(analyzeJson.jointAnalysis, "CLI analyze missing jointAnalysis");
    assert.ok(analyzeJson.fixProposal?.pareto, "CLI analyze missing fixProposal.pareto");
    assert.equal(existsSync(cliHtmlOut), true, "CLI analyze did not write HTML report");
    const cliHtml = readFileSync(cliHtmlOut, "utf8");
    assert.match(cliHtml, /<!doctype html>/i);
    assert.equal(/https?:\/\//i.test(cliHtml), false, "CLI HTML report must contain 0 http(s):// URLs");

    // Step 4.4: CLI fault --auto --max-faults 6 --json
    const faultProc = runCli([
      "fault",
      case1Project,
      "--spec",
      case1Spec,
      "--auto",
      "--max-faults",
      "6",
      "--concurrency",
      "2",
      "--json",
    ]);
    assert.ok(
      faultProc.status === 0 || faultProc.status === 1,
      formatProcDiag("CLI fault Case 1", faultProc)
    );
    const faultJson = parseJsonStdout("CLI fault Case 1", faultProc);
    assert.equal(faultJson.schemaVersion, 1);
    assert.ok(faultJson.totalFaults > 0 && faultJson.totalFaults <= 6);
    assert.equal(faultJson.cases?.length, faultJson.totalFaults);
    assert.equal(faultJson.readOnlyGuaranteed, true);
    assert.ok(faultJson.solverCalls > 0, "CLI fault solverCalls must be > 0");

    // Step 5: External ESM SDK verification inside isolated workDir
    const sdkScriptPath = path.join(workDir, "verify-sdk.mjs");
    writeFileSync(sdkScriptPath, buildSdkVerificationScript(), "utf8");
    const sdkProc = runNode([sdkScriptPath], workDir, {
      E03_INSTALLED_PKG_DIR: installedPkgDir,
      E03_REPO_ROOT: REPO_ROOT,
      E03_CASE1_PROJECT: case1Project,
      E03_CASE1_SPEC: case1Spec,
    });
    assert.equal(sdkProc.status, 0, formatProcDiag("External ESM SDK smoke", sdkProc));
    const sdkSummary = parseJsonStdout("External ESM SDK smoke", sdkProc);
    assert.equal(sdkSummary.ok, true);

    const elapsedMs = Date.now() - startedAt;
    const summary = {
      ok: true,
      elapsedMs,
      nodeVersion: process.version,
      platform: process.platform,
      installMode,
      workDirName: path.basename(workDir),
      pack: {
        filename: packInfo.filename,
        files: packInfo.entryCount,
        packedBytes: packInfo.size,
        unpackedBytes: packInfo.unpackedSize,
      },
      cli: {
        version: versionProc.stdout.trim(),
        doctorVOutAt5ms: doctorJson.selfTest.vOutAt5ms,
        validateCase1Exit: valCase1Proc.status,
        validateCase3Exit: valCase3Proc.status,
        validateCase3SolverCalls: valCase3Json.solverCalls,
        analyzeExit: analyzeProc.status,
        analyzeStatus: analyzeJson.status,
        analyzeSolverCalls: analyzeJson.solverCalls,
        analyzeHtmlBytes: Buffer.byteLength(cliHtml, "utf8"),
        faultExit: faultProc.status,
        faultStatus: faultJson.status,
        faultCount: faultJson.totalFaults,
        faultSolverCalls: faultJson.solverCalls,
      },
      sdk: {
        workerPoints: sdkSummary.workerPoints,
        modelCount: sdkSummary.modelCount,
        schemaCount: sdkSummary.schemaCount,
        analysisStatus: sdkSummary.analysisStatus,
        analysisSolverCalls: sdkSummary.analysisSolverCalls,
        faultStatus: sdkSummary.faultStatus,
        faultCount: sdkSummary.faultCount,
        faultSolverCalls: sdkSummary.faultSolverCalls,
        htmlBytes: sdkSummary.htmlBytes,
      },
    };
    console.log(`[E03 PASS] Clean-install smoke gate succeeded in ${(elapsedMs / 1000).toFixed(2)}s`);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    cleanupDirWithRetry(workDir);
    cleanupDirWithRetry(packTempDir);
  }
}

main();
