import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  SolverPool,
  SpiceSimulationError,
  analyzeProject,
  computeNetlistCacheKey,
  getDefaultCliConcurrency,
  type AnalysisResult,
  type SimSpec,
  type SpiceRunOptions,
  type SpiceSimulationResult,
  type SpiceSolver,
} from "../../src/index.js";
import { createRcLowpassProject } from "../helpers/golden-projects.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");

const SAMPLE_TRAN_BODY = [
  "V1 in 0 PULSE(0 5 0 1u 1u 10m 20m)",
  "R1 in out 1k",
  "C1 out 0 1u",
  ".tran 0.1m 5m uic",
  ".end",
].join("\n");

function makeRealResult(
  vout = 2.5,
  header = "mock-real",
  numPoints = 2
): SpiceSimulationResult {
  const timeValues = Array.from({ length: numPoints }, (_, i) => (i / Math.max(1, numPoints - 1)) * 0.005);
  const outValues = Array.from({ length: numPoints }, (_, i) => (i === 0 ? 0 : vout));
  return {
    header,
    analysis: "tran",
    dataType: "real",
    numVariables: 2,
    numPoints,
    variableNames: ["time", "v(out)"],
    data: [
      { name: "time", type: "time", values: timeValues },
      { name: "v(out)", type: "voltage", values: outValues },
    ],
    info: "ok",
    errors: [],
    durationMs: 1.5,
  };
}

function makeComplexResult(real = 0.707, img = -0.707): SpiceSimulationResult {
  return {
    header: "mock-complex",
    analysis: "ac",
    dataType: "complex",
    numVariables: 2,
    numPoints: 1,
    variableNames: ["frequency", "v(out)"],
    data: [
      { name: "frequency", type: "frequency", values: [{ real: 1000, img: 0 }] },
      { name: "v(out)", type: "voltage", values: [{ real, img }] },
    ],
    info: "ok",
    errors: [],
    durationMs: 2.0,
  };
}

function createMockSolver(
  runImpl: (netlist: string, options?: SpiceRunOptions) => Promise<SpiceSimulationResult>
): SpiceSolver {
  return {
    async init() {},
    isReady: () => true,
    getInitInfo: () => "mock",
    async dispose() {},
    run: runImpl,
  };
}

test("computeNetlistCacheKey: title invariance, safe line-0 directive/single-line guard, and option isolation", () => {
  const netA = `Project [nominal]\n${SAMPLE_TRAN_BODY}\n`;
  const netB = `Project [sens-replay-1-R1-1]\r\n${SAMPLE_TRAN_BODY.replace(/\n/g, "\r\n")}\r\n\r\n   \r\n`;
  const netDifferentBody = `Project [nominal]\n${SAMPLE_TRAN_BODY.replace("1k", "2k")}\n`;

  assert.equal(computeNetlistCacheKey(netA), computeNetlistCacheKey(netB));
  assert.notEqual(computeNetlistCacheKey(netA), computeNetlistCacheKey(netDifferentBody));

  // Guard: line 0 starting with a SPICE '.' directive MUST NEVER be stripped
  const directiveA = `.param RVAL=1k\nV1 in 0 5\nR1 in 0 {RVAL}\n.op\n.end\n`;
  const directiveB = `.param RVAL=2k\nV1 in 0 5\nR1 in 0 {RVAL}\n.op\n.end\n`;
  assert.notEqual(computeNetlistCacheKey(directiveA), computeNetlistCacheKey(directiveB));

  const tranDirA = `.tran 0.1m 5m\nR1 in 0 1k\n.end`;
  const tranDirB = `.tran 0.2m 5m\nR1 in 0 1k\n.end`;
  assert.notEqual(computeNetlistCacheKey(tranDirA), computeNetlistCacheKey(tranDirB));

  // Guard: single-line snippets MUST NEVER be stripped into identical empty bodies
  assert.notEqual(computeNetlistCacheKey("R1 in 0 1k"), computeNetlistCacheKey("R1 in 0 2k"));
  assert.notEqual(
    computeNetlistCacheKey("R1 in 0 1k\n\n"),
    computeNetlistCacheKey("R1 in 0 2k\n\n")
  );

  // Option-flag isolation: allowControl & allowExternalDirectives must change key
  const keyDefault = computeNetlistCacheKey(netA);
  const keyFalseFlags = computeNetlistCacheKey(netA, {
    allowControl: false,
    allowExternalDirectives: false,
  });
  const keyControl = computeNetlistCacheKey(netA, { allowControl: true });
  const keyExternal = computeNetlistCacheKey(netA, { allowExternalDirectives: true });
  const keyBoth = computeNetlistCacheKey(netA, {
    allowControl: true,
    allowExternalDirectives: true,
  });

  assert.equal(keyDefault, keyFalseFlags);
  assert.notEqual(keyDefault, keyControl);
  assert.notEqual(keyDefault, keyExternal);
  assert.notEqual(keyDefault, keyBoth);
  assert.notEqual(keyControl, keyExternal);
  assert.notEqual(keyControl, keyBoth);
});

