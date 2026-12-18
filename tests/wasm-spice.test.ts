import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  SpiceSimulationError,
  WasmSpiceSolver,
  findVariable,
} from "../src/index.js";

const initialFetch = globalThis.fetch;

function findClosestIndex(values: number[], target: number): number {
  let bestIndex = -1;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (val === undefined) continue;
    const delta = Math.abs(val - target);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestIndex = i;
    }
  }
  return bestIndex;
}

const RECOVERY_DIVIDER_NETLIST = [
  "Post-Failure Recovery Divider",
  "V1 in 0 DC 12",
  "R1 in out 1k",
  "R2 out 0 1k",
  ".dc V1 12 12 1",
  ".end",
].join("\n");

const HEAVY_TRAN_NETLIST = [
  "Heavy RC Transient Netlist",
  "V1 in 0 PULSE(0 5 0 1u 1u 10m 20m)",
  "R1 in out 1k",
  "C1 out 0 1u",
  ".tran 20n 50m uic",
  ".end",
].join("\n");

const solver = new WasmSpiceSolver({ defaultTimeoutMs: 15_000 });

after(async () => {
  await solver.dispose();
});

async function assertRecoveryDivider(label: string): Promise<void> {
  const recovered = await solver.run(RECOVERY_DIVIDER_NETLIST);
  assert.equal(recovered.dataType, "real");
  const vOut = findVariable(recovered, "v(out)")?.values[0];
  assert.ok(
    vOut !== undefined && Math.abs(vOut - 6.0) <= 0.01,
    `Expected 6.0V (${label}), got ${vOut}`
  );
}

test("does not mutate main-thread globalThis.fetch before or after running WasmSpiceSolver", async () => {
  assert.equal(globalThis.fetch, initialFetch);
  await solver.init();
  assert.equal(globalThis.fetch, initialFetch);
  await assertRecoveryDivider("fetch-check");
  assert.equal(globalThis.fetch, initialFetch);
});

test("runs transient (.tran) RC step response accurately", async () => {
  const netlist = [
    "RC Transient Step Response",
    "V1 in 0 PULSE(0 5 0 1u 1u 10m 20m)",
    "R1 in out 1k",
    "C1 out 0 1u",
    ".tran 0.05m 5m uic",
    ".end",
  ].join("\n");

  const result = await solver.run(netlist);
  assert.equal(result.dataType, "real");
  assert.equal(result.analysis, "tran");
  assert.ok(result.numPoints > 50, `Expected >50 points, got ${result.numPoints}`);

  const timeVar = findVariable(result, "time");
  const outVar = findVariable(result, "v(out)");
  assert.ok(timeVar, "Expected time variable");
  assert.ok(outVar, "Expected v(out) variable");

  const idx1ms = findClosestIndex(timeVar.values, 0.001);
  assert.ok(idx1ms >= 0, "Expected sample near 1ms");
  const vAt1ms = outVar.values[idx1ms];
  assert.ok(vAt1ms !== undefined);
  assert.ok(
    vAt1ms >= 3.0 && vAt1ms <= 3.32,
    `Expected v(out)@1ms in [3.00, 3.32] V, got ${vAt1ms}`
  );

  const idx5ms = findClosestIndex(timeVar.values, 0.005);
  assert.ok(idx5ms >= 0, "Expected sample near 5ms");
  const vAt5ms = outVar.values[idx5ms];
  assert.ok(vAt5ms !== undefined);
  assert.ok(
    vAt5ms >= 4.85 && vAt5ms <= 5.05,
    `Expected v(out)@5ms in [4.85, 5.05] V, got ${vAt5ms}`
  );
});

test("runs AC sweep (.ac) RC low-pass filter and returns complex data", async () => {
  const netlist = [
    "RC Low-Pass Filter AC Sweep",
    "V1 in 0 AC 1",
    "R1 in out 1k",
    "C1 out 0 159.155n",
    ".ac dec 20 10 100k",
    ".end",
  ].join("\n");

  const result = await solver.run(netlist);
  assert.equal(result.dataType, "complex");
  assert.equal(result.analysis, "ac");
  assert.ok(result.numPoints > 20, `Expected >20 AC points, got ${result.numPoints}`);

  const freqVar = findVariable(result, "frequency");
  const outVar = findVariable(result, "v(out)");
  assert.ok(freqVar, "Expected frequency variable");
  assert.ok(outVar, "Expected v(out) variable");

  const freqs = freqVar.values.map((c) => c.real);
  const mags = outVar.values.map((c) => Math.hypot(c.real, c.img));

  const idx10Hz = findClosestIndex(freqs, 10);
  const idx1kHz = findClosestIndex(freqs, 1000);
  const idx100kHz = findClosestIndex(freqs, 100_000);

  const mag10Hz = mags[idx10Hz];
  const mag1kHz = mags[idx1kHz];
  const mag100kHz = mags[idx100kHz];

  assert.ok(mag10Hz !== undefined && mag10Hz > 0.99, `Expected |H(10Hz)| > 0.99, got ${mag10Hz}`);
  assert.ok(
    mag1kHz !== undefined && mag1kHz >= 0.68 && mag1kHz <= 0.735,
    `Expected |H(1kHz)| in [0.68, 0.735], got ${mag1kHz}`
  );
  assert.ok(
    mag100kHz !== undefined && mag100kHz < 0.02,
    `Expected |H(100kHz)| < 0.02, got ${mag100kHz}`
  );
});

