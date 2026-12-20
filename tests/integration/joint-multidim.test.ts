import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzeProject,
  parseEprj3Project,
  resolveEffectiveJointSpec,
  validateJointAnalysisCrossReferences,
  type ConditionalBoundarySlice,
  type Diagnostic,
  type SimSpec,
} from "../../src/index.js";

const tl431Root = new URL("../../examples/02-active-filter-ref/", import.meta.url);
const tl431Project = fileURLToPath(new URL("project/active-filter-ref.eprj3", tl431Root));
const tl431BaseSpec: SimSpec = JSON.parse(
  readFileSync(new URL("spec/tran-ref-load.sim-spec.json", tl431Root), "utf8")
);

const b555Root = new URL("../../examples/01-555-breathing/", import.meta.url);
const b555Project = fileURLToPath(new URL("project/typec-555-breathing-led.eprj3", b555Root));
const b555BaseSpec: SimSpec = JSON.parse(
  readFileSync(new URL("spec/sim-spec.json", b555Root), "utf8")
);

function buildTl431SpecWithTopTol(topTolerance: number, keepCorners: boolean): SimSpec {
  const { monteCarlo: _mc, boundarySearch: _bs, corners, ...rest } = tl431BaseSpec;
  const tolerances = rest.tolerances?.map((tol) =>
    tol.ref === "R_TOP" ? { ...tol, relativeHalfWidth: topTolerance } : tol
  );
  return {
    ...rest,
    ...(tolerances !== undefined ? { tolerances } : {}),
    ...(keepCorners && corners !== undefined ? { corners } : {}),
  };
}

