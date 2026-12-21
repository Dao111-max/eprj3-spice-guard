import assert from "node:assert/strict";
import test from "node:test";
import {
  MeasurementCompareInputError,
  compareWithMeasurements,
  formatMeasurementCompareMarkdown,
  parseMeasuredMetricsJson,
  parseMeasuredWaveformCsv,
  type AnalysisResult,
} from "../../src/index.js";

/**
 * NOTE: Every fixture in this test suite is an explicit SYNTHETIC CALIBRATION FIXTURE
 * constructed solely for verifying comparison algorithms and error attribution.
 * None of these numbers are physical bench or laboratory measurements.
 */
function createSyntheticAnalysisResult(): AnalysisResult {
  return {
    schemaVersion: 1,
    ok: false,
    status: "fail",
    specStatus: "fail",
    completeness: "complete",
    incompleteReasons: [],
    exitCode: 1,
    solverCalls: 25,
    projectPath: "synthetic/case1-calibration.eprj3",
    projectName: "Synthetic Calibration Fixture",
    validation: {
      sheetCount: 1,
      componentCount: 12,
      netCount: 8,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: true,
      netlistCompiled: true,
    },
    missingModelTemplates: [],
    nominal: {
      id: "nominal",
      kind: "nominal",
      index: 0,
      status: "pass",
      parameters: {
        id: "nominal",
        kind: "nominal",
        index: 0,
        temperatureC: 25,
        supplyScale: 1,
        componentValues: { C5: 47e-6, R6: 47000 },
      },
      limits: [
        {
          limitId: "breathing-period",
          probe: "v(OUT_555)",
          metric: "period",
          status: "pass",
          measuredValue: 3.075,
          min: 2.7,
          max: 5.5,
          unit: "s",
          margin: 0.375,
        },
        {
          limitId: "led3-peak",
          probe: "i(LED3)",
          metric: "max",
          status: "pass",
          measuredValue: 0.012,
          min: 0.005,
          unit: "A",
          margin: 0.007,
        },
        {
          limitId: "zero-offset-node",
          probe: "v(AGND)",
          metric: "avg",
          status: "pass",
          measuredValue: 0,
          min: -0.01,
          max: 0.01,
          unit: "V",
          margin: 0.01,
        },
        {
          limitId: "vref-steady-avg",
          probe: "v(VOUT_REF)",
          metric: "avg",
          status: "pass",
          measuredValue: 5.0,
          min: 4.94,
          max: 5.06,
          unit: "V",
          margin: 0.06,
        },
      ],
    },
    corners: {
      totalPlanned: 6,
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
      cases: [],
      metrics: [
        {
          limitId: "breathing-period",
          probe: "v(OUT_555)",
          metric: "period",
          unit: "s",
          validCount: 6,
          min: 2.4,
          max: 3.7,
          mean: 3.05,
          cpk: { available: false, sampleCount: 6 },
        },
        {
          limitId: "led3-peak",
          probe: "i(LED3)",
          metric: "max",
          unit: "A",
          validCount: 6,
          min: 0.01,
          max: 0.015,
          mean: 0.012,
          cpk: { available: false, sampleCount: 6 },
        },
        {
          limitId: "zero-offset-node",
          probe: "v(AGND)",
          metric: "avg",
          unit: "V",
          validCount: 6,
          min: -0.0005,
          max: 0.0005,
          mean: 0,
          cpk: { available: false, sampleCount: 6 },
        },
        {
          limitId: "vref-steady-avg",
          probe: "v(VOUT_REF)",
          metric: "avg",
          unit: "V",
          validCount: 6,
          min: 4.96,
          max: 5.04,
          mean: 5.0,
          cpk: { available: false, sampleCount: 6 },
        },
      ],
    },
    monteCarlo: {
      seed: 20261221,
      algorithmVersion: "mulberry32-boxmuller-v1",
      temperatureC: 25,
      varyRefs: ["C5", "R6"],
      yield: {
        planned: 20,
        passed: 18,
        failed: 2,
        unknown: 0,
        evaluated: 20,
        effectiveYield: 0.9,
        overallYieldLowerBound: 0.9,
        overallYieldUpperBound: 0.9,
        allPassed: false,
      },
      cases: [],
      metrics: [
        {
          limitId: "breathing-period",
          probe: "v(OUT_555)",
          metric: "period",
          unit: "s",
          validCount: 20,
          min: 2.5,
          max: 3.65,
          mean: 3.08,
          p05: 2.6,
          p50: 3.08,
          p95: 3.58,
          cpk: { available: true, value: 0.65, sampleCount: 20 },
        },
      ],
    },
    boundarySearches: [],
    sensitivity: [
      {
        limitId: "breathing-period",
        probe: "v(OUT_555)",
        metric: "period",
        sampleCount: 20,
        entries: [],
        topCandidates: ["C5", "R6"],
        hasRankConflict: false,
      },
    ],
    waveforms: [
      {
        probe: "v(V_RAMP)",
        analysis: "tran",
        xLabel: "Time",
        xUnit: "s",
        xScale: "linear",
        yLabel: "Voltage",
        yUnit: "V",
        rawPointCount: 5,
        downsampled: false,
        nominal: {
          caseId: "nominal",
          label: "Nominal",
          x: [0, 1, 2, 3, 4],
          y: [1.0, 1.5, 2.0, 2.5, 3.0],
        },
        envelope: {
          cornerCount: 6,
          x: [0, 1, 2, 3, 4],
          yMin: [0.9, 1.4, 1.9, 2.4, 2.9],
          yMax: [1.1, 1.6, 2.1, 2.6, 3.1],
        },
        thresholds: [],
      },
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
        nominal: {
          caseId: "nominal",
          label: "Nominal",
          x: [10, 100, 1000],
          y: [0, -10, -20],
        },
        envelope: {
          cornerCount: 6,
          x: [10, 100, 1000],
          yMin: [-0.5, -11, -22],
          yMax: [0.5, -9, -18],
        },
        thresholds: [],
      },
    ],
    manifest: {
      schemaVersion: 1,
      runId: "synthetic-run",
      createdAt: "2026-12-21T00:00:00.000Z",
      toolVersion: "0.1.0",
      nodeVersion: process.version,
      engine: "wasm-test",
      projectPath: "synthetic/case1-calibration.eprj3",
      inputDigest: "synthetic-digest",
      projectFiles: {},
      modelProvenance: [
        { ref: "C5", dielectric: "X5R", dielectricSource: "schematic" },
        { ref: "U2", modelId: "TLC555" },
        { ref: "LED3", modelId: "LED" },
        { ref: "U_REF", modelId: "TL431" },
      ],
      concurrency: 1,
      totalSolverCalls: 25,
      totalDurationMs: 100,
      peakMemoryBytes: 1024,
      exportedNetlists: [],
    },
    diagnostics: [],
  };
}

