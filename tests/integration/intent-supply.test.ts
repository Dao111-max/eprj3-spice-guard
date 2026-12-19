import assert from "node:assert/strict";
import test from "node:test";
import { analyzeProject, deterministicTranslateIntent, parseEprj3Project } from "../../src/index.js";

test("L01 TL431 supply translation reproduces a real undervoltage failure at 6.5 V", async () => {
  const project = "examples/02-active-filter-ref/project";
  const { circuitIr } = await parseEprj3Project(project);
  assert.ok(circuitIr);
  const prompt = "TL431 基准，供电 6.5~9.72 V，负载阶跃 0~4 mA，输出 4.93~5.07 V";
  const { spec, missingParameters } = deterministicTranslateIntent(circuitIr, prompt);
  assert.ok(spec, JSON.stringify(missingParameters));
  assert.deepEqual(spec.corners?.supplyScale, [6.5 / 9, 1, 9.72 / 9]);
  const result = await analyzeProject(project, { spec, runSensitivity: false });
  assert.equal(result.status, "fail", JSON.stringify(result.diagnostics));
  assert.equal(result.exitCode, 1);
  assert.equal(result.nominal?.status, "pass");
  const low = result.corners?.cases.find(c => c.parameters.supplyScale === 6.5 / 9);
  assert.equal(low?.status, "fail");
  assert.ok(low.limits.some(l => l.metric === "min" && l.status === "fail" && l.measuredValue! < 4.93));
});