test("Case 1 — TL431 auto-discovers hidden joint failure (±1%) and verifies recovery (±0.5%)", async () => {
  const t0 = performance.now();
  const failSpec: SimSpec = {
    ...buildTl431SpecWithTopTol(0.01, true),
    jointAnalysis: {
      worstCaseSearch: {
        refs: ["R_TOP", "R_BOT", "R_BIAS", "C_REF"],
        maxEvaluations: 60,
        findNearestFailure: true,
      },
    },
  };

  const failRes = await analyzeProject(tl431Project, {
    spec: failSpec,
    componentValueOverrides: { R_TOP: 10_000 },
    concurrency: 4,
    runSensitivity: false,
  });

  // Standard 12 environment corners pass (missing the tolerance-coupled failure)
  assert.equal(failRes.corners?.yield.planned, 12);
  assert.equal(failRes.corners?.yield.failed, 0);

  const wcs = failRes.jointAnalysis?.worstCaseSearch;
  assert.ok(wcs, "Expected jointAnalysis.worstCaseSearch result");
  assert.equal(wcs.fullCombinatorialSpace, 192);
  assert.ok(wcs.evaluationsUsed <= 60, `Expected evaluationsUsed <= 60, got ${wcs.evaluationsUsed}`);
  assert.ok(wcs.speedupRatio >= 3, `Expected speedupRatio >= 3, got ${wcs.speedupRatio}`);
  assert.equal(wcs.converged, true);
  assert.equal(wcs.status, "converged");

  const wc = wcs.worstCase;
  assert.equal(wc.status, "fail");
  assert.equal(wc.temperatureC, -20);
  assert.equal(wc.supplyScale, 1.08);
  assert.equal(wc.componentValues.R_LOAD, 2000);
  assert.ok(
    Math.abs((wc.componentValues.R_TOP ?? 0) - 10_100) < 1,
    `Expected R_TOP ~ 10100, got ${wc.componentValues.R_TOP}`
  );
  assert.ok(
    Math.abs((wc.componentValues.R_BOT ?? 0) - 9_950) < 1,
    `Expected R_BOT ~ 9950, got ${wc.componentValues.R_BOT}`
  );
  assert.equal(wc.worstLimitId, "vref-steady-avg");
  assert.ok(
    wc.measuredValue !== undefined && wc.measuredValue > 5.065,
    `Expected measuredValue > 5.065 V, got ${wc.measuredValue}`
  );
  assert.ok(
    wc.worstMargin !== undefined && wc.worstMargin < 0,
    `Expected negative worstMargin, got ${wc.worstMargin}`
  );

  const sr = wcs.safetyRadius;
  assert.equal(sr.status, "found");
  assert.equal(sr.converged, true);
  assert.ok(sr.alpha !== undefined && sr.alpha > 0 && sr.alpha < 1, `Unexpected alpha: ${sr.alpha}`);
  assert.ok(
    sr.intervalWidth !== undefined && sr.intervalWidth <= 0.01,
    `Expected intervalWidth <= 0.01, got ${sr.intervalWidth}`
  );
  assert.ok(sr.nearestFailure !== undefined, "Expected nearestFailure point");
  assert.equal(Object.keys(sr.nearestFailure.normalizedOffsets).length, 7);

  assert.equal(failRes.status, "fail");
  assert.equal(failRes.specStatus, "fail");
  assert.equal(failRes.completeness, "complete");
  assert.equal(failRes.exitCode, 1);

  // Recovery run: tighten only R_TOP to ±0.5%
  const passSpec: SimSpec = {
    ...buildTl431SpecWithTopTol(0.005, true),
    jointAnalysis: {
      worstCaseSearch: {
        refs: ["R_TOP", "R_BOT", "R_BIAS", "C_REF"],
        maxEvaluations: 60,
        findNearestFailure: true,
      },
    },
  };

  const passRes = await analyzeProject(tl431Project, {
    spec: passSpec,
    componentValueOverrides: { R_TOP: 10_000 },
    concurrency: 4,
    runSensitivity: false,
  });

  const passWcs = passRes.jointAnalysis?.worstCaseSearch;
  assert.ok(passWcs);
  assert.equal(passWcs.fullCombinatorialSpace, 192);
  assert.equal(passWcs.converged, true);
  assert.equal(passWcs.worstCase.status, "pass");
  assert.equal(passWcs.safetyRadius.status, "safe-in-box");
  assert.equal(passWcs.safetyRadius.alpha, 1);
  assert.equal(passRes.status, "pass");
  assert.equal(passRes.specStatus, "pass");
  assert.equal(passRes.completeness, "complete");
  assert.equal(passRes.exitCode, 0);

  console.log(
    `[Case 1 TL431] ±1%: evals=${wcs.evaluationsUsed}/192 (${wcs.speedupRatio}x), ` +
      `vref=${wc.measuredValue?.toFixed(5)}V, margin=${((wc.worstMargin ?? 0) * 1000).toFixed(2)}mV, ` +
      `alpha=${sr.alpha?.toFixed(4)} (w=${sr.intervalWidth?.toFixed(4)}) | ` +
      `±0.5%: status=${passWcs.worstCase.status}, evals=${passWcs.evaluationsUsed}, alpha=${passWcs.safetyRadius.alpha} ` +
      `(${Math.round(performance.now() - t0)} ms)`
  );
});

