import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  AnalysisResult,
  CaseEvaluation,
  ConditionalBoundaryResult,
  FaultInjectionReport,
  JointAnalysisResult,
  JointHeatmapResult,
  JointWorstCaseSearchResult,
  ParetoOptimizationResult,
  SamplePlan,
} from "../../src/core/index.js";
import {
  AnalysisWaveformCollector,
  CornerEnvelopeAccumulator,
  buildHistogramData,
  downsampleRealSeries,
  escapeHtml,
  extractProbeTrace,
  hasJointAnalysisContent,
  hasParetoContent,
  loadReportAsset,
  renderConditionalBoundarySvg,
  renderHtmlReport,
  renderJointAnalysisSection,
  renderJointHeatmapSvg,
  renderJointWorstCaseBlock,
  renderParetoScatterSvg,
  renderParetoSection,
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
  assert.equal(/url\s*\(\s*['"]?(?:https?:|\/\/)/i.test(css), false, "styles.css must not contain external url()");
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


function makeSampleJointAnalysis(): JointAnalysisResult {
  const worstCaseSearch: JointWorstCaseSearchResult = {
    status: "converged",
    converged: true,
    algorithm: "adaptive-sensitivity-joint-v1",
    limitId: "vout-reg",
    fullCombinatorialSpace: 294912,
    evaluationsUsed: 28,
    budget: 80,
    cacheHits: 6,
    speedupRatio: 10532.57,
    topK: 2,
    stageBreakdown: {
      screening: 10,
      predictedCorner: 2,
      interactionRefinement: 6,
      localSearch: 4,
      safetyRadius: 6,
    },
    axes: [
      {
        id: "temperature",
        kind: "temperature",
        label: "Temperature",
        unit: "°C",
        nominal: 25,
        min: -20,
        max: 85,
        levels: [-20, 25, 85],
        source: "environment",
      },
      {
        id: "supplyScale",
        kind: "supplyScale",
        label: "Supply Scale",
        unit: "×",
        nominal: 1,
        min: 0.9,
        max: 1.1,
        levels: [0.9, 1, 1.1],
        source: "environment",
      },
      {
        id: "component:R6",
        kind: "component",
        ref: "R6",
        label: "R6",
        unit: "Ω",
        nominal: 10000,
        min: 9500,
        max: 10500,
        levels: [9500, 10000, 10500],
        source: "tolerance",
      },
    ],
    axisSensitivities: [
      {
        axisId: "temperature",
        label: "Temperature",
        kind: "temperature",
        unit: "°C",
        sensitivityScore: 0.92,
        worstDirection: "max",
        worstValue: 85,
        deltaMarginAtMin: 0.12,
        deltaMarginAtMax: -0.45,
        selectedInTopK: true,
      },
      {
        axisId: "supplyScale",
        label: "Supply Scale",
        kind: "supplyScale",
        unit: "×",
        sensitivityScore: 0.78,
        worstDirection: "min",
        worstValue: 0.9,
        deltaMarginAtMin: -0.31,
        deltaMarginAtMax: 0.18,
        selectedInTopK: true,
      },
      {
        axisId: "component:R6",
        label: "R6",
        kind: "component",
        ref: "R6",
        unit: "Ω",
        sensitivityScore: 0.14,
        worstDirection: "min",
        worstValue: 9500,
        selectedInTopK: false,
      },
    ],
    topKAxisIds: ["temperature", "supplyScale"],
    nominalPoint: {
      caseId: "joint-nom",
      status: "pass",
      worstMargin: 0.42,
      worstLimitId: "vout-reg",
      measuredValue: 5.02,
      unit: "V",
      temperatureC: 25,
      supplyScale: 1,
      componentValues: { R6: 10000 },
      axisValues: { temperature: 25, supplyScale: 1, "component:R6": 10000 },
      normalizedOffsets: { temperature: 0, supplyScale: 0, "component:R6": 0 },
    },
    worstCase: {
      caseId: "joint-wc-14",
      status: "fail",
      worstMargin: -0.28,
      worstLimitId: "vout-reg",
      measuredValue: 4.52,
      unit: "V",
      temperatureC: 85,
      supplyScale: 0.9,
      componentValues: { R6: 9500 },
      axisValues: { temperature: 85, supplyScale: 0.9, "component:R6": 9500 },
      normalizedOffsets: { temperature: 1, supplyScale: -1, "component:R6": -1 },
    },
    safetyRadius: {
      status: "found",
      converged: true,
      nominalStatus: "pass",
      alpha: 0.625,
      alphaLower: 0.61,
      alphaUpper: 0.64,
      intervalWidth: 0.03,
      evaluationsUsed: 6,
      nearestFailure: {
        caseId: "joint-sr-6",
        status: "fail",
        worstMargin: -0.015,
        worstLimitId: "vout-reg",
        measuredValue: 4.785,
        unit: "V",
        temperatureC: 62.5,
        supplyScale: 0.9375,
        componentValues: { R6: 9687.5 },
        axisValues: { temperature: 62.5, supplyScale: 0.9375, "component:R6": 9687.5 },
        normalizedOffsets: { temperature: 0.625, supplyScale: -0.625, "component:R6": -0.625 },
      },
    },
  };

  const hm1: JointHeatmapResult = {
    id: "hm-temp-supply",
    title: "Temperature vs Supply Margin",
    limitId: "vout-reg",
    unit: "V",
    backgroundMode: "worst-tolerance",
    fixedConditions: { R_LOAD: 100, mode: "steady" },
    xAxis: { id: "temperature", kind: "temperature", label: "Temperature", unit: "°C", values: [-20, 25, 85] },
    yAxis: { id: "supplyScale", kind: "supplyScale", label: "Supply Scale", unit: "×", values: [0.9, 1.0, 1.1] },
    cells: [
      { xi: 0, yi: 0, x: -20, y: 0.9, status: "pass", worstMargin: 0.12, worstLimitId: "vout-reg", measuredValue: 4.92, unit: "V", caseId: "hm-0-0" },
      { xi: 1, yi: 0, x: 25, y: 0.9, status: "pass", worstMargin: 0.04, worstLimitId: "vout-reg", measuredValue: 4.84, unit: "V", caseId: "hm-1-0" },
      { xi: 2, yi: 0, x: 85, y: 0.9, status: "fail", worstMargin: -0.28, worstLimitId: "vout-reg", measuredValue: 4.52, unit: "V", caseId: "hm-2-0" },
      { xi: 0, yi: 1, x: -20, y: 1.0, status: "pass", worstMargin: 0.35, worstLimitId: "vout-reg", measuredValue: 5.01, unit: "V", caseId: "hm-0-1" },
      { xi: 1, yi: 1, x: 25, y: 1.0, status: "pass", worstMargin: 0.42, worstLimitId: "vout-reg", measuredValue: 5.02, unit: "V", caseId: "hm-1-1" },
      { xi: 2, yi: 1, x: 85, y: 1.0, status: "fail", worstMargin: -0.08, worstLimitId: "vout-reg", measuredValue: 4.72, unit: "V", caseId: "hm-2-1" },
      { xi: 0, yi: 2, x: -20, y: 1.1, status: "pass", worstMargin: 0.38, worstLimitId: "vout-reg", measuredValue: 5.05, unit: "V", caseId: "hm-0-2" },
      { xi: 1, yi: 2, x: 25, y: 1.1, status: "pass", worstMargin: 0.31, worstLimitId: "vout-reg", measuredValue: 5.09, unit: "V", caseId: "hm-1-2" },
      { xi: 2, yi: 2, x: 85, y: 1.1, status: "unknown", caseId: "hm-2-2" },
    ],
    totalCells: 9,
    passCount: 6,
    failCount: 2,
    unknownCount: 1,
    safeRatio: 6 / 9,
    failRatio: 2 / 9,
    minMargin: -0.28,
    maxMargin: 0.42,
    nominalMarker: { x: 25, y: 1.0 },
    worstCell: { xi: 2, yi: 0, x: 85, y: 0.9, status: "fail", worstMargin: -0.28, worstLimitId: "vout-reg", measuredValue: 4.52, unit: "V", caseId: "hm-2-0" },
    evaluationsUsed: 9,
    cacheHits: 1,
  };

  const hm2: JointHeatmapResult = {
    ...hm1,
    id: "hm-nominal-bg",
    title: "Nominal Background Sweep",
    backgroundMode: "nominal",
    fixedConditions: { R_LOAD: 200 },
  };

  const cbFailToPass: ConditionalBoundaryResult = {
    id: "cb-supply-rload",
    title: "Min Safe R_LOAD vs Supply Voltage",
    limitId: "vout-reg",
    backgroundMode: "worst-tolerance",
    fixedConditions: { temperatureC: 85 },
    conditionAxis: { id: "supplyScale", kind: "supplyScale", label: "Supply", unit: "V", values: [8.28, 9.0, 9.72] },
    searchAxis: { id: "component:R_LOAD", kind: "component", ref: "R_LOAD", label: "R_LOAD", unit: "Ω", min: 50, max: 500 },
    slices: [
      {
        index: 0,
        conditionValue: 8.28,
        conditionLabel: "8.28 V",
        status: "found",
        converged: true,
        lowerBound: 220,
        upperBound: 240,
        midpoint: 230,
        width: 20,
        relativeWidth: 0.044,
        direction: "fail-to-pass",
        lastPassValue: 240,
        firstFailValue: 220,
        lastPassCaseId: "cb-0-p",
        firstFailCaseId: "cb-0-f",
        evaluationsUsed: 8,
      },
      {
        index: 1,
        conditionValue: 9.0,
        conditionLabel: "9.00 V",
        status: "found",
        converged: false,
        lowerBound: 140,
        upperBound: 170,
        midpoint: 155,
        width: 30,
        relativeWidth: 0.067,
        direction: "fail-to-pass",
        lastPassValue: 170,
        firstFailValue: 140,
        evaluationsUsed: 7,
      },
      {
        index: 2,
        conditionValue: 9.72,
        conditionLabel: "9.72 V",
        status: "always-pass",
        converged: true,
        direction: "fail-to-pass",
        evaluationsUsed: 5,
      },
    ],
    mostRestrictiveSliceIndex: 0,
    safeEnvelope: {
      guaranteedSafeMin: 240,
      direction: "fail-to-pass",
      summary: "R_LOAD ≥ 240 Ω across all supply corners",
    },
    evaluationsUsed: 20,
  };

  const cbPassToFail: ConditionalBoundaryResult = {
    id: "cb-temp-iload",
    title: "Max Safe Current vs Temperature",
    limitId: "vdrop",
    backgroundMode: "nominal",
    fixedConditions: { supplyScale: 1.0 },
    conditionAxis: { id: "temperature", kind: "temperature", label: "Temperature", unit: "°C", values: [-20, 25, 85] },
    searchAxis: { id: "component:I_LOAD", kind: "component", ref: "I_LOAD", label: "I_LOAD", unit: "mA", min: 10, max: 100 },
    slices: [
      {
        index: 0,
        conditionValue: -20,
        conditionLabel: "-20 °C",
        status: "found",
        converged: true,
        lowerBound: 76,
        upperBound: 80,
        midpoint: 78,
        direction: "pass-to-fail",
        lastPassValue: 76,
        firstFailValue: 80,
        evaluationsUsed: 6,
      },
      {
        index: 1,
        conditionValue: 25,
        conditionLabel: "25 °C",
        status: "found",
        converged: true,
        lowerBound: 60,
        upperBound: 64,
        midpoint: 62,
        direction: "pass-to-fail",
        lastPassValue: 60,
        firstFailValue: 64,
        evaluationsUsed: 6,
      },
      {
        index: 2,
        conditionValue: 85,
        conditionLabel: "85 °C",
        status: "always-fail",
        converged: true,
        direction: "pass-to-fail",
        evaluationsUsed: 4,
      },
    ],
    mostRestrictiveSliceIndex: 2,
    safeEnvelope: {
      guaranteedSafeMax: 60,
      direction: "pass-to-fail",
      summary: "I_LOAD ≤ 60 mA at T ≤ 25 °C",
    },
    evaluationsUsed: 16,
  };

  return {
    worstCaseSearch,
    heatmaps: [hm1, hm2],
    conditionalBoundaries: [cbFailToPass, cbPassToFail],
  };
}

function makeBaseResult(jointAnalysis?: JointAnalysisResult): AnalysisResult {
  return {
    specStatus: "fail",
    completeness: "complete",
    incompleteReasons: [],
    schemaVersion: 1,
    ok: false,
    status: "fail",
    exitCode: 1,
    solverCalls: 42,
    projectPath: "demo/joint-project.eprj3",
    projectName: "joint-demo",
    validation: {
      sheetCount: 1,
      componentCount: 8,
      netCount: 6,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: true,
      netlistCompiled: true,
    },
    missingModelTemplates: [],
    nominal: makeCaseEval("nominal", 0, "pass", 0.42),
    boundarySearches: [],
    sensitivity: [],
    ...(jointAnalysis !== undefined ? { jointAnalysis } : {}),
    diagnostics: [],
  };
}

test("renderHtmlReport keeps exact 5-section layout with zero regression when jointAnalysis is absent or empty", () => {
  assert.equal(hasJointAnalysisContent(undefined), false);
  assert.equal(hasJointAnalysisContent({}), false);
  assert.equal(hasJointAnalysisContent({ heatmaps: [], conditionalBoundaries: [] }), false);

  for (const joint of [undefined, {}, { heatmaps: [], conditionalBoundaries: [] }] as Array<
    JointAnalysisResult | undefined
  >) {
    const html = renderHtmlReport(makeBaseResult(joint));
    const sectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(sectionIds, ["overview", "waveforms", "montecarlo", "sensitivity", "artifacts"]);
    assert.equal(html.includes('href="#joint"'), false);
    assert.equal(html.includes('id="joint"'), false);
    assert.ok(html.includes('<a href="#artifacts">5. ChangeSet & .cir</a>'));
    assert.ok(html.includes("5. Fix ChangeSet, Diagnostics & Reproducible .cir Manifest"));
    assert.equal(html.includes("6. ChangeSet"), false);
  }
});

test("joint analysis SSR renders worst-case KPIs, safety radius variants, 2D heatmap, direction-aware boundary curve with zero URLs and 2 scripts", async () => {
  const joint = makeSampleJointAnalysis();
  assert.equal(hasJointAnalysisContent(joint), true);

  // Verify source file joint-charts.ts itself contains zero http(s):// URLs
  const jointChartsSrc = await readFile(
    join(resolveReportAssetsDir(), "..", "..", "src", "render", "joint-charts.ts"),
    "utf8"
  );
  assert.equal(/https?:\/\//i.test(jointChartsSrc), false, "joint-charts.ts must contain ZERO http(s):// URLs");

  // Full HTML report with jointAnalysis
  const html = renderHtmlReport(makeBaseResult(joint));
  assert.equal(/https?:\/\//i.test(html), false, "HTML must contain ZERO http(s):// URLs");
  assert.equal(/xmlns\s*=/i.test(html), false, "Inline SVG must omit xmlns attribute");
  assert.equal((html.match(/<script\b/gi) ?? []).length, 2, "Must have strictly 2 <script> tags");
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 2, "Must have strictly 2 </script> tags");

  const sectionIds = [...html.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(sectionIds, ["overview", "waveforms", "montecarlo", "sensitivity", "joint", "artifacts"]);
  assert.ok(html.includes('<a href="#joint">5. 多维极限边界</a>'));
  assert.ok(html.includes('<a href="#artifacts">6. ChangeSet & .cir</a>'));
  assert.ok(html.includes("5. 多维极限边界与安全工作区"));
  assert.ok(html.includes("6. Fix ChangeSet, Diagnostics & Reproducible .cir Manifest"));

  // Verify KPIs, speedup, safety radius bar, stage breakdown, and dangerous point table
  assert.ok(html.includes("294,912"));
  assert.ok(html.includes("10,533×"));
  assert.ok(html.includes("sg-radius-track"));
  assert.ok(html.includes("sg-radius-band"));
  assert.ok(html.includes("joint-sr-6"));
  assert.ok(html.includes("Screening"));
  assert.ok(html.includes("Top-K"));

  // Safety radius status variants: safe-in-box & nominal-failed
  const safeHtml = renderJointWorstCaseBlock({
    ...joint.worstCaseSearch!,
    safetyRadius: { status: "safe-in-box", converged: true, nominalStatus: "pass", alpha: 1, evaluationsUsed: 2 },
  });
  assert.ok(safeHtml.includes("sg-radius-fill-safe"));
  assert.ok(safeHtml.includes("100.0%"));

  const nomFailHtml = renderJointWorstCaseBlock({
    ...joint.worstCaseSearch!,
    safetyRadius: { status: "nominal-failed", converged: true, nominalStatus: "fail", alpha: 0, evaluationsUsed: 1 },
  });
  assert.ok(nomFailHtml.includes("sg-radius-fill-failed"));
  assert.ok(nomFailHtml.includes("0.0%"));

  // Heatmap SVG: margin vs status mode, explicit 0 threshold, worst cell, nominal diamond
  const hmMarginSvg = renderJointHeatmapSvg(joint.heatmaps![0]!, "margin");
  assert.equal(/https?:\/\//i.test(hmMarginSvg), false);
  assert.equal(/xmlns/i.test(hmMarginSvg), false);
  assert.ok(hmMarginSvg.includes("0 界限"));
  assert.ok(hmMarginSvg.includes("<polygon"));
  assert.ok(hmMarginSvg.includes("-0.28"));

  const hmStatusSvg = renderJointHeatmapSvg(joint.heatmaps![0]!, "status");
  assert.ok(hmStatusSvg.includes(">PASS<"));
  assert.ok(hmStatusSvg.includes(">FAIL<"));

  // Conditional boundary SVG: fail-to-pass vs pass-to-fail shading polarity & bands toggle
  const cbF2p = renderConditionalBoundarySvg(joint.conditionalBoundaries![0]!, true);
  assert.ok(cbF2p.includes('viewBox="0 0 880 340"'));
  assert.equal(/xmlns/i.test(cbF2p), false);
  assert.ok(cbF2p.includes('opacity="0.24"'), "Convergence error band should appear when showBands=true");
  assert.ok(cbF2p.includes("最严苛"));
  // For fail-to-pass, top polygon (touching padT=46) is green (#10b981)
  assert.ok(/<polygon points="[^"]*,46 [^"]*" fill="#10b981"/.test(cbF2p));

  const cbP2f = renderConditionalBoundarySvg(joint.conditionalBoundaries![1]!, false);
  assert.equal(cbP2f.includes('opacity="0.24"'), false, "Convergence error band should be omitted when showBands=false");
  // For pass-to-fail, top polygon (touching padT=46) is red (#ef4444)
  assert.ok(/<polygon points="[^"]*,46 [^"]*" fill="#ef4444"/.test(cbP2f));

  // Embedded JSON payload carries lossless jointAnalysis
  const match = /<script id="spice-guard-report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match && match[1]);
  const parsed = JSON.parse(match[1]) as { jointAnalysis?: JointAnalysisResult };
  assert.equal(parsed.jointAnalysis?.worstCaseSearch?.fullCombinatorialSpace, 294912);
  assert.equal(parsed.jointAnalysis?.heatmaps?.length, 2);
  assert.equal(parsed.jointAnalysis?.conditionalBoundaries?.length, 2);
});

test("joint analysis SSR strictly escapes XSS payloads across all circuit and metadata strings", () => {
  const xssScript = "<script>alert(1)</script>";
  const xssImg = '<img src=x onerror="alert(2)">';
  const xssBreakout = '</script><script>alert("pwn")</script>';

  const base = makeSampleJointAnalysis();
  const poisoned: JointAnalysisResult = {
    worstCaseSearch: {
      ...base.worstCaseSearch!,
      limitId: `lim_${xssScript}`,
      message: `msg ${xssImg} ${xssBreakout}`,
      axes: base.worstCaseSearch!.axes.map((a) => ({
        ...a,
        label: `${a.label}_${xssImg}`,
        unit: `${a.unit ?? ""}_${xssScript}`,
        ...(a.ref ? { ref: `${a.ref}_${xssBreakout}` } : {}),
      })),
      worstCase: {
        ...base.worstCaseSearch!.worstCase,
        caseId: `case_${xssScript}`,
        worstLimitId: `wlim_${xssImg}`,
        unit: `V_${xssBreakout}`,
      },
      safetyRadius: {
        ...base.worstCaseSearch!.safetyRadius,
        reason: `reason_${xssScript}`,
        nearestFailure: {
          ...base.worstCaseSearch!.safetyRadius.nearestFailure!,
          caseId: `nf_${xssImg}`,
          worstLimitId: `nflim_${xssBreakout}`,
          unit: `V_${xssScript}`,
        },
      },
    },
    heatmaps: [
      {
        ...base.heatmaps![0]!,
        id: `hm_${xssScript}`,
        title: `Title ${xssImg} ${xssBreakout}`,
        limitId: `hlim_${xssScript}`,
        unit: `u_${xssImg}`,
        fixedConditions: { [`key_${xssScript}`]: `val_${xssImg}` },
        xAxis: { ...base.heatmaps![0]!.xAxis, label: `X_${xssImg}`, unit: `xu_${xssScript}` },
        yAxis: { ...base.heatmaps![0]!.yAxis, label: `Y_${xssBreakout}`, unit: `yu_${xssImg}` },
        worstCell: {
          ...base.heatmaps![0]!.worstCell!,
          caseId: `wc_${xssBreakout}`,
          worstLimitId: `wcl_${xssScript}`,
          unit: `wcu_${xssImg}`,
        },
      },
    ],
    conditionalBoundaries: [
      {
        ...base.conditionalBoundaries![0]!,
        id: `cb_${xssScript}`,
        title: `CB ${xssImg}`,
        limitId: `cblim_${xssBreakout}`,
        fixedConditions: { [`ck_${xssImg}`]: `cv_${xssScript}` },
        conditionAxis: {
          ...base.conditionalBoundaries![0]!.conditionAxis,
          label: `Cond_${xssScript}`,
          unit: `cu_${xssImg}`,
        },
        searchAxis: {
          ...base.conditionalBoundaries![0]!.searchAxis,
          label: `Search_${xssBreakout}`,
          unit: `su_${xssScript}`,
        },
        slices: base.conditionalBoundaries![0]!.slices.map((s) => ({
          ...s,
          conditionLabel: `${s.conditionLabel}_${xssImg}`,
          message: `smsg_${xssBreakout}`,
        })),
        safeEnvelope: {
          ...base.conditionalBoundaries![0]!.safeEnvelope!,
          summary: `env_${xssScript}_${xssImg}`,
        },
      },
    ],
  };

  const sectionHtml = renderJointAnalysisSection(poisoned);
  assert.equal(sectionHtml.includes("<script"), false);
  assert.equal(sectionHtml.includes("<img"), false);
  assert.ok(sectionHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(sectionHtml.includes("&lt;img src=x onerror="));

  const fullHtml = renderHtmlReport(makeBaseResult(poisoned));
  assert.equal(/https?:\/\//i.test(fullHtml), false);
  assert.equal((fullHtml.match(/<script\b/gi) ?? []).length, 2);
  assert.equal((fullHtml.match(/<\/script>/gi) ?? []).length, 2);
  assert.equal(fullHtml.includes(xssScript), false);
  assert.equal(fullHtml.includes("<img"), false);
});

test("workbench.js initJointAnalysis hydrates 2D heatmap and conditional boundary interactions in isolated mock DOM", async () => {
  const { runInNewContext } = await import("node:vm");
  const js = loadReportAsset("workbench.js");
  const joint = makeSampleJointAnalysis();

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
      active: false,
      toggle: (cls: string, on?: boolean) => {
        if (cls === "sg-btn-active") {
          this.classList.active = on === undefined ? !this.classList.active : !!on;
        }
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
  const register = (id: string, tag: string): FakeEl => {
    const el = new FakeEl(tag);
    byId.set(id, el);
    return el;
  };

  const dataNode = register("spice-guard-report-data", "script");
  dataNode.textContent = JSON.stringify({
    waveforms: [],
    histograms: [],
    tornados: [],
    netlists: [],
    jointAnalysis: joint,
  });

  const hmChart = register("sg-joint-hm-chart", "div");
  const hmReadout = register("sg-joint-hm-readout", "div");
  const hmMeta = register("sg-joint-hm-meta", "div");
  const hmSel = register("sg-joint-hm-select", "select");

  const cbChart = register("sg-joint-cb-chart", "div");
  const cbReadout = register("sg-joint-cb-readout", "div");
  const cbMeta = register("sg-joint-cb-meta", "div");
  const cbSel = register("sg-joint-cb-select", "select");
  const cbBands = register("sg-joint-cb-bands", "input");

  const btnMargin = new FakeEl("button");
  btnMargin.setAttribute("data-joint-hm-mode", "margin");
  const btnStatus = new FakeEl("button");
  btnStatus.setAttribute("data-joint-hm-mode", "status");

  const initialSvg = new FakeEl("svg", "svg-ns-token");
  const ctx = {
    document: {
      body: new FakeEl("body"),
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: (sel: string) => (sel === "svg" ? initialSvg : null),
      querySelectorAll: (sel: string) =>
        sel === "[data-joint-hm-mode]" ? [btnMargin, btnStatus] : [],
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (ns: string, tag: string) => new FakeEl(tag, ns),
    },
  };

  runInNewContext(js, ctx);

  // 1. Heatmap hydration & per-cell hover/click pin/unpin
  const hmSvg = hmChart.children[0];
  assert.ok(hmSvg);
  assert.equal(hmSvg.tag, "svg");
  assert.equal(hmSvg.namespaceURI, "svg-ns-token");

  const hmHits = hmSvg.children.filter((c) => c.getAttribute("class") === "sg-hm-cell-hit");
  assert.equal(hmHits.length, 9);

  // Hover worst fail cell (index 2: xi=2, yi=0, T=85, supply=0.9, margin=-0.28, hm-2-0)
  hmHits[2]!.dispatch("mouseenter");
  const hoverText = collectText(hmReadout);
  assert.ok(hoverText.includes("85 °C"));
  assert.ok(hoverText.includes("FAIL"));
  assert.ok(hoverText.includes("-0.28"));
  assert.ok(hoverText.includes("vout-reg"));
  assert.ok(hoverText.includes("hm-2-0"));

  // Click to pin cell 2; hovering cell 0 keeps cell 2 pinned
  hmHits[2]!.dispatch("click");
  assert.ok(collectText(hmReadout).includes("已固定"));
  hmHits[0]!.dispatch("mouseenter");
  assert.ok(collectText(hmReadout).includes("hm-2-0"), "Pinned readout should stay locked on hover");

  // Click cell 2 again to unpin; then hovering cell 0 updates readout to hm-0-0
  hmHits[2]!.dispatch("click");
  assert.equal(collectText(hmReadout).includes("已固定"), false);
  hmHits[0]!.dispatch("mouseenter");
  assert.ok(collectText(hmReadout).includes("hm-0-0"));

  // Switch to status mode
  btnStatus.dispatch("click");
  assert.equal(btnStatus.classList.active, true);
  assert.equal(btnMargin.classList.active, false);
  assert.ok(collectText(hmChart.children[0]!).includes("PASS"));
  assert.ok(collectText(hmChart.children[0]!).includes("FAIL"));

  // Switch heatmap selector to index 1
  hmSel.value = "1";
  hmSel.dispatch("change");
  assert.ok(collectText(hmMeta).includes("背景: nominal"));
  assert.ok(collectText(hmChart.children[0]!).includes("Nominal Background Sweep"));

  // 2. Conditional boundary hydration, slice hover crosshair, band toggle, curve selector
  const cbSvg = cbChart.children[0];
  assert.ok(cbSvg);
  assert.equal(cbSvg.tag, "svg");
  assert.equal(cbSvg.namespaceURI, "svg-ns-token");
  assert.equal(cbSvg.getAttribute("viewBox"), "0 0 880 340");

  const hasBandPolygon = (svgNode: FakeEl): boolean =>
    svgNode.children.some((c) => c.tag === "polygon" && c.getAttribute("opacity") === "0.24");
  assert.equal(hasBandPolygon(cbSvg), true, "Convergence band polygon should be drawn when checked");

  const sliceHits = cbSvg.children.filter((c) => c.getAttribute("class") === "sg-cb-slice-hit");
  assert.equal(sliceHits.length, 3);

  const crossLines = cbSvg.children.filter(
    (c) => c.tag === "line" && c.getAttribute("stroke-dasharray") === "3,3"
  );
  assert.equal(crossLines.length, 1);
  assert.equal(crossLines[0]!.getAttribute("visibility"), "hidden");

  sliceHits[0]!.dispatch("mouseenter");
  assert.equal(crossLines[0]!.getAttribute("visibility"), "visible");
  const cbHoverTxt = collectText(cbReadout);
  assert.ok(cbHoverTxt.includes("8.28 V"));
  assert.ok(cbHoverTxt.includes("240 Ω"));
  assert.ok(cbHoverTxt.includes("220 Ω"));
  assert.ok(cbHoverTxt.includes("[220, 240]"));
  assert.ok(cbHoverTxt.includes("fail-to-pass"));
  assert.ok(cbHoverTxt.includes("FOUND (converged)"));
  assert.ok(cbHoverTxt.includes("8"));

  sliceHits[0]!.dispatch("mouseleave");
  assert.equal(crossLines[0]!.getAttribute("visibility"), "hidden");

  // Uncheck bands toggle
  cbBands.checked = false;
  cbBands.dispatch("change");
  assert.equal(hasBandPolygon(cbChart.children[0]!), false, "Unchecking bands must remove band polygon");

  // Switch curve selector to index 1 (pass-to-fail curve)
  cbSel.value = "1";
  cbSel.dispatch("change");
  assert.ok(collectText(cbMeta).includes("I_LOAD ≤ 60 mA"));
  assert.ok(collectText(cbChart.children[0]!).includes("Max Safe Current vs Temperature"));
});

test("joint analysis fixes: worstCell unit fallback, single mostRestrictiveSlice highlight, and >=14px colorbar 0-threshold label separation", async () => {
  const { runInNewContext } = await import("node:vm");
  const base = makeSampleJointAnalysis();

  // 1. worstCell without own unit falls back to hm.unit; asymmetric +0.059V vs -1.02V triggers leader + >=14px separation
  const { unit: _dropUnit, ...wcWithoutUnit } = base.heatmaps![0]!.worstCell!;
  const asymHm: JointHeatmapResult = {
    ...base.heatmaps![0]!,
    unit: "V",
    minMargin: -1.02,
    maxMargin: 0.059,
    cells: base.heatmaps![0]!.cells.map((c, idx) =>
      idx === 0
        ? { ...c, status: "pass", worstMargin: 0.059 }
        : idx === 2
          ? { ...c, status: "fail", worstMargin: -1.02 }
          : { ...c, status: "pass", worstMargin: 0.05 }
    ),
    worstCell: { ...wcWithoutUnit, worstMargin: -1.02 },
  };

  // 2. Divergent slice.index (array index 0 has slice.index=1, array index 1 has slice.index=0)
  const divCb: ConditionalBoundaryResult = {
    ...base.conditionalBoundaries![0]!,
    mostRestrictiveSliceIndex: 0,
    slices: [
      { ...base.conditionalBoundaries![0]!.slices[1]!, index: 1, conditionLabel: "Slice-Idx-1" },
      { ...base.conditionalBoundaries![0]!.slices[0]!, index: 0, conditionLabel: "Slice-Idx-0" },
    ],
  };

  // Verify SSR section summary badges & SVGs
  const sectionHtml = renderJointAnalysisSection({
    heatmaps: [asymHm],
    conditionalBoundaries: [divCb],
  });
  assert.ok(sectionHtml.includes("裕度=-1.02 V"), "SSR worstCell badge should fall back to hm.unit");
  assert.ok(
    sectionHtml.includes("最严苛切片: Slice-Idx-0"),
    "SSR boundary badge should match by slice.index before array index"
  );

  const asymSvg = renderJointHeatmapSvg(asymHm, "margin");
  assert.ok(asymSvg.includes("<polyline"), "Asymmetric colorbar should emit leader polyline when shifted");
  const topTickMatch = /<text[^>]+y="([0-9.]+)"[^>]*>\+0\.059 V<\/text>/.exec(asymSvg);
  const zeroLblMatch = /<text[^>]+y="([0-9.]+)"[^>]*>0 界限<\/text>/.exec(asymSvg);
  assert.ok(topTickMatch && zeroLblMatch, "Expected top tick and 0 界限 text elements");
  const topSep = Number(zeroLblMatch[1]) - Number(topTickMatch[1]);
  assert.ok(topSep >= 14, `Expected >=14px separation below top label, got ${topSep}`);

  // Symmetrically check bottom crowding (+1.02 V vs -0.059 V)
  const botCrowdHm: JointHeatmapResult = {
    ...asymHm,
    minMargin: -0.059,
    maxMargin: 1.02,
    cells: asymHm.cells.map((c, idx) =>
      idx === 0
        ? { ...c, status: "pass", worstMargin: 1.02 }
        : idx === 2
          ? { ...c, status: "fail", worstMargin: -0.059 }
          : { ...c, status: "pass", worstMargin: 0.5 }
    ),
  };
  const botSvg = renderJointHeatmapSvg(botCrowdHm, "margin");
  const botTickMatch = /<text[^>]+y="([0-9.]+)"[^>]*>-0\.059 V<\/text>/.exec(botSvg);
  const botZeroMatch = /<text[^>]+y="([0-9.]+)"[^>]*>0 界限<\/text>/.exec(botSvg);
  assert.ok(botTickMatch && botZeroMatch);
  const botSep = Number(botTickMatch[1]) - Number(botZeroMatch[1]);
  assert.ok(botSep >= 14, `Expected >=14px separation above bottom label, got ${botSep}`);

  // Divergent slice.index SSR must highlight strictly ONE slice (no double-highlight)
  const divCbSvg = renderConditionalBoundarySvg(divCb, true);
  assert.equal((divCbSvg.match(/>最严苛</g) ?? []).length, 1, "Must highlight strictly 1 most-restrictive slice");

  // Verify identical behavior after workbench.js hydration in isolated FakeDOM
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
    public classList = { toggle: (_cls: string, _on?: boolean) => {} };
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
  }
  const collectText = (el: FakeEl): string =>
    el.textContent + el.children.map(collectText).join(" ");

  const byId = new Map<string, FakeEl>();
  const reg = (id: string, tag: string): FakeEl => {
    const el = new FakeEl(tag);
    byId.set(id, el);
    return el;
  };
  reg("spice-guard-report-data", "script").textContent = JSON.stringify({
    waveforms: [],
    histograms: [],
    tornados: [],
    netlists: [],
    jointAnalysis: { heatmaps: [asymHm], conditionalBoundaries: [divCb] },
  });
  const hmChart = reg("sg-joint-hm-chart", "div");
  reg("sg-joint-hm-readout", "div");
  const hmMeta = reg("sg-joint-hm-meta", "div");
  const cbChart = reg("sg-joint-cb-chart", "div");
  reg("sg-joint-cb-readout", "div");
  const cbMeta = reg("sg-joint-cb-meta", "div");
  reg("sg-joint-cb-bands", "input");

  const initialSvg = new FakeEl("svg", "svg-ns-token");
  runInNewContext(loadReportAsset("workbench.js"), {
    document: {
      body: new FakeEl("body"),
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: (sel: string) => (sel === "svg" ? initialSvg : null),
      querySelectorAll: () => [],
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (ns: string, tag: string) => new FakeEl(tag, ns),
    },
  });

  assert.ok(collectText(hmMeta).includes("裕度=-1.02 V"), "Hydrated worstCell badge should fall back to hm.unit");
  const hydHmSvg = hmChart.children[0]!;
  assert.ok(hydHmSvg.children.some((c) => c.tag === "polyline"), "Hydrated asymmetric colorbar should draw leader polyline");
  const hydTopTxt = hydHmSvg.children.find((c) => c.tag === "text" && c.textContent === "+0.059 V");
  const hydZeroTxt = hydHmSvg.children.find((c) => c.tag === "text" && c.textContent === "0 界限");
  assert.ok(hydTopTxt && hydZeroTxt);
  assert.ok(Number(hydZeroTxt.getAttribute("y")) - Number(hydTopTxt.getAttribute("y")) >= 14);

  assert.ok(collectText(cbMeta).includes("最严苛切片: Slice-Idx-0"));
  const hydCbSvg = cbChart.children[0]!;
  const mrLabels = hydCbSvg.children.filter((c) => c.tag === "text" && c.textContent === "最严苛");
  assert.equal(mrLabels.length, 1, "Hydrated boundary chart must highlight strictly 1 most-restrictive slice");
});

function makeSampleParetoResult(): ParetoOptimizationResult {
  const solA = {
    id: "pareto-sol-a",
    label: "方案 A",
    objectiveTags: ["min-cost", "min-changes"] as const,
    passesAll: true,
    passRate: 1,
    passedCases: 192,
    totalCases: 192,
    worstMargin: 0.018,
    worstLimitId: "vref-steady-avg",
    safetyRadiusAlpha: 1,
    changeCount: 1,
    precisionUpgradeCount: 1,
    dielectricUpgradeCount: 0,
    tc1UpgradeCount: 1,
    totalRelativeChange: 0.0196,
    estimatedBomDeltaUsd: 0.012,
    relativeCostIndex: 1.24,
    tradeoffNotes: ["仅升级 R_TOP 阻值与 ±0.5% 精度，成本最低"],
    upgrades: [
      {
        ref: "R_TOP",
        valueChanged: true,
        toleranceUpgraded: true,
        dielectricUpgraded: false,
        tc1Upgraded: true,
        tc1UpgradeSource: "coupled-with-precision" as const,
        originalTolerance: 0.01,
        candidateTolerance: 0.005,
        originalTc1Ppm: 100,
        candidateTc1Ppm: 50,
        originalEstimatedUnitUsd: 0.005,
        candidateEstimatedUnitUsd: 0.017,
        deltaUnitUsd: 0.012,
      },
    ],
    changeSet: {
      schemaVersion: 1 as const,
      id: "chg-pareto-a",
      projectPath: "demo/tl431.eprj3",
      inputDigest: "dig-a",
      generatedAt: "2026-12-20T00:00:00Z",
      bomActionRequired: true,
      readOnlyPreview: true as const,
      changes: [
        {
          ref: "R_TOP",
          uniqueId: "gge10",
          property: "Value" as const,
          originalValue: 10200,
          originalRaw: "10.2kΩ",
          candidateValue: 10000,
          candidateFormatted: "10 kΩ",
          series: "E96" as const,
          relativeChange: -0.0196,
          unit: "ohm" as const,
          bomActionRequired: true,
          bomTarget: {
            targetValue: 10000,
            unit: "ohm" as const,
            originalTolerance: 0.01,
            recommendedTolerance: 0.005,
            footprint: "R0603",
            tc1Ppm: 50,
            lcscPart: "C25804",
            manufacturerPart: "0603WAF1022T5E",
          },
        },
      ],
    },
  };

  const solB = {
    id: "pareto-sol-b",
    label: "方案 B",
    objectiveTags: ["balanced"] as const,
    passesAll: true,
    passRate: 1,
    passedCases: 192,
    totalCases: 192,
    worstMargin: 0.036,
    worstLimitId: "vref-steady-avg",
    safetyRadiusAlpha: 1,
    changeCount: 1,
    precisionUpgradeCount: 1,
    dielectricUpgradeCount: 0,
    tc1UpgradeCount: 1,
    totalRelativeChange: 0.0196,
    estimatedBomDeltaUsd: 0.028,
    relativeCostIndex: 1.56,
    tradeoffNotes: ["膝点均衡方案：R_TOP 升级 ±0.1% 25ppm，裕量翻倍"],
    upgrades: [
      {
        ref: "R_TOP",
        valueChanged: true,
        toleranceUpgraded: true,
        dielectricUpgraded: false,
        tc1Upgraded: true,
        tc1UpgradeSource: "coupled-with-precision" as const,
        originalTolerance: 0.01,
        candidateTolerance: 0.001,
        originalTc1Ppm: 100,
        candidateTc1Ppm: 25,
        originalEstimatedUnitUsd: 0.005,
        candidateEstimatedUnitUsd: 0.033,
        deltaUnitUsd: 0.028,
      },
    ],
    changeSet: {
      schemaVersion: 1 as const,
      id: "chg-pareto-b",
      projectPath: "demo/tl431.eprj3",
      inputDigest: "dig-b",
      generatedAt: "2026-12-20T00:00:00Z",
      bomActionRequired: true,
      readOnlyPreview: true as const,
      changes: [
        {
          ref: "R_TOP",
          uniqueId: "gge10",
          property: "Value" as const,
          originalValue: 10200,
          originalRaw: "10.2kΩ",
          candidateValue: 10000,
          candidateFormatted: "10 kΩ",
          series: "E96" as const,
          relativeChange: -0.0196,
          unit: "ohm" as const,
          bomActionRequired: true,
          bomTarget: {
            targetValue: 10000,
            unit: "ohm" as const,
            originalTolerance: 0.01,
            recommendedTolerance: 0.001,
            footprint: "R0603",
            tc1Ppm: 25,
            lcscPart: "C25804",
            manufacturerPart: "0603WAF1022T5E",
          },
        },
      ],
    },
  };

  const solC = {
    id: "pareto-sol-c",
    label: "方案 C",
    objectiveTags: ["max-margin", "max-yield"] as const,
    passesAll: true,
    passRate: 1,
    passedCases: 192,
    totalCases: 192,
    worstMargin: 0.052,
    worstLimitId: "vref-steady-avg",
    safetyRadiusAlpha: 1,
    changeCount: 2,
    precisionUpgradeCount: 1,
    dielectricUpgradeCount: 1,
    tc1UpgradeCount: 1,
    totalRelativeChange: 0.025,
    estimatedBomDeltaUsd: 0.055,
    relativeCostIndex: 2.1,
    tradeoffNotes: ["R_TOP ±0.1% 25ppm + C_REF 升级 C0G ±5%，最差裕量最大"],
    upgrades: [
      ...solB.upgrades,
      {
        ref: "C_REF",
        valueChanged: false,
        toleranceUpgraded: true,
        dielectricUpgraded: true,
        tc1Upgraded: false,
        tc1UpgradeSource: "none" as const,
        originalTolerance: 0.1,
        candidateTolerance: 0.05,
        originalDielectric: "X7R" as const,
        candidateDielectric: "C0G" as const,
        originalEstimatedUnitUsd: 0.008,
        candidateEstimatedUnitUsd: 0.035,
        deltaUnitUsd: 0.027,
      },
    ],
    changeSet: {
      schemaVersion: 1 as const,
      id: "chg-pareto-c",
      projectPath: "demo/tl431.eprj3",
      inputDigest: "dig-c",
      generatedAt: "2026-12-20T00:00:00Z",
      bomActionRequired: true,
      readOnlyPreview: true as const,
      changes: [
        ...solB.changeSet.changes,
        {
          ref: "C_REF",
          uniqueId: "gge14",
          property: "Value" as const,
          originalValue: 1e-8,
          originalRaw: "10nF",
          candidateValue: 1e-8,
          candidateFormatted: "10 nF",
          series: "E24" as const,
          relativeChange: 0,
          unit: "F" as const,
          bomActionRequired: true,
          bomTarget: {
            targetValue: 1e-8,
            unit: "F" as const,
            originalTolerance: 0.1,
            recommendedTolerance: 0.05,
            footprint: "C0603",
            dielectric: "C0G",
          },
        },
      ],
    },
  };

  return {
    schemaVersion: 1,
    evaluationMode: "joint-worst-case",
    preferredObjective: "balanced",
    costBasis: {
      model: "offline-reference-estimate-v1",
      currency: "USD",
      disclaimer: "离线参考估算单价模型，仅供方案相对权衡，非实时电商报价。",
      customOverridesApplied: false,
    },
    evaluatedCandidates: 8,
    feasibleCount: 4,
    dominatedCount: 1,
    infeasibleCount: 3,
    unknownRejectedCount: 0,
    budgetExhausted: false,
    frontier: [solA, solB, solC],
    allCandidates: [
      {
        id: "cand-val-only",
        status: "infeasible",
        summary: "仅改 R_TOP=10kΩ 维持 ±1%",
        passesAll: false,
        passRate: 0.875,
        worstMargin: -0.015,
        safetyRadiusAlpha: 0.72,
        changeCount: 1,
        precisionUpgradeCount: 0,
        dielectricUpgradeCount: 0,
        tc1UpgradeCount: 0,
        estimatedBomDeltaUsd: 0,
        relativeCostIndex: 1,
        valueOnly: true,
        rejectionReason: "联合最坏角越限 -15 mV",
      },
      {
        id: "cand-dom",
        status: "dominated",
        dominatedBy: "pareto-sol-b",
        summary: "R_TOP=10kΩ ±0.1% + R_BOT ±1%",
        passesAll: true,
        passRate: 1,
        worstMargin: 0.032,
        safetyRadiusAlpha: 1,
        changeCount: 2,
        precisionUpgradeCount: 1,
        dielectricUpgradeCount: 0,
        tc1UpgradeCount: 1,
        estimatedBomDeltaUsd: 0.04,
        relativeCostIndex: 1.8,
        valueOnly: false,
      },
      {
        id: solA.id,
        status: "frontier",
        label: solA.label,
        summary: "R_TOP 10kΩ ±0.5% 50ppm",
        objectiveTags: solA.objectiveTags,
        passesAll: true,
        passRate: 1,
        worstMargin: solA.worstMargin,
        safetyRadiusAlpha: 1,
        changeCount: 1,
        precisionUpgradeCount: 1,
        dielectricUpgradeCount: 0,
        tc1UpgradeCount: 1,
        estimatedBomDeltaUsd: solA.estimatedBomDeltaUsd,
        relativeCostIndex: solA.relativeCostIndex,
        valueOnly: false,
      },
      {
        id: solB.id,
        status: "frontier",
        label: solB.label,
        summary: "R_TOP 10kΩ ±0.1% 25ppm",
        objectiveTags: solB.objectiveTags,
        passesAll: true,
        passRate: 1,
        worstMargin: solB.worstMargin,
        safetyRadiusAlpha: 1,
        changeCount: 1,
        precisionUpgradeCount: 1,
        dielectricUpgradeCount: 0,
        tc1UpgradeCount: 1,
        estimatedBomDeltaUsd: solB.estimatedBomDeltaUsd,
        relativeCostIndex: solB.relativeCostIndex,
        valueOnly: false,
      },
      {
        id: solC.id,
        status: "frontier",
        label: solC.label,
        summary: "R_TOP ±0.1% + C_REF C0G ±5%",
        objectiveTags: solC.objectiveTags,
        passesAll: true,
        passRate: 1,
        worstMargin: solC.worstMargin,
        safetyRadiusAlpha: 1,
        changeCount: 2,
        precisionUpgradeCount: 1,
        dielectricUpgradeCount: 1,
        tc1UpgradeCount: 1,
        estimatedBomDeltaUsd: solC.estimatedBomDeltaUsd,
        relativeCostIndex: solC.relativeCostIndex,
        valueOnly: false,
      },
    ],
    recommendedByObjective: {
      "min-cost": solA.id,
      "min-changes": solA.id,
      balanced: solB.id,
      "max-margin": solC.id,
      "max-yield": solC.id,
    },
    selectedSolutionId: solB.id,
    baselineReference: {
      passesAll: false,
      passRate: 0.75,
      worstMargin: -0.028,
      safetyRadiusAlpha: 0.55,
      estimatedBomDeltaUsd: 0,
      relativeCostIndex: 1,
      baselineComponentGroupUsd: 0.05,
    },
    valueOnlyDiagnosis: {
      evaluatedValueOnlyCount: 3,
      feasibleValueOnlyCount: 0,
      bestValueOnlyPassRate: 0.875,
      bestValueOnlyWorstMargin: -0.015,
      bestValueOnlySummary: "R_TOP=10kΩ ±1% 仍越限 -15 mV",
      requiresSpecUpgradeOrMultiChange: true,
      summary: "维持原 ±1% 精度仅调整阻值无法在全部联合角达标，需升级精度或协同改动。",
    },
  };
}

test("Pareto SSR renders scatter SVG, A/B/C tradeoff table, BOM preview, dynamic 6/7 section numbering, zero URLs/xmlns, and XSS defense", async () => {
  const pareto = makeSampleParetoResult();
  assert.equal(hasParetoContent(undefined), false);
  assert.equal(hasParetoContent(pareto), true);

  // Source file pareto-charts.ts itself contains ZERO http(s):// URLs
  const paretoChartsSrc = await readFile(
    join(resolveReportAssetsDir(), "..", "..", "src", "render", "pareto-charts.ts"),
    "utf8"
  );
  assert.equal(/https?:\/\//i.test(paretoChartsSrc), false, "pareto-charts.ts must contain ZERO http(s):// URLs");

  const withParetoOnly: AnalysisResult = {
    ...makeBaseResult(undefined),
    fixProposal: {
      feasible: true,
      series: "E96",
      evaluatedCandidates: 8,
      allowedRefs: ["R_TOP", "C_REF"],
      candidates: [],
      pareto,
      readOnlyGuaranteed: true,
    },
  };
  const htmlPareto = renderHtmlReport(withParetoOnly);
  assert.equal(/https?:\/\//i.test(htmlPareto), false);
  assert.equal(/xmlns\s*=/i.test(htmlPareto), false);
  assert.equal((htmlPareto.match(/<script\b/gi) ?? []).length, 2);
  assert.equal((htmlPareto.match(/<\/script>/gi) ?? []).length, 2);
  assert.deepEqual(
    [...htmlPareto.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]),
    ["overview", "waveforms", "montecarlo", "sensitivity", "pareto", "artifacts"]
  );
  assert.ok(htmlPareto.includes('<a href="#pareto">5. 多目标 Pareto 权衡</a>'));
  assert.ok(htmlPareto.includes('<a href="#artifacts">6. ChangeSet & .cir</a>'));
  assert.ok(htmlPareto.includes("offline-reference-estimate-v1"));
  assert.ok(htmlPareto.includes("维持原 ±1% 精度仅调整阻值无法在全部联合角达标"));
  assert.ok(htmlPareto.includes('text-anchor="start" font-size="9.5" font-weight="bold" fill="#dc2626">y = 0 越限红线</text>'));
  assert.ok(htmlPareto.includes("方案 A") && htmlPareto.includes("方案 B") && htmlPareto.includes("方案 C"));
  assert.ok(htmlPareto.includes("+$0.0280"));
  assert.ok(htmlPareto.includes("+$0.0120"));
  assert.ok(htmlPareto.includes("$0.0500"));
  assert.ok(htmlPareto.includes("同步替换 BOM 料号"));

  // Joint + Pareto -> 7 sections (#joint=5, #pareto=6, #artifacts=7)
  const withJointAndPareto: AnalysisResult = {
    ...withParetoOnly,
    jointAnalysis: makeSampleJointAnalysis(),
  };
  const htmlBoth = renderHtmlReport(withJointAndPareto);
  assert.deepEqual(
    [...htmlBoth.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]),
    ["overview", "waveforms", "montecarlo", "sensitivity", "joint", "pareto", "artifacts"]
  );
  assert.ok(htmlBoth.includes('<a href="#joint">5. 多维极限边界</a>'));
  assert.ok(htmlBoth.includes('<a href="#pareto">6. 多目标 Pareto 权衡</a>'));
  assert.ok(htmlBoth.includes('<a href="#artifacts">7. ChangeSet & .cir</a>'));

  // Alternate projection mode (changes-margin)
  const changesSvg = renderParetoScatterSvg(pareto, { axisMode: "changes-margin", selectedId: "pareto-sol-c" });
  assert.equal(/xmlns\s*=/i.test(changesSvg), false);
  assert.ok(changesSvg.includes("改动器件件数"));

  // XSS injection defense across Pareto strings
  const xssScript = "<script>alert(1)</script>";
  const xssImg = '<img src=x onerror="alert(2)">';
  const xssBreakout = '</script><script>alert("pareto-xss")</script>';
  const poisonedPareto: ParetoOptimizationResult = {
    ...pareto,
    costBasis: { ...pareto.costBasis, disclaimer: `Ref ${xssScript} ${xssBreakout}` },
    valueOnlyDiagnosis: { ...pareto.valueOnlyDiagnosis!, summary: `Diag ${xssImg}` },
    frontier: pareto.frontier.map((s) => ({
      ...s,
      label: `${s.label}_${xssImg}`,
      tradeoffNotes: [`Note ${xssScript} ${xssBreakout}`],
      changeSet: {
        ...s.changeSet,
        changes: s.changeSet.changes.map((c) => ({
          ...c,
          ref: `${c.ref}_${xssImg}`,
          originalRaw: `${c.originalRaw}_${xssBreakout}`,
          candidateFormatted: `${c.candidateFormatted}_${xssScript}`,
          ...(c.bomTarget
            ? {
                bomTarget: {
                  ...c.bomTarget,
                  lcscPart: `C999_${xssScript}`,
                  manufacturerPart: `MPN_${xssImg}`,
                  footprint: `FP_${xssBreakout}`,
                },
              }
            : {}),
        })),
      },
    })),
  };
  const sectionHtml = renderParetoSection(poisonedPareto, 5);
  assert.equal(sectionHtml.includes("<script"), false);
  assert.equal(sectionHtml.includes("<img"), false);
  assert.ok(sectionHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(sectionHtml.includes("&lt;img src=x onerror="));

  const fullPoisonHtml = renderHtmlReport({
    ...withParetoOnly,
    fixProposal: { ...withParetoOnly.fixProposal!, pareto: poisonedPareto },
  });
  assert.equal(/https?:\/\//i.test(fullPoisonHtml), false);
  assert.equal((fullPoisonHtml.match(/<script\b/gi) ?? []).length, 2);
  assert.equal((fullPoisonHtml.match(/<\/script>/gi) ?? []).length, 2);
  assert.equal(fullPoisonHtml.includes(xssScript), false);
  assert.equal(fullPoisonHtml.includes("<img"), false);
});

test("workbench.js initParetoWorkbench hydrates scatter hover/click, A/B/C selection sync, BOM preview update, and axis switch in FakeDOM", async () => {
  const { runInNewContext } = await import("node:vm");
  const pareto = makeSampleParetoResult();

  class FakeEl {
    public tag: string;
    public namespaceURI: string | null = null;
    public attrs = new Map<string, string>();
    public style: Record<string, string> = {};
    public className = "";
    public textContent = "";
    public children: FakeEl[] = [];
    public listeners = new Map<string, Array<(ev: unknown) => void>>();
    public activeClasses = new Set<string>();
    public classList = {
      toggle: (cls: string, on?: boolean) => {
        const enable = on === undefined ? !this.activeClasses.has(cls) : !!on;
        if (enable) this.activeClasses.add(cls);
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

  reg("spice-guard-report-data", "script").textContent = JSON.stringify({
    waveforms: [],
    histograms: [],
    tornados: [],
    netlists: [],
    fixProposal: { feasible: true, series: "E96", evaluatedCandidates: 8, allowedRefs: ["R_TOP", "C_REF"], candidates: [], pareto, readOnlyGuaranteed: true },
    componentMetaByRef: { R_TOP: { lcscPart: "C25804", deviceName: "RES_10.2K", footprint: "R0603" } },
  });

  const chartEl = reg("sg-pareto-chart", "div");
  const readoutEl = reg("sg-pareto-readout", "div");
  const detailMetaEl = reg("sg-pareto-detail-meta", "div");
  const tbodyEl = reg("sg-pareto-changeset-body", "tbody");

  const mkSelectEl = (id: string, role: "btn" | "row"): FakeEl => {
    const el = new FakeEl(role === "row" ? "tr" : "button");
    el.setAttribute("data-pareto-select", id);
    el.setAttribute("data-pareto-role", role);
    return el;
  };
  const btnA = mkSelectEl("pareto-sol-a", "btn");
  const btnB = mkSelectEl("pareto-sol-b", "btn");
  const btnC = mkSelectEl("pareto-sol-c", "btn");
  const rowA = mkSelectEl("pareto-sol-a", "row");
  const rowB = mkSelectEl("pareto-sol-b", "row");
  const rowC = mkSelectEl("pareto-sol-c", "row");

  const axCost = new FakeEl("button");
  axCost.setAttribute("data-pareto-axes", "cost-margin");
  const axChanges = new FakeEl("button");
  axChanges.setAttribute("data-pareto-axes", "changes-margin");
  const initialSvg = new FakeEl("svg", "svg-ns-token");

  runInNewContext(loadReportAsset("workbench.js"), {
    document: {
      body: new FakeEl("body"),
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: (sel: string) => (sel === "svg" ? initialSvg : null),
      querySelectorAll: (sel: string) =>
        sel === "[data-pareto-select]"
          ? [btnA, btnB, btnC, rowA, rowB, rowC]
          : sel === "[data-pareto-axes]"
            ? [axCost, axChanges]
            : [],
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (ns: string, tag: string) => new FakeEl(tag, ns),
    },
  });

  // Initial selection should be 方案 B (selectedSolutionId = pareto-sol-b)
  const svg0 = chartEl.children[0]!;
  assert.equal(svg0.tag, "svg");
  assert.equal(svg0.namespaceURI, "svg-ns-token");
  assert.equal(btnB.activeClasses.has("sg-btn-active"), true);
  assert.equal(rowB.activeClasses.has("sg-pareto-row-active"), true);
  assert.ok(collectText(detailMetaEl).includes("方案 B"));
  assert.ok(collectText(tbodyEl).includes("±0.1%"));
  assert.ok(collectText(tbodyEl).includes("25 ppm/°C"));

  // Hover dominated candidate shows DOMINATED + dominatedBy
  const domHit = svg0.children.find(
    (c) => c.getAttribute("class") === "sg-pareto-point-hit" && c.getAttribute("data-pareto-id") === "cand-dom"
  );
  assert.ok(domHit);
  domHit.dispatch("mouseenter");
  const domTxt = collectText(readoutEl);
  assert.ok(domTxt.includes("DOMINATED") && domTxt.includes("pareto-sol-b"));

  // Click scatter point for 方案 A updates buttons, rows, and BOM preview to ±0.5% 50ppm
  const hitA = svg0.children.find(
    (c) => c.getAttribute("class") === "sg-pareto-point-hit" && c.getAttribute("data-pareto-id") === "pareto-sol-a"
  );
  assert.ok(hitA);
  hitA.dispatch("click");
  assert.equal(btnA.activeClasses.has("sg-btn-active"), true);
  assert.equal(btnB.activeClasses.has("sg-btn-active"), false);
  assert.equal(rowA.activeClasses.has("sg-pareto-row-active"), true);
  assert.ok(collectText(detailMetaEl).includes("方案 A"));
  assert.ok(collectText(tbodyEl).includes("±0.5%") && collectText(tbodyEl).includes("50 ppm/°C"));
  assert.ok(collectText(tbodyEl).includes("C25804"));

  // Click tradeoff row for 方案 C switches detail to 2-component ChangeSet including C_REF C0G
  rowC.dispatch("click");
  assert.equal(rowC.activeClasses.has("sg-pareto-row-active"), true);
  assert.equal(btnC.activeClasses.has("sg-btn-active"), true);
  assert.ok(collectText(detailMetaEl).includes("方案 C"));
  assert.equal(tbodyEl.children.length, 2);
  const bodyCTxt = collectText(tbodyEl);
  assert.ok(bodyCTxt.includes("C_REF") && bodyCTxt.includes("C0G") && bodyCTxt.includes("±5%"));

  // Switch axis projection to changes-margin preserves selected ring visibility
  axChanges.dispatch("click");
  assert.equal(axChanges.activeClasses.has("sg-btn-active"), true);
  const svgChanges = chartEl.children[0]!;
  assert.ok(collectText(svgChanges).includes("改动器件件数"));
  const selRing = svgChanges.children.find((c) => c.getAttribute("class") === "sg-pareto-selected-ring");
  assert.equal(selRing?.getAttribute("visibility"), "visible");
});

test("Pareto SSR handles infeasible fallback (frontier=[]) cleanly with closestInfeasible and zero URLs", () => {
  const sample = makeSampleParetoResult();
  const infeasiblePareto: ParetoOptimizationResult = {
    ...sample,
    feasibleCount: 0,
    dominatedCount: 0,
    infeasibleCount: 4,
    unknownRejectedCount: 1,
    budgetExhausted: true,
    frontier: [],
    recommendedByObjective: {},
    selectedSolutionId: undefined,
    closestInfeasible: { ...sample.frontier[0]!, passesAll: false, passRate: 0.85, worstMargin: -0.012 },
    failureReason: "预算内未找到全部工况通过的方案",
  };
  const html = renderParetoSection(infeasiblePareto, 5);
  assert.equal(/https?:\/\//i.test(html), false);
  assert.equal(/xmlns\s*=/i.test(html), false);
  assert.ok(html.includes("预算内未找到全部工况通过的方案"));
  assert.ok(html.includes("未知拒收 1"));
  assert.ok(html.includes("预算已满"));
  assert.ok(html.includes("-0.012"));
});

test("renderHtmlReport embeds FMEA section before Artifacts with XSS escaping and zero external URLs", () => {
  const xss = "<script>alert('fmea')</script>";
  const baseResult: AnalysisResult = {
    specStatus: "pass",
    completeness: "complete",
    incompleteReasons: [],
    schemaVersion: 1,
    ok: true,
    status: "pass",
    exitCode: 0,
    solverCalls: 1,
    projectPath: "demo/breathing.eprj3",
    projectName: "555-breathing",
    validation: {
      sheetCount: 1,
      componentCount: 5,
      netCount: 4,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: true,
      netlistCompiled: true,
    },
    missingModelTemplates: [],
    nominal: makeCaseEval("nominal", 0, "pass", 0.25),
    boundarySearches: [],
    sensitivity: [],
    diagnostics: [],
  };

  // Without faultInjection: existing 5-section numbering unchanged (5. ChangeSet & .cir)
  const htmlWithout = renderHtmlReport(baseResult);
  assert.ok(htmlWithout.includes('<a href="#artifacts">5. ChangeSet & .cir</a>'));
  assert.equal(htmlWithout.includes('href="#fmea"'), false);

  // With faultInjection: embeds #fmea as section 5 and shifts Artifacts to section 6
  const faultReport: FaultInjectionReport = {
    schemaVersion: 1,
    ok: false,
    status: "blindspot",
    exitCode: 1,
    solverCalls: 3,
    projectPath: "demo/breathing.eprj3",
    projectName: `555-${xss}`,
    autoGenerated: true,
    totalFaults: 2,
    detectedCount: 1,
    escapedCount: 1,
    solverErrorCount: 0,
    blockedPreflightCount: 0,
    detectionRate: 0.5,
    blindspotWarnings: [`[R10 / open] 盲区告警 ${xss}`],
    cases: [
      {
        faultId: `open-R10-${xss}`,
        category: "open",
        targetRef: "R10",
        description: `LED3 限流电阻开路 ${xss}`,
        outcome: "escaped",
        triggeredLimitIds: [],
        metricDeltas: [],
        severity: "critical",
        recommendation: `当前验收规格存在功能盲区，建议在 SimSpec.limits 中补充探针 ${xss}`,
      },
      {
        faultId: "open-R6",
        category: "open",
        targetRef: "R6",
        description: "定时电阻 R6 开路",
        outcome: "detected",
        triggeredLimitIds: ["breathing-period"],
        metricDeltas: [],
        severity: "critical",
        recommendation: "已拦截",
      },
    ],
    diagnostics: [],
    readOnlyGuaranteed: true,
  };

  const htmlWith = renderHtmlReport(baseResult, { faultInjection: faultReport });
  assert.ok(htmlWith.includes('<a href="#fmea">5. 故障注入 FMEA</a>'));
  assert.ok(htmlWith.includes('<a href="#artifacts">6. ChangeSet & .cir</a>'));
  assert.ok(htmlWith.includes('id="fmea"'));
  assert.ok(htmlWith.includes("5. 自动故障注入与验收规格盲区检测 (FMEA)"));
  assert.ok(htmlWith.includes("ESCAPED"));
  assert.equal(htmlWith.includes(xss), false, "FMEA XSS payload must be strictly escaped");
  assert.equal(/https?:\/\//i.test(htmlWith), false, "Combined HTML must have zero external URLs");
});