test("parseMeasuredMetricsJson validates synthetic calibration fixtures and rejects malformed payloads", () => {
  const valid = parseMeasuredMetricsJson(
    JSON.stringify({
      schemaVersion: 1,
      syntheticFixture: true,
      instrument: "Synthetic Calibration Generator",
      ambientTempC: 25,
      measurements: [
        { limitId: "breathing-period", value: 3.1, unit: "s", uncertainty: 0.02 },
      ],
    })
  );
  assert.equal(valid.schemaVersion, 1);
  assert.equal(valid.syntheticFixture, true);
  assert.equal(valid.measurements.length, 1);

  assert.throws(
    () => parseMeasuredMetricsJson("{not json"),
    (err) => err instanceof MeasurementCompareInputError
  );
  assert.throws(
    () => parseMeasuredMetricsJson({ schemaVersion: 2, measurements: [{ limitId: "a", value: 1 }] }),
    (err) => err instanceof MeasurementCompareInputError
  );
  assert.throws(
    () => parseMeasuredMetricsJson({ measurements: [] }),
    (err) => err instanceof MeasurementCompareInputError
  );
  assert.throws(
    () => parseMeasuredMetricsJson({ measurements: [{ value: 1.2 }] }),
    (err) => err instanceof MeasurementCompareInputError
  );
  assert.throws(
    () => parseMeasuredMetricsJson({ measurements: [{ limitId: "a", value: 1, uncertainty: -0.1 }] }),
    (err) => err instanceof MeasurementCompareInputError
  );
});