test("I03: serializes concurrent Promise.all runs without cross-run state pollution", async () => {
  const netlistA = [
    "Divider A (5.0V)",
    "V1 in 0 DC 10",
    "R1 in out 1k",
    "R2 out 0 1k",
    ".dc V1 10 10 1",
    ".end",
  ].join("\n");

  const netlistB = [
    "Divider B (7.5V)",
    "V1 in 0 DC 10",
    "R1 in out 1k",
    "R2 out 0 3k",
    ".dc V1 10 10 1",
    ".end",
  ].join("\n");

  const [resA, resB] = await Promise.all([
    solver.run(netlistA),
    solver.run(netlistB),
  ]);

  assert.equal(resA.dataType, "real");
  assert.equal(resB.dataType, "real");
  assert.equal(resA.analysis, "dc");
  assert.equal(resB.analysis, "dc");

  const outA = findVariable(resA, "v(out)")?.values[0];
  const outB = findVariable(resB, "v(out)")?.values[0];

  assert.ok(outA !== undefined && Math.abs(outA - 5.0) <= 0.01, `Expected 5.0V, got ${outA}`);
  assert.ok(outB !== undefined && Math.abs(outB - 7.5) <= 0.01, `Expected 7.5V, got ${outB}`);
});

test("validates netlist structure, recovers from missing subckt SOLVER_ERROR, and strips UTF-8 BOM", async () => {
  await assert.rejects(
    () => solver.run("Missing end\nV1 in 0 DC 5\nR1 in 0 1k\n.op"),
    (err: unknown) =>
      err instanceof SpiceSimulationError && err.code === "INVALID_NETLIST"
  );

  await assert.rejects(
    () => solver.run("Missing analysis\nV1 in 0 DC 5\nR1 in 0 1k\n.end"),
    (err: unknown) =>
      err instanceof SpiceSimulationError && err.code === "INVALID_NETLIST"
  );

  const brokenNetlist = [
    "Broken Subckt Reference",
    "V1 1 0 DC 5",
    "X1 1 0 missing_model",
    ".tran 1m 5m",
    ".end",
  ].join("\n");

  await assert.rejects(
    () => solver.run(brokenNetlist, { timeoutMs: 3000 }),
    (err: unknown) =>
      err instanceof SpiceSimulationError && err.code === "SOLVER_ERROR"
  );

  await assertRecoveryDivider("post-solver-error");

  // UTF-8 BOM (common on Windows) must be stripped before sending to ngspice.
  const bomResult = await solver.run(`\uFEFF${RECOVERY_DIVIDER_NETLIST}`);
  assert.equal(bomResult.dataType, "real");
  const vOutBom = findVariable(bomResult, "v(out)")?.values[0];
  assert.ok(
    vOutBom !== undefined && Math.abs(vOutBom - 6.0) <= 0.01,
    `Expected 6.0V with BOM, got ${vOutBom}`
  );
  assert.equal(globalThis.fetch, initialFetch);
});

test("enforces hard RUN_TIMEOUT on heavy transient simulation and recovers immediately", async () => {
  await solver.init();

  const startedAt = performance.now();
  await assert.rejects(
    () => solver.run(HEAVY_TRAN_NETLIST, { timeoutMs: 250 }),
    (err: unknown) =>
      err instanceof SpiceSimulationError && err.code === "RUN_TIMEOUT"
  );
  const elapsedMs = performance.now() - startedAt;
  assert.ok(
    elapsedMs < 3000,
    `Expected RUN_TIMEOUT to settle well under 3000ms, got ${elapsedMs.toFixed(1)}ms`
  );

  await assertRecoveryDivider("post-timeout");
});

test("supports pre-aborted and mid-flight AbortSignal cancellation and recovers immediately", async () => {
  const preAborted = new AbortController();
  preAborted.abort();

  await assert.rejects(
    () => solver.run(RECOVERY_DIVIDER_NETLIST, { signal: preAborted.signal }),
    (err: unknown) =>
      err instanceof SpiceSimulationError && err.code === "CANCELLED"
  );

  await assertRecoveryDivider("post-pre-aborted");

  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 100);
  const startedAt = performance.now();
  try {
    await assert.rejects(
      () =>
        solver.run(HEAVY_TRAN_NETLIST, {
          signal: controller.signal,
          timeoutMs: 10_000,
        }),
      (err: unknown) =>
        err instanceof SpiceSimulationError && err.code === "CANCELLED"
    );
  } finally {
    clearTimeout(abortTimer);
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(
    elapsedMs < 3000,
    `Expected mid-flight abort to settle well under 3000ms, got ${elapsedMs.toFixed(1)}ms`
  );

  await assertRecoveryDivider("post-midflight-abort");
});
