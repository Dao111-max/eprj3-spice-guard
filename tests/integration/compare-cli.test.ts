import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyzeProject,
  type MeasurementCompareResult,
} from "../../src/index.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");
const VERIFY_SCRIPT = join(REPO_ROOT, "scripts", "verify-native-ngspice.mjs");

function runCli(args: readonly string[]): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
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

function runVerifyScript(args: readonly string[]): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
} {
  const result = spawnSync(process.execPath, ["--import", "tsx", VERIFY_SCRIPT, ...args], {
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

test("CLI --help advertises spice-guard compare subcommand", () => {
  const helpRun = runCli(["--help"]);
  assert.equal(helpRun.status, 0);
  assert.match(
    helpRun.stdout,
    /spice-guard compare <result\.json> --measured <json\|csv> \[--probe <name>\] \[--out <dir>\] \[--json\]/
  );
});

test("CLI compare end-to-end on real Case 2 AC AnalysisResult using synthetic calibration fixtures (exit 0/1/2, JSON/CSV, --out)", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-compare-cli-"));
  try {
    const projectPath = join(
      REPO_ROOT,
      "examples",
      "02-active-filter-ref",
      "project",
      "active-filter-ref.eprj3"
    );
    const specPath = join(
      REPO_ROOT,
      "examples",
      "02-active-filter-ref",
      "spec",
      "ac-filter.sim-spec.json"
    );

    const analysis = await analyzeProject(projectPath, {
      specPath,
      mcSamples: 12,
      concurrency: 2,
    });
    assert.ok(analysis.nominal);
    assert.ok(analysis.waveforms && analysis.waveforms.length > 0);

    const resultPath = join(tempDir, "result.json");
    await writeFile(resultPath, `${JSON.stringify(analysis, null, 2)}\n`, "utf8");

    const cutoffNom =
      analysis.nominal.limits.find((l) => l.limitId === "filter-cutoff-hz")?.measuredValue ??
      1065.7;
    const gainNom =
      analysis.nominal.limits.find((l) => l.limitId === "filter-passband-gain")?.measuredValue ??
      0;

    // 1) Synthetic calibration JSON matching simulated band -> exit 0 + --out bundle
    const matchJsonPath = join(tempDir, "synthetic-match.json");
    await writeFile(
      matchJsonPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          syntheticFixture: true,
          instrument: "Synthetic Calibration Fixture (NOT lab data)",
          ambientTempC: 25,
          measurements: [
            {
              limitId: "filter-cutoff-hz",
              value: cutoffNom + 2.5,
              unit: "Hz",
              uncertainty: 5,
              note: "Synthetic in-band calibration value",
            },
            {
              limitId: "filter-passband-gain",
              value: gainNom,
              unit: "dB",
              uncertainty: 0.05,
              note: "Synthetic in-band calibration value",
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );

    const outDir = join(tempDir, "compare-out");
    const matchRun = runCli([
      "compare",
      resultPath,
      "--measured",
      matchJsonPath,
      "--out",
      outDir,
      "--json",
    ]);
    assert.equal(matchRun.status, 0, `stderr=${matchRun.stderr}\nstdout=${matchRun.stdout}`);
    const matchParsed = JSON.parse(matchRun.stdout) as MeasurementCompareResult & {
      readonly outDir?: string;
      readonly resultJsonPath?: string;
      readonly summaryMdPath?: string;
    };
    assert.equal(matchParsed.schemaVersion, 1);
    assert.equal(matchParsed.ok, true);
    assert.equal(matchParsed.exitCode, 0);
    assert.equal(matchParsed.summary.matched, 2);
    assert.equal(await fileExists(join(outDir, "compare-result.json")), true);
    assert.equal(await fileExists(join(outDir, "compare-summary.md")), true);

    const summaryMd = await readFile(join(outDir, "compare-summary.md"), "utf8");
    assert.match(summaryMd, /SpiceGuard 实测与仿真对标报告/);
    assert.match(summaryMd, /filter-cutoff-hz/);

    // 2) Synthetic calibration JSON with severe cutoff mismatch -> exit 1 + X7R/OpAmp hints
    const mismatchJsonPath = join(tempDir, "synthetic-mismatch.json");
    await writeFile(
      mismatchJsonPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          syntheticFixture: true,
          measurements: [
            {
              limitId: "filter-cutoff-hz",
              value: cutoffNom + 420,
              unit: "Hz",
              uncertainty: 5,
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );
    const mismatchRun = runCli(["compare", resultPath, "--measured", mismatchJsonPath, "--json"]);
    assert.equal(mismatchRun.status, 1, `stderr=${mismatchRun.stderr}\nstdout=${mismatchRun.stdout}`);
    const mismatchParsed = JSON.parse(mismatchRun.stdout) as MeasurementCompareResult;
    assert.equal(mismatchParsed.ok, false);
    assert.equal(mismatchParsed.overallStatus, "mismatch");
    assert.match(mismatchParsed.calibrationHints.join("\n"), /X5R\/X7R/);

    // 3) Synthetic AC Bode CSV aligned against real waveform bundle -> exit 0 (in-envelope) and exit 1 (shifted)
    const wfBundle = analysis.waveforms.find((w) => w.probe === "v(VOUT_FLT)")!;
    assert.ok(wfBundle.nominal && wfBundle.nominal.x.length > 10);
    const sampledRows: string[] = [
      "# syntheticFixture: true",
      "# analysis: ac",
      "# xUnit: Hz",
      "# yUnit: dB",
      "# uncertainty: 0.2",
      "freq_hz,gain_db",
    ];
    const shiftedRows: string[] = [
      "# syntheticFixture: true",
      "# analysis: ac",
      "# xUnit: Hz",
      "# yUnit: dB",
      "# uncertainty: 0.2",
      "freq_hz,gain_db",
    ];
    for (let i = 0; i < wfBundle.nominal.x.length; i += Math.max(1, Math.floor(wfBundle.nominal.x.length / 12))) {
      const fx = wfBundle.nominal.x[i]!;
      const fy = wfBundle.nominal.y[i]!;
      sampledRows.push(`${fx},${fy}`);
      shiftedRows.push(`${fx},${fy - 12}`);
    }

    const csvOkPath = join(tempDir, "synthetic-bode-ok.csv");
    const csvBadPath = join(tempDir, "synthetic-bode-bad.csv");
    await writeFile(csvOkPath, `${sampledRows.join("\n")}\n`, "utf8");
    await writeFile(csvBadPath, `${shiftedRows.join("\n")}\n`, "utf8");

    const csvOkRun = runCli([
      "compare",
      resultPath,
      "--measured",
      csvOkPath,
      "--probe",
      "v(VOUT_FLT)",
      "--json",
    ]);
    assert.equal(csvOkRun.status, 0, `stderr=${csvOkRun.stderr}\nstdout=${csvOkRun.stdout}`);
    const csvOkParsed = JSON.parse(csvOkRun.stdout) as MeasurementCompareResult;
    assert.equal(csvOkParsed.mode, "waveform");
    assert.equal(csvOkParsed.waveform?.status, "match");
    assert.ok((csvOkParsed.waveform?.overlapPoints ?? 0) >= 8);

    const csvBadRun = runCli([
      "compare",
      resultPath,
      "--measured",
      csvBadPath,
      "--probe",
      "v(VOUT_FLT)",
    ]);
    assert.equal(csvBadRun.status, 1);
    assert.match(csvBadRun.stdout, /\[MISMATCH\]/);

    // 4) Invalid CLI usage / unreadable / malformed inputs -> exit 2
    assert.equal(runCli(["compare", resultPath]).status, 2);
    assert.equal(
      runCli(["compare", join(tempDir, "missing.json"), "--measured", matchJsonPath]).status,
      2
    );
    const badJsonPath = join(tempDir, "bad.json");
    await writeFile(badJsonPath, "{not valid json", "utf8");
    assert.equal(
      runCli(["compare", resultPath, "--measured", badJsonPath, "--json"]).status,
      2
    );
    const nonResultPath = join(tempDir, "not-result.json");
    await writeFile(nonResultPath, JSON.stringify({ hello: "world" }), "utf8");
    assert.equal(
      runCli(["compare", nonResultPath, "--measured", matchJsonPath]).status,
      2
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("scripts/verify-native-ngspice.mjs: all 10 benchmarks compile and pass WASM-only verification while preserving native flags", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-verify-10bench-"));
  try {
    const outJson = join(tempDir, "wasm-10.json");
    const outMd = join(tempDir, "wasm-10.md");

    const wasmRun = runVerifyScript([
      "--src",
      "--wasm-only",
      "--out-json",
      outJson,
      "--out-md",
      outMd,
    ]);
    assert.equal(
      wasmRun.status,
      0,
      `verify-native-ngspice --wasm-only failed:\nstderr=${wasmRun.stderr}\nstdout=${wasmRun.stdout}`
    );

    const report = JSON.parse(await readFile(outJson, "utf8")) as {
      readonly schemaVersion: number;
      readonly mode: string;
      readonly status: string;
      readonly ok: boolean;
      readonly nativeNgspice: { readonly available: boolean; readonly skippedByFlag?: boolean };
      readonly summary: { readonly total: number; readonly passed: number; readonly failed: number };
      readonly benchmarks: ReadonlyArray<{
        readonly id: string;
        readonly passed: boolean;
        readonly wasm: { readonly numPoints: number };
        readonly native: null;
        readonly wasmChecks: {
          readonly missingVariables: readonly string[];
          readonly metricEvaluations: ReadonlyArray<{ readonly id: string; readonly passed: boolean }>;
        };
      }>;
    };

    assert.equal(report.schemaVersion, 1);
    assert.equal(report.mode, "wasm-only");
    assert.equal(report.status, "wasm-only-passed");
    assert.equal(report.ok, true);
    assert.equal(report.nativeNgspice.available, false);
    assert.equal(report.nativeNgspice.skippedByFlag, true);
    assert.equal(report.summary.total, 10);
    assert.equal(report.summary.passed, 10);
    assert.equal(report.summary.failed, 0);

    const ids = report.benchmarks.map((b) => b.id);
    assert.deepEqual(ids, [
      "golden-rc-tran",
      "golden-rc-ac",
      "golden-divider-dc",
      "golden-divider-op",
      "case1-555-breathing",
      "case2-active-filter-ac",
      "case2-tl431-tran",
      "stranger-01-multisheet-ldo-opamp",
      "stranger-02-mosfet-zener-mixed-gnd",
      "stranger-03-dual-opamp-8pin",
    ]);

    for (const bench of report.benchmarks) {
      assert.equal(bench.passed, true, `Benchmark ${bench.id} failed`);
      assert.ok(bench.wasm.numPoints > 0, `Benchmark ${bench.id} produced 0 points`);
      assert.equal(bench.native, null);
      assert.deepEqual(bench.wasmChecks.missingVariables, []);
    }

    const s1 = report.benchmarks.find((b) => b.id === "stranger-01-multisheet-ldo-opamp")!;
    assert.deepEqual(
      s1.wasmChecks.metricEvaluations.map((m) => m.id),
      ["ldo-vout-3v3", "amp-vout-2x"]
    );
    const s2 = report.benchmarks.find((b) => b.id === "stranger-02-mosfet-zener-mixed-gnd")!;
    assert.deepEqual(
      s2.wasmChecks.metricEvaluations.map((m) => m.id),
      ["nmos-off-drain", "nmos-on-drain", "zener-clamp-5v1", "agnd-tie-drop"]
    );
    const s3 = report.benchmarks.find((b) => b.id === "stranger-03-dual-opamp-8pin")!;
    assert.deepEqual(
      s3.wasmChecks.metricEvaluations.map((m) => m.id),
      ["dual-cutoff-hz", "dual-passband-gain"]
    );

    const md = await readFile(outMd, "utf8");
    assert.match(md, /Native `ngspice` Not Run/);
    assert.match(md, /Stranger 01/);
    assert.match(md, /Stranger 02/);
    assert.match(md, /Stranger 03/);

    // Verify default & --require-native contracts when native binary is unavailable
    const fakeBin = join(tempDir, "nonexistent-ngspice-binary");
    const skipRun = runVerifyScript(["--src", "--ngspice", fakeBin]);
    assert.equal(skipRun.status, 0);
    const skipJson = JSON.parse(skipRun.stdout) as { status: string; ok: boolean };
    assert.equal(skipJson.status, "skipped-no-native-ngspice");
    assert.equal(skipJson.ok, true);

    const reqRun = runVerifyScript(["--src", "--require-native", "--ngspice", fakeBin]);
    assert.equal(reqRun.status, 1);
    const reqJson = JSON.parse(reqRun.stdout) as { status: string; ok: boolean };
    assert.equal(reqJson.status, "failed-no-native-ngspice");
    assert.equal(reqJson.ok, false);

    // Conflicting flags rejected
    const conflictRun = runVerifyScript(["--src", "--wasm-only", "--require-native"]);
    assert.equal(conflictRun.status, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