test("SolverPool: title-line hit, different netlist non-collision, per-instance isolation, and enableCache=false", async () => {
  let rawRuns = 0;
  const poolA = new SolverPool({
    concurrency: 2,
    solverFactory: () =>
      createMockSolver(async (netlist) => {
        rawRuns += 1;
        return makeRealResult(netlist.includes("2k") ? 1.1 : 3.3);
      }),
  });
  const poolB = new SolverPool({
    concurrency: 1,
    solverFactory: () =>
      createMockSolver(async () => {
        rawRuns += 1;
        return makeRealResult(3.3);
      }),
  });
  const uncachedPool = new SolverPool({
    concurrency: 1,
    enableCache: false,
    solverFactory: () =>
      createMockSolver(async () => {
        rawRuns += 1;
        return makeRealResult(3.3);
      }),
  });

  try {
    const net1 = `Proj [nominal]\n${SAMPLE_TRAN_BODY}\n`;
    const net2 = `Proj [corner-001]\r\n${SAMPLE_TRAN_BODY.replace(/\n/g, "\r\n")}\r\n\r\n`;
    const net3 = `Proj [nominal]\n${SAMPLE_TRAN_BODY.replace("1k", "2k")}\n`;

    const r1 = await poolA.run(net1);
    const r2 = await poolA.run(net2);
    assert.deepEqual(r1, r2);
    assert.equal(poolA.getStats().solverCalls, 1);
    assert.equal(poolA.getStats().cacheHits, 1);
    assert.equal(poolA.getStats().cacheMisses, 1);

    // Different effective netlist must never falsely hit
    const r3 = await poolA.run(net3);
    assert.equal(r3.dataType, "real");
    assert.equal(r3.data[1]?.values[1], 1.1);
    assert.equal(poolA.getStats().solverCalls, 2);
    assert.equal(poolA.getStats().cacheMisses, 2);

    // Changing allowControl misses cache even on identical body
    await poolA.run(net1, { allowControl: true });
    assert.equal(poolA.getStats().solverCalls, 3);
    assert.equal(poolA.getStats().cacheMisses, 3);

    // Session-scoped: separate pool instance never shares cache
    await poolB.run(net1);
    assert.equal(poolB.getStats().solverCalls, 1);
    assert.equal(poolB.getStats().cacheHits, 0);

    // enableCache: false bypasses cache on identical netlist
    await uncachedPool.run(net1);
    await uncachedPool.run(net2);
    assert.equal(uncachedPool.getStats().solverCalls, 2);
    assert.equal(uncachedPool.getStats().cacheHits, 0);
    assert.equal(uncachedPool.getStats().cacheMisses, 0);
    assert.equal(rawRuns, 6);
  } finally {
    await Promise.all([poolA.dispose(), poolB.dispose(), uncachedPool.dispose()]);
  }
});