test("Case 2 — TL431 multi-supply critical load curve brackets physical thresholds", async () => {
  const t0 = performance.now();
  const cbSpec: SimSpec = {
    ...buildTl431SpecWithTopTol(0.01, false),
    jointAnalysis: {
      conditionalBoundaries: [
        {
          id: "critical-load-vs-supply",
          title: "TL431 临界负载电阻 vs 供电电压",
          conditionAxis: {
            parameter: { kind: "supplyScale" },
            values: [0.92, 1.0, 1.08],
          },
          searchParameter: { kind: "component", ref: "R_LOAD" },
          min: 200,
          max: 1000,
          coarseSteps: 8,
          relativeTolerance: 0.002,
          maxEvaluations: 32,
          fixed: { temperatureC: 25 },
        },
      ],
    },
  };

  const res = await analyzeProject(tl431Project, {
    spec: cbSpec,
    componentValueOverrides: { R_TOP: 10_000 },
    concurrency: 4,
    runSensitivity: false,
  });

  assert.equal(res.completeness, "complete");
  assert.equal(res.exitCode, 0);
  const cb = res.jointAnalysis?.conditionalBoundaries?.[0];
  assert.ok(cb, "Expected conditionalBoundary result");
  assert.equal(cb.slices.length, 3);

  const expectedTargets = [
    { scale: 0.92, labelSub: "8.28 V", low: 445, high: 450 },
    { scale: 1.0, labelSub: "9 V", low: 345, high: 350 },
    { scale: 1.08, labelSub: "9.72 V", low: 280, high: 285 },
  ];

  for (let i = 0; i < expectedTargets.length; i++) {
    const slice: ConditionalBoundarySlice = cb.slices[i]!;
    const target = expectedTargets[i]!;
    assert.equal(slice.conditionValue, target.scale);
    assert.ok(
      slice.conditionLabel.includes(target.labelSub),
      `Expected conditionLabel to include "${target.labelSub}", got "${slice.conditionLabel}"`
    );
    assert.equal(slice.status, "found");
    assert.equal(slice.converged, true);
    assert.ok(slice.lowerBound !== undefined && slice.upperBound !== undefined);
    assert.ok(slice.midpoint !== undefined);
    assert.ok(
      slice.lowerBound >= target.low && slice.upperBound <= target.high,
      `Slice ${i} (${slice.conditionLabel}) interval [${slice.lowerBound}, ${slice.upperBound}] not strictly inside [${target.low}, ${target.high}]`
    );
  }

  assert.ok(cb.slices[0]!.midpoint! > cb.slices[1]!.midpoint!);
  assert.ok(cb.slices[1]!.midpoint! > cb.slices[2]!.midpoint!);
  assert.equal(cb.mostRestrictiveSliceIndex, 0);
  assert.equal(cb.safeEnvelope?.direction, "fail-to-pass");

  console.log(
    `[Case 2 TL431 CB] slices=${cb.slices
      .map((s) => `${s.conditionLabel}:[${s.lowerBound?.toFixed(2)},${s.upperBound?.toFixed(2)}]Ω`)
      .join(" | ")} (${Math.round(performance.now() - t0)} ms)`
  );
});

test("Case 3 — TL431 2D margin & failure heatmaps (nominal & worst-tolerance backgrounds)", async () => {
  const t0 = performance.now();
  const hmSpec: SimSpec = {
    ...buildTl431SpecWithTopTol(0.01, false),
    jointAnalysis: {
      worstCaseSearch: {
        refs: ["R_TOP", "R_BOT", "R_BIAS", "C_REF"],
        axes: [
          { parameter: { kind: "temperature" }, values: [-20, 25, 85] },
          { parameter: { kind: "supplyScale" }, values: [0.92, 1.08] },
          { parameter: { kind: "component", ref: "R_LOAD" }, values: [680, 2000] },
        ],
        maxEvaluations: 60,
        findNearestFailure: false,
      },
      heatmaps: [
        {
          id: "tl431-supply-load-nominal",
          title: "供电缩放 × R_LOAD 裕量热力图 (标称容差)",
          xAxis: { parameter: { kind: "supplyScale" }, min: 0.92, max: 1.08, steps: 5 },
          yAxis: { parameter: { kind: "component", ref: "R_LOAD" }, min: 250, max: 1000, steps: 5 },
          backgroundMode: "nominal",
          fixed: { temperatureC: 25 },
        },
        {
          id: "tl431-temp-supply-worst-tol",
          title: "温度 × 供电缩放 裕量热力图 (最坏容差背景)",
          xAxis: { parameter: { kind: "temperature" }, values: [-20, 25, 85] },
          yAxis: { parameter: { kind: "supplyScale" }, values: [0.92, 1.0, 1.08] },
          backgroundMode: "worst-tolerance",
          limitId: "vref-steady-avg",
          fixed: { componentValues: { R_LOAD: 2000 } },
        },
      ],
    },
  };

  const res = await analyzeProject(tl431Project, {
    spec: hmSpec,
    componentValueOverrides: { R_TOP: 10_000 },
    concurrency: 4,
    runSensitivity: false,
  });

  assert.equal(res.completeness, "complete");
  const heatmaps = res.jointAnalysis?.heatmaps;
  assert.ok(heatmaps && heatmaps.length === 2);

  const hmNom = heatmaps[0]!;
  assert.equal(hmNom.backgroundMode, "nominal");
  assert.equal(hmNom.totalCells, 25);
  assert.equal(hmNom.unknownCount, 0);
  assert.ok(hmNom.passCount > 0, `Expected passCount > 0, got ${hmNom.passCount}`);
  assert.ok(hmNom.failCount > 0, `Expected failCount > 0, got ${hmNom.failCount}`);
  assert.ok(Math.abs(hmNom.safeRatio + hmNom.failRatio - 1) < 1e-12);
  assert.equal(hmNom.worstCell?.status, "fail");
  assert.ok(
    hmNom.worstCell?.worstMargin !== undefined && hmNom.worstCell.worstMargin < 0,
    `Expected negative worstCell.worstMargin, got ${hmNom.worstCell?.worstMargin}`
  );
  assert.ok(hmNom.nominalMarker !== undefined);

  const hmWorst = heatmaps[1]!;
  assert.equal(hmWorst.backgroundMode, "worst-tolerance");
  assert.equal(hmWorst.totalCells, 9);
  assert.equal(hmWorst.unknownCount, 0);
  assert.ok(hmWorst.failCount >= 1, `Expected worst-tolerance heatmap failCount >= 1, got ${hmWorst.failCount}`);
  assert.equal(hmWorst.worstCell?.status, "fail");
  assert.equal(hmWorst.worstCell?.x, -20);
  assert.equal(hmWorst.worstCell?.y, 1.08);

  console.log(
    `[Case 3 TL431 HM] nominal: pass=${hmNom.passCount}/25, fail=${hmNom.failCount}, ` +
      `worstMargin=${hmNom.worstCell?.worstMargin?.toFixed(4)}V | ` +
      `worst-tol: pass=${hmWorst.passCount}/9, fail=${hmWorst.failCount}, ` +
      `worstCell=(${hmWorst.worstCell?.x}C, ${hmWorst.worstCell?.y}x) ` +
      `(${Math.round(performance.now() - t0)} ms)`
  );
});

