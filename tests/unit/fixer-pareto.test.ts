import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  CaseEvaluation,
  ChangeSet,
  CircuitIR,
  ComponentIR,
  SamplePlan,
  SimSpec,
} from "../../src/core/index.js";
import {
  OFFLINE_REFERENCE_COST_DISCLAIMER,
  buildChangeSet,
  buildValueOnlyDiagnosis,
  computeParetoFrontier,
  createParetoCostBasis,
  dominatesParetoCandidate,
  estimateBomDeltaCost,
  estimateComponentUnitCostUsd,
  extractFixableTargets,
  generateParetoCandidateSpecs,
  generateValueOnlyCandidateSpecs,
  isPhysicalDielectricAllowed,
  type EvaluatedParetoCandidate,
  type ParetoComponentProfile,
} from "../../src/fixer/index.js";
import { runParetoOptimization } from "../../src/app/pareto-runner.js";

function makeChangeSet(id: string, ref: string, orig: number, cand: number): ChangeSet {
  return {
    schemaVersion: 1,
    id,
    projectPath: "mock.eprj3",
    inputDigest: "0".repeat(64),
    generatedAt: "2026-12-20T00:00:00.000Z",
    readOnlyPreview: true,
    changes: [
      {
        ref,
        uniqueId: `uid-${ref}`,
        property: "Value",
        originalRaw: `${orig}`,
        originalValue: orig,
        candidateFormatted: `${cand}`,
        candidateValue: cand,
        relativeChange: (cand - orig) / orig,
        series: "E96",
        unit: "ohm",
      },
    ],
  };
}

function makeEvalCandidate(
  overrides: Partial<EvaluatedParetoCandidate> & { id: string }
): EvaluatedParetoCandidate {
  return {
    summary: overrides.summary ?? `cand ${overrides.id}`,
    valueOnly: overrides.valueOnly ?? false,
    isUnknown: overrides.isUnknown ?? false,
    passesAll: overrides.passesAll ?? true,
    passRate: overrides.passRate ?? 1,
    worstMargin: overrides.worstMargin ?? 0.01,
    changeCount: overrides.changeCount ?? 1,
    precisionUpgradeCount: overrides.precisionUpgradeCount ?? 0,
    dielectricUpgradeCount: overrides.dielectricUpgradeCount ?? 0,
    tc1UpgradeCount: overrides.tc1UpgradeCount ?? 0,
    totalRelativeChange: overrides.totalRelativeChange ?? 0.02,
    estimatedBomDeltaUsd: overrides.estimatedBomDeltaUsd ?? 0,
    relativeCostIndex: overrides.relativeCostIndex ?? 1,
    upgrades: overrides.upgrades ?? [],
    changeSet: overrides.changeSet ?? makeChangeSet(overrides.id, "R1", 10000, 10200),
    ...overrides,
  };
}

function makeComponent(
  ref: string,
  kind: "resistor" | "capacitor",
  value: number,
  unit: "ohm" | "F",
  footprint: string,
  extra: Partial<ComponentIR> = {}
): ComponentIR {
  return {
    uniqueId: `uid-${ref}`,
    primitiveId: `prim-${ref}`,
    ref,
    sheetId: "s1",
    sheetName: "Sheet1",
    name: ref,
    kind,
    valueRaw: `${value}`,
    parsedValue: { value, unit, raw: `${value}`, syntax: "eda" },
    footprint,
    transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
    pins: [
      { pinNumber: "1", pinName: "1", x: 0, y: 0, connection: "connected", netName: "N1" },
      { pinNumber: "2", pinName: "2", x: 10, y: 0, connection: "connected", netName: "GND" },
    ],
    attributes: {},
    source: { file: "sheet1.esch", line: 1 },
    ...extra,
  };
}