test("compareWithMeasurements (JSON): match, SI unit conversion, within-uncertainty, and 0-denominator guard", () => {
  const sim = createSyntheticAnalysisResult();

  // 1) Synthetic exact/in-band match + mA -> A SI conversion + probe/metric fallback + 0-nominal exact match
  const matchedInput = parseMeasuredMetricsJson({
    schemaVersion: 1,
    syntheticFixture: true,
    instrument: "Synthetic Calibration Fixture",
    ambientTempC: 25,
    measurements: [
      { limitId: "breathing-period", value: 3.12, unit: "s", uncertainty: 0.02 },
      { probe: "i(LED3)", metric: "max", value: 12.5, unit: "mA", uncertainty: 0.5 },
      { limitId: "zero-offset-node", value: 0, unit: "V", uncertainty: 0.0001 },
    ],
  });

  const matchedRes = compareWithMeasurements(sim, matchedInput);
  assert.equal(matchedRes.ok, true);
  assert.equal(matchedRes.exitCode, 0);
  assert.equal(matchedRes.overallStatus, "pass");
  assert.equal(matchedRes.summary.matched, 3);
  assert.equal(matchedRes.metrics[1]!.measuredValue, 0.0125);
  assert.equal(matchedRes.metrics[1]!.measuredRawUnit, "mA");
  assert.equal(matchedRes.metrics[2]!.relErrorPct, 0);

  // 2) Synthetic within-uncertainty (outside [2.4, 3.7], inside [2.4-0.05, 3.7+0.05]) + non-zero error on 0 nominal -> relErrorPct === null
  const uncInput = parseMeasuredMetricsJson({
    schemaVersion: 1,
    syntheticFixture: true,
    measurements: [
      { limitId: "breathing-period", value: 3.73, unit: "s", uncertainty: 0.05 },
      { limitId: "zero-offset-node", value: 0.0004, unit: "V", uncertainty: 0.0001 },
    ],
  });
  const uncRes = compareWithMeasurements(sim, uncInput);
  assert.equal(uncRes.ok, true);
  assert.equal(uncRes.exitCode, 0);
  assert.equal(uncRes.overallStatus, "pass-with-uncertainty");
  assert.equal(uncRes.metrics[0]!.status, "within-uncertainty");
  assert.equal(uncRes.metrics[0]!.withinToleranceBand, false);
  assert.equal(uncRes.metrics[0]!.withinEffectiveBand, true);
  assert.equal(uncRes.metrics[1]!.status, "match");
  assert.equal(uncRes.metrics[1]!.relErrorPct, null);
});

test("compareWithMeasurements (JSON): drift-warning, mismatch with Chinese calibration hints, and unmatched", () => {
  const sim = createSyntheticAnalysisResult();

  // Synthetic mismatch on breathing-period (X5R C5 DC bias drop) + TL431 drift-warning + unmatched entry
  const input = parseMeasuredMetricsJson({
    schemaVersion: 1,
    syntheticFixture: true,
    ambientTempC: 45,
    measurements: [
      // Effective band [2.38, 3.72] -> 1.40 s is deep mismatch
      { limitId: "breathing-period", value: 1.4, unit: "s", uncertainty: 0.02 },
      // Effective band [4.95, 5.05] (span 0.10, warn margin 0.05) -> 5.08 is drift-warning
      { limitId: "vref-steady-avg", value: 5.08, unit: "V", uncertainty: 0.01 },
      { limitId: "non-existent-limit", value: 1.0, unit: "V" },
    ],
  });

  const res = compareWithMeasurements(sim, input);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.overallStatus, "mismatch");
  assert.equal(res.summary.mismatch, 1);
  assert.equal(res.summary.driftWarning, 1);
  assert.equal(res.summary.unmatched, 1);

  const periodHints = res.metrics[0]!.calibrationHints.join("\n");
  assert.match(periodHints, /X5R\/X7R/);
  assert.match(periodHints, /C5/);
  assert.match(periodHints, /555/);
  assert.match(periodHints, /45 °C/);

  const vrefHints = res.metrics[1]!.calibrationHints.join("\n");
  assert.match(vrefHints, /TL431/);

  const md = formatMeasurementCompareMarkdown(res);
  assert.match(md, /syntheticFixture=true/);
  assert.match(md, /breathing-period/);
  assert.match(md, /工程误差归因与校准建议/);
});