test("Case 4 — 555 Breathing LED crushes 294,912 combinatorial explosion within 80 evals", async () => {
  const t0 = performance.now();
  const { corners: _c, monteCarlo: _mc, boundarySearch: _bs, ...base555 } = b555BaseSpec;
  const spec555: SimSpec = {
    ...base555,
    jointAnalysis: {
      worstCaseSearch: {
        includeTolerances: true,
        axes: [
          { parameter: { kind: "temperature" }, values: [-20, 25, 85] },
          { parameter: { kind: "supplyScale" }, values: [0.92, 1.0, 1.135] },
        ],
        maxEvaluations: 80,
        findNearestFailure: true,
      },
    },
  };

  const res = await analyzeProject(b555Project, {
    spec: spec555,
    concurrency: 4,
    runSensitivity: false,
  });

  assert.equal(res.completeness, "complete");
  const wcs = res.jointAnalysis?.worstCaseSearch;
  assert.ok(wcs, "Expected 555 jointAnalysis.worstCaseSearch");
  assert.equal(wcs.fullCombinatorialSpace, 294_912);
  assert.ok(wcs.fullCombinatorialSpace >= 100_000);
  assert.ok(wcs.evaluationsUsed <= 80, `Expected evaluationsUsed <= 80, got ${wcs.evaluationsUsed}`);
  assert.ok(wcs.speedupRatio >= 3000, `Expected speedupRatio >= 3000, got ${wcs.speedupRatio}`);
  assert.equal(wcs.converged, true);
  assert.equal(wcs.status, "converged");
  assert.equal(wcs.worstCase.status, "fail");
  assert.equal(wcs.worstCase.worstLimitId, "breathing-period");
  assert.equal(wcs.safetyRadius.status, "found");
  assert.equal(wcs.safetyRadius.converged, true);

  const topKRefs = new Set(
    wcs.axisSensitivities
      .filter((s) => s.selectedInTopK)
      .map((s) => s.ref ?? s.axisId)
  );
  assert.ok(
    topKRefs.has("C5"),
    `Expected Top-K to include C5, got [${[...topKRefs].join(", ")}]`
  );
  assert.ok(
    topKRefs.has("R6"),
    `Expected Top-K to include R6, got [${[...topKRefs].join(", ")}]`
  );
  const top2CompRefs = wcs.axisSensitivities
    .filter((s) => s.kind === "component")
    .slice(0, 2)
    .map((s) => s.ref);
  assert.deepEqual(top2CompRefs, ["C5", "R6"]);

  console.log(
    `[Case 4 555] space=${wcs.fullCombinatorialSpace}, evals=${wcs.evaluationsUsed}/${wcs.budget}, ` +
      `speedup=${wcs.speedupRatio}x, status=${wcs.worstCase.status}, ` +
      `worstLimit=${wcs.worstCase.worstLimitId}, margin=${wcs.worstCase.worstMargin?.toFixed(4)}, ` +
      `topK=[${wcs.topKAxisIds.join(", ")}], safetyRadius=${wcs.safetyRadius.status}(alpha=${wcs.safetyRadius.alpha?.toFixed(4) ?? "n/a"}) ` +
      `(${Math.round(performance.now() - t0)} ms)`
  );
});