test("SolverPool: error, timeout, cancel, and abnormal results never cache and always release slot", async () => {
  let attempt = 0;
  const pool = new SolverPool({
    concurrency: 1,
    solverFactory: () =>
      createMockSolver(async (_netlist, opts) => {
        attempt += 1;
        if (attempt === 1) {
          throw new SpiceSimulationError("SOLVER_ERROR", "Transient solver failure");
        }
        if (attempt === 2) {
          throw new SpiceSimulationError("RUN_TIMEOUT", "Simulated timeout");
        }
        if (attempt === 3) {
          return await new Promise<SpiceSimulationResult>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              "abort",
              () => reject(new SpiceSimulationError("CANCELLED", "Aborted mid-run")),
              { once: true }
            );
          });
        }
        if (attempt === 4) {
          // Abnormal result containing NaN must not be cached
          return makeRealResult(Number.NaN);
        }
        if (attempt === 5) {
          // Abnormal empty result (numPoints = 0) must not be cached
          return {
            header: "empty",
            analysis: "tran",
            dataType: "real",
            numVariables: 1,
            numPoints: 0,
            variableNames: ["time"],
            data: [{ name: "time", type: "time", values: [] }],
            info: "",
            errors: [],
            durationMs: 1,
          };
        }
        return makeRealResult(4.2);
      }),
  });

  try {
    const net = `Proj [case]\n${SAMPLE_TRAN_BODY}\n`;

    await assert.rejects(
      () => pool.run(net),
      (err: unknown) => err instanceof SpiceSimulationError && err.code === "SOLVER_ERROR"
    );
    await assert.rejects(
      () => pool.run(net, { timeoutMs: 25 }),
      (err: unknown) => err instanceof SpiceSimulationError && err.code === "RUN_TIMEOUT"
    );

    const abortController = new AbortController();
    const cancelPromise = pool.run(net, { signal: abortController.signal });
    await new Promise((r) => setTimeout(r, 15));
    abortController.abort();
    await assert.rejects(
      () => cancelPromise,
      (err: unknown) => err instanceof SpiceSimulationError && err.code === "CANCELLED"
    );

    const nanRes = await pool.run(net);
    assert.equal(nanRes.dataType, "real");
    assert.ok(Number.isNaN(nanRes.data[1]?.values[1]));
    assert.equal(pool.getStats().cacheEntries, 0);

    const emptyRes = await pool.run(net);
    assert.equal(emptyRes.numPoints, 0);
    assert.equal(pool.getStats().cacheEntries, 0);

    // 6th attempt must still acquire the single slot cleanly, succeed & cache; 7th hits cache
    const ok1 = await pool.run(net);
    const ok2 = await pool.run(net);
    assert.equal(ok1.dataType, "real");
    assert.equal(ok1.data[1]?.values[1], 4.2);
    assert.deepEqual(ok2, ok1);
    assert.equal(pool.getStats().solverCalls, 6);
    assert.equal(pool.getStats().cacheHits, 1);
    assert.equal(pool.getStats().cacheMisses, 6);
    assert.equal(pool.getStats().cacheEntries, 1);
  } finally {
    await pool.dispose();
  }
});

test("SolverPool: concurrent in-flight dedup and single-caller abort safety", async () => {
  let rawRuns = 0;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const secondGate = new Promise<void>((r) => {
    releaseSecond = r;
  });

  const pool = new SolverPool({
    concurrency: 2,
    solverFactory: () =>
      createMockSolver(async (netlist) => {
        rawRuns += 1;
        if (netlist.includes("1k")) {
          await firstGate;
          return makeRealResult(1.25);
        }
        await secondGate;
        return makeRealResult(2.75);
      }),
  });

  try {
    // 1. 3 concurrent callers with different titles but identical body coalesce to 1 solver call
    const p1 = pool.run(`Proj [c1]\n${SAMPLE_TRAN_BODY}\n`);
    const p2 = pool.run(`Proj [c2]\n${SAMPLE_TRAN_BODY}\n`);
    const p3 = pool.run(`Proj [c3]\n${SAMPLE_TRAN_BODY}\n`);
    await new Promise((r) => setTimeout(r, 15));
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.deepEqual(r1, r2);
    assert.deepEqual(r2, r3);
    assert.equal(rawRuns, 1);
    assert.equal(pool.getStats().solverCalls, 1);
    assert.equal(pool.getStats().cacheHits, 2);
    assert.equal(pool.getStats().cacheMisses, 1);

    // 2. Two concurrent callers on a new key: aborting caller A rejects ONLY A; caller B succeeds & caches
    const altBody = SAMPLE_TRAN_BODY.replace("1k", "4.7k");
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = pool.run(`Proj [a]\n${altBody}\n`, { signal: ctrlA.signal });
    const pB = pool.run(`Proj [b]\n${altBody}\n`, { signal: ctrlB.signal });
    await new Promise((r) => setTimeout(r, 15));

    ctrlA.abort();
    await assert.rejects(
      () => pA,
      (err: unknown) => err instanceof SpiceSimulationError && err.code === "CANCELLED"
    );

    releaseSecond();
    const resB = await pB;
    assert.equal(resB.dataType, "real");
    assert.equal(resB.data[1]?.values[1], 2.75);
    assert.equal(rawRuns, 2);

    // Subsequent call hits cache populated by surviving caller B
    const resC = await pool.run(`Proj [c]\n${altBody}\n`);
    assert.deepEqual(resC, resB);
    assert.equal(rawRuns, 2);
  } finally {
    await pool.dispose();
  }
});

