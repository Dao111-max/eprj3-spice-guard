import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  analyzeProject,
  computeMetricDistributionStats,
  type CaseEvaluation,
  type SimSpec,
} from "../../src/index.js";

const cases = [
  ["01-555-breathing", "sim-spec", "R6", 62_000, "breathing-period", 0.9724],
  ["02-active-filter-ref", "ac-filter.sim-spec", "R1", 17_400, "filter-cutoff-hz", 1.0368],
  ["02-active-filter-ref", "tran-ref-load.sim-spec", "R_TOP", 10_000, "vref-steady-avg", 1.0764],
] as const;

async function runSeed(scenario: (typeof cases)[number], seed: number, samples: number) {
  const [example, specName, ref, value, limitId] = scenario;
  const base = new URL(`../../examples/${example}/`, import.meta.url);
  const project = fileURLToPath(new URL("project", base));
  const spec: SimSpec = JSON.parse(readFileSync(new URL(`spec/${specName}.json`, base), "utf8"));
  const { monteCarlo, corners, boundarySearch, ...rest } = spec;
  assert.ok(monteCarlo);
  assert.notEqual(seed, monteCarlo.seed);
  const result = await analyzeProject(project, {
    spec: { ...rest, monteCarlo: { ...monteCarlo, seed, samples } },
    componentValueOverrides: { [ref]: value },
    concurrency: 4,
    runSensitivity: false,
  });
  assert.equal(result.status, "pass", JSON.stringify(result.diagnostics));
  const mc = result.monteCarlo;
  assert.equal(mc?.seed, seed);
  assert.equal(mc.yield.passed, samples);
  assert.equal(mc.yield.unknown, 0);
  const cpk = mc.metrics.find((m) => m.limitId === limitId)?.cpk.value;
  assert.ok(cpk !== undefined && Number.isFinite(cpk));
  return { cpk, cases: mc.cases, limits: spec.limits };
}

test("555: independent 600-sample yield and period Cpk at seed 20261220", async (t) => {
  const { cpk } = await runSeed(cases[0], 20261220, 600);
  assert.ok(Math.abs(cpk - 0.9700) < 0.001);
  t.diagnostic(`breathing-period 600/600, Cpk seed 20261220 = ${cpk}`);
});

for (const scenario of cases) {
  const [, , , , limitId, expected] = scenario;
  test(`${limitId}: check corrected yield and Cpk across three additional seeds`, async (t) => {
    const pooled: CaseEvaluation[] = [];
    const estimates: number[] = [];
    let limits: SimSpec["limits"] = [];
    for (const seed of [1, 2, 3]) {
      const run = await runSeed(scenario, seed, 200);
      estimates.push(run.cpk);
      pooled.push(...run.cases);
      limits = run.limits;
    }
    // Pool the measurements, since averaging the three Cpk estimates changes the statistic.
    const metric = computeMetricDistributionStats(pooled, limits).find((m) => m.limitId === limitId);
    assert.equal(metric?.cpk.sampleCount, 600);
    assert.ok(metric.cpk.value !== undefined && Math.abs(metric.cpk.value - expected) < 0.001);
    assert.equal(new Set(estimates).size, 3);
    t.diagnostic(`${limitId} 600/600, Cpk seeds [1,2,3] = ${estimates.join(", ")}, pooled = ${metric.cpk.value}`);
  });
}
