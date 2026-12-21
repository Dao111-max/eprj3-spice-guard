import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after, before } from "node:test";
import {
  SpiceSimulationError,
  WasmSpiceSolver,
  findVariable,
  type SpiceSimulationResult,
} from "../../src/index.js";
import {
  NativeNgspiceSolver,
  compareSimulationResults,
  createNativeNgspiceSolver,
  parseNgspiceRawFile,
  probeNativeNgspice,
} from "../../src/spice/native-solver.js";

const RC_TRAN_NETLIST = [
  "RC Low-Pass Transient Step Response",
  "V1 in 0 PULSE(0 5 0 1u 1u 10m 20m)",
  "R1 in out 1k",
  "C1 out 0 1u",
  ".tran 50u 5m uic",
  ".end",
].join("\n");

const RC_AC_NETLIST = [
  "RC Low-Pass Filter AC Sweep",
  "V1 in 0 AC 1",
  "R1 in out 1k",
  "C1 out 0 159.155n",
  ".ac dec 20 10 100k",
  ".end",
].join("\n");

const DIVIDER_OP_NETLIST = [
  "Voltage Divider OP",
  "V1 in 0 DC 5",
  "R1 in out 1k",
  "R2 out 0 1200",
  ".op",
  ".end",
].join("\n");

const DIVIDER_DC_NETLIST = [
  "Voltage Divider DC",
  "V1 in 0 DC 5",
  "R1 in out 1k",
  "R2 out 0 1200",
  ".dc V1 0 5 2.5",
  ".end",
].join("\n");

const HANG_NETLIST = [
  "MOCK_HANG Transient Test",
  "V1 in 0 DC 5",
  "R1 in out 1k",
  "R2 out 0 1k",
  ".tran 1m 5m",
  ".end",
].join("\n");

const FAIL_NETLIST = [
  "MOCK_FAIL Broken Circuit",
  "V1 in 0 DC 5",
  "R1 in out 1k",
  "R2 out 0 1k",
  ".op",
  ".end",
].join("\n");

let mockDir = "";
let mockExecutable = "";
let mockCwdLog = "";
let mockSpawnLog = "";
let wasmSolver: WasmSpiceSolver;
let nativeSolver: NativeNgspiceSolver;