test("SolverPool: bounded LRU eviction enforces maxCacheEntries and maxCacheBytes", async () => {
  // 1. Entry-cap LRU order check
  const entryPool = new SolverPool({
    concurrency: 1,
    maxCacheEntries: 2,
    solverFactory: () =>
      createMockSolver(async (netlist) => {
        const match = netlist.match(/R1 in out (\d+)k/);
        return makeRealResult(Number(match?.[1] ?? "1"));
      }),
  });

  try {
    const net1 = `Proj [1]\n${SAMPLE_TRAN_BODY.replace("1k", "1k")}\n`;
    const net2 = `Proj [2]\n${SAMPLE_TRAN_BODY.replace("1k", "2k")}\n`;
    const net3 = `Proj [3]\n${SAMPLE_TRAN_BODY.replace("1k", "3k")}\n`;

    await entryPool.run(net1); // cache: [net1]
    await entryPool.run(net2); // cache: [net1, net2]
    await entryPool.run(net1); // hit net1 -> LRU order becomes [net2, net1]
    await entryPool.run(net3); // evicts net2 -> cache: [net1, net3]

    const afterEvict = entryPool.getStats();
    assert.equal(afterEvict.cacheEntries, 2);
    assert.equal(afterEvict.cacheEvictions, 1);
    assert.equal(afterEvict.solverCalls, 3);
    assert.equal(afterEvict.cacheHits, 1);

    // net1 must still hit; net2 was evicted and must miss
    await entryPool.run(net1);
    assert.equal(entryPool.getStats().cacheHits, 2);
    assert.equal(entryPool.getStats().solverCalls, 3);

    await entryPool.run(net2);
    assert.equal(entryPool.getStats().solverCalls, 4);
    assert.equal(entryPool.getStats().cacheEvictions, 2);
    assert.equal(entryPool.getStats().cacheEntries, 2);
  } finally {
    await entryPool.dispose();
  }

  // 2. Byte-cap LRU budget enforcement + oversized entry safe skip
  const byteBudget = 4000;
  const bytePool = new SolverPool({
    concurrency: 1,
    maxCacheEntries: 100,
    maxCacheBytes: byteBudget,
    solverFactory: () =>
      createMockSolver(async (netlist) => {
        if (netlist.includes("999k")) {
          return makeRealResult(4.5, "oversized", 500); // > 8 KB, exceeds 4 KB budget
        }
        return makeRealResult(2.5, "medium", 100); // ~2 KB each
      }),
  });

  try {
    for (let i = 1; i <= 5; i++) {
      await bytePool.run(`Proj [b${i}]\n${SAMPLE_TRAN_BODY.replace("1k", `${i}k`)}\n`);
      const st = bytePool.getStats();
      assert.ok(
        st.cacheBytes <= byteBudget,
        `Cache bytes (${st.cacheBytes}) exceeded budget (${byteBudget})`
      );
    }
    const statsBeforeOversized = bytePool.getStats();
    assert.ok(statsBeforeOversized.cacheEvictions >= 3);
    assert.ok(statsBeforeOversized.cacheEntries >= 1);

    // Oversized entry is returned cleanly without evicting warm entries or exceeding budget
    const big = await bytePool.run(`Proj [big]\n${SAMPLE_TRAN_BODY.replace("1k", "999k")}\n`);
    assert.equal(big.numPoints, 500);
    assert.equal(bytePool.getStats().cacheEntries, statsBeforeOversized.cacheEntries);
    assert.ok(bytePool.getStats().cacheBytes <= byteBudget);
  } finally {
    await bytePool.dispose();
  }
});

