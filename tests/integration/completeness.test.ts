import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { analyzeProject, renderHtmlReport, type SimSpec } from "../../src/index.js";

import { decideAnalysis } from "../../src/app/analysis-status.js";

const root = new URL("../../examples/02-active-filter-ref/", import.meta.url);
const project = fileURLToPath(new URL("project/active-filter-ref.eprj3", root));
const spec: SimSpec = JSON.parse(readFileSync(new URL("spec/tran-ref-load.sim-spec.json", root), "utf8"));
const load = spec.boundarySearch![0]!;
const options = { componentValueOverrides: { R_TOP: 10_000 }, runSensitivity: false };
const nominal = { ...spec, monteCarlo: undefined, corners: undefined };

test("TL431: a passing nominal cannot mask a truncated boundary scan or failed refinement", async () => {
  for (const min of [680, 200]) {
    const result = await analyzeProject(project, {
      ...options, spec: { ...nominal, boundarySearch: [{ ...load, min, maxEvaluations: 2 }] },
    });
    const boundary = result.boundarySearches[0];
    assert.equal(boundary?.status, "budget-exhausted");
    assert.equal(boundary.intervals.length, min === 680 ? 0 : 1);
    assert.equal(result.nominal?.status, "pass");
    assert.equal(result.status, "incomplete");
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 3);
    assert.equal(result.specStatus, "pass");
    assert.equal(result.completeness, "incomplete");
    assert.ok(result.incompleteReasons.some(reason => reason.includes("critical-load-min")));
    assert.ok(result.diagnostics.some(d => d.code === "BOUNDARY_BUDGET_EXHAUSTED"));
    const html = renderHtmlReport(result);
    assert.match(html, /Specification: pass · Completeness: incomplete/);
    assert.match(html, /BOUNDARY_BUDGET_EXHAUSTED/);
  }
});

test("TL431: known violations survive an incomplete boundary search", async () => {
  const result = await analyzeProject(project, {
    spec: { ...spec, monteCarlo: undefined, boundarySearch: [{ ...load, maxEvaluations: 2 }] },
    runSensitivity: false,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.specStatus, "fail");
  assert.equal(result.exitCode, 3);
});

test("TL431: complete boundary evaluation does not turn search probes into specification failures", async () => {
  const result = await analyzeProject(project, { ...options, spec: nominal });
  assert.equal(result.boundarySearches[0]?.status, "found");
  assert.equal(result.specStatus, "pass");
  assert.equal(result.completeness, "complete");
  assert.deepEqual(result.incompleteReasons, []);
  assert.equal(result.status, "pass");
});

test("Unconverged intervals override a nominally successful boundary status", async () => {
  const result = await analyzeProject(project, { ...options, spec: { ...nominal, boundarySearch: [load] } });
  const search = result.boundarySearches[0]!;
  const intervals = search.intervals.map(i => ({ ...i, converged: false }));
  const diagnostics: import("../../src/index.js").Diagnostic[] = [];
  const decision = decideAnalysis([result.nominal!], [{ ...search, intervals }], diagnostics, false, false);
  assert.equal(decision.status, "incomplete");
  assert.equal(decision.exitCode, 3);
  assert.equal(diagnostics[0]?.code, "BOUNDARY_NOT_CONVERGED");
});

test("TL431: unknown samples and failed boundary solves are incomplete", async () => {
  const result = await analyzeProject(project, {
    spec: { ...nominal, boundarySearch: [load] }, runSensitivity: false,
    solverFactory: () => ({
      async init() {},
      isReady: () => true,
      getInitInfo: () => "stub",
      async run() { throw new Error("simulated failure"); },
      async dispose() {},
    }),
  });
  assert.equal(result.boundarySearches[0]?.status, "solver-failed");
  assert.equal(result.status, "incomplete");
  assert.equal(result.specStatus, "unknown");
  assert.equal(result.exitCode, 3);
  assert.ok(result.incompleteReasons.some(r => r.includes("solver-failed")));
});
