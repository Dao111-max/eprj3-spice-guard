import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AnalysisResult, CaseEvaluation, SamplePlan } from "../../src/core/index.js";
import {
  AnalysisWaveformCollector,
  CornerEnvelopeAccumulator,
  buildHistogramData,
  downsampleRealSeries,
  escapeHtml,
  extractProbeTrace,
  loadReportAsset,
  renderHtmlReport,
  resolveReportAssetsDir,
  serializeJsonForScript,
  writeHtmlReport,
} from "../../src/render/index.js";
import type { SpiceSimulationResult } from "../../src/spice/types.js";

function makeSamplePlan(id: string, index: number, tempC = 25): SamplePlan {
  return {
    id,
    kind: index === 0 && id === "nominal" ? "nominal" : "corner",
    index,
    temperatureC: tempC,
    supplyScale: 1,
    componentValues: { R1: 1000 },
  };
}

function makeCaseEval(
  id: string,
  index: number,
  status: CaseEvaluation["status"],
  worstMargin: number,
  tempC = 25
): CaseEvaluation {
  return {
    id,
    kind: id === "nominal" ? "nominal" : "corner",
    index,
    status,
    parameters: makeSamplePlan(id, index, tempC),
    limits: [
      {
        limitId: "vout-val",
        probe: "v(out)",
        metric: "value",
        status,
        measuredValue: 2.5 + worstMargin,
        min: 2.0,
        max: 3.0,
        unit: "V",
        margin: worstMargin,
      },
    ],
    worstMargin,
  };
}

function makeTranSim(times: number[], values: number[]): SpiceSimulationResult {
  return {
    header: "mock tran",
    analysis: "tran",
    dataType: "real",
    numVariables: 2,
    numPoints: times.length,
    variableNames: ["time", "v(out)"],
    info: "",
    errors: [],
    durationMs: 5,
    data: [
      { name: "time", type: "time", values: times },
      { name: "v(out)", type: "voltage", values },
    ],
  };
}

function makeAcSim(freqs: number[], rcTau: number): SpiceSimulationResult {
  const freqComplex = freqs.map((f) => ({ real: f, img: 0 }));
  const vOutComplex = freqs.map((f) => {
    const w = 2 * Math.PI * f;
    const denom = 1 + (w * rcTau) ** 2;
    return { real: 1 / denom, img: (-w * rcTau) / denom };
  });
  return {
    header: "mock ac",
    analysis: "ac",
    dataType: "complex",
    numVariables: 2,
    numPoints: freqs.length,
    variableNames: ["frequency", "v(out)"],
    info: "",
    errors: [],
    durationMs: 4,
    data: [
      { name: "frequency", type: "frequency", values: freqComplex },
      { name: "v(out)", type: "voltage", values: vOutComplex },
    ],
  };
}

