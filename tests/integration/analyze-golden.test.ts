import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MONTE_CARLO_ALGORITHM_VERSION,
  SpiceSimulationError,
  analyzeProject,
  proposeFixes,
  type SpiceRunOptions,
  type SpiceSimulationResult,
  type SpiceSolver,
} from "../../src/index.js";
import {
  createDividerLoadProject,
  createRcLowpassProject,
  sha256File,
} from "../helpers/golden-projects.js";

test("I04 · RC Lowpass: 200 real WASM MC samples deterministic across concurrency 1 & 2 with <= 1 mV analytical error", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-i04-rc-"));
  try {
    const fixture = await createRcLowpassProject(tempDir);

    const run1 = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      concurrency: 1,
      runSensitivity: true,
    });

    assert.equal(run1.exitCode, 0, `Unexpected diagnostics: ${JSON.stringify(run1.diagnostics)}`);
    assert.equal(run1.status, "pass");
    assert.equal(run1.ok, true);
    assert.ok(run1.nominal);
    assert.equal(run1.nominal.status, "pass");
    assert.ok(run1.monteCarlo);
    assert.equal(run1.monteCarlo.seed, 20261218);
    assert.equal(run1.monteCarlo.algorithmVersion, MONTE_CARLO_ALGORITHM_VERSION);
    assert.equal(run1.monteCarlo.yield.planned, 200);
    assert.equal(run1.monteCarlo.yield.passed, 200);
    assert.equal(run1.monteCarlo.yield.failed, 0);
    assert.equal(run1.monteCarlo.yield.unknown, 0);
    assert.equal(run1.monteCarlo.yield.allPassed, true);
    assert.equal(run1.monteCarlo.cases.length, 200);

    assert.ok(run1.manifest);
    assert.equal(run1.manifest.concurrency, 1);
    assert.equal(run1.manifest.totalSolverCalls, run1.solverCalls);
    assert.ok(run1.manifest.totalDurationMs >= 0);
    assert.ok(run1.manifest.peakMemoryBytes > 0);
    assert.equal(run1.manifest.monteCarloSeed, 20261218);
    assert.equal(run1.manifest.samplingAlgorithmVersion, MONTE_CARLO_ALGORITHM_VERSION);

    // Check every single sample against exact RC step analytical formula: 5 * (1 - exp(-t / (R1 * C1)))
    let maxAbsError = 0;
    let worstSampleId = "";
    for (const c of run1.monteCarlo.cases) {
      assert.equal(c.status, "pass", `MC sample ${c.id} failed unexpectedly`);
      const r1 = c.parameters.componentValues["R1"];
      const c1 = c.parameters.componentValues["C1"];
      assert.ok(r1 !== undefined && c1 !== undefined, `Missing R1/C1 parameters on ${c.id}`);
      const measured = c.limits[0]?.measuredValue;
      assert.ok(
        measured !== undefined && Number.isFinite(measured),
        `Missing measured v(OUT)@5ms on ${c.id}`
      );
      const expected = 5 * (1 - Math.exp(-0.005 / (r1 * c1)));
      const absErr = Math.abs(measured - expected);
      if (absErr > maxAbsError) {
        maxAbsError = absErr;
        worstSampleId = c.id;
      }
    }
    assert.ok(
      maxAbsError <= 0.001,
      `[I04] Max RC MC analytical error exceeded 1 mV: sample=${worstSampleId}, maxAbsError=${maxAbsError}`
    );

    // Verify sensitivity attribution combines OAT + Spearman and confirms Top-1 replay
    assert.equal(run1.sensitivity.length, 1);
    const rcSens = run1.sensitivity[0]!;
    assert.equal(rcSens.sampleCount, 200);
    assert.ok(rcSens.entries.every((e) => e.oatAvailable && e.spearmanAvailable));
    assert.ok(rcSens.topReplayConfirmation?.confirmed === true);

    // Re-run with concurrency: 2 and verify bit-for-bit identical samples & metrics
    const run2 = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      concurrency: 2,
      runSensitivity: true,
    });

    assert.equal(run2.exitCode, 0);
    assert.equal(run2.status, "pass");
    assert.ok(run2.monteCarlo);
    assert.equal(run2.manifest?.concurrency, 2);
    assert.equal(run2.monteCarlo.cases.length, 200);
    assert.equal(run2.monteCarlo.yield.unknown, 0);

    const mc1Cases = run1.monteCarlo.cases;
    const mc2Cases = run2.monteCarlo.cases;
    for (let i = 0; i < 200; i++) {
      const c1Case = mc1Cases[i];
      const c2Case = mc2Cases[i];
      assert.ok(c1Case && c2Case, `Missing case at index ${i}`);
      assert.equal(c2Case.id, c1Case.id, `Sample ID mismatch at index ${i}`);
      assert.equal(c2Case.index, c1Case.index, `Sample index mismatch at index ${i}`);
      assert.deepEqual(
        c2Case.parameters.componentValues,
        c1Case.parameters.componentValues,
        `Parameter mismatch across concurrency at ${c1Case.id}`
      );
      assert.equal(
        c2Case.limits[0]?.measuredValue,
        c1Case.limits[0]?.measuredValue,
        `Measured value mismatch across concurrency at ${c1Case.id}`
      );
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Divider-Load Closed Loop: corners fail, boundary in [665, 670] Ohm, sensitivity replay confirmed, E24 910 Ohm fix, zero project mutation", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-divider-"));
  try {
    const fixture = await createDividerLoadProject(tempDir);
    const hashBeforeManifest = await sha256File(fixture.manifestPath);
    const hashBeforeEcfg = await sha256File(fixture.ecfgPath);
    const hashBeforeEsch2 = await sha256File(fixture.esch2Path);

    const result = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      proposeFixes: true,
      concurrency: 2,
    });

    // 1. Initial corners must fail (R2=620 Ohm gives Vout < 2.0 V)
    assert.equal(result.exitCode, 1, `Expected fail exit 1, got ${result.exitCode}: ${JSON.stringify(result.diagnostics)}`);
    assert.equal(result.status, "fail");
    assert.equal(result.ok, false);
    assert.ok(result.nominal);
    assert.equal(result.nominal.status, "pass");
    assert.ok(result.corners);
    assert.equal(result.corners.yield.planned, 4);
    assert.equal(result.corners.yield.passed, 2);
    assert.equal(result.corners.yield.failed, 2);
    assert.equal(result.corners.yield.unknown, 0);

    // 2. Boundary search on R2 in [620, 1200] Ohm locates true critical load 666.6667 Ohm
    assert.equal(result.boundarySearches.length, 1);
    const bs = result.boundarySearches[0]!;
    assert.equal(bs.id, "load-boundary");
    assert.equal(bs.status, "found");
    assert.equal(bs.intervals.length, 1);
    const iv = bs.intervals[0]!;
    const trueBoundary = 2000 / 3; // 666.6666667 Ohm
    assert.ok(
      iv.lowerBound >= 665 && iv.upperBound <= 670,
      `Boundary interval [${iv.lowerBound}, ${iv.upperBound}] outside [665, 670]`
    );
    assert.ok(
      iv.lowerBound <= trueBoundary && trueBoundary <= iv.upperBound,
      `Boundary interval [${iv.lowerBound}, ${iv.upperBound}] does not bracket ${trueBoundary}`
    );
    assert.ok(iv.width <= 5.8, `Boundary interval width ${iv.width} > 5.8 Ohm (1% of 580)`);
    assert.ok(iv.relativeWidth <= 0.01);
    assert.equal(iv.converged, true);

    // 3. Sensitivity attribution traces to R1 & R2 with schematic nets and confirmed Top-1 replay
    assert.equal(result.sensitivity.length, 1);
    const sens = result.sensitivity[0]!;
    const r1Entry = sens.entries.find((e) => e.ref === "R1");
    const r2Entry = sens.entries.find((e) => e.ref === "R2");
    assert.ok(r1Entry && r2Entry, "Expected sensitivity entries for both R1 and R2");
    assert.deepEqual(r1Entry.nets, ["IN", "OUT"]);
    assert.deepEqual(r2Entry.nets, ["GND", "OUT"]);
    assert.equal(r1Entry.oatDirection, "negative");
    assert.equal(r2Entry.oatDirection, "positive");
    assert.ok(sens.topCandidates.includes("R1") && sens.topCandidates.includes("R2"));
    assert.ok(sens.topReplayConfirmation, "Expected Top-1 replay confirmation");
    assert.equal(sens.topReplayConfirmation.confirmed, true);

    // 4. Read-only E24 fix proposal recommends R1 = 910 Ohm passing all 4 tolerance+load corners
    assert.ok(result.fixProposal, "Expected fixProposal when proposeFixes: true");
    assert.equal(result.fixProposal.feasible, true);
    assert.equal(result.fixProposal.readOnlyGuaranteed, true);
    assert.equal(result.fixProposal.series, "E24");
    assert.deepEqual(result.fixProposal.allowedRefs, ["R1"]);

    const best = result.fixProposal.bestCandidate;
    assert.ok(best, "Expected bestCandidate in feasible fixProposal");
    assert.equal(best.rank, 1);
    assert.equal(best.passesAllCorners, true);
    assert.equal(best.cornerYield.planned, 4);
    assert.equal(best.cornerYield.passed, 4);
    assert.equal(best.cornerYield.failed, 0);
    assert.equal(best.cornerYield.unknown, 0);
    assert.equal(best.changeSet.readOnlyPreview, true);
    assert.equal(best.changeSet.changes.length, 1);
    const change = best.changeSet.changes[0]!;
    assert.equal(change.ref, "R1");
    assert.equal(change.uniqueId, "gge1");
    assert.equal(change.candidateValue, 910);
    assert.equal(change.candidateFormatted, "910 Ω");

    const expectedWorstVout = (5 * 620) / (919.1 + 620); // ~2.01416412 V
    const actualWorstVout = 2.0 + (best.worstMargin ?? -1);
    assert.ok(actualWorstVout >= 2.0, `Expected worst Vout >= 2.0 V, got ${actualWorstVout}`);
    assert.ok(
      Math.abs(actualWorstVout - expectedWorstVout) < 1e-4,
      `Worst Vout mismatch: expected ${expectedWorstVout}, got ${actualWorstVout}`
    );

    // 5. Standalone proposeFixes() matches and stays strictly read-only
    const standaloneFix = await proposeFixes(fixture.manifestPath, {
      specPath: fixture.specPath,
      concurrency: 2,
    });
    assert.equal(standaloneFix.exitCode, 0);
    assert.equal(standaloneFix.status, "pass");
    assert.equal(standaloneFix.ok, true);
    assert.equal(standaloneFix.fixProposal?.feasible, true);
    assert.equal(standaloneFix.fixProposal?.readOnlyGuaranteed, true);
    assert.equal(standaloneFix.fixProposal?.bestCandidate?.changeSet.changes[0]?.candidateValue, 910);

    // 6. Verify original .eprj3 files are untouched byte-for-byte
    assert.equal(await sha256File(fixture.manifestPath), hashBeforeManifest);
    assert.equal(await sha256File(fixture.ecfgPath), hashBeforeEcfg);
    assert.equal(await sha256File(fixture.esch2Path), hashBeforeEsch2);

    // 7. Infeasible fix requirement emits NO_FEASIBLE_FIX warning and exitCode 1
    const impossibleSpec = {
      ...fixture.spec,
      limits: [{ id: "vout-impossible", probe: "v(OUT)", minV: 4.99 }],
    };
    const infeasibleRes = await proposeFixes(fixture.manifestPath, {
      spec: impossibleSpec,
      maxNeighbors: 2,
    });
    assert.equal(infeasibleRes.exitCode, 1);
    assert.equal(infeasibleRes.status, "fail");
    assert.equal(infeasibleRes.ok, false);
    assert.equal(infeasibleRes.fixProposal?.feasible, false);
    assert.equal(infeasibleRes.fixProposal?.readOnlyGuaranteed, true);
    assert.ok((infeasibleRes.fixProposal?.failedCornerIds?.length ?? 0) > 0);
    assert.ok(
      infeasibleRes.diagnostics.some(
        (d) => d.code === "NO_FEASIBLE_FIX" && d.severity === "warning"
      )
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Zero-solver preflight gate rejects unknown W3 cross-references and budget overflow with exit 2 and solverCalls === 0", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-preflight-"));
  try {
    const fixture = await createDividerLoadProject(tempDir);
    const forbidSolver = (): SpiceSolver => {
      throw new Error("Solver must NOT be instantiated when preflight fails");
    };

    // Unknown corners.loadRef
    const badLoadRef = await analyzeProject(fixture.manifestPath, {
      spec: {
        ...fixture.spec,
        corners: { ...fixture.spec.corners!, loadRef: "R999" },
      },
      solverFactory: forbidSolver,
    });
    assert.equal(badLoadRef.exitCode, 2);
    assert.equal(badLoadRef.status, "invalid");
    assert.equal(badLoadRef.solverCalls, 0);
    assert.ok(badLoadRef.diagnostics.some((d) => d.code === "UNKNOWN_SPEC_REFERENCE" && d.ref === "R999"));

    // Unknown boundarySearch ref
    const badBoundary = await analyzeProject(fixture.manifestPath, {
      spec: {
        ...fixture.spec,
        boundarySearch: [
          {
            id: "bad-bs",
            parameter: { kind: "component", ref: "C404" },
            min: 1,
            max: 10,
          },
        ],
      },
      solverFactory: forbidSolver,
    });
    assert.equal(badBoundary.exitCode, 2);
    assert.equal(badBoundary.solverCalls, 0);
    assert.ok(badBoundary.diagnostics.some((d) => d.code === "UNKNOWN_SPEC_REFERENCE" && d.ref === "C404"));

    // Unknown allowedRefs
    const badAllowed = await analyzeProject(fixture.manifestPath, {
      spec: fixture.spec,
      allowedRefs: ["R_NOPE"],
      proposeFixes: true,
      solverFactory: forbidSolver,
    });
    assert.equal(badAllowed.exitCode, 2);
    assert.equal(badAllowed.solverCalls, 0);
    assert.ok(badAllowed.diagnostics.some((d) => d.code === "UNKNOWN_SPEC_REFERENCE" && d.ref === "R_NOPE"));

    // Corner budget exceeded
    const budgetOverflow = await analyzeProject(fixture.manifestPath, {
      spec: fixture.spec,
      maxCornerCases: 2,
      solverFactory: forbidSolver,
    });
    assert.equal(budgetOverflow.exitCode, 2);
    assert.equal(budgetOverflow.status, "invalid");
    assert.equal(budgetOverflow.solverCalls, 0);
    assert.ok(budgetOverflow.diagnostics.some((d) => d.code === "BUDGET_EXCEEDED"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Cancellation (AbortSignal) and solver timeout return exit code 3 with status 'incomplete'", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-cancel-"));
  try {
    const fixture = await createDividerLoadProject(tempDir);

    // 1. Pre-aborted AbortSignal -> exit 3, 0 solver calls, ANALYSIS_CANCELLED
    const preAborted = new AbortController();
    preAborted.abort("user-cancelled");
    const preCancelRes = await analyzeProject(fixture.manifestPath, {
      spec: fixture.spec,
      signal: preAborted.signal,
    });
    assert.equal(preCancelRes.exitCode, 3);
    assert.equal(preCancelRes.status, "incomplete");
    assert.equal(preCancelRes.ok, false);
    assert.equal(preCancelRes.solverCalls, 0);
    assert.ok(preCancelRes.diagnostics.some((d) => d.code === "ANALYSIS_CANCELLED"));

    // 2. Mid-run AbortSignal after nominal call -> exit 3, stops cleanly
    const midAbort = new AbortController();
    let callCount = 0;
    const mockAbortSolverFactory = (): SpiceSolver => ({
      async init() {},
      isReady() {
        return true;
      },
      getInitInfo() {
        return "mock";
      },
      async dispose() {},
      async run(_netlist: string, opts?: SpiceRunOptions): Promise<SpiceSimulationResult> {
        callCount += 1;
        if (callCount >= 2) {
          midAbort.abort("mid-run-stop");
          throw new SpiceSimulationError("CANCELLED", "Aborted during corner sweep");
        }
        if (opts?.signal?.aborted) {
          throw new SpiceSimulationError("CANCELLED", "Aborted");
        }
        return {
          header: "mock",
          analysis: "dc",
          dataType: "real",
          numVariables: 2,
          numPoints: 1,
          variableNames: ["v(in)", "v(out)"],
          data: [
            { name: "v(in)", type: "voltage", values: [5] },
            { name: "v(out)", type: "voltage", values: [2.5] },
          ],
          info: "",
          errors: [],
          durationMs: 1,
        };
      },
    });

    const midCancelRes = await analyzeProject(fixture.manifestPath, {
      spec: fixture.spec,
      signal: midAbort.signal,
      solverFactory: mockAbortSolverFactory,
    });
    assert.equal(midCancelRes.exitCode, 3);
    assert.equal(midCancelRes.status, "incomplete");
    assert.ok(midCancelRes.diagnostics.some((d) => d.code === "ANALYSIS_CANCELLED"));

    // 3. Solver timeout -> exit 3, status 'incomplete', SOLVER_TIMEOUT
    const timeoutSolverFactory = (): SpiceSolver => ({
      async init() {},
      isReady() {
        return true;
      },
      getInitInfo() {
        return "mock-timeout";
      },
      async dispose() {},
      async run(): Promise<SpiceSimulationResult> {
        throw new SpiceSimulationError("RUN_TIMEOUT", "Simulated solver timeout after 10 ms.");
      },
    });

    const timeoutRes = await analyzeProject(fixture.manifestPath, {
      spec: fixture.spec,
      runSensitivity: false,
      solverFactory: timeoutSolverFactory,
    });
    assert.equal(timeoutRes.exitCode, 3);
    assert.equal(timeoutRes.status, "incomplete");
    assert.equal(timeoutRes.ok, false);
    assert.ok(timeoutRes.diagnostics.some((d) => d.code === "SOLVER_TIMEOUT"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("componentValueOverrides shifts nominal, corners, boundary, sensitivity, MC distribution, and inputDigest without mutating .eprj3", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-overrides-"));
  try {
    // 1. Divider-Load: baseline fails 2/4 corners; componentValueOverrides { R1: 910 } passes 4/4 corners & shifts nominal/boundary/digest
    const divDir = join(tempDir, "divider");
    const divFixture = await createDividerLoadProject(divDir);
    const hashBeforeManifest = await sha256File(divFixture.manifestPath);
    const hashBeforeEcfg = await sha256File(divFixture.ecfgPath);
    const hashBeforeEsch2 = await sha256File(divFixture.esch2Path);

    const divBaseline = await analyzeProject(divFixture.manifestPath, {
      specPath: divFixture.specPath,
      runSensitivity: false,
    });
    assert.equal(divBaseline.exitCode, 1);
    assert.equal(divBaseline.corners?.yield.passed, 2);
    assert.ok(divBaseline.manifest?.inputDigest);

    const outDir = join(tempDir, "divider-out");
    const divPostFix = await analyzeProject(divFixture.manifestPath, {
      specPath: divFixture.specPath,
      componentValueOverrides: { R1: 910 },
      outDir,
      concurrency: 2,
    });

    assert.equal(divPostFix.exitCode, 0, `Unexpected diagnostics: ${JSON.stringify(divPostFix.diagnostics)}`);
    assert.equal(divPostFix.status, "pass");
    assert.equal(divPostFix.ok, true);
    assert.ok(divPostFix.manifest?.inputDigest);
    assert.notEqual(
      divPostFix.manifest.inputDigest,
      divBaseline.manifest.inputDigest,
      "inputDigest must differ when componentValueOverrides is provided"
    );

    // Case-insensitive ref produces canonical digest equal to { R1: 910 }
    const divPostFixLower = await analyzeProject(divFixture.manifestPath, {
      specPath: divFixture.specPath,
      componentValueOverrides: { r1: 910 },
      runSensitivity: false,
    });
    assert.equal(divPostFixLower.exitCode, 0);
    assert.equal(divPostFixLower.manifest?.inputDigest, divPostFix.manifest.inputDigest);

    // Nominal reflects R1 = 910 Ohm: Vout = 5 * 1000 / (910 + 1000)
    assert.equal(divPostFix.nominal?.parameters.componentValues.R1, 910);
    const expectedNomVout = (5 * 1000) / (910 + 1000);
    assert.ok(
      Math.abs((divPostFix.nominal?.limits[0]?.measuredValue ?? 0) - expectedNomVout) < 1e-4,
      `Nominal Vout mismatch: got ${divPostFix.nominal?.limits[0]?.measuredValue}, expected ${expectedNomVout}`
    );

    // All 4 corners (R1 in [900.9, 919.1], R2 in [620, 1200]) pass
    assert.equal(divPostFix.corners?.yield.planned, 4);
    assert.equal(divPostFix.corners?.yield.passed, 4);
    assert.equal(divPostFix.corners?.yield.failed, 0);
    const cornerR1s = new Set(divPostFix.corners?.cases.map((c) => c.parameters.componentValues.R1));
    assert.ok(cornerR1s.has(910 * 0.99) && cornerR1s.has(910 * 1.01));
    const expectedWorstVout = (5 * 620) / (919.1 + 620);
    assert.ok(Math.abs(2.0 + (divPostFix.corners?.worstMargin ?? -1) - expectedWorstVout) < 1e-4);

    // Boundary search on R2 in [620, 1200] now sees always-pass (critical R2 = 606.67 < 620)
    assert.equal(divPostFix.boundarySearches.length, 1);
    assert.equal(divPostFix.boundarySearches[0]?.status, "always-pass");

    // Sensitivity OAT & replay confirm around overridden nominal
    assert.equal(divPostFix.sensitivity.length, 1);
    assert.equal(divPostFix.sensitivity[0]?.topReplayConfirmation?.confirmed, true);

    // Exported nominal netlist reflects overridden 910 Ohm
    const exportedNominalCir = await readFile(join(outDir, "netlists", "nominal.cir"), "utf8");
    assert.match(exportedNominalCir, /^R1\s+\S+\s+\S+\s+910\b/m);

    // Shifted boundary check with R1 = 1100 Ohm -> critical R2 = 2200/3 ≈ 733.33 Ohm
    const divShiftedBoundary = await analyzeProject(divFixture.manifestPath, {
      specPath: divFixture.specPath,
      componentValueOverrides: { R1: 1100 },
      runSensitivity: false,
    });
    assert.equal(divShiftedBoundary.boundarySearches[0]?.status, "found");
    const shiftedIv = divShiftedBoundary.boundarySearches[0]?.intervals[0];
    assert.ok(shiftedIv);
    const expectedBoundary = 2200 / 3;
    assert.ok(
      shiftedIv.lowerBound <= expectedBoundary && expectedBoundary <= shiftedIv.upperBound,
      `Expected shifted boundary [${shiftedIv.lowerBound}, ${shiftedIv.upperBound}] to bracket ${expectedBoundary}`
    );

    // Original .eprj3 files untouched byte-for-byte
    assert.equal(await sha256File(divFixture.manifestPath), hashBeforeManifest);
    assert.equal(await sha256File(divFixture.ecfgPath), hashBeforeEcfg);
    assert.equal(await sha256File(divFixture.esch2Path), hashBeforeEsch2);

    // 2. RC Lowpass: Monte Carlo draws around overridden R1 = 2000 Ohm & matches analytical curve
    const rcDir = join(tempDir, "rc");
    const rcFixture = await createRcLowpassProject(rcDir);
    const rcBaseline = await analyzeProject(rcFixture.manifestPath, {
      specPath: rcFixture.specPath,
      mcSamples: 20,
      runSensitivity: false,
    });
    assert.equal(rcBaseline.exitCode, 0);

    const rcSpecWide = {
      ...rcFixture.spec,
      limits: [{ id: "vout-5ms", probe: "v(OUT)", atS: 0.005, minV: 4.0, maxV: 4.9 }],
    };
    const rcOverridden = await analyzeProject(rcFixture.manifestPath, {
      spec: rcSpecWide,
      mcSamples: 40,
      componentValueOverrides: { R1: 2000 },
      concurrency: 2,
      runSensitivity: false,
    });
    assert.equal(rcOverridden.exitCode, 0, `Unexpected diagnostics: ${JSON.stringify(rcOverridden.diagnostics)}`);
    assert.notEqual(rcOverridden.manifest?.inputDigest, rcBaseline.manifest?.inputDigest);

    const expectedRcNom = 5 * (1 - Math.exp(-0.005 / (2000 * 1e-6)));
    assert.ok(
      Math.abs((rcOverridden.nominal?.limits[0]?.measuredValue ?? 0) - expectedRcNom) <= 0.001,
      `RC overridden nominal mismatch: got ${rcOverridden.nominal?.limits[0]?.measuredValue}, expected ${expectedRcNom}`
    );

    assert.equal(rcOverridden.monteCarlo?.cases.length, 40);
    for (const c of rcOverridden.monteCarlo!.cases) {
      const r1 = c.parameters.componentValues.R1!;
      const c1 = c.parameters.componentValues.C1!;
      assert.ok(r1 >= 1980 && r1 <= 2020, `MC R1 should draw around 2000 Ohm ±1%, got ${r1}`);
      const expected = 5 * (1 - Math.exp(-0.005 / (r1 * c1)));
      const measured = c.limits[0]!.measuredValue!;
      assert.ok(Math.abs(measured - expected) <= 0.001, `MC analytical error > 1mV on ${c.id}`);
    }

    // 3. Non-varied override in MC (vary only C1 while overriding R1 = 2000 Ohm)
    const rcNonVariedOv = await analyzeProject(rcFixture.manifestPath, {
      spec: {
        ...rcSpecWide,
        monteCarlo: {
          seed: 20261218,
          samples: 10,
          temperatureC: 25,
          vary: [{ ref: "C1", distribution: "gaussian", relativeHalfWidth: 0.05 }],
        },
      },
      componentValueOverrides: { R1: 2000 },
      runSensitivity: false,
    });
    assert.equal(rcNonVariedOv.exitCode, 0);
    for (const c of rcNonVariedOv.monteCarlo!.cases) {
      const c1 = c.parameters.componentValues.C1!;
      const expected = 5 * (1 - Math.exp(-0.005 / (2000 * c1)));
      const measured = c.limits[0]!.measuredValue!;
      assert.ok(
        Math.abs(measured - expected) <= 0.001,
        `Non-varied R1=2000 override not applied during MC on ${c.id}: got ${measured}, expected ${expected}`
      );
    }

    // 4. Invalid componentValueOverrides rejected in preflight with 0 solver calls
    const forbidSolver = (): SpiceSolver => {
      throw new Error("Solver must NOT be instantiated when componentValueOverrides is invalid");
    };

    const unknownRefRes = await analyzeProject(divFixture.manifestPath, {
      specPath: divFixture.specPath,
      componentValueOverrides: { R999: 1000 },
      solverFactory: forbidSolver,
    });
    assert.equal(unknownRefRes.exitCode, 2);
    assert.equal(unknownRefRes.status, "invalid");
    assert.equal(unknownRefRes.solverCalls, 0);
    assert.ok(
      unknownRefRes.diagnostics.some(
        (d) => d.code === "UNKNOWN_SPEC_REFERENCE" && d.ref === "R999"
      )
    );

    for (const badValue of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badValRes = await analyzeProject(divFixture.manifestPath, {
        specPath: divFixture.specPath,
        componentValueOverrides: { R1: badValue },
        solverFactory: forbidSolver,
      });
      assert.equal(badValRes.exitCode, 2, `Expected exit 2 for R1=${String(badValue)}`);
      assert.equal(badValRes.status, "invalid");
      assert.equal(badValRes.solverCalls, 0);
      assert.ok(
        badValRes.diagnostics.some((d) => d.code === "INVALID_SPEC_SEMANTICS" && d.ref === "R1")
      );
    }

    const dupCaseRes = await analyzeProject(divFixture.manifestPath, {
      specPath: divFixture.specPath,
      componentValueOverrides: { R1: 910, r1: 820 },
      solverFactory: forbidSolver,
    });
    assert.equal(dupCaseRes.exitCode, 2);
    assert.equal(dupCaseRes.status, "invalid");
    assert.equal(dupCaseRes.solverCalls, 0);
    assert.ok(dupCaseRes.diagnostics.some((d) => d.code === "INVALID_SPEC_SEMANTICS"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
