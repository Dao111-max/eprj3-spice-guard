import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type CircuitIR, validateSimSpec } from "../../src/core/index.js";
import { deterministicTranslateIntent } from "../../src/llm/fallback.js";
import { parseEprj3Project } from "../../src/parser/index.js";
import { preflightValidate } from "../../src/spice/validate.js";
import { createDividerLoadProject, createRcLowpassProject } from "../helpers/golden-projects.js";

async function parse(path: string) {
  const parsed = await parseEprj3Project(path);
  assert.ok(parsed.circuitIr, JSON.stringify(parsed.diagnostics));
  return parsed.circuitIr;
}

async function fixture(t: TestContext, build: typeof createDividerLoadProject) {
  const dir = await mkdtemp(join(tmpdir(), "spice-guard-intent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return parse((await build(dir)).manifestPath);
}

function translate(ir: CircuitIR, prompt: string) {
  const result = deterministicTranslateIntent(ir, prompt);
  assert.ok(result.spec, JSON.stringify({ prompt, result }));
  assert.ok(validateSimSpec(result.spec).ok);
  assert.ok(preflightValidate(ir, result.spec).ok);
  return result.spec;
}

test("L01 RC cutoff converts mixed units and distinguishes a target tolerance from capacitor tolerance", async t => {
  const ir = await fixture(t, createRcLowpassProject);
  const a = translate(ir, "RC low-pass AC cutoff 0.15 kHz to 170 Hz, C1 +/- 8%, 64 samples");
  const b = translate(ir, "RC 低通截止频率 160 Hz ±10 Hz，电容容差 ±8%，蒙特卡洛 64 次");
  assert.deepEqual(a, b);
  assert.equal(a.analysis.kind, "ac");
  assert.equal(a.sources?.[0]?.waveform.kind, "ac");
  assert.deepEqual(a.limits, [{ probe: "v(OUT)", metric: "cutoff-hz", min: 150, max: 170, unit: "Hz" }]);
  assert.equal(a.monteCarlo?.samples, 64);
  assert.equal(a.monteCarlo?.vary.find(c => c.ref === "C1")?.relativeHalfWidth, 0.08);
  assert.equal(a.monteCarlo?.vary.find(c => c.ref === "R1")?.relativeHalfWidth, 0.01);
});

test("L01 RC transient uses the explicitly requested measurement instant and supply", async t => {
  const ir = await fixture(t, createRcLowpassProject);
  const spec = translate(ir, "RC 瞬态，输入 3.3V，2 ms 时 v(OUT) 不低于 2.6 V");
  const pulse = spec.sources?.[0]?.waveform;
  assert.ok(pulse?.kind === "pulse");
  assert.equal(pulse.pulsed, 3.3);
  assert.equal(spec.limits[0]?.atS, 0.002);
  assert.equal(spec.limits[0]?.min, 2.6);
});

test("L01 divider binds the load boundary to the grounded resistor and excludes it from the E24 fix", async t => {
  const ir = await fixture(t, createDividerLoadProject);
  const spec = translate(ir, "电阻分压，负载边界 620 Ω 至 1.2 kΩ，输出电压不低于 2V，E24 修复");
  assert.equal(spec.analysis.kind, "dc");
  assert.deepEqual(spec.corners?.loadOhm, [620, 1200]);
  assert.equal(spec.corners?.loadRef, "R2");
  assert.deepEqual(spec.boundarySearch, [{ parameter: { kind: "component", ref: "R2" }, min: 620, max: 1200 }]);
  assert.deepEqual(spec.fix, { series: "E24", allowedRefs: ["R1"] });
  assert.equal(spec.limits[0]?.min, 2);
  assert.equal(spec.limits[0]?.max, undefined);
});

test("L01 555 supports frequency and period targets with explicit probes and temperature intervals", async () => {
  const ir = await parse("examples/01-555-breathing/project");
  const a = translate(ir, "555 probe v(OUT_555), frequency [0.2,0.4] Hz, critical temperature -40..85 C, MC 320");
  const b = translate(ir, "555 呼吸灯瞬态，周期 2700 毫秒至 5.5 秒，-20℃～85℃，C5 ±15%，E24 修复 R6");
  assert.equal(a.limits[0]?.metric, "frequency");
  assert.equal(a.limits[0]?.min, 0.2);
  assert.deepEqual(a.corners?.temperatureC, [-40, 25, 85]);
  assert.equal(a.monteCarlo?.samples, 320);
  assert.equal(b.limits[0]?.metric, "period");
  assert.equal(b.limits[0]?.min, 2.7);
  assert.equal(b.limits[0]?.max, 5.5);
  assert.equal(b.tolerances?.find(c => c.ref === "C5")?.relativeHalfWidth, 0.15);
  assert.deepEqual(b.fix?.allowedRefs, ["R6"]);
});

test("L01 TL431 distinguishes load pulses, voltage guardrails and load search resistance", async () => {
  const ir = await parse("examples/02-active-filter-ref/project");
  const spec = translate(ir, "TL431 负载阶跃 1→6 mA，输出下限 4930mV 上限 5.07V，临界负载 200~1000 Ω，E96 修复");
  const pulse = spec.sources?.find(s => s.kind === "current")?.waveform;
  assert.ok(pulse?.kind === "pulse");
  assert.equal(pulse.initial, 0.001);
  assert.equal(pulse.pulsed, 0.006);
  assert.equal(spec.limits.find(l => l.metric === "min")?.min, 4.93);
  assert.equal(spec.limits.find(l => l.metric === "max")?.max, 5.07);
  assert.deepEqual(spec.boundarySearch?.[0]?.parameter, { kind: "component", ref: "R_LOAD" });
});

test("L01 incomplete or contradictory requests never inherit fixture acceptance windows or arbitrary nets", async () => {
  const ir = await parse("examples/02-active-filter-ref/project");
  for (const prompt of [
    "Sallen-Key 交流分析，电容容差 ±10%",
    "TL431 负载阶跃 0~4mA，VCC 9 V",
    "TL431 供电 8~10 V，负载阶跃 0~4 mA",
    "TL431 输出 4.9~5.1 V，搜索负载边界",
    "Sallen-Key cutoff 750~1130 Hz, probe v(UNKNOWN)",
    "Sallen-Key cutoff 750~1130 Hz, C99 ±20%",
    "Sallen-Key 瞬态，截止频率 750~1130 Hz",
    "TL431 AC, load step 0~4 mA, output 4.9~5.1 V",
    "Sallen-Key AC sweep 1~100000 Hz",
    "Sallen-Key cutoff 750~1130 Hz, Monte Carlo",
  ]) {
    const result = deterministicTranslateIntent(ir, prompt);
    assert.ok(!result.spec, prompt);
    assert.ok(result.missingParameters.some(p => p.parameter && p.suggestion), prompt);
  }
});

test("L01 timer requires a real output net and only assumes a battery with the example switch and charger", async () => {
  const ir = await parse("examples/01-555-breathing/project");
  const prompt = "555 周期 2.7~5.5 秒";
  assert.equal(deterministicTranslateIntent(ir, "555 瞬态仿真 0~20 s").spec, undefined);
  const noOutput = { ...ir, nets: ir.nets.filter(n => n.name !== "OUT_555") };
  const missingProbe = deterministicTranslateIntent(noOutput, prompt);
  assert.equal(missingProbe.spec, undefined);
  assert.ok(missingProbe.missingParameters.some(p => p.parameter === "probe"));

  const isolated = { ...ir, components: ir.components.filter(c => ["U2", "C4", "C5", "R6"].includes(c.ref)) };
  const missingSupply = deterministicTranslateIntent(isolated, prompt);
  assert.equal(missingSupply.spec, undefined);
  assert.ok(missingSupply.missingParameters.some(p => p.parameter === "sources"));
  const spec = translate(isolated, prompt + "，供电 5 V");
  assert.equal(spec.substitutions, undefined);
  assert.equal(spec.sources?.[0]?.posNet, "VDD_SW");
  assert.deepEqual(spec.sources?.[0]?.waveform, { kind: "dc", value: 5 });
});