function buildMockNgspiceScript(cwdLogPath: string, spawnLogPath: string): string {
  return `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("-v") || args.includes("--version")) {
  console.log("******");
  console.log("** ngspice-43.2 : Circuit level simulation program (mock)");
  console.log("******");
  process.exit(0);
}

appendFileSync(${JSON.stringify(spawnLogPath)}, "spawn\\n", "utf8");
writeFileSync(${JSON.stringify(cwdLogPath)}, process.cwd(), "utf8");

const rawIdx = args.indexOf("-r");
const rawPath = rawIdx >= 0 ? args[rawIdx + 1] : "output.raw";
const circuitPath = args[args.length - 1];
const netlist = readFileSync(circuitPath, "utf8");
const firstLine = (netlist.split(/\\r?\\n/)[0] || "").trim();

if (firstLine.includes("MOCK_HANG")) {
  const timer = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(143);
  });
  // Keep alive until killed by timeout or AbortSignal
} else if (firstLine.includes("MOCK_FAIL")) {
  console.error("Error: unknown subckt: missing_model");
  console.error("run simulation(s) aborted");
  process.exit(1);
} else if (/^\\s*\\.ac\\b/im.test(netlist)) {
  // Emit complex ASCII rawfile on a distinct 12 pts/decade grid (10 Hz .. 100 kHz)
  const ptsPerDec = 12;
  const decades = 4;
  const totalPts = ptsPerDec * decades + 1;
  const lines = [
    "Title: " + firstLine,
    "Date: Sun Dec 21 00:00:00 2026",
    "Plotname: AC Analysis",
    "Flags: complex",
    "No. Variables: 4",
    "No. Points: " + totalPts,
    "Variables:",
    "\\t0\\tfrequency\\tfrequency grid=3",
    "\\t1\\tv(in)\\tvoltage",
    "\\t2\\tout\\tvoltage",
    "\\t3\\tv1#branch\\tcurrent",
    "Values:",
  ];
  const fc = 1000;
  for (let i = 0; i < totalPts; i++) {
    const f = 10 * Math.pow(10, i / ptsPerDec);
    const ratio = f / fc;
    const denom = 1 + ratio * ratio;
    const re = 1 / denom;
    const im = -ratio / denom;
    // Include occasional space after comma to exercise whitespace-tolerant complex parser
    const sep = i % 2 === 0 ? "," : ", ";
    lines.push(" " + i + "\\t" + f.toExponential(12) + sep + "0.000000000000e+00");
    lines.push("\\t1.000000000000e+00,0.000000000000e+00");
    lines.push("\\t" + re.toExponential(12) + sep + im.toExponential(12));
    lines.push("\\t" + ((-1 + re) / 1000).toExponential(12) + "," + (im / 1000).toExponential(12));
    lines.push("");
  }
  writeFileSync(rawPath, lines.join("\\n") + "\\n", "utf8");
  console.log("Note: SPICE_ASCIIRAWFILE=" + (process.env.SPICE_ASCIIRAWFILE || ""));
  process.exit(0);
} else if (/^\\s*\\.tran\\b/im.test(netlist)) {
  // Emit analytical RC step response on a distinct 51-point uniform grid [0, 5ms]
  const totalPts = 51;
  const tau = 1e-3;
  const lines = [
    "Title: " + firstLine,
    "Date: Sun Dec 21 00:00:00 2026",
    "Plotname: Transient Analysis",
    "Flags: real",
    "No. Variables: 4",
    "No. Points: " + totalPts,
    "Variables:",
    "\\t0\\ttime\\ttime",
    "\\t1\\tv(in)\\tvoltage",
    "\\t2\\tout\\tvoltage",
    "\\t3\\tv1#branch\\tcurrent",
    "Values:",
  ];
  for (let i = 0; i < totalPts; i++) {
    const t = (i / (totalPts - 1)) * 0.005;
    const vin = i === 0 ? 0 : 5.0;
    const vout = 5.0 * (1 - Math.exp(-t / tau));
    const iv1 = -(vin - vout) / 1000;
    lines.push(" " + i + "\\t" + t.toExponential(12));
    lines.push("\\t" + vin.toExponential(12));
    lines.push("\\t" + vout.toExponential(12));
    lines.push("\\t" + iv1.toExponential(12));
    lines.push("");
  }
  writeFileSync(rawPath, lines.join("\\n") + "\\n", "utf8");
  console.log("Note: SPICE_ASCIIRAWFILE=" + (process.env.SPICE_ASCIIRAWFILE || ""));
  process.exit(0);
} else if (/^\\s*\\.dc\\b/im.test(netlist)) {
  const sweeps = [0, 2.5, 5.0];
  const lines = [
    "Title: " + firstLine,
    "Date: Sun Dec 21 00:00:00 2026",
    "Plotname: DC transfer characteristic",
    "Flags: real",
    "No. Variables: 4",
    "No. Points: " + sweeps.length,
    "Variables:",
    "\\t0\\tv-sweep\\tvoltage",
    "\\t1\\tv(in)\\tvoltage",
    "\\t2\\tout\\tvoltage",
    "\\t3\\tv1#branch\\tcurrent",
    "Values:",
  ];
  for (let i = 0; i < sweeps.length; i++) {
    const vin = sweeps[i];
    const vout = (vin * 1200) / 2200;
    const iv1 = -vin / 2200;
    lines.push(" " + i + "\\t" + vin.toExponential(12));
    lines.push("\\t" + vin.toExponential(12));
    lines.push("\\t" + vout.toExponential(12));
    lines.push("\\t" + iv1.toExponential(12));
    lines.push("");
  }
  writeFileSync(rawPath, lines.join("\\n") + "\\n", "utf8");
  process.exit(0);
} else {
  // .op
  const vout = (5 * 1200) / 2200;
  const iv1 = -5 / 2200;
  const lines = [
    "Title: " + firstLine,
    "Date: Sun Dec 21 00:00:00 2026",
    "Plotname: Operating Point",
    "Flags: real",
    "No. Variables: 3",
    "No. Points: 1",
    "Variables:",
    "\\t0\\tin\\tvoltage",
    "\\t1\\tout\\tvoltage",
    "\\t2\\tv1#branch\\tcurrent",
    "Values:",
    " 0\\t5.000000000000e+00",
    "\\t" + vout.toExponential(12),
    "\\t" + iv1.toExponential(12),
    "",
  ];
  writeFileSync(rawPath, lines.join("\\n") + "\\n", "utf8");
  process.exit(0);
}
`;
}

