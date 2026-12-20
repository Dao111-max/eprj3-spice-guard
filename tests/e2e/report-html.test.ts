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
  type FixProjectResult,
  type ReportPayload,
  type SimSpec,
} from "../../src/index.js";
import { createDividerLoadProject, createRcLowpassProject } from "../helpers/golden-projects.js";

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

function runSourceCli(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync(process.execPath, ["--import", "tsx", SRC_CLI_ENTRY, ...args], {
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


test("E02 Phase 2 TL431 Joint Analysis: real-WASM offline HTML includes #joint (worst-case + 5x5 heatmap + 3-supply boundary), exact result.json parity, XSS defense, and real embedded workbench.js hydration", async () => {
  const t0 = performance.now();
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-e02-joint-tl431-"));
  try {
    const baseSpec = JSON.parse(await readFile(CASE2_TRAN_SPEC, "utf8")) as SimSpec;
    const { monteCarlo: _mc, boundarySearch: _bs, ...restSpec } = baseSpec;
    const tolerances = restSpec.tolerances?.map((tol) =>
      tol.ref === "R_TOP" ? { ...tol, relativeHalfWidth: 0.01 } : tol
    );

    const jointSpec: SimSpec = {
      ...restSpec,
      ...(tolerances !== undefined ? { tolerances } : {}),
      jointAnalysis: {
        worstCaseSearch: {
          refs: ["R_TOP", "R_BOT", "R_BIAS", "C_REF"],
          maxEvaluations: 60,
          findNearestFailure: true,
        },
        heatmaps: [
          {
            id: "tl431-supply-load-5x5",
            title: "TL431 供电缩放 × R_LOAD 裕度热力图",
            xAxis: { parameter: { kind: "supplyScale" }, min: 0.92, max: 1.08, steps: 5 },
            yAxis: { parameter: { kind: "component", ref: "R_LOAD" }, min: 250, max: 1000, steps: 5 },
            backgroundMode: "nominal",
            fixed: { temperatureC: 25 },
          },
        ],
        conditionalBoundaries: [
          {
            id: "tl431-supply-critical-rload",
            title: "TL431 临界负载电阻 vs 供电电压",
            conditionAxis: { parameter: { kind: "supplyScale" }, values: [0.92, 1.0, 1.08] },
            searchParameter: { kind: "component", ref: "R_LOAD" },
            min: 200,
            max: 1000,
            coarseSteps: 8,
            relativeTolerance: 0.01,
            maxEvaluations: 32,
            limitId: "vref-loadstep-min",
            fixed: { temperatureC: 25 },
          },
        ],
      },
    };

    const outDir = join(tempDir, "out");
    const standaloneHtmlPath = join(tempDir, "tl431-joint.html");
    const result = await analyzeProject(CASE2_PROJECT, {
      spec: jointSpec,
      componentValueOverrides: { R_TOP: 10_000 },
      concurrency: CONCURRENCY,
      runSensitivity: false,
      outDir,
      htmlPath: standaloneHtmlPath,
    });

    // Verify real-WASM joint analysis results across all 3 stages
    assert.equal(result.status, "fail");
    assert.equal(result.completeness, "complete");
    assert.equal(result.exitCode, 1);

    const wcs = result.jointAnalysis?.worstCaseSearch;
    assert.ok(wcs, "Expected worstCaseSearch result");
    assert.equal(wcs.fullCombinatorialSpace, 192);
    assert.equal(wcs.converged, true);
    assert.equal(wcs.worstCase.status, "fail");
    assert.equal(wcs.worstCase.temperatureC, -20);
    assert.equal(wcs.worstCase.supplyScale, 1.08);
    assert.equal(wcs.worstCase.componentValues.R_LOAD, 2000);
    assert.ok(Math.abs((wcs.worstCase.componentValues.R_TOP ?? 0) - 10_100) < 1);
    assert.ok(Math.abs((wcs.worstCase.componentValues.R_BOT ?? 0) - 9_950) < 1);
    assert.equal(wcs.safetyRadius.status, "found");
    assert.equal(wcs.safetyRadius.converged, true);

    const realHm = result.jointAnalysis?.heatmaps?.[0];
    assert.ok(realHm, "Expected 5x5 heatmap result");
    assert.equal(realHm.totalCells, 25);
    assert.equal(realHm.unknownCount, 0);
    assert.ok(realHm.passCount > 0 && realHm.failCount > 0);
    assert.ok(realHm.worstCell, "Expected worstCell on TL431 heatmap");

    const realCb = result.jointAnalysis?.conditionalBoundaries?.[0];
    assert.ok(realCb, "Expected 3-supply conditional boundary result");
    assert.equal(realCb.slices.length, 3);
    assert.equal(realCb.mostRestrictiveSliceIndex, 0);
    for (const sl of realCb.slices) {
      assert.equal(sl.status, "found");
      assert.equal(sl.converged, true);
    }

    // Read generated HTML and disk result.json
    const outHtmlPath = join(outDir, "report.html");
    assert.equal(existsSync(outHtmlPath), true, "Expected out/report.html");
    assert.equal(existsSync(standaloneHtmlPath), true, "Expected standalone HTML");
    const html = await readFile(outHtmlPath, "utf8");
    const standaloneHtml = await readFile(standaloneHtmlPath, "utf8");
    const diskResult = JSON.parse(
      await readFile(join(outDir, "result.json"), "utf8")
    ) as AnalysisResult;

    // 1. Offline / zero-URL / strictly 2-script / no-xmlns assertions
    assertZeroExternalResources(html, "TL431 Joint out/report.html");
    assertZeroExternalResources(standaloneHtml, "TL431 Joint standalone HTML");
    assert.equal(/xmlns\s*=/i.test(html), false, "Inline SVGs must omit xmlns attribute");

    // 2. #joint section + nav + #artifacts shifted to 6.
    const sectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(sectionIds, [
      "overview",
      "waveforms",
      "montecarlo",
      "sensitivity",
      "joint",
      "artifacts",
    ]);
    assert.ok(html.includes('<a href="#joint">5. 多维极限边界</a>'));
    assert.ok(html.includes('<a href="#artifacts">6. ChangeSet & .cir</a>'));
    assert.ok(html.includes("5. 多维极限边界与安全工作区"));
    assert.ok(html.includes("6. Fix ChangeSet, Diagnostics & Reproducible .cir Manifest"));

    // 3. Exact deep equality between HTML embedded payload and result.json / AnalysisResult
    const embeddedPayload = extractEmbeddedPayload(html);
    assert.deepEqual(embeddedPayload.jointAnalysis, result.jointAnalysis);
    assert.deepEqual(embeddedPayload.jointAnalysis, diskResult.jointAnalysis);

    // 4. XSS defense on real jointAnalysis titles, axis labels, and slice conditionLabels
    const xssScript = "<script>alert(1)</script>";
    const xssImg = '<img src=x onerror="alert(2)">';
    const xssBreakout = '</script><script>alert("joint-xss")</script>';
    const xssResult: AnalysisResult = {
      ...result,
      jointAnalysis: {
        ...result.jointAnalysis!,
        heatmaps: [
          {
            ...realHm,
            title: `HM ${xssScript} ${xssImg}`,
            xAxis: { ...realHm.xAxis, label: `Supply_${xssImg}` },
            yAxis: { ...realHm.yAxis, label: `Load_${xssBreakout}` },
          },
        ],
        conditionalBoundaries: [
          {
            ...realCb,
            title: `CB ${xssBreakout}`,
            conditionAxis: { ...realCb.conditionAxis, label: `Cond_${xssScript}` },
            searchAxis: { ...realCb.searchAxis, label: `Search_${xssImg}` },
            slices: realCb.slices.map((sl) => ({
              ...sl,
              conditionLabel: `${sl.conditionLabel}_${xssImg}_${xssScript}`,
            })),
          },
        ],
      },
    };
    const xssHtml = renderHtmlReport(xssResult);
    assertZeroExternalResources(xssHtml, "TL431 Joint XSS HTML");
    assert.equal(xssHtml.includes(xssScript), false);
    assert.equal(xssHtml.includes("<img"), false);
    assert.equal(xssHtml.includes(xssBreakout), false);
    assert.ok(xssHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(xssHtml.includes("&lt;img src=x onerror="));
    assert.deepEqual(extractEmbeddedPayload(xssHtml).jointAnalysis, xssResult.jointAnalysis);

    // 5. Hydrate the REAL embedded workbench.js script in an isolated node:vm FakeDOM
    const { runInNewContext } = await import("node:vm");
    const jsonMatch =
      /<script id="spice-guard-report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(
        html
      );
    assert.ok(jsonMatch && jsonMatch[1], "Expected embedded JSON script");
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1, "Expected exactly 1 inline workbench <script>");
    const embeddedWorkbenchJs = scriptMatches[0]![1]!;

    class FakeEl {
      public tag: string;
      public namespaceURI: string | null = null;
      public attrs = new Map<string, string>();
      public style: Record<string, string> = {};
      public className = "";
      public textContent = "";
      public value = "0";
      public checked = true;
      public children: FakeEl[] = [];
      public listeners = new Map<string, Array<(ev: unknown) => void>>();
      public classList = {
        toggle: (_cls: string, _on?: boolean) => {},
      };
      public constructor(tag: string, ns: string | null = null) {
        this.tag = tag;
        this.namespaceURI = ns;
      }
      public get firstChild(): FakeEl | null {
        return this.children[0] ?? null;
      }
      public appendChild(child: FakeEl): FakeEl {
        this.children.push(child);
        return child;
      }
      public removeChild(child: FakeEl): FakeEl {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      }
      public setAttribute(k: string, v: string): void {
        this.attrs.set(k, v);
      }
      public getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      public addEventListener(evt: string, fn: (ev: unknown) => void): void {
        const arr = this.listeners.get(evt) ?? [];
        arr.push(fn);
        this.listeners.set(evt, arr);
      }
      public dispatch(evt: string, payload: unknown = {}): void {
        for (const fn of this.listeners.get(evt) ?? []) fn(payload);
      }
    }

    const collectText = (el: FakeEl): string =>
      el.textContent + el.children.map(collectText).join(" ");

    const byId = new Map<string, FakeEl>();
    const reg = (id: string, tag: string): FakeEl => {
      const el = new FakeEl(tag);
      byId.set(id, el);
      return el;
    };

    const dataScriptEl = reg("spice-guard-report-data", "script");
    dataScriptEl.textContent = jsonMatch[1];

    const hmChart = reg("sg-joint-hm-chart", "div");
    const hmReadout = reg("sg-joint-hm-readout", "div");
    reg("sg-joint-hm-meta", "div");
    const cbChart = reg("sg-joint-cb-chart", "div");
    const cbReadout = reg("sg-joint-cb-readout", "div");
    reg("sg-joint-cb-meta", "div");
    reg("sg-joint-cb-bands", "input");

    const btnMargin = new FakeEl("button");
    btnMargin.setAttribute("data-joint-hm-mode", "margin");
    const btnStatus = new FakeEl("button");
    btnStatus.setAttribute("data-joint-hm-mode", "status");
    const initialSvg = new FakeEl("svg", "svg-ns-token");

    runInNewContext(embeddedWorkbenchJs, {
      document: {
        body: new FakeEl("body"),
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: (sel: string) => (sel === "svg" ? initialSvg : null),
        querySelectorAll: (sel: string) =>
          sel === "[data-joint-hm-mode]" ? [btnMargin, btnStatus] : [],
        createElement: (tag: string) => new FakeEl(tag),
        createElementNS: (ns: string, tag: string) => new FakeEl(tag, ns),
      },
    });

    // Verify heatmap cell hover matches real worstCell
    const hmSvg = hmChart.children[0];
    assert.ok(hmSvg && hmSvg.tag === "svg" && hmSvg.namespaceURI === "svg-ns-token");
    const hmHits = hmSvg.children.filter((c) => c.getAttribute("class") === "sg-hm-cell-hit");
    assert.equal(hmHits.length, 25);

    const worstIdx = realHm.cells.findIndex(
      (c) => c.xi === realHm.worstCell!.xi && c.yi === realHm.worstCell!.yi
    );
    assert.ok(worstIdx >= 0, "Expected worstCell index in cells[]");
    hmHits[worstIdx]!.dispatch("mouseenter");
    const hmReadoutTxt = collectText(hmReadout);
    assert.ok(hmReadoutTxt.includes("FAIL"), `Expected FAIL in heatmap readout: ${hmReadoutTxt}`);
    if (realHm.worstCell!.caseId) {
      assert.ok(
        hmReadoutTxt.includes(realHm.worstCell!.caseId),
        `Expected worstCell caseId ${realHm.worstCell!.caseId} in readout: ${hmReadoutTxt}`
      );
    }
    if (realHm.worstCell!.worstLimitId) {
      assert.ok(
        hmReadoutTxt.includes(realHm.worstCell!.worstLimitId),
        `Expected worstLimitId ${realHm.worstCell!.worstLimitId} in readout: ${hmReadoutTxt}`
      );
    }

    // Verify conditional boundary slice hover matches real slice 0
    const cbSvg = cbChart.children[0];
    assert.ok(cbSvg && cbSvg.tag === "svg" && cbSvg.namespaceURI === "svg-ns-token");
    const cbHits = cbSvg.children.filter((c) => c.getAttribute("class") === "sg-cb-slice-hit");
    assert.equal(cbHits.length, 3);

    cbHits[0]!.dispatch("mouseenter");
    const slice0 = realCb.slices[0]!;
    const cbReadoutTxt = collectText(cbReadout);
    assert.ok(
      cbReadoutTxt.includes(slice0.conditionLabel),
      `Expected conditionLabel ${slice0.conditionLabel} in boundary readout: ${cbReadoutTxt}`
    );
    assert.ok(
      cbReadoutTxt.includes("fail-to-pass"),
      `Expected direction fail-to-pass in boundary readout: ${cbReadoutTxt}`
    );
    assert.ok(
      cbReadoutTxt.includes("FOUND (converged)"),
      `Expected FOUND (converged) in boundary readout: ${cbReadoutTxt}`
    );
    assert.ok(
      cbReadoutTxt.includes(String(slice0.evaluationsUsed)),
      `Expected evaluationsUsed ${slice0.evaluationsUsed} in boundary readout: ${cbReadoutTxt}`
    );

    console.log(
      `[E02 Phase 2 TL431 Joint HTML] evals=${wcs.evaluationsUsed}/192, alpha=${wcs.safetyRadius.alpha?.toFixed(
        4
      )}, hm=${realHm.passCount}/${realHm.totalCells} pass, cb=${realCb.slices
        .map((s) => `${s.conditionLabel}:[${s.lowerBound?.toFixed(1)},${s.upperBound?.toFixed(1)}]Ω`)
        .join(" | ")} (${Math.round(performance.now() - t0)} ms)`
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("E02 Phase 3 Sallen-Key Pareto CLI + offline HTML: zero URLs/xmlns, result.json parity, XSS defense, and real embedded workbench.js FakeDOM switching", async () => {
  const t0 = performance.now();
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-e02-pareto-ac-"));
  try {
    const baseAcSpec = JSON.parse(await readFile(CASE2_AC_SPEC, "utf8")) as SimSpec;
    const { monteCarlo: _mc, boundarySearch: _bs, ...restSpec } = baseAcSpec;
    const paretoSpec: SimSpec = {
      ...restSpec,
      fix: {
        ...restSpec.fix,
        pareto: {
          enabled: true,
          preferredObjective: "balanced",
          evaluationMode: "joint-worst-case",
          allowToleranceUpgrade: true,
          allowDielectricUpgrade: true,
          maxChanges: 2,
          maxEvaluations: 20,
        },
      },
    };
    const specPath = join(tempDir, "pareto-ac.sim-spec.json");
    await writeFile(specPath, JSON.stringify(paretoSpec, null, 2), "utf8");

    const outDir = join(tempDir, "out");
    const standaloneHtmlPath = join(tempDir, "pareto-ac.html");

    const cliRun = runSourceCli([
      "analyze",
      CASE2_PROJECT,
      "--spec",
      specPath,
      "--pareto",
      "--objective",
      "balanced",
      "--pareto-budget",
      "20",
      "--concurrency",
      String(CONCURRENCY),
      "--out",
      outDir,
      "--html",
      standaloneHtmlPath,
      "--json",
    ]);

    assert.equal(cliRun.status, 1, `Expected baseline FAIL exit 1, stderr: ${cliRun.stderr}\nstdout: ${cliRun.stdout}`);
    const cliResult = JSON.parse(cliRun.stdout) as AnalysisResult;
    const diskResult = JSON.parse(
      await readFile(join(outDir, "result.json"), "utf8")
    ) as AnalysisResult;

    const pareto = cliResult.fixProposal?.pareto;
    assert.ok(pareto, "Expected fixProposal.pareto in CLI JSON output");
    assert.equal(pareto.preferredObjective, "balanced");
    assert.ok(pareto.frontier.length >= 2, `Expected >= 2 Pareto frontier solutions, got ${pareto.frontier.length}`);
    assert.equal(pareto.costBasis.model, "offline-reference-estimate-v1");

    const outHtmlPath = join(outDir, "report.html");
    assert.equal(existsSync(outHtmlPath), true);
    assert.equal(existsSync(standaloneHtmlPath), true);
    const html = await readFile(outHtmlPath, "utf8");
    const standaloneHtml = await readFile(standaloneHtmlPath, "utf8");

    // 1. Offline / zero-URL / strictly 2-script / no-xmlns assertions
    assertZeroExternalResources(html, "Phase 3 Pareto out/report.html");
    assertZeroExternalResources(standaloneHtml, "Phase 3 Pareto standalone HTML");
    assert.equal(/xmlns\s*=/i.test(html), false, "Inline SVGs must omit xmlns attribute");

    // 2. Dynamic section layout (#pareto = 5, #artifacts = 6)
    const sectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(sectionIds, ["overview", "waveforms", "montecarlo", "sensitivity", "pareto", "artifacts"]);
    assert.ok(html.includes('<a href="#pareto">5. 多目标 Pareto 权衡</a>'));
    assert.ok(html.includes('<a href="#artifacts">6. ChangeSet & .cir</a>'));
    assert.ok(html.includes("离线参考成本基准声明"));
    assert.ok(html.includes("y = 0 越限红线"));

    // 3. Exact deep equality between HTML embedded payload and result.json
    const embeddedPayload = extractEmbeddedPayload(html);
    assert.deepEqual(embeddedPayload.fixProposal?.pareto, cliResult.fixProposal?.pareto);
    assert.deepEqual(embeddedPayload.fixProposal?.pareto, diskResult.fixProposal?.pareto);

    // 4. XSS defense on real Pareto result
    const xssScript = "<script>alert(1)</script>";
    const xssImg = '<img src=x onerror="alert(2)">';
    const xssBreakout = '</script><script>alert("pareto-e2e-xss")</script>';
    const xssResult: AnalysisResult = {
      ...cliResult,
      fixProposal: {
        ...cliResult.fixProposal!,
        pareto: {
          ...pareto,
          costBasis: { ...pareto.costBasis, disclaimer: `${pareto.costBasis.disclaimer} ${xssScript} ${xssBreakout}` },
          frontier: pareto.frontier.map((sol) => ({
            ...sol,
            label: `${sol.label}_${xssImg}`,
            tradeoffNotes: [...sol.tradeoffNotes, `Note ${xssScript}`],
          })),
        },
      },
    };
    const xssHtml = renderHtmlReport(xssResult);
    assertZeroExternalResources(xssHtml, "Phase 3 Pareto XSS HTML");
    assert.equal(xssHtml.includes(xssScript), false);
    assert.equal(xssHtml.includes("<img"), false);
    assert.equal(xssHtml.includes(xssBreakout), false);
    assert.ok(xssHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.deepEqual(extractEmbeddedPayload(xssHtml).fixProposal?.pareto, xssResult.fixProposal?.pareto);

    // 5. Hydrate the REAL embedded workbench.js in node:vm FakeDOM and switch frontier solutions
    const { runInNewContext } = await import("node:vm");
    const jsonMatch =
      /<script id="spice-guard-report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(jsonMatch && jsonMatch[1]);
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1);
    const embeddedWorkbenchJs = scriptMatches[0]![1]!;

    class FakeEl {
      public tag: string;
      public namespaceURI: string | null = null;
      public attrs = new Map<string, string>();
      public style: Record<string, string> = {};
      public className = "";
      public textContent = "";
      public value = "0";
      public checked = true;
      public children: FakeEl[] = [];
      public listeners = new Map<string, Array<(ev: unknown) => void>>();
      public activeClasses = new Set<string>();
      public classList = {
        toggle: (cls: string, on?: boolean) => {
          const onFlag = on === undefined ? !this.activeClasses.has(cls) : !!on;
          if (onFlag) this.activeClasses.add(cls);
          else this.activeClasses.delete(cls);
        },
      };
      public constructor(tag: string, ns: string | null = null) {
        this.tag = tag;
        this.namespaceURI = ns;
      }
      public get firstChild(): FakeEl | null {
        return this.children[0] ?? null;
      }
      public appendChild(child: FakeEl): FakeEl {
        this.children.push(child);
        return child;
      }
      public removeChild(child: FakeEl): FakeEl {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      }
      public setAttribute(k: string, v: string): void {
        this.attrs.set(k, v);
      }
      public getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      public addEventListener(evt: string, fn: (ev: unknown) => void): void {
        const arr = this.listeners.get(evt) ?? [];
        arr.push(fn);
        this.listeners.set(evt, arr);
      }
      public dispatch(evt: string, payload: unknown = {}): void {
        for (const fn of this.listeners.get(evt) ?? []) fn(payload);
      }
    }

    const collectText = (el: FakeEl): string =>
      el.textContent + el.children.map(collectText).join(" ");

    const byId = new Map<string, FakeEl>();
    const reg = (id: string, tag: string): FakeEl => {
      const el = new FakeEl(tag);
      byId.set(id, el);
      return el;
    };
    reg("spice-guard-report-data", "script").textContent = jsonMatch[1];
    const paretoChart = reg("sg-pareto-chart", "div");
    const paretoReadout = reg("sg-pareto-readout", "div");
    const paretoDetailMeta = reg("sg-pareto-detail-meta", "div");
    const paretoTbody = reg("sg-pareto-changeset-body", "tbody");

    const selectEls: FakeEl[] = [];
    for (const sol of pareto.frontier) {
      const btn = new FakeEl("button");
      btn.setAttribute("data-pareto-select", sol.id);
      btn.setAttribute("data-pareto-role", "btn");
      const row = new FakeEl("tr");
      row.setAttribute("data-pareto-select", sol.id);
      row.setAttribute("data-pareto-role", "row");
      selectEls.push(btn, row);
    }
    const axCost = new FakeEl("button");
    axCost.setAttribute("data-pareto-axes", "cost-margin");
    const axChanges = new FakeEl("button");
    axChanges.setAttribute("data-pareto-axes", "changes-margin");
    const initialSvg = new FakeEl("svg", "svg-ns-token");

    runInNewContext(embeddedWorkbenchJs, {
      document: {
        body: new FakeEl("body"),
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: (sel: string) => (sel === "svg" ? initialSvg : null),
        querySelectorAll: (sel: string) =>
          sel === "[data-pareto-select]"
            ? selectEls
            : sel === "[data-pareto-axes]"
              ? [axCost, axChanges]
              : [],
        createElement: (tag: string) => new FakeEl(tag),
        createElementNS: (ns: string, tag: string) => new FakeEl(tag, ns),
      },
    });

    const pSvg = paretoChart.children[0]!;
    assert.equal(pSvg.tag, "svg");
    assert.equal(pSvg.namespaceURI, "svg-ns-token");

    // Click scatter point for first frontier solution and verify ChangeSet & BOM preview update
    const sol0 = pareto.frontier[0]!;
    const solLast = pareto.frontier[pareto.frontier.length - 1]!;
    const hit0 = pSvg.children.find(
      (c) => c.getAttribute("class") === "sg-pareto-point-hit" && c.getAttribute("data-pareto-id") === sol0.id
    );
    assert.ok(hit0, "Expected scatter hit circle for frontier[0]");
    hit0.dispatch("mouseenter");
    assert.ok(collectText(paretoReadout).includes(sol0.label));
    hit0.dispatch("click");
    assert.ok(collectText(paretoDetailMeta).includes(sol0.label));
    assert.ok(collectText(paretoTbody).includes(sol0.changeSet.changes[0]!.ref));

    // Click table row for last frontier solution and verify sync
    const rowLast = selectEls.find(
      (el) => el.getAttribute("data-pareto-select") === solLast.id && el.getAttribute("data-pareto-role") === "row"
    );
    assert.ok(rowLast);
    rowLast.dispatch("click");
    assert.equal(rowLast.activeClasses.has("sg-pareto-row-active"), true);
    assert.ok(collectText(paretoDetailMeta).includes(solLast.label));
    assert.ok(collectText(paretoTbody).includes(solLast.changeSet.changes[0]!.candidateFormatted));

    // Switch axis projection to changes-margin
    axChanges.dispatch("click");
    assert.ok(collectText(paretoChart.children[0]!).includes("改动器件件数"));

    console.log(
      `[E02 Phase 3 Pareto HTML] frontier=${pareto.frontier.length}, evaluated=${pareto.evaluatedCandidates}, selected=${pareto.selectedSolutionId} (${Math.round(
        performance.now() - t0
      )} ms)`
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("E02 Phase 3 CLI Pareto flags: invalid/orphan options fail closed (exit 2, solverCalls=0), default mode keeps 5-section compatibility, and fix --pareto --objective works", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-e02-pareto-cli-"));
  try {
    const projectDir = join(tempDir, "divider-project");
    const fixture = await createDividerLoadProject(projectDir);

    // 1. Invalid --objective / --pareto-budget and orphan options -> exit 2, solverCalls === 0
    for (const badArgs of [
      ["analyze", fixture.manifestPath, "--spec", fixture.specPath, "--pareto", "--objective", "bogus", "--json"],
      ["analyze", fixture.manifestPath, "--spec", fixture.specPath, "--pareto", "--pareto-budget", "0", "--json"],
      ["analyze", fixture.manifestPath, "--spec", fixture.specPath, "--objective", "min-cost", "--json"],
      ["analyze", fixture.manifestPath, "--spec", fixture.specPath, "--pareto-budget", "5", "--json"],
      ["fix", fixture.manifestPath, "--spec", fixture.specPath, "--pareto", "--objective", "bogus", "--json"],
      ["fix", fixture.manifestPath, "--spec", fixture.specPath, "--pareto", "--pareto-budget", "-2", "--json"],
      ["fix", fixture.manifestPath, "--spec", fixture.specPath, "--objective", "min-cost", "--json"],
    ]) {
      const res = runSourceCli(badArgs);
      assert.equal(res.status, 2, `Expected exit 2 for [${badArgs.join(" ")}], got ${res.status}: ${res.stdout}\n${res.stderr}`);
      const parsed = JSON.parse(res.stdout) as { status: string; exitCode: number; solverCalls: number };
      assert.equal(parsed.status, "invalid");
      assert.equal(parsed.exitCode, 2);
      assert.equal(parsed.solverCalls, 0);
    }

    // 2. Default analyze WITHOUT --pareto keeps exact 5-section layout and omits fixProposal.pareto
    const defaultHtmlPath = join(tempDir, "default-no-pareto.html");
    const defaultRun = runSourceCli([
      "analyze",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--propose-fixes",
      "--html",
      defaultHtmlPath,
      "--json",
    ]);
    assert.equal(defaultRun.status, 1);
    const defaultRes = JSON.parse(defaultRun.stdout) as AnalysisResult;
    assert.equal(defaultRes.fixProposal?.pareto, undefined);
    const defaultHtml = await readFile(defaultHtmlPath, "utf8");
    assertZeroExternalResources(defaultHtml, "Default no-pareto HTML");
    assert.deepEqual(
      [...defaultHtml.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]),
      ["overview", "waveforms", "montecarlo", "sensitivity", "artifacts"]
    );
    assert.equal(defaultHtml.includes('id="pareto"'), false);

    // 3. `spice-guard fix --pareto --objective min-cost --pareto-budget 8 --html` preview + human mode
    const fixHtmlPath = join(tempDir, "fix-pareto.html");
    const fixRun = runSourceCli([
      "fix",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--pareto",
      "--objective",
      "min-cost",
      "--pareto-budget",
      "8",
      "--html",
      fixHtmlPath,
      "--json",
    ]);
    assert.equal(fixRun.status, 0, `fix --pareto failed: ${fixRun.stderr}\n${fixRun.stdout}`);
    const fixRes = JSON.parse(fixRun.stdout) as FixProjectResult;
    assert.ok(fixRes.fixProposal?.pareto, "Expected fixProposal.pareto on fix --pareto");
    assert.equal(fixRes.fixProposal.pareto.preferredObjective, "min-cost");
    assert.ok(fixRes.fixProposal.pareto.frontier.length >= 1);
    const fixHtml = await readFile(fixHtmlPath, "utf8");
    assertZeroExternalResources(fixHtml, "CLI fix --pareto HTML");
    assert.equal(/xmlns\s*=/i.test(fixHtml), false);
    assert.ok(fixHtml.includes('id="pareto"'));

    const humanFix = runSourceCli([
      "fix",
      fixture.manifestPath,
      "--spec",
      fixture.specPath,
      "--pareto",
      "--objective",
      "min-cost",
      "--pareto-budget",
      "6",
    ]);
    assert.equal(humanFix.status, 0);
    assert.match(humanFix.stdout, /Pareto Optimization/);
    assert.match(humanFix.stdout, /offline-reference-estimate-v1/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
