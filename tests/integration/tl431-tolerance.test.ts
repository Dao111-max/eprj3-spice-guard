import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { analyzeProject, type SimSpec } from "../../src/index.js";

const example = new URL("../../examples/02-active-filter-ref/", import.meta.url);
const project = fileURLToPath(new URL("project/active-filter-ref.eprj3", example));
const spec: SimSpec = JSON.parse(readFileSync(new URL("spec/tran-ref-load.sim-spec.json", example), "utf8"));

async function sweepReference(topTolerance: number) {
  const { monteCarlo, boundarySearch, ...base } = spec;
  // Stage 2 has four tolerance axes in addition to the explicit R_LOAD sweep.
  const tolerances = base.tolerances?.map((tol) =>
    tol.ref === "R_TOP" ? { ...tol, relativeHalfWidth: topTolerance } : tol
  );
  const nominal = { R_TOP: 10_000, R_BOT: 10_000, R_BIAS: 220, C_REF: 100e-9 };
  const componentExtrema = Object.entries(nominal).map(([ref, value]) => {
    const width = tolerances?.find((tol) => tol.ref === ref)?.relativeHalfWidth;
    assert.ok(width);
    const delta = value * width;
    return { ref, values: [value - delta, value + delta] };
  });
  const result = await analyzeProject(project, {
    spec: { ...base, tolerances, corners: { ...base.corners, componentExtrema } },
    componentValueOverrides: { R_TOP: nominal.R_TOP },
    concurrency: 4,
    runSensitivity: false,
  });
  assert.equal(result.corners?.yield.planned, 192);
  assert.equal(result.corners.yield.unknown, 0);
  return result;
}

test("TL431: 10 kΩ ±1% fails 16/192 corners, including cold high-supply light load", async () => {
  const result = await sweepReference(0.01);
  assert.equal(result.status, "fail");
  assert.equal(result.exitCode, 1);
  assert.equal(result.corners?.yield.passed, 176);
  assert.equal(result.corners.yield.failed, 16);
  const worst = result.corners.cases.find((c) => c.id === result.corners?.worstCaseId);
  assert.ok(worst);
  const { temperatureC, supplyScale, loadOhm, componentValues } = worst.parameters;
  assert.deepEqual([temperatureC, supplyScale * 9, loadOhm], [-20, 9.72, 2_000]);
  assert.deepEqual([componentValues.R_TOP, componentValues.R_BOT], [10_100, 9_950]);
  const avg = worst.limits.find((limit) => limit.limitId === "vref-steady-avg");
  assert.equal(avg?.status, "fail");
  assert.equal(avg.max, 5.065);
  assert.ok(avg.measuredValue && Math.abs(avg.measuredValue - 5.06805) < 0.0001);
});

test("TL431: tightening only R_TOP to 10 kΩ ±0.5% passes the same 192 corners", async () => {
  const result = await sweepReference(0.005);
  assert.equal(result.status, "pass");
  assert.equal(result.exitCode, 0);
  assert.equal(result.corners?.yield.passed, 192);
  const tops = result.corners.cases.map((c) => c.parameters.componentValues.R_TOP);
  assert.deepEqual(new Set(tops), new Set([9_950, 10_050]));
});