test("parseMeasuredWaveformCsv and compareWithMeasurements (CSV): linear tran, log10 AC Bode, unit scaling, and unmatched", () => {
  const sim = createSyntheticAnalysisResult();

  // 1) Linear transient CSV in ms & mV (synthetic calibration fixture) matching envelope
  const tranCsv = [
    "# syntheticFixture: true",
    "# probe: v(V_RAMP)",
    "# analysis: tran",
    "# xUnit: ms",
    "# yUnit: mV",
    "# uncertainty: 50",
    "time_ms,v(V_RAMP)",
    "500,1250",
    "1500,1750",
    "2500,2250",
    "3500,2750",
  ].join("\n");

  const parsedTran = parseMeasuredWaveformCsv(tranCsv);
  assert.equal(parsedTran.probe, "v(V_RAMP)");
  assert.equal(parsedTran.xUnit, "ms");
  assert.equal(parsedTran.yUnit, "mV");
  assert.equal(parsedTran.points.length, 4);

  const tranCompare = compareWithMeasurements(sim, parsedTran);
  assert.equal(tranCompare.ok, true);
  assert.equal(tranCompare.exitCode, 0);
  assert.equal(tranCompare.mode, "waveform");
  assert.equal(tranCompare.waveform?.status, "match");
  assert.equal(tranCompare.waveform?.overlapPoints, 4);
  assert.ok((tranCompare.waveform?.rmse ?? 1) < 1e-9);
  assert.equal(tranCompare.waveform?.envelopeContainmentPct, 100);

  // 2) Log10 AC Bode interpolation: at f=31.6227766 Hz (log10 midpoint between 10 and 100), linear-in-log10 nominal is exactly -5 dB
  const acCsv = [
    "# syntheticFixture: true",
    "# uncertainty: 0.2",
    "freq_hz,gain_db",
    "10,0.0",
    "31.6227766,-5.0",
    "316.227766,-15.0",
    "1000,-20.0",
  ].join("\n");
  const parsedAc = parseMeasuredWaveformCsv(acCsv);
  const acCompare = compareWithMeasurements(sim, parsedAc, { probe: "v(VOUT_FLT)" });
  assert.equal(acCompare.ok, true);
  assert.equal(acCompare.waveform?.status, "match");
  assert.ok((acCompare.waveform?.maxAbsError ?? 1) < 1e-4);

  // 3) Waveform shifted outside envelope but inside +uncertainty -> within-uncertainty (exit 0)
  const uncCsv = [
    "# probe: v(V_RAMP)",
    "# xUnit: s",
    "# yUnit: V",
    "# uncertainty: 0.15",
    "time_s,v(V_RAMP)",
    "0,1.18",
    "1,1.68",
    "2,2.18",
    "3,2.68",
  ].join("\n");
  const uncCompare = compareWithMeasurements(sim, parseMeasuredWaveformCsv(uncCsv));
  assert.equal(uncCompare.ok, true);
  assert.equal(uncCompare.exitCode, 0);
  assert.equal(uncCompare.overallStatus, "pass-with-uncertainty");
  assert.equal(uncCompare.waveform?.status, "within-uncertainty");

  // 4) Waveform heavily shifted -> mismatch (exit 1) with Chinese hints
  const badCsv = [
    "# probe: v(V_RAMP)",
    "# xUnit: s",
    "# yUnit: V",
    "# uncertainty: 0.02",
    "time_s,v(V_RAMP)",
    "0,0.1",
    "1,0.2",
    "2,0.3",
    "3,0.4",
  ].join("\n");
  const badCompare = compareWithMeasurements(sim, parseMeasuredWaveformCsv(badCsv));
  assert.equal(badCompare.ok, false);
  assert.equal(badCompare.exitCode, 1);
  assert.equal(badCompare.waveform?.status, "mismatch");
  assert.equal(badCompare.waveform?.envelopeContainmentPct, 0);
  assert.ok(badCompare.calibrationHints.length > 0);

  // 5) Missing --probe when multiple bundles exist -> unmatched (exit 1)
  const ambiguousCsv = "time_s,val\n0,1.0\n1,1.5\n";
  const ambCompare = compareWithMeasurements(sim, parseMeasuredWaveformCsv(ambiguousCsv));
  assert.equal(ambCompare.ok, false);
  assert.equal(ambCompare.waveform?.status, "unmatched");

  // 6) Non-overlapping X domain -> unmatched (exit 1)
  const noOverlapCsv = "# probe: v(V_RAMP)\ntime_s,val\n10,1.0\n20,2.0\n";
  const noOverlap = compareWithMeasurements(sim, parseMeasuredWaveformCsv(noOverlapCsv));
  assert.equal(noOverlap.ok, false);
  assert.equal(noOverlap.waveform?.status, "unmatched");

  // 7) Reject malformed CSV
  assert.throws(
    () => parseMeasuredWaveformCsv("time_s,val\n0,1.0\n"),
    (err) => err instanceof MeasurementCompareInputError
  );
  assert.throws(
    () => parseMeasuredWaveformCsv("time_s,val\n0,abc\n1,2.0\n"),
    (err) => err instanceof MeasurementCompareInputError
  );
});

