import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzeProject, expandCornerPlans, parseEprj3Project, proposeFixes, validateSimSpec, type SimSpec,
} from "../../src/index.js";

const example = new URL("../../examples/01-555-breathing/", import.meta.url);
const project = fileURLToPath(new URL("project/typec-555-breathing-led.eprj3", example));
const spec: SimSpec = JSON.parse(readFileSync(new URL("spec/sim-spec.json", example), "utf8"));
const oldR6 = { ref: "R6", values: [46_530, 47_470] };
const axes = [
  oldR6,
  { ref: "C5", values: [37.6e-6, 56.4e-6] },
  { ref: "C4", values: [9e-9, 11e-9] },
  { ref: "R7", values: [9_900, 10_100] },
  { ref: "R8", values: [4_653, 4_747] },
];

test("555: recenter old tolerance endpoints for a candidate and preserve unrelated axes", async () => {
  const { circuitIr } = await parseEprj3Project(project);
  assert.ok(circuitIr);
  const expanded = expandCornerPlans(circuitIr, {
    ...spec, corners: { componentExtrema: axes },
  }, { nominalOverrides: { r6: 62_000, R10: 25 } });
  assert.ok(expanded.ok);
  assert.equal(expanded.planned, 32);
  assert.deepEqual([...new Set(expanded.plans.map(p => p.componentValues.R6))], [61_380, 62_620]);
  for (const axis of axes.slice(1)) {
    assert.deepEqual([...new Set(expanded.plans.map(p => p.componentValues[axis.ref]))], axis.values);
  }
  assert.ok(expanded.plans.every(p => p.componentValues.R10 === 25 && p.labels?.R6 === p.componentValues.R6));
});

test("555: proposeFixes finds the E24 62 kΩ fix with R6 ±1% across all 288 corners", async () => {
  const result = await proposeFixes(project, {
    spec: { ...spec, corners: { ...spec.corners, componentExtrema: axes } },
    // Include the adjacent 56 kΩ and 68 kΩ alternatives in this regression.
    boundsByRef: { R6: { min: 56_000, max: 68_000 } },
    concurrency: 4,
  });
  assert.equal(result.baselineCorners?.yield.planned, 288);
  assert.ok(result.baselineCorners.yield.failed > 0);
  const best = result.fixProposal?.bestCandidate;
  assert.equal(best?.changeSet.changes[0]?.candidateValue, 62_000);
  assert.equal(best?.cornerYield.planned, 288);
  assert.equal(best?.cornerYield.passed, 288);
  assert.ok(best?.cornerYield.allPassed);
});

test("555: in-memory verification uses actual candidate corners and retains the nominal only at nominal", async () => {
  const result = await analyzeProject(project, {
    spec: { ...spec, corners: { componentExtrema: [oldR6] }, monteCarlo: undefined, boundarySearch: undefined },
    componentValueOverrides: { r6: 62_000 }, runSensitivity: false,
  });
  assert.equal(result.status, "pass");
  assert.deepEqual(result.corners?.cases.map(c => c.parameters.componentValues.R6), [61_380, 62_620]);
});

test("relative corner declarations allow selective extrema without a whole-board sweep", async () => {
  const { circuitIr } = await parseEprj3Project(project);
  assert.ok(circuitIr);
  const validate = (axis: unknown) => validateSimSpec({ ...spec, corners: { componentExtrema: [axis] } });
  const valid = validate({ ref: "R6", relativeHalfWidth: 0.005 });
  assert.ok(valid.spec);
  const result = expandCornerPlans(circuitIr, valid.spec, { nominalOverrides: { R6: 62_000 } });
  assert.ok(result.ok);
  assert.deepEqual(result.plans.map(p => Math.round(p.componentValues.R6!)), [61_690, 62_310]);
  for (const width of [0, 1, -0.01, "1%"]) assert.equal(validate({ ref: "R6", relativeHalfWidth: width }).ok, false);
  assert.equal(validate({ ...oldR6, relativeHalfWidth: 0.01 }).ok, false);
});

test("includeToleranceExtrema honors tolerance and MC widths for simultaneous overrides", async () => {
  const { circuitIr } = await parseEprj3Project(project);
  assert.ok(circuitIr);
  const ir = { ...circuitIr, components: circuitIr.components.filter(c => ["R6", "R7"].includes(c.ref)) };
  const result = expandCornerPlans(ir, {
    ...spec,
    corners: { includeToleranceExtrema: true },
    tolerances: [{ ref: "r6", distribution: "uniform", relativeHalfWidth: 0.02, source: "spec" }],
    monteCarlo: { ...spec.monteCarlo!, vary: [{ ref: "R7", distribution: "uniform", relativeHalfWidth: 0.05 }] },
  }, { nominalOverrides: { R6: 62_000, r7: 20_000 } });
  assert.ok(result.ok);
  assert.deepEqual(result.dimensions.componentExtrema, [
    { ref: "R6", values: [60_760, 63_240] }, { ref: "R7", values: [19_000, 21_000] },
  ]);
});