test("escapeHtml and serializeJsonForScript neutralize XSS and </script> breakout losslessly", () => {
  const payload = `<script>alert(1)</script><img src=x onerror="alert('2')"> & \`tick\``;
  const escaped = escapeHtml(payload);
  assert.equal(escaped.includes("<"), false);
  assert.equal(escaped.includes(">"), false);
  assert.equal(escaped.includes('"'), false);
  assert.equal(escaped.includes("'"), false);
  assert.equal(escaped.includes("`"), false);
  assert.ok(escaped.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(escaped.includes("&lt;img src=x onerror=&quot;alert(&#39;2&#39;)&quot;&gt;"));

  const obj = {
    xss1: "</script><script>alert(1)</script>",
    xss2: '<img src=x onerror="alert(2)">',
    separators: "line1\u2028line2\u2029line3&amp;",
  };
  const serialized = serializeJsonForScript(obj);
  assert.equal(serialized.includes("<"), false);
  assert.equal(serialized.includes(">"), false);
  assert.equal(serialized.includes("&"), false);
  assert.equal(serialized.includes("\u2028"), false);
  assert.equal(serialized.includes("\u2029"), false);
  assert.deepEqual(JSON.parse(serialized), obj);
});

test("downsampleRealSeries preserves lossless small arrays and preserves narrow spikes on large arrays", () => {
  const smallX = [0, 1, 2, 3, 4];
  const smallY = [1, 2, 3, 2, 1];
  const lossless = downsampleRealSeries(smallX, smallY, 50);
  assert.equal(lossless.downsampled, false);
  assert.deepEqual(lossless.x, smallX);
  assert.deepEqual(lossless.y, smallY);

  const n = 2000;
  const x = Array.from({ length: n }, (_, i) => i * 1e-4);
  const y = x.map((t) => Math.sin(2 * Math.PI * 5 * t));
  y[413] = 99.5; // sharp positive glitch
  y[1287] = -42.25; // sharp negative glitch

  const dec = downsampleRealSeries(x, y, 200);
  assert.equal(dec.downsampled, true);
  assert.ok(dec.x.length <= 200);
  assert.equal(dec.x[0], 0);
  assert.equal(dec.x[dec.x.length - 1], Number(x[n - 1]!.toPrecision(7)));
  assert.ok(dec.y.includes(99.5), "Positive spike must be preserved by min-max decimation");
  assert.ok(dec.y.includes(-42.25), "Negative dip must be preserved by min-max decimation");
  for (let i = 1; i < dec.x.length; i++) {
    assert.ok(dec.x[i]! >= dec.x[i - 1]!, "Decimated X axis must remain non-decreasing");
  }
});

test("CornerEnvelopeAccumulator is concurrency-order-invariant on variable-timestep .tran and supports .ac Bode", () => {
  const nomT = Array.from({ length: 500 }, (_, i) => (i / 499) * 0.01);
  const nomV = nomT.map((t) => 5 * (1 - Math.exp(-t / 0.002)));

  // Variable-timestep corners with distinct margins and a sharp glitch on corner 2
  const c0T = Array.from({ length: 420 }, (_, i) => (i / 419) * 0.01);
  const c0V = c0T.map((t) => 4.8 * (1 - Math.exp(-t / 0.0024)));
  const c1T = Array.from({ length: 530 }, (_, i) => (i / 529) * 0.01);
  const c1V = c1T.map((t) => 5.2 * (1 - Math.exp(-t / 0.0017)));
  const c2T = Array.from({ length: 460 }, (_, i) => (i / 459) * 0.01);
  const c2V = c2T.map((t, i) => (i === 230 ? 6.75 : 4.5 * (1 - Math.exp(-t / 0.0028))));

  const corners = [
    { ev: makeCaseEval("corner-0", 0, "pass", 0.25, 0), sim: makeTranSim(c0T, c0V) },
    { ev: makeCaseEval("corner-1", 1, "pass", 0.15, 25), sim: makeTranSim(c1T, c1V) },
    { ev: makeCaseEval("corner-2", 2, "fail", -0.35, 85), sim: makeTranSim(c2T, c2V) },
  ];

  const accForward = new CornerEnvelopeAccumulator("v(out)", [], { envelopePoints: 120 });
  accForward.recordNominal(makeCaseEval("nominal", 0, "pass", 0.4, 25), makeTranSim(nomT, nomV));
  for (const c of corners) accForward.recordCorner(c.ev, c.sim);
  const bundleForward = accForward.finalize();

  const accShuffled = new CornerEnvelopeAccumulator("v(out)", [], { envelopePoints: 120 });
  accShuffled.recordNominal(makeCaseEval("nominal", 0, "pass", 0.4, 25), makeTranSim(nomT, nomV));
  for (const idx of [2, 0, 1]) {
    const c = corners[idx]!;
    accShuffled.recordCorner(c.ev, c.sim);
  }
  const bundleShuffled = accShuffled.finalize();

  assert.ok(bundleForward);
  assert.deepEqual(bundleShuffled, bundleForward);
  assert.equal(bundleForward.worstCorner?.caseId, "corner-2");
  assert.equal(bundleForward.envelope?.cornerCount, 3);
  assert.ok(bundleForward.envelope);
  assert.ok(
    Math.max(...bundleForward.envelope.yMax) >= 6.74,
    "Envelope must strictly bound interior raw spike (6.75 V)"
  );
  for (let i = 0; i < bundleForward.envelope.x.length; i++) {
    assert.ok(bundleForward.envelope.yMin[i]! <= bundleForward.envelope.yMax[i]!);
  }

  // AC complex Bode extraction & envelope
  const freqs = Array.from({ length: 81 }, (_, i) => 10 ** (1 + (i / 80) * 4));
  const collector = new AnalysisWaveformCollector([
    { id: "fc", probe: "v(out)", metric: "cutoff-hz", min: 800, max: 1200, unit: "Hz" },
  ]);
  const nomAc = makeAcSim(freqs, 1 / (2 * Math.PI * 1000));
  collector.recordNominal(makeCaseEval("nominal", 0, "pass", 100), nomAc);
  collector.recordCorner(makeCaseEval("c-lo", 0, "fail", -50), makeAcSim(freqs, 1 / (2 * Math.PI * 750)));
  collector.recordCorner(makeCaseEval("c-hi", 1, "pass", 50), makeAcSim(freqs, 1 / (2 * Math.PI * 1150)));
  const acBundles = collector.finalize();
  assert.equal(acBundles.length, 1);
  const ac = acBundles[0]!;
  assert.equal(ac.analysis, "ac");
  assert.equal(ac.xScale, "log");
  assert.equal(ac.yUnit, "dB");
  assert.equal(ac.downsampled, false);
  assert.equal(ac.nominal?.phaseDeg?.length, freqs.length);
  assert.equal(ac.envelope?.phaseMinDeg?.length, freqs.length);
  assert.equal(ac.envelope?.phaseMaxDeg?.length, freqs.length);
  assert.equal(ac.worstCorner?.caseId, "c-lo");

  const directAc = extractProbeTrace(nomAc, "v(out)");
  assert.ok(directAc);
  assert.ok(Math.abs(directAc.rawY[40]! - -3.0103) < 0.05, "1 kHz should be ~-3.01 dB");
  assert.ok(Math.abs(directAc.rawPhaseDeg![40]! - -45) < 0.5, "1 kHz phase should be ~-45 deg");
});

test("buildHistogramData aligns Before & After counts on shared bins", () => {
  const beforeVals = [2.6, 2.7, 2.8, 2.9, 3.0, 3.1, 3.2, 3.3, 3.4, 3.5];
  const afterVals = [3.5, 3.6, 3.7, 3.8, 3.9, 4.0, 4.1, 4.2];
  const hist = buildHistogramData({
    limitId: "period",
    probe: "v(out)",
    metric: "period",
    unit: "s",
    lsl: 2.7,
    usl: 5.5,
    beforeStats: {
      limitId: "period",
      probe: "v(out)",
      metric: "period",
      unit: "s",
      validCount: beforeVals.length,
      min: 2.6,
      max: 3.5,
      mean: 3.05,
      p05: 2.6,
      p50: 3.0,
      p95: 3.5,
      cpk: { available: false, sampleCount: beforeVals.length, unavailableReason: "n<30" },
    },
    beforeValues: beforeVals,
    afterStats: {
      limitId: "period",
      probe: "v(out)",
      metric: "period",
      unit: "s",
      validCount: afterVals.length,
      min: 3.5,
      max: 4.2,
      mean: 3.85,
      p05: 3.5,
      p50: 3.8,
      p95: 4.2,
      cpk: { available: false, sampleCount: afterVals.length, unavailableReason: "n<30" },
    },
    afterValues: afterVals,
    binCount: 10,
  });

  const sumBefore = hist.bins.reduce((acc, b) => acc + b.beforeCount, 0);
  const sumAfter = hist.bins.reduce((acc, b) => acc + (b.afterCount ?? 0), 0);
  assert.equal(sumBefore, beforeVals.length);
  assert.equal(sumAfter, afterVals.length);
  assert.equal(hist.bins.length, 10);
});

test("report assets resolve cleanly, contain zero external URLs, and workbench.js parses cleanly", () => {
  const dir = resolveReportAssetsDir();
  assert.ok(dir.length > 0);
  const css = loadReportAsset("styles.css");
  const js = loadReportAsset("workbench.js");
  assert.equal(/https?:\/\//i.test(css), false, "styles.css must not contain http(s):// URLs");
  assert.equal(/https?:\/\//i.test(js), false, "workbench.js must not contain http(s):// URLs");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/i.test(js), false);
  assert.doesNotThrow(() => new Function(js), "workbench.js must be syntactically valid JS");
});

test("renderHtmlReport + writeHtmlReport produce zero-external-URL, XSS-safe single-file HTML with 5 sections", async () => {
  const xssScript = "<script>alert(1)</script>";
  const xssImg = '<img src=x onerror="alert(2)">';
  const xssBreakout = '</script><script>alert("pwn")</script>';

  const sampleResult: AnalysisResult = {
    specStatus: "fail", completeness: "complete", incompleteReasons: [],
    schemaVersion: 1,
    ok: false,
    status: "fail",
    exitCode: 1,
    solverCalls: 15,
    projectPath: `demo/${xssScript}.eprj3`,
    projectName: `Project ${xssScript} ${xssImg}`,
    specPath: "demo/spec.json",
    validation: {
      sheetCount: 1,
      componentCount: 3,
      netCount: 3,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 1,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: true,
      netlistCompiled: true,
    },
    missingModelTemplates: [],
    nominal: makeCaseEval("nominal", 0, "pass", 0.3),
    corners: {
      totalPlanned: 2,
      yield: {
        planned: 2,
        passed: 1,
        failed: 1,
        unknown: 0,
        evaluated: 2,
        effectiveYield: 0.5,
        overallYieldLowerBound: 0.5,
        overallYieldUpperBound: 0.5,
        allPassed: false,
      },
      cases: [makeCaseEval("c-0", 0, "pass", 0.2), makeCaseEval("c-1", 1, "fail", -0.2)],
      worstCaseId: "c-1",
      worstMargin: -0.2,
      metrics: [],
    },
    boundarySearches: [],
    sensitivity: [
      {
        limitId: "vout-val",
        probe: "v(out)",
        metric: "value",
        sampleCount: 10,
        entries: [
          {
            ref: `R1_${xssImg}`,
            nets: [`NET_${xssScript}`, "GND"],
            rank: 1,
            oatAvailable: true,
            oatDelta: -0.2,
            oatNormalized: 2,
            oatDirection: "negative",
            spearmanAvailable: true,
            spearmanRho: -0.95,
            spearmanDirection: "negative",
            combinedScore: 0.975,
          },
        ],
        topCandidates: [`R1_${xssImg}`],
        hasRankConflict: false,
        topReplayConfirmation: {
          ref: `R1_${xssImg}`,
          perturbationRatio: 0.05,
          baselineValue: 1000,
          perturbedValue: 1050,
          expectedDirection: "negative",
          observedDirection: "negative",
          confirmed: true,
          metricDelta: -0.1,
        },
      },
    ],
    fixProposal: {
      feasible: true,
      series: "E24",
      evaluatedCandidates: 3,
      allowedRefs: [`R1_${xssImg}`],
      bestCandidate: {
        rank: 1,
        passesAllCorners: true,
        changeCount: 1,
        maxRelativeChange: 0.1,
        totalRelativeChange: 0.1,
        worstMargin: 0.25,
        cornerYield: {
          planned: 2,
          passed: 2,
          failed: 0,
          unknown: 0,
          evaluated: 2,
          effectiveYield: 1,
          overallYieldLowerBound: 1,
          overallYieldUpperBound: 1,
          allPassed: true,
        },
        failedCornerIds: [],
        changeSet: {
          schemaVersion: 1,
          id: "chg-001",
          projectPath: "demo/p.eprj3",
          inputDigest: "abc",
          generatedAt: "2026-12-19T00:00:00Z",
          changes: [
            {
              ref: `R1_${xssImg}`,
              uniqueId: "gge1",
              property: "Value",
              originalValue: 1000,
              originalRaw: `1kΩ ${xssBreakout}`,
              candidateValue: 1100,
              candidateFormatted: "1.1 kΩ",
              series: "E24",
              relativeChange: 0.1,
              unit: "ohm",
            },
          ],
          readOnlyPreview: true,
        },
      },
      candidates: [],
      readOnlyGuaranteed: true,
    },
    componentMetaByRef: {
      [`R1_${xssImg}`]: {
        lcscPart: `C25804_${xssScript}`,
        deviceName: `RES_${xssImg}`,
        footprint: "R0603",
      },
    },
    reproducibleNetlists: [
      {
        caseId: "nominal",
        role: "nominal",
        relativePath: "netlists/nominal.cir",
        content: `* ${xssBreakout}\nV1 in 0 DC 5\nR1 in out 1k\nR2 out 0 1k\n.op\n.end`,
      },
    ],
    diagnostics: [
      {
        code: "FIXED_PART_VALUE_CONFLICT",
        severity: "warning",
        stage: "writeback",
        ref: `R1_${xssImg}`,
        message: `Warn ${xssScript} ${xssImg}`,
        suggestion: `Check ${xssBreakout}`,
      },
    ],
  };

  const html = renderHtmlReport(sampleResult);
  assert.equal(/https?:\/\//i.test(html), false, "HTML must contain ZERO http(s):// URLs");
  assert.ok(html.includes('http-equiv="Content-Security-Policy"'));
  assert.equal((html.match(/<script\b/gi) ?? []).length, 2, "Must have strictly 2 <script> tags");
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 2, "Must have strictly 2 </script> tags");
  assert.equal(html.includes(xssScript), false, "Raw <script> payload must never appear unescaped");
  assert.equal(html.includes("<img"), false, "Raw <img payload must never appear unescaped");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror="));

  // Verify embedded JSON recovers exact original untrusted strings
  const match = /<script id="spice-guard-report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(
    html
  );
  assert.ok(match && match[1]);
  const parsed = JSON.parse(match[1]) as { projectName: string; netlists: Array<{ content: string }> };
  assert.equal(parsed.projectName, sampleResult.projectName);
  assert.equal(parsed.netlists[0]?.content, sampleResult.reproducibleNetlists?.[0]?.content);

  // Verify writeHtmlReport creates parent dirs and writes UTF-8
  const tmpDir = await mkdtemp(join(tmpdir(), "spice-guard-render-test-"));
  try {
    const target = join(tmpDir, "nested", "report.html");
    const written = await writeHtmlReport(target, html);
    const readBack = await readFile(written, "utf8");
    assert.equal(readBack, html);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("renderHtmlReport Before/After fix comparison renders KPI deltas, overlaid histogram, and format validate badge with zero URLs", () => {
  const mkMcCases = (vals: number[]): CaseEvaluation[] =>
    vals.map((v, idx) => ({
      id: `mc-${idx}`,
      kind: "monte-carlo",
      index: idx,
      status: v >= 2.7 && v <= 5.5 ? "pass" : "fail",
      parameters: makeSamplePlan(`mc-${idx}`, idx, 25),
      limits: [
        {
          limitId: "breathing-period",
          probe: "v(OUT_555)",
          metric: "period",
          status: v >= 2.7 && v <= 5.5 ? "pass" : "fail",
          measuredValue: v,
          min: 2.7,
          max: 5.5,
          unit: "s",
          margin: Math.min(v - 2.7, 5.5 - v),
        },
      ],
      worstMargin: Math.min(v - 2.7, 5.5 - v),
    }));

  const beforeVals = [2.4, 2.6, 2.8, 3.0, 3.1, 3.2];
  const afterVals = [3.6, 3.8, 3.9, 4.0, 4.1, 4.2];
  const base: AnalysisResult = {
    specStatus: "fail", completeness: "complete", incompleteReasons: [],
    schemaVersion: 1,
    ok: false,
    status: "fail",
    exitCode: 1,
    solverCalls: 20,
    projectPath: "examples/01-555-breathing/project/typec-555-breathing-led.eprj3",
    projectName: "typec-555-breathing-led",
    validation: {
      sheetCount: 1,
      componentCount: 12,
      netCount: 10,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: true,
      netlistCompiled: true,
    },
    missingModelTemplates: [],
    corners: {
      totalPlanned: 18,
      yield: {
        planned: 18,
        passed: 9,
        failed: 9,
        unknown: 0,
        evaluated: 18,
        effectiveYield: 0.5,
        overallYieldLowerBound: 0.5,
        overallYieldUpperBound: 0.5,
        allPassed: false,
      },
      cases: [],
      worstCaseId: "corner-17",
      worstMargin: -0.35,
      metrics: [],
    },
    monteCarlo: {
      seed: 20261219,
      algorithmVersion: "mulberry32-boxmuller-v1",
      temperatureC: 25,
      varyRefs: ["C5", "R6"],
      yield: {
        planned: 6,
        passed: 4,
        failed: 2,
        unknown: 0,
        evaluated: 6,
        effectiveYield: 4 / 6,
        overallYieldLowerBound: 4 / 6,
        overallYieldUpperBound: 4 / 6,
        allPassed: false,
      },
      cases: mkMcCases(beforeVals),
      metrics: [
        {
          limitId: "breathing-period",
          probe: "v(OUT_555)",
          metric: "period",
          unit: "s",
          validCount: 6,
          min: 2.4,
          max: 3.2,
          mean: 2.85,
          stdDev: 0.3,
          p05: 2.4,
          p50: 2.8,
          p95: 3.2,
          cpk: { available: true, value: 0.3823, sampleCount: 6, lsl: 2.7, usl: 5.5 },
        },
      ],
    },
    boundarySearches: [],
    sensitivity: [],
    waveforms: [
      {
        probe: "v(OUT_555)",
        analysis: "tran",
        xLabel: "Time",
        xUnit: "s",
        xScale: "linear",
        yLabel: "Voltage",
        yUnit: "V",
        rawPointCount: 100,
        downsampled: false,
        nominal: { caseId: "nominal", label: "nominal", x: [0, 1, 2], y: [0, 3.7, 0] },
        worstCorner: { caseId: "corner-17", label: "worst", x: [0, 1, 2], y: [0, 3.4, 0] },
        envelope: { cornerCount: 18, x: [0, 1, 2], yMin: [0, 3.3, 0], yMax: [0, 4.2, 0] },
        thresholds: [{ limitId: "breathing-period", metric: "period", min: 2.7, max: 5.5, unit: "s" }],
      },
    ],
    diagnostics: [],
  };

  const after: AnalysisResult = {
    ...base,
    specStatus: "pass",
    ok: true,
    status: "pass",
    exitCode: 0,
    corners: {
      ...base.corners!,
      yield: {
        planned: 18,
        passed: 18,
        failed: 0,
        unknown: 0,
        evaluated: 18,
        effectiveYield: 1,
        overallYieldLowerBound: 1,
        overallYieldUpperBound: 1,
        allPassed: true,
      },
      worstMargin: 0.42,
    },
    monteCarlo: {
      ...base.monteCarlo!,
      yield: {
        planned: 6,
        passed: 6,
        failed: 0,
        unknown: 0,
        evaluated: 6,
        effectiveYield: 1,
        overallYieldLowerBound: 1,
        overallYieldUpperBound: 1,
        allPassed: true,
      },
      cases: mkMcCases(afterVals),
      metrics: [
        {
          ...base.monteCarlo!.metrics[0]!,
          min: 3.6,
          max: 4.2,
          mean: 3.93,
          p05: 3.6,
          p50: 3.9,
          p95: 4.2,
          cpk: { available: true, value: 1.0169, sampleCount: 6, lsl: 2.7, usl: 5.5 },
        },
      ],
    },
  };

  const html = renderHtmlReport(base, {
    comparison: {
      after,
      mode: "applied",
      copyProjectPath: "out/fixed-copy",
      netlistReconciled: true,
      formatValidateSummary: { ok: true, errorCount: 0, warningCount: 1 },
      extraDiagnostics: [
        {
          code: "FIXED_PART_VALUE_CONFLICT",
          severity: "warning",
          stage: "writeback",
          ref: "R6",
          message: "Value updated; verify bound LCSC part.",
        },
      ],
    },
  });

  assert.equal(/https?:\/\//i.test(html), false);
  assert.ok(html.includes("BEFORE: FAIL"));
  assert.ok(html.includes("AFTER: PASS"));
  assert.ok(html.includes("format validate: 0 Error / 1 Warn"));
  assert.ok(html.includes("Netlist Reconcile: PASS"));
  assert.ok(html.includes("9/18 → 18/18"));
  assert.ok(html.includes("0.3823 → 1.017"));
  assert.ok(html.includes('id="sg-wf-after-nominal"'));
  assert.ok(html.includes('id="sg-hist-after"'));
});

test("workbench.js hydrates interactive controls cleanly in an isolated mock DOM", async () => {
  const { runInNewContext } = await import("node:vm");
  const js = loadReportAsset("workbench.js");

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
    public getBoundingClientRect(): { left: number; width: number } {
      return { left: 0, width: 880 };
    }
    public click(): void {}
    public select(): void {}
  }

  const byId = new Map<string, FakeEl>();
  const register = (id: string, tag: string): FakeEl => {
    const el = new FakeEl(tag);
    byId.set(id, el);
    return el;
  };

  const payloadJson = JSON.stringify({
    waveforms: [
      {
        probe: "v(VOUT_FLT)",
        analysis: "ac",
        xLabel: "Frequency",
        xUnit: "Hz",
        xScale: "log",
        yLabel: "Magnitude",
        yUnit: "dB",
        rawPointCount: 3,
        downsampled: false,
        nominal: { caseId: "nominal", label: "nom", x: [10, 1000, 100000], y: [0, -3, -40], phaseDeg: [0, -90, -180] },
        worstCorner: { caseId: "c1", label: "worst", x: [10, 1000, 100000], y: [0, -4, -42], phaseDeg: [0, -95, -180] },
        envelope: { cornerCount: 4, x: [10, 1000, 100000], yMin: [-0.2, -4, -42], yMax: [0.2, -2, -38], phaseMinDeg: [-2, -95, -180], phaseMaxDeg: [2, -85, -175] },
        thresholds: [{ limitId: "fc", metric: "cutoff-hz", min: 750, max: 1130, unit: "Hz" }],
      },
    ],
    histograms: [
      {
        limitId: "fc",
        probe: "v(VOUT_FLT)",
        metric: "cutoff-hz",
        unit: "Hz",
        lsl: 750,
        usl: 1130,
        before: { limitId: "fc", probe: "v(VOUT_FLT)", metric: "cutoff-hz", validCount: 10, mean: 950, p05: 800, p50: 950, p95: 1100, cpk: { available: true, value: 1.1, sampleCount: 10 } },
        beforeSampleCount: 10,
        bins: [{ x0: 750, x1: 950, beforeCount: 4 }, { x0: 950, x1: 1150, beforeCount: 6 }],
        maxBinCount: 6,
      },
    ],
    tornados: [
      {
        limitId: "fc",
        probe: "v(VOUT_FLT)",
        metric: "cutoff-hz",
        sampleCount: 10,
        topCandidates: ["C2"],
        hasRankConflict: false,
        topReplayConfirmation: { ref: "C2", perturbationRatio: 0.05, baselineValue: 1e-8, perturbedValue: 1.05e-8, expectedDirection: "negative", observedDirection: "negative", confirmed: true, metricDelta: -45 },
        items: [{ ref: "C2", nets: ["VOUT_FLT", "GND"], rank: 1, combinedScore: 0.99, signedCombined: -0.99, oatAvailable: true, oatDelta: -90, signedOatShare: -1, spearmanAvailable: true, spearmanRho: -0.98, direction: "negative" }],
      },
    ],
    netlists: [{ caseId: "nominal", role: "nominal", content: "* test\nV1 in 0 DC 5\nR1 in 0 1k\n.op\n.end" }],
  });

  const dataNode = register("spice-guard-report-data", "script");
  dataNode.textContent = payloadJson;

  const wfChart = register("sg-wf-chart", "div");
  const wfReadout = register("sg-wf-readout", "div");
  register("sg-wf-meta", "div");
  register("sg-wf-probe", "select");
  const cbThresh = register("sg-wf-thresholds", "input");
  register("sg-wf-nominal", "input");
  register("sg-wf-worst", "input");
  register("sg-wf-envelope", "input");
  register("sg-wf-phase", "input");
  register("sg-wf-phase-wrap", "label");

  const histChart = register("sg-hist-chart", "div");
  const histReadout = register("sg-hist-readout", "div");
  register("sg-hist-limit", "select");
  register("sg-hist-before", "input");

  const torChart = register("sg-tor-chart", "div");
  register("sg-tor-readout", "div");
  register("sg-tor-limit", "select");
  register("sg-tor-replay", "div");

  register("sg-cir-select", "select");
  const cirCode = register("sg-cir-code", "pre");
  const cirCopy = register("sg-cir-copy", "button");
  const cirDl = register("sg-cir-download", "button");
  const cirStatus = register("sg-cir-status", "span");

  const modeBtn = new FakeEl("button");
  modeBtn.setAttribute("data-tor-mode", "spearman");
  const body = new FakeEl("body");
  const initialSvg = new FakeEl("svg", "svg-ns-token");

  let copiedText = "";
  let downloadedBlob = false;
  const ctx = {
    document: {
      body,
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: (sel: string) => (sel === "svg" ? initialSvg : null),
      querySelectorAll: (sel: string) => (sel === "[data-tor-mode]" ? [modeBtn] : []),
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (ns: string, tag: string) => new FakeEl(tag, ns),
    },
    navigator: {
      clipboard: {
        writeText: (t: string) => {
          copiedText = t;
          return Promise.resolve();
        },
      },
    },
    Blob: class FakeBlob {
      public constructor(_parts: unknown[], _opts?: unknown) {}
    },
    URL: {
      createObjectURL: () => {
        downloadedBlob = true;
        return "blob:mock";
      },
      revokeObjectURL: () => {},
    },
    setTimeout: (fn: () => void) => {
      fn();
      return 0;
    },
  };

  runInNewContext(js, ctx);

  // Verify charts hydrated as SVG
  assert.equal(wfChart.children[0]?.tag, "svg");
  assert.equal(wfChart.children[0]?.namespaceURI, "svg-ns-token");
  assert.equal(histChart.children[0]?.tag, "svg");
  assert.equal(torChart.children[0]?.tag, "svg");

  // Simulate mousemove on waveform overlay & toggle LSL/USL off
  const overlay = wfChart.children[0]!.children[wfChart.children[0]!.children.length - 1]!;
  overlay.dispatch("mousemove", { clientX: 440 });
  assert.ok(wfReadout.children.length >= 2, "Hovering waveform should populate exact readout chips");

  cbThresh.checked = false;
  cbThresh.dispatch("change");
  assert.equal(wfChart.children[0]?.tag, "svg");

  // Simulate tornado mode click & histogram bin hover
  modeBtn.dispatch("click");
  assert.equal(torChart.children[0]?.tag, "svg");
  const histRects = histChart.children[0]!.children.filter((c) => c.listeners.has("mouseenter"));
  assert.ok(histRects.length >= 2);
  histRects[0]!.dispatch("mouseenter");
  assert.ok(histReadout.children.length >= 2);

  // Simulate .cir copy & download
  assert.ok(cirCode.textContent.includes(".end"));
  cirCopy.dispatch("click");
  await Promise.resolve();
  assert.ok(copiedText.includes("V1 in 0 DC 5"));
  cirDl.dispatch("click");
  assert.equal(downloadedBlob, true);
  assert.ok(cirStatus.textContent.includes("Downloaded"));
});