test("SolverPool: returned-value mutation isolation for real and complex results", async () => {
  const realSeed = makeRealResult(3.0);
  const complexSeed = makeComplexResult(0.5, -0.5);
  const pool = new SolverPool({
    concurrency: 1,
    solverFactory: () =>
      createMockSolver(async (netlist) => (netlist.includes(".ac") ? complexSeed : realSeed)),
  });

  try {
    const realNet = `Proj [real]\n${SAMPLE_TRAN_BODY}\n`;
    const acNet = [
      "Proj [ac]",
      "V1 in 0 AC 1",
      "R1 in out 1k",
      "C1 out 0 1u",
      ".ac dec 10 1 1k",
      ".end",
    ].join("\n");

    const r1 = await pool.run(realNet);
    assert.equal(r1.dataType, "real");
    r1.variableNames.push("hacked");
    r1.errors.push("fake-err");
    r1.data[1]!.values[1] = -999;
    if (realSeed.dataType === "real") {
      realSeed.data[1]!.values[1] = -888;
    }

    const r2 = await pool.run(realNet);
    assert.equal(r2.dataType, "real");
    assert.deepEqual(r2.variableNames, ["time", "v(out)"]);
    assert.deepEqual(r2.errors, []);
    assert.equal(r2.data[1]?.values[1], 3.0);

    const c1 = await pool.run(acNet);
    assert.equal(c1.dataType, "complex");
    c1.data[1]!.values[0]!.real = 12345;
    c1.data[1]!.values[0]!.img = -12345;
    if (complexSeed.dataType === "complex") {
      complexSeed.data[1]!.values[0]!.real = 99999;
    }

    const c2 = await pool.run(acNet);
    assert.equal(c2.dataType, "complex");
    assert.deepEqual(c2.data[1]?.values[0], { real: 0.5, img: -0.5 });
  } finally {
    await pool.dispose();
  }
});

test("SolverPool: dispose() cleanly rejects queued acquire() waiters and in-flight run() callers with CANCELLED", async () => {
  const pool = new SolverPool({
    concurrency: 1,
    solverFactory: () =>
      createMockSolver(
        async (_netlist, opts) =>
          await new Promise<SpiceSimulationResult>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              "abort",
              () => reject(new SpiceSimulationError("CANCELLED", "Disposed")),
              { once: true }
            );
          })
      ),
  });

  const held = await pool.acquire();
  const queuedAcquire = pool.acquire();
  const queuedRun = pool.run(`Proj [q]\n${SAMPLE_TRAN_BODY}\n`);

  await pool.dispose();

  await assert.rejects(
    () => queuedAcquire,
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "CANCELLED"
  );
  await assert.rejects(
    () => queuedRun,
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "CANCELLED"
  );
  await assert.rejects(
    () => pool.acquire(),
    (err: unknown) => err instanceof SpiceSimulationError && err.code === "CANCELLED"
  );
  pool.release(held);
  assert.equal(pool.getStats().solverCalls, 0);
  assert.equal(pool.getStats().cacheHits, 0);
  assert.equal(pool.getStats().cacheEntries, 0);
  assert.equal(pool.getStats().cacheBytes, 0);
});

test("getDefaultCliConcurrency and RunManifest schema optional properties contract", () => {
  const expected = Math.min(4, Math.max(1, availableParallelism() - 1));
  assert.equal(getDefaultCliConcurrency(), expected);
  assert.ok(expected >= 1 && expected <= 4);

  const schemaPath = resolve(REPO_ROOT, "schemas", "result.v1.schema.json");
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
    $defs: {
      runManifest: {
        additionalProperties: boolean;
        required: string[];
        properties: Record<string, unknown>;
      };
    };
  };
  const rmDef = schema.$defs.runManifest;
  assert.equal(rmDef.additionalProperties, false);
  for (const field of ["cacheHits", "cacheMisses", "phaseTimingsMs"]) {
    assert.ok(field in rmDef.properties, `Missing optional property "${field}" in runManifest schema`);
    assert.equal(
      rmDef.required.includes(field),
      false,
      `Property "${field}" must remain optional in runManifest schema`
    );
  }
});

