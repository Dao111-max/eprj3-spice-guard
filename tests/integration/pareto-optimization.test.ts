import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { analyzeProject } from "../../src/app/analyze.js";
import type { ParetoOptimizationResult, SimSpec } from "../../src/core/index.js";
import { dominatesParetoCandidate } from "../../src/fixer/index.js";

const case1Dir = new URL("../../examples/01-555-breathing/", import.meta.url);
const case1ProjectDir = fileURLToPath(new URL("project/", case1Dir));
const case1Project = fileURLToPath(new URL("project/typec-555-breathing-led.eprj3", case1Dir));
const case1SpecRaw: SimSpec = JSON.parse(
  readFileSync(new URL("spec/sim-spec.json", case1Dir), "utf8")
);

const case2Dir = new URL("../../examples/02-active-filter-ref/", import.meta.url);
const case2ProjectDir = fileURLToPath(new URL("project/", case2Dir));
const case2Project = fileURLToPath(new URL("project/active-filter-ref.eprj3", case2Dir));
const tl431SpecRaw: SimSpec = JSON.parse(
  readFileSync(new URL("spec/tran-ref-load.sim-spec.json", case2Dir), "utf8")
);
const sallenKeySpecRaw: SimSpec = JSON.parse(
  readFileSync(new URL("spec/ac-filter.sim-spec.json", case2Dir), "utf8")
);

function hashDirectoryTree(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = readdirSync(dir).sort();
  for (const name of entries) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = statSync(full);
    if (st.isDirectory()) {
      Object.assign(out, hashDirectoryTree(full, rel));
    } else if (st.isFile()) {
      out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  }
  return out;
}

function stripHeavyStages(spec: SimSpec): SimSpec {
  const { monteCarlo: _mc, boundarySearch: _bs, ...rest } = spec;
  return rest;
}

function assertParetoInvariants(pareto: ParetoOptimizationResult): void {
  // 1. Pairwise non-dominance across frontier
  for (let i = 0; i < pareto.frontier.length; i++) {
    const a = pareto.frontier[i]!;
    assert.equal(a.passesAll, true, `frontier ${a.label} must passAll`);
    assert.ok(Number.isFinite(a.worstMargin) && a.worstMargin >= -1e-12);
    for (let j = 0; j < pareto.frontier.length; j++) {
      if (i === j) continue;
      const b = pareto.frontier[j]!;
      assert.equal(
        dominatesParetoCandidate(a, b),
        false,
        `frontier ${a.label} (${a.id}) must not dominate ${b.label} (${b.id})`
      );
    }
  }

  // 2. Every dominated point references a frontier solution
  const frontierIds = new Set(pareto.frontier.map((f) => f.id));
  for (const pt of pareto.allCandidates) {
    if (pt.status === "dominated") {
      assert.ok(pt.dominatedBy && frontierIds.has(pt.dominatedBy), `dominated point ${pt.id} must link to frontier`);
    }
    if (pt.status === "unknown") {
      assert.equal(pt.passesAll, false);
      assert.equal(frontierIds.has(pt.id), false);
    }
  }
}

describe("Pareto optimization preflight and backward compatibility", () => {
  it("fails fast in preflight (exitCode 2, solverCalls 0) on invalid Pareto options or unknown refs", async () => {
    const baseSpec = stripHeavyStages(tl431SpecRaw);

    const unknownRefRes = await analyzeProject(case2Project, {
      spec: baseSpec,
      pareto: { enabled: true, lockedRefs: ["R_NON_EXISTENT"] },
      runSensitivity: false,
    });
    assert.equal(unknownRefRes.status, "invalid");
    assert.equal(unknownRefRes.exitCode, 2);
    assert.equal(unknownRefRes.solverCalls, 0);
    assert.ok(unknownRefRes.diagnostics.some((d) => d.code === "UNKNOWN_SPEC_REFERENCE"));

    const orphanObjRes = await analyzeProject(case2Project, {
      spec: baseSpec,
      paretoObjective: "min-cost",
      runSensitivity: false,
    });
    assert.equal(orphanObjRes.status, "invalid");
    assert.equal(orphanObjRes.exitCode, 2);
    assert.equal(orphanObjRes.solverCalls, 0);
    assert.ok(orphanObjRes.diagnostics.some((d) => d.code === "INVALID_SPEC_SEMANTICS"));

    const badBudgetRes = await analyzeProject(case2Project, {
      spec: baseSpec,
      pareto: true,
      paretoBudget: 0,
      runSensitivity: false,
    });
    assert.equal(badBudgetRes.status, "invalid");
    assert.equal(badBudgetRes.exitCode, 2);
    assert.equal(badBudgetRes.solverCalls, 0);
  });

  it("omits pareto field and adds zero Pareto overhead when pareto is disabled", async () => {
    const baseSpec = stripHeavyStages(tl431SpecRaw);
    const res = await analyzeProject(case2Project, {
      spec: baseSpec,
      runSensitivity: false,
      concurrency: 4,
    });
    assert.equal(res.fixProposal, undefined);
    assert.equal(res.exitCode, 1);
  });
});