function makeProfile(
  comp: ComponentIR,
  originalTolerance: number,
  originalTc1Ppm?: number,
  originalDielectric?: "Y5V" | "X5R" | "X7R" | "C0G" | "NP0"
): ParetoComponentProfile {
  const unit = comp.kind === "resistor" ? "ohm" : "F";
  const val = comp.parsedValue!.value;
  return {
    ref: comp.ref,
    component: comp,
    target: {
      ref: comp.ref,
      uniqueId: comp.uniqueId,
      originalValue: val,
      originalRaw: comp.valueRaw,
      unit,
    },
    kind: comp.kind as "resistor" | "capacitor",
    originalValue: val,
    originalTolerance,
    ...(originalTc1Ppm !== undefined ? { originalTc1Ppm } : {}),
    ...(originalDielectric !== undefined ? { originalDielectric } : {}),
    ...(comp.footprint !== undefined ? { footprint: comp.footprint } : {}),
  };
}

describe("offline reference BOM cost model (src/fixer/cost-model.ts)", () => {
  it("is deterministic and strictly monotonic across resistor tolerance, tc1, and footprint tiers", () => {
    const t5 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.05, tc1Ppm: 100, footprint: "R0603",
    });
    const t1 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.01, tc1Ppm: 100, footprint: "R0603",
    });
    const t05 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.005, tc1Ppm: 100, footprint: "R0603",
    });
    const t01 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.001, tc1Ppm: 100, footprint: "R0603",
    });

    assert.equal(
      t05,
      estimateComponentUnitCostUsd({
        ref: "R1", kind: "resistor", value: 10000, tolerance: 0.005, tc1Ppm: 100, footprint: "R0603",
      })
    );
    assert.ok(t5 < t1 && t1 < t05 && t05 < t01, `expected strict resistor tol monotonicity: ${t5}, ${t1}, ${t05}, ${t01}`);

    const tc100 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.005, tc1Ppm: 100, footprint: "R0603",
    });
    const tc50 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.005, tc1Ppm: 50, footprint: "R0603",
    });
    const tc25 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.005, tc1Ppm: 25, footprint: "R0603",
    });
    const tc15 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.005, tc1Ppm: 15, footprint: "R0603",
    });
    assert.ok(tc100 < tc50 && tc50 < tc25 && tc25 < tc15, `expected strict tc1 monotonicity: ${tc100}, ${tc50}, ${tc25}, ${tc15}`);

    const fp0603 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.01, tc1Ppm: 100, footprint: "R0603",
    });
    const fp0805 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.01, tc1Ppm: 100, footprint: "R0805",
    });
    const fp1206 = estimateComponentUnitCostUsd({
      ref: "R1", kind: "resistor", value: 10000, tolerance: 0.01, tc1Ppm: 100, footprint: "R1206",
    });
    assert.ok(fp0603 < fp0805 && fp0805 < fp1206);
  });

  it("is strictly monotonic across capacitor dielectrics and tolerances, and guards physical C0G limits", () => {
    const y5v = estimateComponentUnitCostUsd({
      ref: "C1", kind: "capacitor", value: 10e-9, tolerance: 0.1, dielectric: "Y5V", footprint: "C0603",
    });
    const x5r = estimateComponentUnitCostUsd({
      ref: "C1", kind: "capacitor", value: 10e-9, tolerance: 0.1, dielectric: "X5R", footprint: "C0603",
    });
    const x7r = estimateComponentUnitCostUsd({
      ref: "C1", kind: "capacitor", value: 10e-9, tolerance: 0.1, dielectric: "X7R", footprint: "C0603",
    });
    const c0g = estimateComponentUnitCostUsd({
      ref: "C1", kind: "capacitor", value: 10e-9, tolerance: 0.1, dielectric: "C0G", footprint: "C0603",
    });
    assert.ok(y5v < x5r && x5r < x7r && x7r < c0g, `expected dielectric monotonicity: ${y5v}, ${x5r}, ${x7r}, ${c0g}`);

    const tol20 = estimateComponentUnitCostUsd({
      ref: "C1", kind: "capacitor", value: 10e-9, tolerance: 0.2, dielectric: "X7R", footprint: "C0603",
    });
    const tol10 = estimateComponentUnitCostUsd({
      ref: "C1", kind: "capacitor", value: 10e-9, tolerance: 0.1, dielectric: "X7R", footprint: "C0603",
    });
    const tol5 = estimateComponentUnitCostUsd({
      ref: "C1", kind: "capacitor", value: 10e-9, tolerance: 0.05, dielectric: "X7R", footprint: "C0603",
    });
    assert.ok(tol20 < tol10 && tol10 < tol5);

    // Physical manufacturability guard
    assert.equal(isPhysicalDielectricAllowed(10e-9, "C0G", "C0603"), true);
    assert.equal(isPhysicalDielectricAllowed(22e-9, "C0G", "C0603"), true);
    assert.equal(isPhysicalDielectricAllowed(100e-9, "C0G", "C0805"), true);
    assert.equal(isPhysicalDielectricAllowed(47e-6, "C0G", "C0805"), false);
    assert.equal(isPhysicalDielectricAllowed(47e-6, "NP0", "C0805"), false);
    assert.equal(isPhysicalDielectricAllowed(47e-6, "X5R", "C0805"), true);
    assert.equal(isPhysicalDielectricAllowed(47e-9, "C0G", "C0402"), false);
  });

  it("supports custom costOverrides and computes accurate BOM delta and disclaimer", () => {
    const overrides = { "R_TOP:0.5%:50ppm": 0.05, "R_TOP:1%:100ppm": 0.01 };
    const est = estimateBomDeltaCost(
      [
        { ref: "R_TOP", kind: "resistor", value: 9760, tolerance: 0.01, tc1Ppm: 100, footprint: "R0603" },
        { ref: "R_BOT", kind: "resistor", value: 10000, tolerance: 0.005, tc1Ppm: 50, footprint: "R0603" },
      ],
      [
        {
          ref: "R_TOP",
          kind: "resistor",
          originalValue: 9760,
          candidateValue: 10000,
          originalTolerance: 0.01,
          candidateTolerance: 0.005,
          originalTc1Ppm: 100,
          candidateTc1Ppm: 50,
          tc1UpgradeSource: "coupled-with-precision",
          originalFootprint: "R0603",
        },
      ],
      overrides
    );
    assert.equal(est.estimatedBomDeltaUsd, 0.04);
    assert.ok(est.relativeCostIndex > 1);
    assert.equal(est.costBasis.customOverridesApplied, true);
    assert.equal(est.costBasis.disclaimer, OFFLINE_REFERENCE_COST_DISCLAIMER);
    assert.equal(est.upgrades.length, 1);
    assert.equal(est.upgrades[0]!.tc1UpgradeSource, "coupled-with-precision");
    assert.equal(est.upgrades[0]!.toleranceUpgraded, true);
    assert.equal(est.upgrades[0]!.tc1Upgraded, true);
    assert.equal(createParetoCostBasis().customOverridesApplied, false);
  });
});