before(async () => {
  mockDir = await mkdtemp(join(tmpdir(), "spice-guard-mock-ngspice-"));
  mockCwdLog = join(mockDir, "last-cwd.txt");
  mockSpawnLog = join(mockDir, "spawns.log");
  const mockScriptPath = join(mockDir, "mock-ngspice.mjs");
  await writeFile(mockScriptPath, buildMockNgspiceScript(mockCwdLog, mockSpawnLog), "utf8");

  if (process.platform === "win32") {
    mockExecutable = join(mockDir, "ngspice.cmd");
    await writeFile(
      mockExecutable,
      `@echo off\r\n"${process.execPath}" "${mockScriptPath}" %*\r\n`,
      "utf8"
    );
  } else {
    mockExecutable = mockScriptPath;
    await chmod(mockExecutable, 0o755);
  }

  wasmSolver = new WasmSpiceSolver({ defaultTimeoutMs: 10_000 });
  nativeSolver = createNativeNgspiceSolver({
    binaryPath: mockExecutable,
    defaultTimeoutMs: 10_000,
  });
});

after(async () => {
  await nativeSolver?.dispose();
  await wasmSolver?.dispose();
  if (mockDir) {
    await rm(mockDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("probeNativeNgspice resolves option and env binaries and degrades gracefully when missing", async () => {
  const okStatus = await probeNativeNgspice({
    binaryPath: mockExecutable,
    timeoutMs: 10_000,
  });
  assert.equal(
    okStatus.available,
    true,
    `Expected mock ngspice option probe to succeed (error=${okStatus.error ?? "none"})`
  );
  assert.equal(okStatus.source, "option");
  assert.equal(okStatus.version, "ngspice-43.2");
  assert.ok(okStatus.executable);

  const missingPath = join(mockDir, "does-not-exist-ngspice.exe");
  const missingStatus = await probeNativeNgspice({ binaryPath: missingPath });
  assert.equal(missingStatus.available, false);
  assert.equal(missingStatus.source, "option");
  assert.ok(missingStatus.error && missingStatus.error.length > 0);

  const missingSolver = createNativeNgspiceSolver({ binaryPath: missingPath });
  await assert.rejects(
    () => missingSolver.init(1000),
    (err: unknown) =>
      err instanceof SpiceSimulationError &&
      err.code === "SOLVER_ERROR" &&
      /not found/i.test(err.message) &&
      err.errors.length > 0
  );
  assert.equal(missingSolver.isReady(), false);

  const prevEnv = process.env.NGSPICE_BIN;
  try {
    process.env.NGSPICE_BIN = mockExecutable;
    const envStatus = await probeNativeNgspice({ timeoutMs: 10_000 });
    assert.equal(
      envStatus.available,
      true,
      `Expected mock ngspice NGSPICE_BIN probe to succeed (error=${envStatus.error ?? "none"})`
    );
    assert.equal(envStatus.source, "env");
    assert.equal(envStatus.version, "ngspice-43.2");
  } finally {
    if (prevEnv === undefined) {
      delete process.env.NGSPICE_BIN;
    } else {
      process.env.NGSPICE_BIN = prevEnv;
    }
  }
});

test("NativeNgspiceSolver executes .tran, .op, .dc, and .ac ASCII rawfiles with normalized variable names", async () => {
  await nativeSolver.init();
  assert.equal(nativeSolver.isReady(), true);
  assert.ok(nativeSolver.getInitInfo().includes("ngspice-43.2"));

  // .tran
  const tranRes = await nativeSolver.run(RC_TRAN_NETLIST);
  assert.equal(tranRes.analysis, "tran");
  assert.equal(tranRes.dataType, "real");
  assert.equal(tranRes.numPoints, 51);
  assert.ok(tranRes.info.includes("SPICE_ASCIIRAWFILE=1"));
  assert.ok(findVariable(tranRes, "time"));
  assert.ok(findVariable(tranRes, "v(in)"));
  assert.ok(findVariable(tranRes, "v(out)"));
  assert.ok(findVariable(tranRes, "i(v1)"));
  const vOutEnd = findVariable(tranRes, "v(out)")?.values[50];
  assert.ok(vOutEnd !== undefined && Math.abs(vOutEnd - 5 * (1 - Math.exp(-5))) < 1e-9);

  // .op and .dc concurrently (exercises serialized queue)
  const [opRes, dcRes] = await Promise.all([
    nativeSolver.run(DIVIDER_OP_NETLIST),
    nativeSolver.run(DIVIDER_DC_NETLIST),
  ]);
  assert.equal(opRes.analysis, "op");
  assert.equal(opRes.dataType, "real");
  assert.equal(opRes.numPoints, 1);
  const opVout = findVariable(opRes, "v(out)")?.values[0];
  assert.ok(opVout !== undefined && Math.abs(opVout - (5 * 1200) / 2200) < 1e-9);

  assert.equal(dcRes.analysis, "dc");
  assert.equal(dcRes.dataType, "real");
  assert.equal(dcRes.numPoints, 3);
  assert.ok(findVariable(dcRes, "v(v-sweep)"));
  const dcVout = findVariable(dcRes, "v(out)")?.values[2];
  assert.ok(dcVout !== undefined && Math.abs(dcVout - (5 * 1200) / 2200) < 1e-9);

  // .ac complex
  const acRes = await nativeSolver.run(RC_AC_NETLIST);
  assert.equal(acRes.analysis, "ac");
  assert.equal(acRes.dataType, "complex");
  assert.equal(acRes.numPoints, 49);
  const freqVar = findVariable(acRes, "frequency");
  const outAcVar = findVariable(acRes, "v(out)");
  assert.ok(freqVar && freqVar.type === "frequency");
  assert.ok(outAcVar && outAcVar.type === "voltage");
  const at1k = outAcVar.values[24]!;
  assert.ok(Math.abs(Math.hypot(at1k.real, at1k.img) - Math.SQRT1_2) < 1e-9);
  const phase1kDeg = (Math.atan2(at1k.img, at1k.real) * 180) / Math.PI;
  assert.ok(Math.abs(phase1kDeg - -45) < 1e-6);

  // Non-zero exit / fatal ngspice error -> SOLVER_ERROR
  await assert.rejects(
    () => nativeSolver.run(FAIL_NETLIST),
    (err: unknown) =>
      err instanceof SpiceSimulationError &&
      err.code === "SOLVER_ERROR" &&
      err.errors.some((line) => /unknown subckt/i.test(line))
  );
});

test("parseNgspiceRawFile parses binary little-endian float64 real and complex rawfiles with CRLF and byteOffset", () => {
  // Real binary rawfile with CRLF header and non-zero Buffer byteOffset
  const realHeader = [
    "Title: binary real tran",
    "Plotname: Transient Analysis",
    "Flags: real",
    "No. Variables: 3",
    "No. Points: 2",
    "Variables:",
    "\t0\ttime\ttime",
    "\t1\tout\tvoltage",
    "\t2\tcustom_flag\tnotype",
    "Binary:",
    "",
  ].join("\r\n");
  const realHeaderBytes = Buffer.from(realHeader, "utf8");
  const realPayload = Buffer.alloc(2 * 3 * 8);
  const realSamples = [0.0, 0.0, 1.0, 0.001, 3.16060279, 2.0];
  realSamples.forEach((val, idx) => realPayload.writeDoubleLE(val, idx * 8));

  const padded = Buffer.concat([Buffer.from("PADDING"), realHeaderBytes, realPayload]);
  const sliced = padded.subarray(7);
  const parsedReal = parseNgspiceRawFile(sliced, "tran");
  assert.equal(parsedReal.dataType, "real");
  assert.equal(parsedReal.analysis, "tran");
  assert.equal(parsedReal.numVariables, 3);
  assert.equal(parsedReal.numPoints, 2);
  assert.deepEqual(parsedReal.variableNames, ["time", "v(out)", "custom_flag"]);
  assert.equal(findVariable(parsedReal, "custom_flag")?.type, "notype");
  assert.ok(Math.abs(findVariable(parsedReal, "v(out)")!.values[1]! - 3.16060279) < 1e-12);

  // Complex binary rawfile
  const complexHeader = [
    "Title: binary complex ac",
    "Plotname: AC Analysis",
    "Flags: complex",
    "No. Variables: 3",
    "No. Points: 2",
    "Variables:",
    "\t0\tfrequency\tfrequency grid=3",
    "\t1\tout\tvoltage",
    "\t2\tv1#branch\tcurrent",
    "Binary:",
    "",
  ].join("\n");
  const complexHeaderBytes = Buffer.from(complexHeader, "utf8");
  const complexPayload = Buffer.alloc(2 * 3 * 16);
  const complexDoubles = [
    10, 0, 0.9999, -0.01, -1e-7, -1e-5,
    1000, 0, 0.5, -0.5, -5e-4, -5e-4,
  ];
  complexDoubles.forEach((val, idx) => complexPayload.writeDoubleLE(val, idx * 8));

  const parsedComplex = parseNgspiceRawFile(
    Buffer.concat([complexHeaderBytes, complexPayload])
  );
  assert.equal(parsedComplex.dataType, "complex");
  assert.equal(parsedComplex.analysis, "ac");
  assert.deepEqual(parsedComplex.variableNames, ["frequency", "v(out)", "i(v1)"]);
  const outComplex = findVariable(parsedComplex, "v(out)");
  assert.ok(outComplex);
  assert.equal(outComplex.values[1]!.real, 0.5);
  assert.equal(outComplex.values[1]!.img, -0.5);

  // Truncated binary rawfile rejects with SOLVER_ERROR
  assert.throws(
    () =>
      parseNgspiceRawFile(
        Buffer.concat([complexHeaderBytes, complexPayload.subarray(0, 16)]),
        "ac"
      ),
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "SOLVER_ERROR"
  );
});

test("blocks invalid netlist before spawning child process", async () => {
  const beforeCount = existsSync(mockSpawnLog)
    ? (await readFile(mockSpawnLog, "utf8")).split("\n").filter(Boolean).length
    : 0;

  await assert.rejects(
    () => nativeSolver.run("Missing end directive\nV1 in 0 DC 5\nR1 in 0 1k\n.op"),
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "INVALID_NETLIST"
  );

  await assert.rejects(
    () =>
      nativeSolver.run(
        "Forbidden control block\nV1 in 0 DC 5\nR1 in 0 1k\n.control\nrun\n.endc\n.op\n.end"
      ),
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "INVALID_NETLIST"
  );

  const afterCount = existsSync(mockSpawnLog)
    ? (await readFile(mockSpawnLog, "utf8")).split("\n").filter(Boolean).length
    : 0;
  assert.equal(afterCount, beforeCount, "Invalid netlist must never spawn ngspice");
});

test("enforces timeoutMs hard-kill and deletes temporary directory with zero leaks", async () => {
  await nativeSolver.init();

  const startedAt = performance.now();
  await assert.rejects(
    () => nativeSolver.run(HANG_NETLIST, { timeoutMs: 200 }),
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "RUN_TIMEOUT"
  );
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 6000, `Expected RUN_TIMEOUT quickly, took ${elapsedMs.toFixed(1)}ms`);

  const leakedTempDir = (await readFile(mockCwdLog, "utf8")).trim();
  assert.ok(
    basename(leakedTempDir).startsWith("spice-guard-ngspice-"),
    `Expected isolated temp dir name, got ${leakedTempDir}`
  );
  assert.equal(
    existsSync(leakedTempDir),
    false,
    `Temporary directory was not cleaned up after timeout: ${leakedTempDir}`
  );

  // Confirm immediate recovery after timeout
  const recovered = await nativeSolver.run(DIVIDER_OP_NETLIST);
  assert.equal(recovered.dataType, "real");
  assert.equal(recovered.numPoints, 1);
});

test("supports pre-aborted and mid-flight AbortSignal cancellation and deletes temp directory", async () => {
  const preAborted = new AbortController();
  preAborted.abort("already-cancelled");
  await assert.rejects(
    () => nativeSolver.run(DIVIDER_OP_NETLIST, { signal: preAborted.signal }),
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "CANCELLED"
  );

  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort("mid-flight-stop"), 150);
  const startedAt = performance.now();
  try {
    await assert.rejects(
      () =>
        nativeSolver.run(HANG_NETLIST, {
          signal: controller.signal,
          timeoutMs: 10_000,
        }),
      (err: unknown) => err instanceof SpiceSimulationError && err.code === "CANCELLED"
    );
  } finally {
    clearTimeout(abortTimer);
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 6000, `Expected mid-flight abort quickly, took ${elapsedMs.toFixed(1)}ms`);

  const abortedTempDir = (await readFile(mockCwdLog, "utf8")).trim();
  assert.ok(basename(abortedTempDir).startsWith("spice-guard-ngspice-"));
  assert.equal(
    existsSync(abortedTempDir),
    false,
    `Temporary directory was not cleaned up after AbortSignal: ${abortedTempDir}`
  );
});

test("compareSimulationResults validates real WasmSpiceSolver RC .tran and .ac against NativeNgspiceSolver output", async () => {
  // 1. Transient RC step (WASM adaptive grid vs Native 51-point uniform grid)
  const [wasmTran, nativeTran] = await Promise.all([
    wasmSolver.run(RC_TRAN_NETLIST),
    nativeSolver.run(RC_TRAN_NETLIST),
  ]);
  assert.notEqual(wasmTran.numPoints, nativeTran.numPoints);

  const tranMatch = compareSimulationResults(wasmTran, nativeTran, {
    variables: ["v(out)"],
    absTolerance: 0.03,
    relTolerance: 0.02,
  });
  assert.equal(tranMatch.passed, true, `Expected tran cross-comparison to pass: ${JSON.stringify(tranMatch)}`);
  assert.equal(tranMatch.comparedCount, 1);
  assert.equal(tranMatch.failedCount, 0);
  assert.ok(tranMatch.variables[0]!.pointCount > 50);

  // Perturbed transient candidate must fail tolerance check
  assert.equal(nativeTran.dataType, "real");
  const perturbedTran: SpiceSimulationResult = {
    ...nativeTran,
    data: nativeTran.data.map((v) =>
      v.name === "v(out)" ? { ...v, values: v.values.map((val) => val + 0.5) } : v
    ),
  };
  const tranFail = compareSimulationResults(wasmTran, perturbedTran, {
    variables: ["v(out)"],
    absTolerance: 0.03,
    relTolerance: 0.02,
  });
  assert.equal(tranFail.passed, false);
  assert.equal(tranFail.failedCount, 1);
  assert.ok(tranFail.maxAbsError >= 0.45);

  // 2. Complex AC RC low-pass (WASM 20 pts/dec vs Native 12 pts/dec with log-frequency interpolation)
  const [wasmAc, nativeAc] = await Promise.all([
    wasmSolver.run(RC_AC_NETLIST),
    nativeSolver.run(RC_AC_NETLIST),
  ]);
  assert.notEqual(wasmAc.numPoints, nativeAc.numPoints);

  const acMatch = compareSimulationResults(wasmAc, nativeAc, {
    variables: ["v(out)"],
    absTolerance: 0.01,
    relTolerance: 0.02,
  });
  assert.equal(acMatch.passed, true, `Expected AC cross-comparison to pass: ${JSON.stringify(acMatch)}`);
  assert.equal(acMatch.dataType, "complex");
  assert.equal(acMatch.comparedCount, 1);
  assert.ok(acMatch.variables[0]!.pointCount > 20);

  // Perturbed AC candidate must fail tolerance check
  assert.equal(nativeAc.dataType, "complex");
  const perturbedAc: SpiceSimulationResult = {
    ...nativeAc,
    data: nativeAc.data.map((v) =>
      v.name === "v(out)"
        ? { ...v, values: v.values.map((c) => ({ real: c.real + 0.25, img: c.img })) }
        : v
    ),
  };
  const acFail = compareSimulationResults(wasmAc, perturbedAc, {
    variables: ["v(out)"],
    absTolerance: 0.01,
    relTolerance: 0.02,
  });
  assert.equal(acFail.passed, false);
  assert.equal(acFail.failedCount, 1);
  assert.ok(acFail.maxAbsError >= 0.2);

  // Verify dispose resets ready state cleanly
  await nativeSolver.dispose();
  assert.equal(nativeSolver.isReady(), false);
  assert.equal(nativeSolver.getInitInfo(), "");
});
