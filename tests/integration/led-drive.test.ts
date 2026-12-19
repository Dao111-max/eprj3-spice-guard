import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { analyzeProject, type SimSpec } from "../../src/index.js";

const example = new URL("../../examples/01-555-breathing/", import.meta.url);
const project = fileURLToPath(new URL("project/typec-555-breathing-led.eprj3", example));
const spec: SimSpec = JSON.parse(readFileSync(new URL("spec/sim-spec.json", example), "utf8"));
const { monteCarlo, boundarySearch, ...cornerSpec } = spec;

test("555: R10 open disables LED3 even with a healthy oscillator and ramp", async () => {
  const result = await analyzeProject(project, {
    spec: cornerSpec,
    componentValueOverrides: { R6: 62_000, R10: 1e9 },
    runSensitivity: false,
    concurrency: 4,
  });
  assert.equal(result.status, "fail");
  assert.equal(result.exitCode, 1);
  assert.equal(result.corners?.yield.failed, 18);
  assert.equal(result.corners.yield.unknown, 0);
  assert.ok(result.nominal);
  const failures = result.nominal.limits.filter((limit) => limit.status !== "pass");
  assert.deepEqual(failures.map((limit) => limit.limitId), ["led3-peak", "led3-modulation"]);
  const peak = failures[0]?.measuredValue;
  assert.ok(peak !== undefined && peak > 2e-9 && peak < 3e-9, `LED3 peak = ${peak} A`);
});

test("555: LED3 forward current matches the opposite R10 current in the same window", async () => {
  const result = await analyzeProject(project, {
    spec: {
      ...cornerSpec,
      corners: undefined,
      limits: [...spec.limits, {
        id: "r10-min", probe: "i(r10)", metric: "min", min: -0.02, max: -0.005,
        windowStartS: 4, windowEndS: 20, unit: "A",
      }],
    },
    captureWaveforms: true,
    runSensitivity: false,
  });
  assert.equal(result.status, "pass");
  const peak = result.nominal?.limits.find((l) => l.limitId === "led3-peak")?.measuredValue;
  const min = result.nominal?.limits.find((l) => l.limitId === "r10-min")?.measuredValue;
  assert.ok(peak !== undefined && min !== undefined);
  assert.ok(Math.abs(peak + min) < 1e-8, `LED3 peak = ${peak} A, R10 min = ${min} A`);
  const led = result.waveforms?.find((wave) => wave.probe === "i(LED3)");
  assert.equal(led?.yUnit, "A");
  assert.ok(led.nominal?.y.length);
});