describe("Pareto dominance and frontier computation (src/fixer/pareto.ts)", () => {
  const baseBaseline = {
    passesAll: false,
    passRate: 0.5,
    worstMargin: -0.02,
    estimatedBomDeltaUsd: 0 as const,
    relativeCostIndex: 1 as const,
    baselineComponentGroupUsd: 0.02,
  };

  it("enforces strict dominance, pairwise non-dominance, dominatedBy links, and rejects unknown candidates", () => {
    assert.equal(
      dominatesParetoCandidate(
        { changeCount: 1, estimatedBomDeltaUsd: 0.009, worstMargin: 0.03, totalRelativeChange: 0.02 },
        { changeCount: 1, estimatedBomDeltaUsd: 0.012, worstMargin: 0.02, totalRelativeChange: 0.01 }
      ),
      true
    );
    assert.equal(
      dominatesParetoCandidate(
        { changeCount: 1, estimatedBomDeltaUsd: 0.009, worstMargin: 0.03, totalRelativeChange: 0.02 },
        { changeCount: 1, estimatedBomDeltaUsd: 0.009, worstMargin: 0.03, totalRelativeChange: 0.02 }
      ),
      false
    );
    // Tie on all 3 primary objectives broken by totalRelativeChange
    assert.equal(
      dominatesParetoCandidate(
        { changeCount: 1, estimatedBomDeltaUsd: 0.009, worstMargin: 0.03, totalRelativeChange: 0.01 },
        { changeCount: 1, estimatedBomDeltaUsd: 0.009, worstMargin: 0.03, totalRelativeChange: 0.05 }
      ),
      true
    );
    // Failing candidate never dominates
    assert.equal(
      dominatesParetoCandidate(
        { passesAll: false, changeCount: 1, estimatedBomDeltaUsd: 0, worstMargin: 0.99, totalRelativeChange: 0 },
        { passesAll: true, changeCount: 2, estimatedBomDeltaUsd: 0.1, worstMargin: 0.01, totalRelativeChange: 0.1 }
      ),
      false
    );

    const candidates: EvaluatedParetoCandidate[] = [
      // Value-only infeasible
      makeEvalCandidate({
        id: "c-vo-fail",
        valueOnly: true,
        passesAll: false,
        passRate: 0.91,
        worstMargin: -0.003,
        changeCount: 1,
        estimatedBomDeltaUsd: 0,
      }),
      // Frontier A: lowest cost & min-changes
      makeEvalCandidate({
        id: "c-low-cost",
        passesAll: true,
        passRate: 1,
        worstMargin: 0.015,
        safetyRadiusAlpha: 1,
        changeCount: 1,
        estimatedBomDeltaUsd: 0.0095,
        relativeCostIndex: 1.4,
      }),
      // Frontier B: balanced knee (1 change, moderate cost, strong margin)
      makeEvalCandidate({
        id: "c-balanced",
        passesAll: true,
        passRate: 1,
        worstMargin: 0.042,
        safetyRadiusAlpha: 1,
        changeCount: 1,
        estimatedBomDeltaUsd: 0.022,
        relativeCostIndex: 2.0,
      }),
      // Frontier C: max-margin & max-yield (2 changes, higher cost, highest margin)
      makeEvalCandidate({
        id: "c-max-margin",
        passesAll: true,
        passRate: 1,
        worstMargin: 0.055,
        normalizedWorstMargin: 0.85,
        safetyRadiusAlpha: 1,
        changeCount: 2,
        estimatedBomDeltaUsd: 0.055,
        relativeCostIndex: 3.5,
      }),
      // Dominated by c-low-cost (same 1 change, higher cost, lower margin)
      makeEvalCandidate({
        id: "c-dominated",
        passesAll: true,
        passRate: 1,
        worstMargin: 0.01,
        changeCount: 1,
        estimatedBomDeltaUsd: 0.018,
        relativeCostIndex: 1.8,
      }),
      // Unknown candidate (must be rejected even with huge worstMargin!)
      makeEvalCandidate({
        id: "c-unknown",
        isUnknown: true,
        passesAll: true,
        passRate: 1,
        worstMargin: 9.99,
        changeCount: 1,
        estimatedBomDeltaUsd: 0,
        rejectionReason: "budget exhausted before convergence",
      }),
    ];

    const res = computeParetoFrontier(candidates, {
      evaluationMode: "joint-worst-case",
      preferredObjective: "balanced",
      costBasis: createParetoCostBasis(),
      baselineReference: baseBaseline,
      budgetExhausted: false,
    });

    assert.equal(res.frontier.length, 3);
    assert.deepEqual(
      res.frontier.map((s) => s.id),
      ["c-low-cost", "c-balanced", "c-max-margin"]
    );
    assert.deepEqual(
      res.frontier.map((s) => s.label),
      ["方案 A", "方案 B", "方案 C"]
    );
    assert.equal(res.dominatedCount, 1);
    assert.equal(res.infeasibleCount, 1);
    assert.equal(res.unknownRejectedCount, 1);

    // Pairwise non-dominance invariant across frontier
    for (let i = 0; i < res.frontier.length; i++) {
      for (let j = 0; j < res.frontier.length; j++) {
        if (i === j) continue;
        assert.equal(dominatesParetoCandidate(res.frontier[i]!, res.frontier[j]!), false);
      }
    }

    // Dominated candidate points to a frontier dominator that strictly dominates it
    const domPoint = res.allCandidates.find((p) => p.id === "c-dominated");
    assert.equal(domPoint?.status, "dominated");
    assert.ok(domPoint?.dominatedBy);
    const dominator = res.frontier.find((f) => f.id === domPoint!.dominatedBy);
    assert.ok(dominator);
    assert.equal(
      dominatesParetoCandidate(dominator!, {
        changeCount: 1,
        estimatedBomDeltaUsd: 0.018,
        worstMargin: 0.01,
        totalRelativeChange: 0.02,
      }),
      true
    );

    // Unknown candidate strictly rejected
    const unkPoint = res.allCandidates.find((p) => p.id === "c-unknown");
    assert.equal(unkPoint?.status, "unknown");
    assert.equal(unkPoint?.passesAll, false);

    // Objective selections
    assert.equal(res.recommendedByObjective["min-cost"], "c-low-cost");
    assert.equal(res.recommendedByObjective["min-changes"], "c-low-cost");
    assert.equal(res.recommendedByObjective["max-margin"], "c-max-margin");
    assert.equal(res.recommendedByObjective["balanced"], "c-balanced");
    assert.equal(res.selectedSolutionId, "c-balanced");

    // Value-only diagnosis
    assert.equal(res.valueOnlyDiagnosis?.requiresSpecUpgradeOrMultiChange, true);
    assert.equal(res.valueOnlyDiagnosis?.evaluatedValueOnlyCount, 1);
    assert.equal(res.valueOnlyDiagnosis?.feasibleValueOnlyCount, 0);
  });

  it("returns closestInfeasible and failureReason when no candidate passes", () => {
    const res = computeParetoFrontier(
      [
        makeEvalCandidate({ id: "f1", passesAll: false, passRate: 0.5, worstMargin: -0.05 }),
        makeEvalCandidate({ id: "f2", passesAll: false, passRate: 0.9, worstMargin: -0.004 }),
      ],
      {
        evaluationMode: "corners",
        preferredObjective: "min-cost",
        costBasis: createParetoCostBasis(),
        baselineReference: baseBaseline,
        budgetExhausted: true,
      }
    );

    assert.equal(res.frontier.length, 0);
    assert.equal(res.selectedSolutionId, undefined);
    assert.equal(res.closestInfeasible?.id, "f2");
    assert.ok(res.failureReason && res.failureReason.includes("预算已耗尽"));

    const diagPass = buildValueOnlyDiagnosis([
      makeEvalCandidate({ id: "v1", valueOnly: true, passesAll: true, passRate: 1, worstMargin: 0.02 }),
    ]);
    assert.equal(diagPass.requiresSpecUpgradeOrMultiChange, false);
    assert.equal(diagPass.feasibleValueOnlyCount, 1);
  });
});

