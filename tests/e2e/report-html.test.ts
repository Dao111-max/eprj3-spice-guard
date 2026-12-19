import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  WasmSpiceSolver,
  analyzeProject,
  extractLimitMetric,
  renderHtmlReport,
  type AnalysisResult,
  type ReportPayload,
  type SimSpec,
} from "../../src/index.js";
import { createRcLowpassProject } from "../helpers/golden-projects.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const SRC_CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");
const DIST_CLI_ENTRY = join(REPO_ROOT, "dist", "cli.js");
const CONCURRENCY = Math.min(4, Math.max(2, cpus().length));

const CASE1_PROJECT = join(
  REPO_ROOT,
  "examples",
  "01-555-breathing",
  "project",
  "typec-555-breathing-led.eprj3"
);
const CASE1_SPEC = join(REPO_ROOT, "examples", "01-555-breathing", "spec", "sim-spec.json");

const CASE2_PROJECT = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "project",
  "active-filter-ref.eprj3"
);
const CASE2_AC_SPEC = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "spec",
  "ac-filter.sim-spec.json"
);
const CASE2_TRAN_SPEC = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "spec",
  "tran-ref-load.sim-spec.json"
);

function runCli(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const cliArgs = existsSync(DIST_CLI_ENTRY)
    ? [DIST_CLI_ENTRY, ...args]
    : ["--import", "tsx", SRC_CLI_ENTRY, ...args];
  const res = spawnSync(process.execPath, cliArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function assertZeroExternalResources(html: string, label: string): void {
  assert.equal(/https?:\/\//i.test(html), false, `${label}: HTML must contain ZERO http(s):// URLs`);
  assert.equal(/<script[^>]+src\s*=/i.test(html), false, `${label}: external <script src> forbidden`);
  assert.equal(/<link[^>]+href\s*=/i.test(html), false, `${label}: external <link href> forbidden`);
  assert.equal(/<img[^>]+src\s*=/i.test(html), false, `${label}: external <img src> forbidden`);
  assert.equal(/<iframe\b|<object\b|<embed\b/i.test(html), false, `${label}: embedded frames/objects forbidden`);
  assert.equal(/url\(\s*['"]?\s*(?:https?:|\/\/)/i.test(html), false, `${label}: external CSS url() forbidden`);
  assert.ok(
    html.includes('http-equiv="Content-Security-Policy"'),
    `${label}: must include offline Content-Security-Policy meta tag`
  );
  assert.equal((html.match(/<script\b/gi) ?? []).length, 2, `${label}: must contain strictly 2 <script> tags`);
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 2, `${label}: must contain strictly 2 </script> tags`);
}

function extractEmbeddedPayload(html: string): ReportPayload {
  const match =
    /<script id="spice-guard-report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match && match[1], "Missing #spice-guard-report-data embedded JSON script");
  return JSON.parse(match[1]) as ReportPayload;
}

test("E02 Case 1 (01-555-breathing, .tran): CLI --out auto-generates offline report.html, matches result.json, Before/After comparison works, and embedded .cir re-simulates in WasmSpiceSolver", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-e02-case1-"));
  try {
    const outDir = join(tempDir, "out");
    const standaloneHtmlPath = join(tempDir, "standalone", "case1.html");

    const cliRun = runCli([
      "analyze",
      CASE1_PROJECT,
      "--spec",
      CASE1_SPEC,
      "--mc-samples",
      "40",
      "--propose-fixes",
      "--concurrency",
      String(CONCURRENCY),
      "--out",
      outDir,
      "--html",
      standaloneHtmlPath,
      "--json",
    ]);

    assert.equal(cliRun.status, 1, `Case 1 expected exit 1, stderr: ${cliRun.stderr}`);
    const cliResult = JSON.parse(cliRun.stdout) as AnalysisResult;
    const diskResult = JSON.parse(
      await readFile(join(outDir, "result.json"), "utf8")
    ) as AnalysisResult;

    const outHtmlPath = join(outDir, "report.html");
    assert.equal(existsSync(outHtmlPath), true, "Expected --out to auto-generate report.html");
    assert.equal(existsSync(standaloneHtmlPath), true, "Expected --html to write standalone HTML");

    const outHtml = await readFile(outHtmlPath, "utf8");
    const standaloneHtml = await readFile(standaloneHtmlPath, "utf8");
    assertZeroExternalResources(outHtml, "Case 1 out/report.html");
    assertZeroExternalResources(standaloneHtml, "Case 1 standalone --html");

    // Verify all 5 workbench sections are present
    for (const anchor of ['id="overview"', 'id="waveforms"', 'id="montecarlo"', 'id="sensitivity"', 'id="artifacts"']) {
      assert.ok(outHtml.includes(anchor), `Missing workbench section ${anchor}`);
    }

    // Strict numerical consistency between HTML embedded JSON and result.json
    const payload = extractEmbeddedPayload(outHtml);
    assert.equal(payload.status, diskResult.status);
    assert.equal(payload.exitCode, diskResult.exitCode);
    assert.equal(payload.solverCalls, diskResult.solverCalls);
    assert.deepEqual(payload.corners?.yield, diskResult.corners?.yield);
    assert.deepEqual(payload.monteCarlo?.yield, diskResult.monteCarlo?.yield);
    assert.equal(payload.monteCarlo?.seed, diskResult.monteCarlo?.seed);
    assert.deepEqual(payload.monteCarlo?.metrics, diskResult.monteCarlo?.metrics);
    assert.deepEqual(payload.boundarySearches, diskResult.boundarySearches);
    assert.deepEqual(payload.sensitivity, diskResult.sensitivity);
    assert.equal(
      payload.fixProposal?.bestCandidate?.changeSet.changes[0]?.candidateValue,
      62000
    );

    // Real .tran waveforms captured & valid envelope
    assert.ok(payload.waveforms.length >= 2, "Expected v(OUT_555) and v(V_RAMP) waveforms");
    const out555 = payload.waveforms.find((w) => w.probe === "v(OUT_555)");
    assert.ok(out555);
    assert.equal(out555.analysis, "tran");
    assert.equal(out555.xScale, "linear");
    assert.ok(out555.rawPointCount > 100);
    assert.ok((out555.nominal?.x.length ?? 0) > 10);
    assert.ok((out555.worstCorner?.x.length ?? 0) > 10);
    assert.ok(out555.envelope && out555.envelope.cornerCount === 18);
    for (let i = 0; i < out555.envelope.x.length; i++) {
      assert.ok(out555.envelope.yMin[i]! <= out555.envelope.yMax[i]!);
    }

    // Independent .cir re-simulation in a fresh WasmSpiceSolver (from BOTH disk and embedded HTML)
    const diskNominalCir = await readFile(join(outDir, "netlists", "nominal.cir"), "utf8");
    const htmlNominalCir = payload.netlists.find((n) => n.role === "nominal")?.content;
    assert.ok(htmlNominalCir, "Expected nominal .cir embedded inside HTML manifest");
    assert.equal(htmlNominalCir.trim(), diskNominalCir.trim());

    const spec = JSON.parse(await readFile(CASE1_SPEC, "utf8")) as SimSpec;
    const solver = new WasmSpiceSolver();
    try {
      const sim = await solver.run(htmlNominalCir);
      const periodLimit = spec.limits.find((l) => l.id === "breathing-period")!;
      const rerun = extractLimitMetric(sim, periodLimit);
      assert.equal(rerun.status, "pass");
      const origPeriod = diskResult.nominal?.limits.find((l) => l.limitId === "breathing-period")?.measuredValue;
      assert.ok(rerun.measuredValue !== undefined && origPeriod !== undefined);
      assert.ok(
        Math.abs(rerun.measuredValue - origPeriod) < 1e-4,
        `Case 1 .cir rerun period mismatch: rerun=${rerun.measuredValue}, orig=${origPeriod}`
      );
    } finally {
      await solver.dispose();
    }

    // Before/After comparison report with R6=62kΩ
    const postFix = await analyzeProject(CASE1_PROJECT, {
      specPath: CASE1_SPEC,
      mcSamples: 40,
      componentValueOverrides: { R6: 62000 },
      concurrency: CONCURRENCY,
      runSensitivity: false,
    });
    assert.equal(postFix.exitCode, 0);
    const compareHtml = renderHtmlReport(cliResult, {
      comparison: {
        after: postFix,
        appliedChangeSet: cliResult.fixProposal?.bestCandidate?.changeSet,
        mode: "applied",
        netlistReconciled: true,
        formatValidateSummary: { ok: true, errorCount: 0, warningCount: 1 },
      },
    });
    assertZeroExternalResources(compareHtml, "Case 1 Before/After HTML");
    const cmpPayload = extractEmbeddedPayload(compareHtml);
    assert.equal(cmpPayload.comparison?.afterStatus, "pass");
    assert.equal(cmpPayload.comparison?.afterCorners?.yield.passed, 18);
    assert.equal(cmpPayload.comparison?.afterMonteCarlo?.yield.passed, 40);
    assert.ok((cmpPayload.comparison?.afterWaveforms.length ?? 0) >= 2);
    assert.ok(cmpPayload.histograms[0]?.after !== undefined);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("E02 Case 2 (02-active-filter-ref, .ac Bode + .tran TL431): offline HTML handles log-frequency mag/phase, matches result.json, and embedded AC .cir re-simulates in WasmSpiceSolver", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-e02-case2-"));
  try {
    const acOutDir = join(tempDir, "ac-out");
    const acHtmlPath = join(tempDir, "case2-ac.html");

    const acRun = runCli([
      "analyze",
      CASE2_PROJECT,
      "--spec",
      CASE2_AC_SPEC,
      "--mc-samples",
      "40",
      "--propose-fixes",
      "--concurrency",
      String(CONCURRENCY),
      "--out",
      acOutDir,
      "--html",
      acHtmlPath,
      "--json",
    ]);

    assert.equal(acRun.status, 1, `Case 2 AC expected exit 1, stderr: ${acRun.stderr}`);
    const acDiskResult = JSON.parse(
      await readFile(join(acOutDir, "result.json"), "utf8")
    ) as AnalysisResult;
    const acHtml = await readFile(acHtmlPath, "utf8");
    assertZeroExternalResources(acHtml, "Case 2 AC HTML");

    const acPayload = extractEmbeddedPayload(acHtml);
    assert.deepEqual(acPayload.corners?.yield, acDiskResult.corners?.yield);
    assert.deepEqual(acPayload.monteCarlo?.metrics, acDiskResult.monteCarlo?.metrics);
    assert.deepEqual(acPayload.sensitivity, acDiskResult.sensitivity);

    const fltWf = acPayload.waveforms.find((w) => w.probe === "v(VOUT_FLT)");
    assert.ok(fltWf, "Expected v(VOUT_FLT) AC waveform bundle");
    assert.equal(fltWf.analysis, "ac");
    assert.equal(fltWf.xScale, "log");
    assert.equal(fltWf.xUnit, "Hz");
    assert.equal(fltWf.yUnit, "dB");
    assert.ok(fltWf.nominal && fltWf.nominal.x.length >= 100);
    assert.equal(fltWf.nominal.phaseDeg?.length, fltWf.nominal.x.length);
    for (let i = 1; i < fltWf.nominal.x.length; i++) {
      assert.ok(fltWf.nominal.x[i]! > fltWf.nominal.x[i - 1]! && fltWf.nominal.x[i]! > 0);
    }
    assert.ok(fltWf.envelope && fltWf.envelope.cornerCount === 12);
    assert.equal(fltWf.envelope.phaseMinDeg?.length, fltWf.envelope.x.length);
    assert.equal(fltWf.envelope.phaseMaxDeg?.length, fltWf.envelope.x.length);
    for (let i = 0; i < fltWf.envelope.x.length; i++) {
      assert.ok(fltWf.envelope.yMin[i]! <= fltWf.envelope.yMax[i]!);
      assert.ok(fltWf.envelope.phaseMinDeg![i]! <= fltWf.envelope.phaseMaxDeg![i]!);
    }

    // Re-simulate embedded AC nominal .cir in WasmSpiceSolver and verify cutoff-hz parity
    const acNominalCir = acPayload.netlists.find((n) => n.role === "nominal")?.content;
    assert.ok(acNominalCir);
    const acSpec = JSON.parse(await readFile(CASE2_AC_SPEC, "utf8")) as SimSpec;
    const solver = new WasmSpiceSolver();
    try {
      const sim = await solver.run(acNominalCir);
      const cutoffLimit = acSpec.limits.find((l) => l.id === "filter-cutoff-hz")!;
      const rerun = extractLimitMetric(sim, cutoffLimit);
      assert.equal(rerun.status, "pass");
      const origFc = acDiskResult.nominal?.limits.find((l) => l.limitId === "filter-cutoff-hz")?.measuredValue;
      assert.ok(rerun.measuredValue !== undefined && origFc !== undefined);
      assert.ok(
        Math.abs(rerun.measuredValue - origFc) < 0.5,
        `Case 2 AC .cir rerun cutoff mismatch: rerun=${rerun.measuredValue}, orig=${origFc}`
      );
    } finally {
      await solver.dispose();
    }

    // Case 2 Tran (TL431 Ref) via SDK htmlPath
    const tranHtmlPath = join(tempDir, "case2-tran.html");
    const tranRes = await analyzeProject(CASE2_PROJECT, {
      specPath: CASE2_TRAN_SPEC,
      mcSamples: 35,
      proposeFixes: true,
      concurrency: CONCURRENCY,
      htmlPath: tranHtmlPath,
    });
    assert.equal(tranRes.exitCode, 1);
    const tranHtml = await readFile(tranHtmlPath, "utf8");
    assertZeroExternalResources(tranHtml, "Case 2 Tran HTML");
    const tranPayload = extractEmbeddedPayload(tranHtml);
    assert.equal(tranPayload.waveforms.some((w) => w.probe === "v(VOUT_REF)"), true);
    assert.equal(tranPayload.sensitivity[0]?.entries[0]?.ref, "R_TOP");
    assert.equal(tranPayload.boundarySearches.length, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("E02 XSS Injection Defense & CLI fix preview --html: malicious HTML/script payloads render strictly as escaped text", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-e02-xss-"));
  try {
    const xssProjectDir = join(tempDir, "xss-project");
    const fixture = await createRcLowpassProject(xssProjectDir);

    // Inject malicious XSS payloads into project manifest name and component LCSC/Manufacturer Part in .esch2
    const xssScript = "<script>alert(1)</script>";
    const xssImg = '<img src=x onerror="alert(1)">';
    const xssBreakout = '</script><script>alert("xss")</script>';

    const manifestObj = JSON.parse(await readFile(fixture.manifestPath, "utf8")) as Record<string, unknown>;
    manifestObj.name = `Malicious ${xssScript} ${xssImg} ${xssBreakout}`;
    await writeFile(fixture.manifestPath, JSON.stringify(manifestObj, null, 2), "utf8");

    const esch2Raw = await readFile(fixture.esch2Path, "utf8");
    const injectedEsch2 = esch2Raw.replace(
      '"Value":"1kΩ"',
      `"Value":"1kΩ","Supplier Part":"C12345_${xssScript.replace(/"/g, '\\"')}_${xssImg.replace(/"/g, '\\"')}"`
    );
    await writeFile(fixture.esch2Path, injectedEsch2, "utf8");

    const xssHtmlPath = join(tempDir, "xss-report.html");
    const xssResult = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      mcSamples: 10,
      proposeFixes: true,
      htmlPath: xssHtmlPath,
    });
    assert.equal(xssResult.exitCode, 0);

    // Also test direct renderHtmlReport with injected designator, net, diagnostic & ChangeSet strings
    const augmentedResult: AnalysisResult = {
      ...xssResult,
      diagnostics: [
        ...xssResult.diagnostics,
        {
          code: "FIXED_PART_VALUE_CONFLICT",
          severity: "warning",
          stage: "writeback",
          ref: `R1_${xssImg}`,
          net: `OUT_${xssScript}`,
          message: `Injected ${xssScript} ${xssImg}`,
          suggestion: `Avoid ${xssBreakout}`,
        },
      ],
    };

    const diskXssHtml = await readFile(xssHtmlPath, "utf8");
    const directXssHtml = renderHtmlReport(augmentedResult);

    for (const [label, html] of [
      ["E2E project XSS HTML", diskXssHtml],
      ["Augmented diagnostic XSS HTML", directXssHtml],
    ] as const) {
      assertZeroExternalResources(html, label);
      assert.equal(html.includes(xssScript), false, `${label}: raw <script> must be escaped`);
      assert.equal(html.includes("<img"), false, `${label}: raw <img must be escaped`);
      assert.equal(html.includes(xssBreakout), false, `${label}: </script> breakout must be escaped`);
      assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), `${label}: escaped text must be visible`);
      assert.ok(html.includes("&lt;img src=x onerror="), `${label}: escaped <img> text must be visible`);
      const parsed = extractEmbeddedPayload(html);
      assert.equal(parsed.projectName, manifestObj.name);
    }

    // Also verify `spice-guard fix --html <path>` in read-only preview mode (zero writes to original)
    const fixPreviewHtmlPath = join(tempDir, "fix-preview.html");
    const fixRun = runCli([
      "fix",
      CASE1_PROJECT,
      "--spec",
      CASE1_SPEC,
      "--mc-samples",
      "30",
      "--concurrency",
      String(CONCURRENCY),
      "--html",
      fixPreviewHtmlPath,
      "--json",
    ]);
    assert.equal(fixRun.status, 0, `CLI fix preview failed: ${fixRun.stderr}\n${fixRun.stdout}`);
    assert.equal(existsSync(fixPreviewHtmlPath), true, "Expected fix --html to generate HTML report");
    const fixHtml = await readFile(fixPreviewHtmlPath, "utf8");
    assertZeroExternalResources(fixHtml, "CLI fix preview --html");
    const fixPayload = extractEmbeddedPayload(fixHtml);
    assert.equal(fixPayload.fixProposal?.bestCandidate?.changeSet.changes[0]?.ref, "R6");
    assert.equal(fixPayload.fixProposal?.bestCandidate?.changeSet.changes[0]?.candidateValue, 62000);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
