import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AnalysisResult, ExplanationResult, TranslationResult, ValidationReport } from "../../src/index.js";
import { createRcLowpassProject } from "../helpers/golden-projects.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const timer = "examples/01-555-breathing/project/typec-555-breathing-led.eprj3";
const filter = "examples/02-active-filter-ref/project/active-filter-ref.eprj3";

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "spice-guard-l01-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function cli<T>(args: string[], expectedExit: number): T {
  // Pass only runtime essentials. Developer keys, endpoint overrides and NODE_OPTIONS stay out.
  const { PATH, SystemRoot, TMP, TEMP, TMPDIR } = process.env;
  const run = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, "--json"], {
    cwd: root, encoding: "utf8", env: { PATH, SystemRoot, TMP, TEMP, TMPDIR }, maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(run.error);
  assert.equal(run.status, expectedExit, `${args[0]} failed: ${run.stderr}\n${run.stdout.slice(0, 1000)}`);
  const output = JSON.parse(run.stdout) as T & { exitCode: number };
  assert.equal(output.exitCode, expectedExit);
  return output;
}

const scenarios = [
  {
    name: "Case 1 555", project: timer, kind: "tran", probe: "v(OUT_555)",
    prompts: ["555 呼吸灯瞬态，周期 2.7~5.5 秒", "555 breathing LED transient, period 2.7 to 5.5 s"],
  },
  {
    name: "Case 2 Sallen-Key", project: filter, kind: "ac", probe: "v(VOUT_FLT)",
    prompts: ["有源滤波交流，截止频率 750~1130 Hz", "Sallen-Key AC filter cutoff 750 to 1130 Hz"],
  },
  {
    name: "Case 2 TL431", project: filter, kind: "tran", probe: "v(VOUT_REF)",
    prompts: [
      "TL431 基准负载阶跃 0~4 mA，输出电压 4.93~5.07 V",
      "TL431 reference load step 0 to 4 mA, output voltage 4.93 to 5.07 V",
    ],
  },
] as const;

for (const fixture of scenarios) {
  test(`L01 spec → validate · ${fixture.name} Chinese and English prompts produce equivalent valid specs`, async t => {
    const dir = await scratch(t);
    const specs = fixture.prompts.map((prompt, i) => {
      const file = join(dir, `spec-${i}.json`);
      const output = cli<TranslationResult>([
        "spec", fixture.project, "--prompt", prompt, "--provider", "offline", "--out", file,
      ], 0);
      assert.equal(output.mode, "offline-fallback");
      assert.equal(output.attempts, 0);
      assert.deepEqual(output.missingParameters, []);
      assert.equal(output.spec?.analysis.kind, fixture.kind);
      assert.equal(output.spec?.limits[0]?.probe, fixture.probe);
      const validation = cli<ValidationReport>(["validate", fixture.project, "--spec", file], 0);
      assert.equal(validation.summary.specValidated, true);
      assert.equal(validation.summary.netlistCompiled, true);
      assert.equal(validation.solverCalls, 0);
      return output.spec;
    });
    assert.deepEqual(specs[0], specs[1]);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "spec-0.json"), "utf8")), specs[0]);
  });
}

test("L01 spec · Case 3 rejects invalid projects with actionable diagnostics and no output", async t => {
  const file = join(await scratch(t), "blocked.json");
  const guards = [
    ["01-missing-model-ic", "UNMODELED_COMPONENT"],
    ["02-missing-gnd", "MISSING_GROUND"],
    ["03-corrupted-dochead", "CORRUPTED_DOCHEAD"],
  ] as const;
  for (const [folder, code] of guards) {
    const output = cli<TranslationResult>([
      "spec", `examples/03-invalid-guards/${folder}`, "--prompt", "瞬态检查 VOUT 输出电压 3.2~3.4 V", "--out", file,
    ], 2);
    assert.ok(output.validationDiagnostics.some(d => d.code === code && d.severity === "error"), folder);
    assert.equal(output.spec, undefined);
    assert.equal(existsSync(file), false);
  }
});

test("L01 spec · missing target requests bounds and leaves --out untouched", async t => {
  const file = join(await scratch(t), "missing.json");
  const output = cli<TranslationResult>(["spec", timer, "--prompt", "555 呼吸灯瞬态", "--out", file], 2);
  assert.ok(output.missingParameters.some(p => p.parameter === "limits" && p.suggestion.length > 0));
  assert.deepEqual(output.validationDiagnostics, []);
  assert.equal(output.spec, undefined);
  assert.equal(existsSync(file), false);
});

test("L01 spec · strict online mode without a key exits 3 and does not export a local spec", async t => {
  const file = join(await scratch(t), "strict.json");
  const output = cli<TranslationResult>([
    "spec", timer, "--prompt", "555 周期 2.7~5.5 s", "--provider", "openai", "--strict-online", "--out", file,
  ], 3);
  assert.equal(output.attempts, 0);
  assert.equal(output.fallbackReason, "MISSING_KEY");
  assert.equal(output.spec, undefined);
  assert.equal(existsSync(file), false);
});

test("L01 analyze --explain and explain <result.json> agree on a real RC run and preserve the input", async t => {
  const dir = await scratch(t);
  const fixture = await createRcLowpassProject(join(dir, "project"));
  const bundle = join(dir, "out");
  const resultPath = join(bundle, "result.json");
  const markdown = join(dir, "report.md");
  const run = cli<AnalysisResult & { explanation: ExplanationResult }>([
    "analyze", fixture.manifestPath, "--spec", fixture.specPath, "--mc-samples", "10",
    "--out", bundle, "--explain", "--provider", "offline",
  ], 0);
  assert.ok(run.solverCalls >= 11);
  assert.equal(run.status, "pass");
  assert.equal(run.monteCarlo?.yield.planned, 10);
  assert.equal(run.explanation.mode, "offline-fallback");
  const original = await readFile(resultPath, "utf8");
  const report = cli<ExplanationResult>(["explain", resultPath, "--out", markdown], 0);
  assert.equal(report.mode, "offline-fallback");
  assert.equal(report.attempts, 0);
  assert.equal(report.citedMetrics.status, run.status);
  assert.equal(report.citedMetrics["MC.passed"], run.monteCarlo.yield.passed);
  assert.deepEqual(report.citedMetrics, run.explanation.citedMetrics);
  assert.equal(report.summary, run.explanation.summary);
  assert.match(report.summary, /PASS/);
  assert.match(report.summary, /良率/);
  const text = await readFile(markdown, "utf8");
  for (const line of [report.summary, ...report.rootCause, ...report.boundaryFindings, ...report.fixAdvice]) {
    assert.ok(text.includes(line), `Missing explanation in Markdown: ${line}`);
  }
  assert.equal(await readFile(resultPath, "utf8"), original);
  const damaged = JSON.parse(original);
  damaged.monteCarlo.yield.passed = "invalid count";
  const invalid = join(dir, "invalid.json");
  await writeFile(invalid, JSON.stringify(damaged));
  cli(["explain", invalid], 2);
  cli(["explain", resultPath, "--out", resultPath], 2);
  assert.equal(await readFile(resultPath, "utf8"), original);
});