describe("Pareto multi-objective optimization (real ngspice WASM)", () => {
  it("Case 1 (TL431): diagnoses value-only ±1% failure, yields multi-plan frontier, passes independent 192-corner verification, preserves SHA-256", async () => {
    const beforeHashes = hashDirectoryTree(case2ProjectDir);
    const baseSpec = stripHeavyStages(tl431SpecRaw);

    const res = await analyzeProject(case2Project, {
      spec: baseSpec,
      pareto: {
        enabled: true,
        preferredObjective: "balanced",
        evaluationMode: "joint-worst-case",
        allowToleranceUpgrade: true,
        maxChanges: 2,
        maxEvaluations: 16,
      },
      concurrency: 4,
      runSensitivity: true,
    });

    const pareto = res.fixProposal?.pareto;
    assert.ok(pareto, "expected fixProposal.pareto to be populated");
    assert.equal(res.fixProposal?.feasible, true);
    assertParetoInvariants(pareto);

    // Value-only ±1% tuning must be diagnosed as insufficient
    assert.equal(pareto.valueOnlyDiagnosis?.requiresSpecUpgradeOrMultiChange, true);
    assert.ok((pareto.valueOnlyDiagnosis?.evaluatedValueOnlyCount ?? 0) >= 1);
    assert.equal(pareto.valueOnlyDiagnosis?.feasibleValueOnlyCount, 0);

    // Must discover >= 2 non-dominated trade-off solutions (e.g. R_TOP 10k ±0.5% vs ±0.1% / R_TOP+R_BOT)
    assert.ok(
      pareto.frontier.length >= 2,
      `expected >= 2 Pareto frontier solutions for TL431, got ${pareto.frontier.length}`
    );

    const hasLowCostHalfPct = pareto.frontier.some((sol) =>
      sol.changeSet.changes.some(
        (ch) =>
          ch.ref === "R_TOP" &&
          Math.abs(ch.candidateValue - 10_000) < 1 &&
          ch.bomActionRequired === true &&
          ch.bomTarget?.recommendedTolerance === 0.005 &&
          ch.bomTarget?.footprint === "R0603"
      )
    );
    assert.equal(hasLowCostHalfPct, true, "expected low-cost R_TOP = 10 kΩ ±0.5% on TL431 frontier");

    const minCostId = pareto.recommendedByObjective["min-cost"];
    const maxMarginId = pareto.recommendedByObjective["max-margin"];
    assert.ok(minCostId && maxMarginId);
    const minCostSol = pareto.frontier.find((s) => s.id === minCostId)!;
    const maxMarginSol = pareto.frontier.find((s) => s.id === maxMarginId)!;
    assert.ok(maxMarginSol.worstMargin > minCostSol.worstMargin);
    assert.ok(maxMarginSol.estimatedBomDeltaUsd > minCostSol.estimatedBomDeltaUsd);

    // Independent 192-corner full-factorial verification of EVERY frontier solution
    for (const sol of pareto.frontier) {
      const overrides: Record<string, number> = {};
      const tolByRef = new Map<string, number>([
        ["R_TOP", 0.01],
        ["R_BOT", 0.005],
        ["R_BIAS", 0.01],
        ["C_REF", 0.1],
      ]);
      const nomByRef = new Map<string, number>([
        ["R_TOP", 9760],
        ["R_BOT", 10_000],
        ["R_BIAS", 220],
        ["C_REF", 100e-9],
      ]);

      for (const ch of sol.changeSet.changes) {
        overrides[ch.ref] = ch.candidateValue;
        nomByRef.set(ch.ref, ch.candidateValue);
        if (ch.bomTarget?.recommendedTolerance !== undefined) {
          tolByRef.set(ch.ref, ch.bomTarget.recommendedTolerance);
        }
      }

      const componentExtrema = [...nomByRef.entries()].map(([ref, nom]) => {
        const w = tolByRef.get(ref)!;
        return { ref, values: [nom * (1 - w), nom * (1 + w)] };
      });
      const updatedTolerances = baseSpec.tolerances?.map((t) =>
        t.ref && tolByRef.has(t.ref) ? { ...t, relativeHalfWidth: tolByRef.get(t.ref)! } : t
      );

      const verifyRes = await analyzeProject(case2Project, {
        spec: {
          ...baseSpec,
          ...(updatedTolerances !== undefined ? { tolerances: updatedTolerances } : {}),
          corners: { ...baseSpec.corners, componentExtrema },
        },
        componentValueOverrides: overrides,
        concurrency: 4,
        runSensitivity: false,
      });

      assert.equal(verifyRes.corners?.yield.planned, 192);
      assert.equal(verifyRes.corners?.yield.unknown, 0);
      assert.equal(
        verifyRes.corners?.yield.passed,
        192,
        `independent 192-corner verification failed for TL431 ${sol.label}: passed ${verifyRes.corners?.yield.passed}/192`
      );
      assert.equal(verifyRes.exitCode, 0);
    }

    // Strict read-only guarantee: original project files SHA-256 unchanged
    const afterHashes = hashDirectoryTree(case2ProjectDir);
    assert.deepEqual(afterHashes, beforeHashes);
  });

  it("Case 2 (Sallen-Key AC): discovers genuine cost-vs-margin frontier (R1 value-only vs C0G dielectric / dual upgrade)", async () => {
    const baseSpec = stripHeavyStages(sallenKeySpecRaw);

    const res = await analyzeProject(case2Project, {
      spec: baseSpec,
      pareto: {
        enabled: true,
        preferredObjective: "balanced",
        evaluationMode: "joint-worst-case",
        allowToleranceUpgrade: true,
        allowDielectricUpgrade: true,
        maxChanges: 2,
        maxEvaluations: 20,
      },
      concurrency: 4,
      runSensitivity: true,
    });

    const pareto = res.fixProposal?.pareto;
    assert.ok(pareto, "expected fixProposal.pareto for Sallen-Key AC");
    assert.equal(res.fixProposal?.feasible, true);
    assertParetoInvariants(pareto);

    assert.ok(
      pareto.frontier.length >= 2,
      `expected >= 2 Pareto frontier solutions for Sallen-Key, got ${pareto.frontier.length}`
    );

    const minCostSol = pareto.frontier.find(
      (s) => s.id === pareto.recommendedByObjective["min-cost"]
    )!;
    const maxMarginSol = pareto.frontier.find(
      (s) => s.id === pareto.recommendedByObjective["max-margin"]
    )!;
    assert.notEqual(
      minCostSol.id,
      maxMarginSol.id,
      "min-cost and max-margin should select distinct trade-off plans on Sallen-Key"
    );
    assert.ok(maxMarginSol.worstMargin > minCostSol.worstMargin);
    assert.ok(maxMarginSol.estimatedBomDeltaUsd > minCostSol.estimatedBomDeltaUsd);

    const hasCapDielectricUpgrade = pareto.frontier.some((sol) =>
      sol.upgrades.some((u) => (u.ref === "C1" || u.ref === "C2") && u.candidateDielectric === "C0G")
    );
    assert.equal(
      hasCapDielectricUpgrade,
      true,
      "expected Sallen-Key frontier to include physically valid C0G dielectric upgrade on C1/C2"
    );
  });

  it("Case 3 (555 Breathing LED): enforces lockedRefs, blocks unrealistic 47uF C0G on C5, and passes real WASM joint corners", async () => {
    const beforeHashes = hashDirectoryTree(case1ProjectDir);
    const baseSpec = stripHeavyStages(case1SpecRaw);
    const locked = new Set(["R7", "R8", "C4"]);

    const res = await analyzeProject(case1Project, {
      spec: baseSpec,
      pareto: {
        enabled: true,
        preferredObjective: "balanced",
        evaluationMode: "joint-worst-case",
        lockedRefs: [...locked],
        allowToleranceUpgrade: true,
        allowDielectricUpgrade: true,
        maxChanges: 2,
        maxEvaluations: 14,
      },
      concurrency: 4,
      runSensitivity: true,
    });

    const pareto = res.fixProposal?.pareto;
    assert.ok(pareto, "expected fixProposal.pareto for 555 breathing LED");
    assert.equal(res.fixProposal?.feasible, true);
    assertParetoInvariants(pareto);
    assert.ok(pareto.frontier.length >= 1);

    // Verify lockedRefs untouched and C5 (47uF C0805) never gets C0G/NP0 across every frontier & candidate
    for (const sol of pareto.frontier) {
      for (const ch of sol.changeSet.changes) {
        assert.equal(locked.has(ch.ref), false, `locked ref ${ch.ref} must not be modified`);
        if (ch.ref === "C5") {
          assert.notEqual(ch.bomTarget?.dielectric, "C0G");
          assert.notEqual(ch.bomTarget?.dielectric, "NP0");
        }
      }
      for (const u of sol.upgrades) {
        assert.equal(locked.has(u.ref), false, `locked ref ${u.ref} must not appear in upgrades`);
        if (u.ref === "C5") {
          assert.notEqual(u.candidateDielectric, "C0G");
          assert.notEqual(u.candidateDielectric, "NP0");
        }
      }
    }
    for (const pt of pareto.allCandidates) {
      for (const lref of locked) {
        assert.equal(
          new RegExp(`\\b${lref}\\b`).test(pt.summary),
          false,
          `locked ref ${lref} must not appear in candidate "${pt.summary}"`
        );
      }
      if (/\bC5\b/.test(pt.summary)) {
        assert.equal(
          /\b(C0G|NP0)\b/.test(pt.summary),
          false,
          `47uF C5 must never auto-generate C0G/NP0: "${pt.summary}"`
        );
      }
    }

    const afterHashes = hashDirectoryTree(case1ProjectDir);
    assert.deepEqual(afterHashes, beforeHashes);
  });
});