test("Joint preflight rejects unknown refs/limitIds with solverCalls=0 and enforces budget-exhausted incomplete gate", async () => {
  const baseNoSweeps = buildTl431SpecWithTopTol(0.01, false);

  const badRefRes = await analyzeProject(tl431Project, {
    spec: {
      ...baseNoSweeps,
      jointAnalysis: {
        worstCaseSearch: { refs: ["R_NON_EXISTENT"] },
      },
    },
    runSensitivity: false,
  });
  assert.equal(badRefRes.status, "invalid");
  assert.equal(badRefRes.exitCode, 2);
  assert.equal(badRefRes.solverCalls, 0);
  assert.ok(badRefRes.diagnostics.some((d) => d.code === "UNKNOWN_SPEC_REFERENCE"));

  const badLimitRes = await analyzeProject(tl431Project, {
    spec: {
      ...baseNoSweeps,
      jointAnalysis: {
        worstCaseSearch: { refs: ["R_TOP"], limitId: "missing-limit" },
      },
    },
    runSensitivity: false,
  });
  assert.equal(badLimitRes.status, "invalid");
  assert.equal(badLimitRes.exitCode, 2);
  assert.equal(badLimitRes.solverCalls, 0);
  assert.ok(badLimitRes.diagnostics.some((d) => d.code === "UNKNOWN_SPEC_REFERENCE"));

  const budgetRes = await analyzeProject(tl431Project, {
    spec: {
      ...buildTl431SpecWithTopTol(0.01, false),
      jointAnalysis: {
        worstCaseSearch: {
          refs: ["R_TOP", "R_BOT", "R_BIAS", "C_REF"],
          maxEvaluations: 3,
        },
      },
    },
    componentValueOverrides: { R_TOP: 10_000 },
    runSensitivity: false,
  });
  assert.equal(budgetRes.jointAnalysis?.worstCaseSearch?.status, "budget-exhausted");
  assert.equal(budgetRes.status, "incomplete");
  assert.equal(budgetRes.completeness, "incomplete");
  assert.equal(budgetRes.exitCode, 3);
  assert.ok(budgetRes.diagnostics.some((d) => d.code === "JOINT_BUDGET_EXHAUSTED"));

  const skippedRes = await analyzeProject(tl431Project, {
    spec: {
      ...baseNoSweeps,
      jointAnalysis: {
        worstCaseSearch: { refs: ["R_TOP"] },
      },
    },
    jointAnalysis: false,
    componentValueOverrides: { R_TOP: 10_000 },
    runSensitivity: false,
  });
  assert.equal(skippedRes.jointAnalysis, undefined);
  assert.equal(skippedRes.exitCode, 0);

  // Non-numeric component ref (U2) rejected in preflight with solverCalls=0
  const nonNumericRes = await analyzeProject(tl431Project, {
    spec: {
      ...baseNoSweeps,
      jointAnalysis: {
        worstCaseSearch: { refs: ["U2"] },
      },
    },
    runSensitivity: false,
  });
  assert.equal(nonNumericRes.status, "invalid");
  assert.equal(nonNumericRes.exitCode, 2);
  assert.equal(nonNumericRes.solverCalls, 0);
  assert.ok(nonNumericRes.diagnostics.some((d) => d.code === "INVALID_SPEC_SEMANTICS"));

  // Component with numeric value but no tolerance declared anywhere rejected in preflight
  const parsed = await parseEprj3Project(tl431Project);
  assert.ok(parsed.circuitIr);
  const noTolIr = {
    ...parsed.circuitIr,
    components: parsed.circuitIr.components.map((comp) => {
      if (comp.ref !== "R_TOP") return comp;
      const { tolerance: _tol, ...restComp } = comp;
      return restComp;
    }),
  };
  const { tolerances: _tols, ...noTolSpec } = baseNoSweeps;
  const noTolDiags: Diagnostic[] = [];
  validateJointAnalysisCrossReferences(
    noTolIr,
    noTolSpec,
    { worstCaseSearch: { refs: ["R_TOP"] } },
    noTolDiags
  );
  assert.ok(noTolDiags.some((d) => d.code === "INVALID_SPEC_SEMANTICS" && d.ref === "R_TOP"));

  // Auto-spec derivation for --joint / jointAnalysis: true + jointBudget override
  const autoSpec = resolveEffectiveJointSpec(tl431BaseSpec, true, undefined, "R_LOAD", 48);
  assert.equal(autoSpec?.worstCaseSearch?.enabled, true);
  assert.equal(autoSpec?.worstCaseSearch?.maxEvaluations, 48);
  assert.ok((autoSpec?.heatmaps?.length ?? 0) >= 1);
  assert.ok((autoSpec?.conditionalBoundaries?.length ?? 0) >= 1);

  // Active worstCaseSearch resolving to 0 axes rejected in preflight with solverCalls=0
  const zeroAxesRes = await analyzeProject(tl431Project, {
    spec: {
      ...baseNoSweeps,
      jointAnalysis: {
        worstCaseSearch: {
          enabled: true,
          includeEnvironment: false,
          includeTolerances: false,
        },
      },
    },
    runSensitivity: false,
  });
  assert.equal(zeroAxesRes.status, "invalid");
  assert.equal(zeroAxesRes.exitCode, 2);
  assert.equal(zeroAxesRes.solverCalls, 0);
  assert.ok(zeroAxesRes.diagnostics.some((d) => d.code === "INVALID_SPEC_SEMANTICS"));

  // Heatmap / conditionalBoundary with backgroundMode: "worst-tolerance" without active worstCaseSearch rejected
  const orphanWorstBgHmRes = await analyzeProject(tl431Project, {
    spec: {
      ...baseNoSweeps,
      jointAnalysis: {
        heatmaps: [
          {
            xAxis: { parameter: { kind: "temperature" }, values: [-20, 85] },
            yAxis: { parameter: { kind: "supplyScale" }, values: [0.92, 1.08] },
            backgroundMode: "worst-tolerance",
          },
        ],
      },
    },
    runSensitivity: false,
  });
  assert.equal(orphanWorstBgHmRes.status, "invalid");
  assert.equal(orphanWorstBgHmRes.exitCode, 2);
  assert.equal(orphanWorstBgHmRes.solverCalls, 0);
  assert.ok(orphanWorstBgHmRes.diagnostics.some((d) => d.code === "INVALID_SPEC_SEMANTICS"));

  const orphanWorstBgCbRes = await analyzeProject(tl431Project, {
    spec: {
      ...baseNoSweeps,
      jointAnalysis: {
        worstCaseSearch: { enabled: false },
        conditionalBoundaries: [
          {
            conditionAxis: { parameter: { kind: "supplyScale" }, values: [0.92, 1.08] },
            searchParameter: { kind: "component", ref: "R_LOAD" },
            min: 200,
            max: 1000,
            backgroundMode: "worst-tolerance",
          },
        ],
      },
    },
    runSensitivity: false,
  });
  assert.equal(orphanWorstBgCbRes.status, "invalid");
  assert.equal(orphanWorstBgCbRes.exitCode, 2);
  assert.equal(orphanWorstBgCbRes.solverCalls, 0);
  assert.ok(orphanWorstBgCbRes.diagnostics.some((d) => d.code === "INVALID_SPEC_SEMANTICS"));
});