test("Case independence after cache hit: distinct Case IDs, metrics, diagnostic attribution, and waveforms", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "sg-cache-independence-"));
  try {
    const fixture = await createRcLowpassProject(tempDir);

    // 1. Nominal (25C, 1.0x) + Corner (25C, 1.0x) share identical netlist body -> corner hits cache
    //    Yet nominal & corner MUST have distinct Case IDs, independent metrics, and both record waveforms!
    const identicalCornerSpec: SimSpec = {
      ...fixture.spec,
      corners: {
        temperatureC: [25],
        supplyScale: [1.0],
      },
      monteCarlo: undefined,
    };

    const resWave = await analyzeProject(fixture.manifestPath, {
      spec: identicalCornerSpec,
      runSensitivity: false,
      captureWaveforms: true,
    });
    assert.equal(resWave.exitCode, 0);
    assert.equal(resWave.solverCalls, 1, "Expected 1 solver call (corner reuses nominal raw result)");
    assert.equal(resWave.manifest?.cacheHits, 1);
    assert.equal(resWave.manifest?.cacheMisses, 1);
    assert.equal(resWave.nominal?.id, "nominal");
    assert.equal(resWave.corners?.cases.length, 1);
    assert.equal(resWave.corners?.cases[0]?.id, "corner-0001");
    assert.equal(
      resWave.corners?.cases[0]?.limits[0]?.measuredValue,
      resWave.nominal?.limits[0]?.measuredValue
    );
    // Both nominal trace AND corner envelope/worstCorner must be independently captured
    assert.ok(resWave.waveforms && resWave.waveforms.length === 1);
    assert.equal(resWave.waveforms[0]?.nominal?.caseId, "nominal");
    assert.equal(resWave.waveforms[0]?.worstCorner?.caseId, "corner-0001");
    assert.equal(resWave.waveforms[0]?.envelope?.cornerCount, 1);

    // 2. When a limit fails metric extraction at solve time (e.g. oscillation period on a monotonic RC step),
    //    BOTH nominal AND cache-hit corner-0001 must independently emit METRIC_EXTRACTION_FAILED diagnostics
    //    attributed to their own caseId!
    const unextractableMetricSpec: SimSpec = {
      ...identicalCornerSpec,
      limits: [
        ...identicalCornerSpec.limits,
        {
          id: "non-oscillating-period-check",
          probe: "v(OUT)",
          metric: "period",
          min: 0.001,
          unit: "s",
        },
      ],
    };

    const resDiag = await analyzeProject(fixture.manifestPath, {
      spec: unextractableMetricSpec,
      runSensitivity: false,
    });
    assert.equal(resDiag.solverCalls, 1);
    assert.equal(resDiag.manifest?.cacheHits, 1);
    const metricDiags = resDiag.diagnostics.filter((d) => d.code === "METRIC_EXTRACTION_FAILED");
    const diagCaseIds = new Set(metricDiags.map((d) => d.caseId));
    assert.equal(diagCaseIds.has("nominal"), true, "Expected nominal METRIC_EXTRACTION_FAILED");
    assert.equal(diagCaseIds.has("corner-0001"), true, "Expected corner-0001 METRIC_EXTRACTION_FAILED");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Real WASM I04 determinism across concurrency 1, 2, 4 (cache ON vs OFF) + SDK vs CLI default & override", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "sg-solver-pool-i04-"));
  try {
    const fixture = await createRcLowpassProject(tempDir);

    // 1. SDK default concurrency remains 1; cache hits replay confirmation cleanly
    const runC1Cached = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      mcSamples: 20,
      runSensitivity: true,
    });
    assert.equal(runC1Cached.exitCode, 0);
    assert.equal(runC1Cached.manifest?.concurrency, 1);
    assert.equal(runC1Cached.manifest?.totalSolverCalls, runC1Cached.solverCalls);
    assert.ok((runC1Cached.manifest?.cacheHits ?? 0) >= 1, "Expected OAT/replay cache hit");
    assert.equal(runC1Cached.manifest?.cacheMisses, runC1Cached.solverCalls);
    assert.ok(runC1Cached.manifest?.phaseTimingsMs);
    assert.ok(typeof runC1Cached.manifest.phaseTimingsMs.nominal === "number");
    assert.ok(typeof runC1Cached.manifest.phaseTimingsMs.monteCarlo === "number");
    assert.ok(typeof runC1Cached.manifest.phaseTimingsMs.sensitivity === "number");

    // 2. Compare concurrency 1, 2, 4 (cached) and concurrency 2 (uncached) bit-for-bit on nominal, MC & sensitivity
    const runC2Cached = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      mcSamples: 20,
      concurrency: 2,
      runSensitivity: true,
    });
    const runC4Cached = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      mcSamples: 20,
      concurrency: 4,
      runSensitivity: true,
    });
    const runC2Uncached = await analyzeProject(fixture.manifestPath, {
      specPath: fixture.specPath,
      mcSamples: 20,
      concurrency: 2,
      enableCache: false,
      runSensitivity: true,
    });

    assert.equal(runC2Cached.manifest?.concurrency, 2);
    assert.equal(runC4Cached.manifest?.concurrency, 4);
    assert.equal(runC2Uncached.manifest?.cacheHits, 0);
    assert.ok(
      runC2Cached.solverCalls < runC2Uncached.solverCalls,
      `Expected cached solverCalls (${runC2Cached.solverCalls}) < uncached (${runC2Uncached.solverCalls})`
    );

    const baselineMc = runC1Cached.monteCarlo?.cases ?? [];
    assert.equal(baselineMc.length, 20);
    for (const candidate of [runC2Cached, runC4Cached, runC2Uncached]) {
      assert.equal(candidate.exitCode, 0);
      assert.equal(candidate.manifest?.totalSolverCalls, candidate.solverCalls);
      assert.equal(
        candidate.nominal?.limits[0]?.measuredValue,
        runC1Cached.nominal?.limits[0]?.measuredValue
      );
      assert.deepEqual(
        candidate.sensitivity[0]?.entries.map((e) => ({ ref: e.ref, oatDelta: e.oatDelta })),
        runC1Cached.sensitivity[0]?.entries.map((e) => ({ ref: e.ref, oatDelta: e.oatDelta }))
      );
      assert.equal(
        candidate.sensitivity[0]?.topReplayConfirmation?.confirmed,
        runC1Cached.sensitivity[0]?.topReplayConfirmation?.confirmed
      );
      const cases = candidate.monteCarlo?.cases ?? [];
      assert.equal(cases.length, baselineMc.length);
      for (let i = 0; i < baselineMc.length; i++) {
        assert.equal(cases[i]?.id, baselineMc[i]?.id);
        assert.deepEqual(
          cases[i]?.parameters.componentValues,
          baselineMc[i]?.parameters.componentValues
        );
        assert.equal(
          cases[i]?.limits[0]?.measuredValue,
          baselineMc[i]?.limits[0]?.measuredValue
        );
      }
    }

    // 3. CLI default concurrency without --concurrency uses getDefaultCliConcurrency()
    const cliDefault = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        CLI_ENTRY,
        "analyze",
        fixture.manifestPath,
        "--spec",
        fixture.specPath,
        "--mc-samples",
        "4",
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    assert.equal(cliDefault.status, 0, `CLI stderr: ${cliDefault.stderr}`);
    const parsedDefault = JSON.parse(cliDefault.stdout) as AnalysisResult;
    assert.equal(parsedDefault.manifest?.concurrency, getDefaultCliConcurrency());
    assert.equal(parsedDefault.manifest?.totalSolverCalls, parsedDefault.solverCalls);

    // 4. Explicit CLI --concurrency 1 ALWAYS takes precedence over default
    const cliExplicit = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        CLI_ENTRY,
        "analyze",
        fixture.manifestPath,
        "--spec",
        fixture.specPath,
        "--mc-samples",
        "4",
        "--concurrency",
        "1",
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    assert.equal(cliExplicit.status, 0, `CLI stderr: ${cliExplicit.stderr}`);
    const parsedExplicit = JSON.parse(cliExplicit.stdout) as AnalysisResult;
    assert.equal(parsedExplicit.manifest?.concurrency, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