test("compareWithMeasurements edge cases: single-bundle CSV fallback, jointAnalysis worst-case band widening, and MOSFET/LED hints", () => {
  const base = createSyntheticAnalysisResult();
  const singleBundleResult: AnalysisResult = {
    ...base,
    waveforms: [base.waveforms![0]!],
    jointAnalysis: {
      worstCaseSearch: {
        status: "converged",
        converged: true,
        algorithm: "adaptive-sensitivity-joint-v1",
        fullCombinatorialSpace: 8,
        evaluationsUsed: 8,
        budget: 16,
        cacheHits: 0,
        speedupRatio: 1,
        topK: 2,
        stageBreakdown: {
          screening: 4,
          predictedCorner: 1,
          interactionRefinement: 1,
          localSearch: 1,
          safetyRadius: 1,
        },
        axes: [],
        axisSensitivities: [],
        topKAxisIds: [],
        nominalPoint: {
          caseId: "joint-nom",
          status: "pass",
          temperatureC: 25,
          supplyScale: 1,
          componentValues: {},
          axisValues: {},
          normalizedOffsets: {},
          worstLimitId: "breathing-period",
          measuredValue: 3.075,
          unit: "s",
          worstMargin: 0.375,
        },
        worstCase: {
          caseId: "joint-wc-1",
          status: "fail",
          temperatureC: 85,
          supplyScale: 0.9,
          componentValues: {},
          axisValues: {},
          normalizedOffsets: {},
          worstLimitId: "breathing-period",
          measuredValue: 2.1,
          unit: "s",
          worstMargin: -0.6,
        },
        safetyRadius: {
          status: "found",
          converged: true,
          nominalStatus: "pass",
          alpha: 0.6,
          evaluationsUsed: 4,
        },
      },
    },
    manifest: {
      ...base.manifest!,
      modelProvenance: [
        ...base.manifest!.modelProvenance,
        { ref: "Q1", modelId: "NMOS" },
      ],
    },
  };

  // Single-bundle CSV fallback works without --probe or # probe:
  const singleCsv = parseMeasuredWaveformCsv("time_s,voltage_V\n0,1.0\n2,2.0\n4,3.0\n");
  const wfRes = compareWithMeasurements(singleBundleResult, singleCsv);
  assert.equal(wfRes.ok, true);
  assert.equal(wfRes.waveform?.probe, "v(V_RAMP)");
  assert.equal(wfRes.waveform?.status, "match");

  // jointAnalysis worstCase (2.1 s) widens simMin from 2.4 s down to 2.1 s
  const jointInput = parseMeasuredMetricsJson({
    schemaVersion: 1,
    syntheticFixture: true,
    measurements: [
      { limitId: "breathing-period", value: 2.2, unit: "s" },
    ],
  });
  const jointRes = compareWithMeasurements(singleBundleResult, jointInput);
  assert.equal(jointRes.ok, true);
  assert.equal(jointRes.metrics[0]!.simMin, 2.1);
  assert.equal(jointRes.metrics[0]!.status, "match");

  // Mismatch on LED3 current triggers LED + MOSFET hints from provenance
  const ledMismatch = compareWithMeasurements(
    singleBundleResult,
    parseMeasuredMetricsJson({
      schemaVersion: 1,
      syntheticFixture: true,
      measurements: [{ limitId: "led3-peak", value: 0.002, unit: "A", uncertainty: 0.0005 }],
    })
  );
  assert.equal(ledMismatch.ok, false);
  const hintsText = ledMismatch.calibrationHints.join("\n");
  assert.match(hintsText, /LED/);
  assert.match(hintsText, /Rds\(on\)/);
});