describe("layered candidate generation and guards", () => {
  it("respects lockedRefs, boundsByRef, physical dielectric limits, and never infers precision from E-series", () => {
    const rTop = makeComponent("R_TOP", "resistor", 9760, "ohm", "R0603");
    const rBot = makeComponent("R_BOT", "resistor", 10000, "ohm", "R0603");
    const cBulk = makeComponent("C5", "capacitor", 47e-6, "F", "C0805");
    const cSmall = makeComponent("C2", "capacitor", 10e-9, "F", "C0603");

    const profiles = [
      makeProfile(rTop, 0.01, 100),
      makeProfile(rBot, 0.005, 50),
      makeProfile(cBulk, 0.2, undefined, "X5R"),
      makeProfile(cSmall, 0.1, undefined, "X7R"),
    ];

    const layer1 = generateValueOnlyCandidateSpecs({
      profiles,
      allowedRefs: ["R_TOP", "R_BOT"],
      series: "E96",
      boundsByRef: { R_TOP: { min: 9500, max: 10500 } },
      maxNeighbors: 4,
      paretoSpec: { lockedRefs: ["R_BOT"] },
    });

    assert.ok(layer1.length > 0);
    for (const cand of layer1) {
      assert.equal(cand.valueOnly, true);
      for (const ch of cand.choices) {
        assert.notEqual(ch.ref, "R_BOT", "lockedRef must never be touched");
        assert.equal(ch.tolerance, 0.01, "Layer 1 must preserve original tolerance, never infer from E96");
        assert.equal(ch.tc1UpgradeSource, "none");
        assert.ok(ch.candidateValue >= 9500 && ch.candidateValue <= 10500);
      }
    }

    const allSpecs = generateParetoCandidateSpecs({
      profiles,
      allowedRefs: ["R_TOP"],
      specUpgradeRefs: ["R_TOP", "R_BOT", "C5", "C2"],
      series: "E96",
      boundsByRef: { R_TOP: { min: 9500, max: 10500 } },
      maxNeighbors: 2,
      paretoSpec: {
        lockedRefs: ["R_BOT"],
        allowToleranceUpgrade: true,
        allowDielectricUpgrade: true,
        preserveFootprint: true,
        maxChanges: 2,
      },
      anchorValuesByRef: { R_TOP: [10000] },
    });

    for (const cand of allSpecs) {
      for (const ch of cand.choices) {
        assert.notEqual(ch.ref, "R_BOT", "lockedRef must never appear in any layer");
        if (ch.ref === "C5") {
          assert.notEqual(ch.dielectric, "C0G", "47uF C0805 must never auto-generate C0G");
          assert.notEqual(ch.dielectric, "NP0", "47uF C0805 must never auto-generate NP0");
          assert.equal(ch.footprint, "C0805");
        }
        if (ch.ref === "C2") {
          assert.equal(ch.footprint, "C0603");
        }
      }
    }

    // Small 10nF C2 SHOULD generate C0G ±5% upgrade
    const hasC2C0g = allSpecs.some((s) =>
      s.choices.some((c) => c.ref === "C2" && c.dielectric === "C0G" && c.tolerance === 0.05)
    );
    assert.equal(hasC2C0g, true);

    // Coupled tc1 recorded when resistor precision upgraded with default allowTc1Upgrade
    const hasCoupledTc1 = allSpecs.some((s) =>
      s.choices.some(
        (c) =>
          c.ref === "R_TOP" &&
          c.tolerance === 0.005 &&
          c.tc1Ppm === 50 &&
          c.tc1UpgradeSource === "coupled-with-precision"
      )
    );
    assert.equal(hasCoupledTc1, true);
  });

  it("honors AbortSignal, maxEvaluations budget, and rejects unknown outcomes in runParetoOptimization", async () => {
    const r1 = makeComponent("R1", "resistor", 10000, "ohm", "R0603");
    const ir: CircuitIR = {
      schemaVersion: 1,
      project: {
        name: "mock",
        manifestPath: "mock.eprj3",
        rootDir: ".",
        schematicNames: ["Sheet1"],
        sheets: [{ id: "s1", name: "Sheet1", schematicName: "Sheet1", file: "sheet1.esch" }],
      },
      components: [r1],
      nets: [],
      unconnectedPins: [],
      diagnostics: [],
    };
    const spec: SimSpec = {
      schemaVersion: 1,
      ground: "GND",
      analysis: { kind: "op" },
      sources: [],
      tolerances: [{ ref: "R1", distribution: "uniform", relativeHalfWidth: 0.01, source: "spec" }],
      corners: { temperatureC: [25], supplyScale: [1.0] },
      fix: { allowedRefs: ["R1"], series: "E96", maxNeighbors: 6, maxChanges: 1 },
      limits: [{ id: "vout", probe: "v(OUT)", metric: "value", min: 4.95, max: 5.05, unit: "V" }],
    };

    const targets = extractFixableTargets(ir, undefined, spec);
    assert.equal(targets.length, 1);
    const cs = buildChangeSet({
      projectPath: "mock.eprj3",
      inputDigest: "a".repeat(64),
      series: "E96",
      changes: [{ target: targets[0]!, candidateValue: 10200, specSignature: "R1=10200|tol=0.005" }],
    });
    assert.equal(cs.changes.length, 1);

    const nominalPlan: SamplePlan = {
      id: "nominal",
      kind: "nominal",
      index: 0,
      temperatureC: 25,
      supplyScale: 1,
      componentValues: { R1: 10000 },
    };
    const nominalEval: CaseEvaluation = {
      id: "nominal",
      kind: "nominal",
      index: 0,
      status: "fail",
      worstMargin: -0.02,
      parameters: nominalPlan,
      limits: [{ limitId: "vout", probe: "v(OUT)", metric: "value", status: "fail", measuredValue: 4.93, min: 4.95, max: 5.05, margin: -0.02 }],
    };

    // 1. Unknown rejection + maxEvaluations budget cap
    let callCount = 0;
    const budgetRes = await runParetoOptimization({
      sourceIr: ir,
      circuitIr: ir,
      effectiveSpec: spec,
      paretoSpec: { enabled: true, evaluationMode: "corners", maxEvaluations: 3 },
      nominalPlan,
      nominal: nominalEval,
      projectPath: "mock.eprj3",
      inputDigest: "a".repeat(64),
      runSingle: async (plan) => ({
        id: plan.id,
        kind: plan.kind,
        index: plan.index,
        status: "unknown",
        parameters: plan,
        limits: [{ limitId: "vout", probe: "v(OUT)", metric: "value", status: "unknown", reason: "mock unknown" }],
      }),
      runBatch: async (plans) => {
        callCount += 1;
        return plans.map((plan) => ({
          id: plan.id,
          kind: plan.kind,
          index: plan.index,
          status: "unknown" as const,
          parameters: plan,
          limits: [{ limitId: "vout", probe: "v(OUT)", metric: "value", status: "unknown" as const, reason: "mock unknown" }],
        }));
      },
      diagnostics: [],
    });

    assert.equal(budgetRes.pareto?.evaluatedCandidates, 3);
    assert.equal(budgetRes.pareto?.unknownRejectedCount, 3);
    assert.equal(budgetRes.pareto?.frontier.length, 0);
    assert.equal(budgetRes.feasible, false);
    assert.equal(callCount, 3);

    // 2. AbortSignal pre-aborted stops immediately with 0 candidate evaluations
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await runParetoOptimization({
      sourceIr: ir,
      circuitIr: ir,
      effectiveSpec: spec,
      paretoSpec: { enabled: true, evaluationMode: "corners", maxEvaluations: 5 },
      nominalPlan,
      nominal: nominalEval,
      projectPath: "mock.eprj3",
      inputDigest: "a".repeat(64),
      runSingle: async () => {
        throw new Error("should not be called when aborted");
      },
      runBatch: async () => {
        throw new Error("should not be called when aborted");
      },
      diagnostics: [],
      signal: ac.signal,
    });
    assert.equal(abortedRes.pareto?.evaluatedCandidates, 0);
    assert.equal(abortedRes.feasible, false);
  });
});
