#!/usr/bin/env node
/**
 * Independent Cross-Calibration Benchmark: WASM ngspice vs Native ngspice
 *
 * Usage:
 *   node scripts/verify-native-ngspice.mjs [--out-json <file>] [--out-md <file>] [--require-native] [--wasm-only] [--ngspice <path>] [--timeout <ms>]
 *   node --import tsx scripts/verify-native-ngspice.mjs --src [--wasm-only] [--ngspice <path>]
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");

const GOLDEN_DIVIDER_OP_NETLIST = [
  "Divider Load Max 1200 Ohm (Operating Point)",
  "V1 in 0 DC 5",
  "R1 in out 1k",
  "R2 out 0 1200",
  ".op",
  ".end",
].join("\n");

function printUsage() {
  console.log(`verify-native-ngspice

Usage:
  node scripts/verify-native-ngspice.mjs [options]

Options:
  --out-json <file>   Write structured JSON cross-calibration report
  --out-md <file>     Write Markdown cross-calibration summary report
  --require-native    Exit with code 1 if native ngspice is unavailable
  --wasm-only         Compile and run all 10 benchmarks via WASM solver only (skips native ngspice)
  --ngspice <path>    Explicit path to native ngspice binary
  --timeout <ms>      Per-simulation timeout in milliseconds (default: 30000)
  --src               Load TypeScript sources directly (requires --import tsx)
  -h, --help          Show this help message`);
}

function parseArgs(argv) {
  const opts = {
    outJson: undefined,
    outMd: undefined,
    requireNative: false,
    wasmOnly: false,
    ngspice: undefined,
    timeoutMs: 30_000,
    useSrc: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--help" || tok === "-h") {
      opts.help = true;
    } else if (tok === "--require-native") {
      opts.requireNative = true;
    } else if (tok === "--wasm-only") {
      opts.wasmOnly = true;
    } else if (tok === "--src") {
      opts.useSrc = true;
    } else if (tok === "--out-json") {
      opts.outJson = argv[++i];
    } else if (tok?.startsWith("--out-json=")) {
      opts.outJson = tok.slice("--out-json=".length);
    } else if (tok === "--out-md") {
      opts.outMd = argv[++i];
    } else if (tok?.startsWith("--out-md=")) {
      opts.outMd = tok.slice("--out-md=".length);
    } else if (tok === "--ngspice") {
      opts.ngspice = argv[++i];
    } else if (tok?.startsWith("--ngspice=")) {
      opts.ngspice = tok.slice("--ngspice=".length);
    } else if (tok === "--timeout") {
      const parsed = Number.parseInt(argv[++i] ?? "30000", 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        opts.timeoutMs = parsed;
      }
    } else if (tok?.startsWith("--timeout=")) {
      const parsed = Number.parseInt(tok.slice("--timeout=".length), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        opts.timeoutMs = parsed;
      }
    }
  }

  return opts;
}

async function loadSdk(useSrc) {
  const distIndex = join(REPO_ROOT, "dist", "index.js");
  if (!useSrc && existsSync(distIndex)) {
    try {
      const distSdk = await import(pathToFileURL(distIndex).href);
      if (
        typeof distSdk.WasmSpiceSolver === "function" &&
        typeof distSdk.NativeNgspiceSolver === "function" &&
        typeof distSdk.probeNativeNgspice === "function" &&
        typeof distSdk.compareSimulationResults === "function" &&
        typeof distSdk.parseEprj3Project === "function" &&
        typeof distSdk.compileToNetlist === "function"
      ) {
        return { sdk: distSdk, sdkSource: "dist/index.js" };
      }
    } catch {
      // Fall through to TypeScript source fallback (e.g., running under tsx before build/wiring)
    }
  }

  const srcIndex = join(REPO_ROOT, "src", "index.ts");
  const srcNative = join(REPO_ROOT, "src", "spice", "native-solver.ts");
  const [indexMod, nativeMod] = await Promise.all([
    import(pathToFileURL(srcIndex).href),
    import(pathToFileURL(srcNative).href),
  ]);
  return {
    sdk: { ...indexMod, ...nativeMod },
    sdkSource: "src (tsx fallback)",
  };
}

function compareMetricValues(
  sdk,
  wasmResult,
  nativeResult,
  limits,
  nodeMap,
  absTolerance,
  relTolerance
) {
  if (typeof sdk.extractLimitMetric !== "function" || !Array.isArray(limits) || limits.length === 0) {
    return [];
  }

  const rows = [];
  for (const limit of limits) {
    const wasmEval = sdk.extractLimitMetric(wasmResult, limit, nodeMap, limit.id);
    const nativeEval = sdk.extractLimitMetric(nativeResult, limit, nodeMap, limit.id);
    const wasmVal = wasmEval.measuredValue;
    const nativeVal = nativeEval.measuredValue;
    const finiteBoth =
      typeof wasmVal === "number" &&
      Number.isFinite(wasmVal) &&
      typeof nativeVal === "number" &&
      Number.isFinite(nativeVal);

    const absError = finiteBoth ? Math.abs(nativeVal - wasmVal) : Number.POSITIVE_INFINITY;
    const refMag = finiteBoth ? Math.abs(wasmVal) : 0;
    const relDenom = Math.max(refMag, absTolerance);
    const relError = !finiteBoth
      ? Number.POSITIVE_INFINITY
      : absError === 0
        ? 0
        : relDenom > 0
          ? absError / relDenom
          : Number.POSITIVE_INFINITY;

    const passed = finiteBoth && absError <= absTolerance + relTolerance * refMag;
    rows.push({
      id: limit.id ?? limit.probe,
      probe: limit.probe,
      metric: limit.metric ?? "value",
      unit: limit.unit ?? "",
      wasmValue: finiteBoth ? wasmVal : null,
      nativeValue: finiteBoth ? nativeVal : null,
      absError: Number.isFinite(absError) ? absError : null,
      relError: Number.isFinite(relError) ? relError : null,
      absTolerance,
      relTolerance,
      passed,
      ...(wasmEval.reason ? { wasmReason: wasmEval.reason } : {}),
      ...(nativeEval.reason ? { nativeReason: nativeEval.reason } : {}),
    });
  }
  return rows;
}

function formatNum(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "-";
  }
  if (value === 0) {
    return "0";
  }
  const abs = Math.abs(value);
  if (abs >= 1e-3 && abs < 1e4) {
    return Number(value.toPrecision(6)).toString();
  }
  return value.toExponential(3);
}

function hasSimulationVariable(simResult, requested) {
  const names = new Set((simResult.variableNames ?? []).map((n) => String(n).toLowerCase()));
  const lower = requested.trim().toLowerCase();
  if (names.has(lower)) {
    return true;
  }
  const vMatch = /^v\((.+)\)$/.exec(lower);
  if (vMatch?.[1]) {
    return names.has(vMatch[1]) || names.has(`v(${vMatch[1]})`);
  }
  return names.has(`v(${lower})`);
}

function evaluateWasmOnlyMetrics(sdk, wasmResult, limits, nodeMap) {
  if (typeof sdk.extractLimitMetric !== "function" || !Array.isArray(limits) || limits.length === 0) {
    return [];
  }
  const rows = [];
  for (const limit of limits) {
    const ev = sdk.extractLimitMetric(wasmResult, limit, nodeMap, limit.id);
    const val = ev.measuredValue;
    const finite = typeof val === "number" && Number.isFinite(val);
    rows.push({
      id: limit.id ?? limit.probe,
      probe: limit.probe,
      metric: limit.metric ?? "value",
      unit: limit.unit ?? "",
      wasmValue: finite ? val : null,
      status: ev.status,
      passed: ev.status === "pass" && finite,
      ...(ev.reason ? { reason: ev.reason } : {}),
    });
  }
  return rows;
}

function buildMarkdownReport(report) {
  const isWasmOnly = report.mode === "wasm-only";
  const lines = [
    isWasmOnly
      ? "# WASM-Only Benchmark Verification Report (Native `ngspice` Not Run)"
      : "# Native `ngspice` vs WASM Cross-Calibration Report",
    "",
    `- **Status**: \`${report.status}\` (**${report.ok ? "PASS" : "FAIL"}**)`,
    `- **Executed (UTC)**: \`${report.executedAt}\``,
    `- **Environment**: Node \`${report.environment.nodeVersion}\` (\`${report.environment.platform}/${report.environment.arch}\`)`,
    `- **SDK Source**: \`${report.sdkSource}\``,
    `- **Native ngspice**: \`available=${String(report.nativeNgspice.available)}\`${
      report.nativeNgspice.skippedByFlag ? ", mode=`wasm-only (skipped by flag)`" : ""
    }${
      report.nativeNgspice.version ? `, version=\`${report.nativeNgspice.version}\`` : ""
    }${report.nativeNgspice.source ? `, source=\`${report.nativeNgspice.source}\`` : ""}${
      report.nativeNgspice.error ? `, error=\`${report.nativeNgspice.error}\`` : ""
    }`,
    "",
  ];

  if (report.benchmarks.length === 0) {
    lines.push("No cross-calibration benchmarks were executed because native `ngspice` was unavailable.");
    lines.push("");
    return `${lines.join("\n")}\n`;
  }

  if (isWasmOnly) {
    lines.push(
      "> **Note**: Executed in `--wasm-only` mode to validate compilation, variable availability, and nominal WASM simulation metrics across all benchmarks. Native `ngspice` cross-calibration was NOT executed.",
      "",
      "## Summary (WASM-Only)",
      "",
      `| Benchmark | Analysis | WASM Points | WASM Duration ms | Missing Vars | Metrics | Result |`,
      `|---|---|---|---|---|---|---|`
    );

    for (const bench of report.benchmarks) {
      const missingCount = bench.wasmChecks?.missingVariables?.length ?? 0;
      const metricRows = bench.wasmChecks?.metricEvaluations ?? [];
      const metricPassed = metricRows.filter((m) => m.passed).length;
      const metricCell = metricRows.length > 0 ? `${metricPassed}/${metricRows.length}` : "-";
      lines.push(
        `| ${bench.label} | \`${bench.analysis}\` | ${bench.wasm?.numPoints ?? "-"} | ${formatNum(
          bench.wasm?.durationMs
        )} | ${missingCount} | ${metricCell} | **${bench.passed ? "PASS" : "FAIL"}** |`
      );
    }
    lines.push("");
    return `${lines.join("\n")}\n`;
  }

  lines.push(
    "## Summary",
    "",
    `| Benchmark | Analysis | Points (WASM / Native) | Duration ms (WASM / Native) | Max Abs Err | Max Rel Err | Metrics | Result |`,
    `|---|---|---|---|---|---|---|---|`
  );

  for (const bench of report.benchmarks) {
    const pts = `${bench.wasm?.numPoints ?? "-"} / ${bench.native?.numPoints ?? "-"}`;
    const dur = `${formatNum(bench.wasm?.durationMs)} / ${formatNum(bench.native?.durationMs)}`;
    const maxAbs = formatNum(bench.comparison?.maxAbsError);
    const maxRel = formatNum(bench.comparison?.maxRelError);
    const metricCount = bench.metricComparisons?.length ?? 0;
    const metricPassed = (bench.metricComparisons ?? []).filter((m) => m.passed).length;
    const metricCell = metricCount > 0 ? `${metricPassed}/${metricCount}` : "-";
    lines.push(
      `| ${bench.label} | \`${bench.analysis}\` | ${pts} | ${dur} | ${maxAbs} | ${maxRel} | ${metricCell} | **${bench.passed ? "PASS" : "FAIL"}** |`
    );
  }

  const metricBenchmarks = report.benchmarks.filter(
    (b) => Array.isArray(b.metricComparisons) && b.metricComparisons.length > 0
  );
  if (metricBenchmarks.length > 0) {
    lines.push(
      "",
      "## Compiled Example Engineering Metric Agreement",
      "",
      `| Benchmark | Limit ID | Probe | WASM | Native | Abs Err | Rel Err | Status |`,
      `|---|---|---|---|---|---|---|---|`
    );
    for (const bench of metricBenchmarks) {
      for (const m of bench.metricComparisons) {
        const unitSuffix = m.unit ? ` ${m.unit}` : "";
        lines.push(
          `| ${bench.id} | \`${m.id}\` | \`${m.probe}\` | ${formatNum(m.wasmValue)}${unitSuffix} | ${formatNum(m.nativeValue)}${unitSuffix} | ${formatNum(m.absError)} | ${formatNum(m.relError)} | ${m.passed ? "PASS" : "FAIL"} |`
        );
      }
    }
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

async function writeReportsIfRequested(opts, report) {
  if (opts.outJson) {
    const target = resolve(process.cwd(), opts.outJson);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (opts.outMd) {
    const target = resolve(process.cwd(), opts.outMd);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, buildMarkdownReport(report), "utf8");
  }
}

async function loadCompiledBenchmarkNetlist(sdk, projectRelPath, specRelPath) {
  const projectPath = join(REPO_ROOT, projectRelPath);
  const specPath = join(REPO_ROOT, specRelPath);
  const parsed = await sdk.parseEprj3Project(projectPath);
  if (!parsed.ok || !parsed.circuitIr) {
    throw new Error(`Failed to parse project ${projectRelPath}`);
  }
  const spec = JSON.parse(await readFile(specPath, "utf8"));
  const compiled = sdk.compileToNetlist(parsed.circuitIr, spec);
  if (!compiled.ok || !compiled.netlist) {
    throw new Error(`Failed to compile netlist for ${projectRelPath} + ${specRelPath}`);
  }
  return {
    netlist: compiled.netlist,
    spec,
    nodeMap: compiled.nodeMap,
  };
}

export async function loadCrossCalibrationSuite(sdk) {
  const rcTranNetlist = await readFile(
    join(REPO_ROOT, "tests", "fixtures", "rc-lowpass", "tran-step.cir"),
    "utf8"
  );
  const rcAcNetlist = await readFile(
    join(REPO_ROOT, "tests", "fixtures", "rc-lowpass", "ac-1khz.cir"),
    "utf8"
  );
  const dividerDcNetlist = await readFile(
    join(REPO_ROOT, "tests", "fixtures", "divider-load", "load-max-1200.cir"),
    "utf8"
  );
  const case1 = await loadCompiledBenchmarkNetlist(
    sdk,
    "examples/01-555-breathing/project/typec-555-breathing-led.eprj3",
    "examples/01-555-breathing/spec/sim-spec.json"
  );
  const case2Ac = await loadCompiledBenchmarkNetlist(
    sdk,
    "examples/02-active-filter-ref/project/active-filter-ref.eprj3",
    "examples/02-active-filter-ref/spec/ac-filter.sim-spec.json"
  );
  const case2Tran = await loadCompiledBenchmarkNetlist(
    sdk,
    "examples/02-active-filter-ref/project/active-filter-ref.eprj3",
    "examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json"
  );
  const stranger1 = await loadCompiledBenchmarkNetlist(
    sdk,
    "examples/04-stranger-bench/01-multisheet-ldo-opamp/project/multisheet-ldo-opamp.eprj3",
    "examples/04-stranger-bench/01-multisheet-ldo-opamp/spec/sim-spec.json"
  );
  const stranger2 = await loadCompiledBenchmarkNetlist(
    sdk,
    "examples/04-stranger-bench/02-mosfet-zener-mixed-gnd/project/mosfet-zener-mixed-gnd.eprj3",
    "examples/04-stranger-bench/02-mosfet-zener-mixed-gnd/spec/sim-spec.json"
  );
  const stranger3 = await loadCompiledBenchmarkNetlist(
    sdk,
    "examples/04-stranger-bench/03-dual-opamp-8pin/project/dual-opamp-8pin.eprj3",
    "examples/04-stranger-bench/03-dual-opamp-8pin/spec/sim-spec.json"
  );

  return [
    {
      id: "golden-rc-tran",
      label: "Golden RC Step Transient (.tran)",
      netlist: rcTranNetlist,
      variables: ["v(in)", "v(out)"],
      absTolerance: 5e-3,
      relTolerance: 1e-2,
    },
    {
      id: "golden-rc-ac",
      label: "Golden RC Low-Pass AC (.ac)",
      netlist: rcAcNetlist,
      variables: ["v(in)", "v(out)"],
      absTolerance: 1e-4,
      relTolerance: 1e-3,
    },
    {
      id: "golden-divider-dc",
      label: "Golden Voltage Divider (.dc)",
      netlist: dividerDcNetlist,
      variables: ["v(in)", "v(out)", "i(v1)"],
      absTolerance: 1e-6,
      relTolerance: 1e-5,
    },
    {
      id: "golden-divider-op",
      label: "Golden Voltage Divider (.op)",
      netlist: GOLDEN_DIVIDER_OP_NETLIST,
      variables: ["v(in)", "v(out)", "i(v1)"],
      absTolerance: 1e-6,
      relTolerance: 1e-5,
    },
    {
      id: "case1-555-breathing",
      label: "Case 1 - 555 Breathing LED Nominal (.tran)",
      netlist: case1.netlist,
      // Free-running hysteretic oscillator: validate supply/bias rails pointwise and
      // switching/breathing physics via extracted steady-state engineering metrics.
      variables: ["v(vbat)", "v(vdd_sw)", "v(cont_555)"],
      diagnosticVariables: ["v(out_555)", "v(v_ramp)", "i(@d_led3[id])"],
      absTolerance: 1e-3,
      relTolerance: 1e-2,
      spec: case1.spec,
      nodeMap: case1.nodeMap,
      metricAbsTolerance: 1e-3,
      metricRelTolerance: 2e-2,
    },
    {
      id: "case2-active-filter-ac",
      label: "Case 2 - Sallen-Key Active Filter Nominal (.ac)",
      netlist: case2Ac.netlist,
      variables: ["v(vin_flt)", "v(flt_mid)", "v(flt_inp)", "v(vout_flt)"],
      absTolerance: 1e-4,
      relTolerance: 1e-3,
      spec: case2Ac.spec,
      nodeMap: case2Ac.nodeMap,
      metricAbsTolerance: 1e-2,
      metricRelTolerance: 1e-2,
    },
    {
      id: "case2-tl431-tran",
      label: "Case 2 - TL431 Reference Load Step Nominal (.tran)",
      netlist: case2Tran.netlist,
      variables: ["v(vcc)", "v(vout_ref)", "v(vref_fb)"],
      absTolerance: 2e-3,
      relTolerance: 1e-2,
      spec: case2Tran.spec,
      nodeMap: case2Tran.nodeMap,
      metricAbsTolerance: 2e-3,
      metricRelTolerance: 1e-2,
    },
    {
      id: "stranger-01-multisheet-ldo-opamp",
      label: "Stranger 01 - Multi-Sheet LDO + OpAmp Nominal (.op)",
      netlist: stranger1.netlist,
      variables: ["v(vin_5v)", "v(vdd_3v3)", "v(vin_sig)", "v(v_fb)", "v(vout_amp)"],
      absTolerance: 1e-4,
      relTolerance: 1e-3,
      spec: stranger1.spec,
      nodeMap: stranger1.nodeMap,
      metricAbsTolerance: 1e-4,
      metricRelTolerance: 1e-3,
    },
    {
      id: "stranger-02-mosfet-zener-mixed-gnd",
      label: "Stranger 02 - NMOS + Zener + Split AGND/DGND Nominal (.tran)",
      netlist: stranger2.netlist,
      // Validate supply, gate drive, Zener clamp, and star-tied AGND pointwise;
      // verify steep NMOS drain switching via diagnostic trace + OFF/ON drain metrics.
      variables: ["v(v_bus)", "v(v_ctrl)", "v(v_clamp)", "v(agnd)"],
      diagnosticVariables: ["v(v_drain)"],
      absTolerance: 5e-3,
      relTolerance: 1e-2,
      spec: stranger2.spec,
      nodeMap: stranger2.nodeMap,
      metricAbsTolerance: 2e-3,
      metricRelTolerance: 1e-2,
    },
    {
      id: "stranger-03-dual-opamp-8pin",
      label: "Stranger 03 - Dual OpAmp 8-Pin Active Filter + Buffer Nominal (.ac)",
      netlist: stranger3.netlist,
      variables: ["v(vin_ac)", "v(flt_mid)", "v(flt_inpa)", "v(vout_stg1)", "v(vout_buf)"],
      absTolerance: 1e-4,
      relTolerance: 1e-3,
      spec: stranger3.spec,
      nodeMap: stranger3.nodeMap,
      metricAbsTolerance: 1e-2,
      metricRelTolerance: 1e-2,
    },
  ];
}

async function runWasmOnlyMode(sdk, sdkSource, opts) {
  const wasmSolver = new sdk.WasmSpiceSolver({ defaultTimeoutMs: opts.timeoutMs });
  const benchmarks = [];
  let wasmInitInfo = "";

  try {
    await wasmSolver.init(opts.timeoutMs);
    wasmInitInfo = wasmSolver.getInitInfo();
    const suite = await loadCrossCalibrationSuite(sdk);

    for (const item of suite) {
      const wasmRes = await wasmSolver.run(item.netlist, { timeoutMs: opts.timeoutMs });
      const requestedVars = [...(item.variables ?? []), ...(item.diagnosticVariables ?? [])];
      const missingVariables = requestedVars.filter((v) => !hasSimulationVariable(wasmRes, v));
      const metricEvaluations = item.spec
        ? evaluateWasmOnlyMetrics(sdk, wasmRes, item.spec.limits, item.nodeMap)
        : [];
      const metricsPassed = metricEvaluations.every((m) => m.passed);
      const passed = wasmRes.numPoints > 0 && missingVariables.length === 0 && metricsPassed;

      benchmarks.push({
        id: item.id,
        label: item.label,
        analysis: wasmRes.analysis,
        passed,
        wasm: {
          numVariables: wasmRes.numVariables,
          numPoints: wasmRes.numPoints,
          durationMs: wasmRes.durationMs,
        },
        native: null,
        comparison: null,
        wasmChecks: {
          missingVariables,
          metricEvaluations,
        },
      });
    }
  } finally {
    await wasmSolver.dispose();
  }

  const passedCount = benchmarks.filter((b) => b.passed).length;
  const failedCount = benchmarks.length - passedCount;
  const allPassed = benchmarks.length > 0 && failedCount === 0;

  const report = {
    schemaVersion: 1,
    mode: "wasm-only",
    status: allPassed ? "wasm-only-passed" : "wasm-only-failed",
    ok: allPassed,
    executedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    sdkSource,
    nativeNgspice: {
      available: false,
      skippedByFlag: true,
      error: "Native ngspice skipped via --wasm-only preflight mode.",
    },
    wasmInitInfo,
    summary: {
      total: benchmarks.length,
      passed: passedCount,
      failed: failedCount,
    },
    benchmarks,
  };

  await writeReportsIfRequested(opts, report);

  for (const bench of benchmarks) {
    const mCount = bench.wasmChecks.metricEvaluations.length;
    const mPass = bench.wasmChecks.metricEvaluations.filter((m) => m.passed).length;
    console.log(
      `[verify-native-ngspice:wasm-only] ${bench.id}: ${bench.passed ? "PASS" : "FAIL"} ` +
        `(analysis=${bench.analysis}, pts=${bench.wasm.numPoints}, missingVars=${bench.wasmChecks.missingVariables.length}, metrics=${mPass}/${mCount})`
    );
  }
  console.log(
    `[verify-native-ngspice:wasm-only] Summary: ${passedCount}/${benchmarks.length} WASM benchmarks passed (native cross-calibration skipped via --wasm-only).`
  );

  process.exitCode = allPassed ? 0 : 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  if (opts.wasmOnly && opts.requireNative) {
    console.error("[verify-native-ngspice] ERROR: Cannot combine --wasm-only with --require-native.");
    process.exitCode = 1;
    return;
  }

  const { sdk, sdkSource } = await loadSdk(opts.useSrc);
  if (opts.wasmOnly) {
    await runWasmOnlyMode(sdk, sdkSource, opts);
    return;
  }

  const doctor = await sdk.probeNativeNgspice(
    opts.ngspice ? { binaryPath: opts.ngspice } : {}
  );

  if (!doctor.available) {
    const status = opts.requireNative
      ? "failed-no-native-ngspice"
      : "skipped-no-native-ngspice";
    const report = {
      schemaVersion: 1,
      status,
      ok: !opts.requireNative,
      executedAt: new Date().toISOString(),
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      sdkSource,
      nativeNgspice: doctor,
      wasmInitInfo: null,
      summary: { total: 0, passed: 0, failed: 0 },
      benchmarks: [],
    };

    await writeReportsIfRequested(opts, report);
    console.log(JSON.stringify(report, null, 2));
    if (opts.requireNative) {
      console.error(
        `[verify-native-ngspice] ERROR: Native ngspice is required (--require-native) but unavailable: ${doctor.error ?? "not found"}`
      );
      process.exitCode = 1;
    }
    return;
  }

  const wasmSolver = new sdk.WasmSpiceSolver({ defaultTimeoutMs: opts.timeoutMs });
  const nativeSolver = new sdk.NativeNgspiceSolver({
    ...(opts.ngspice ? { binaryPath: opts.ngspice } : {}),
    defaultTimeoutMs: opts.timeoutMs,
  });

  const benchmarks = [];
  let wasmInitInfo = "";

  try {
    await wasmSolver.init(opts.timeoutMs);
    await nativeSolver.init(opts.timeoutMs);
    wasmInitInfo = wasmSolver.getInitInfo();

    const suite = await loadCrossCalibrationSuite(sdk);

    for (const item of suite) {
      const wasmRes = await wasmSolver.run(item.netlist, { timeoutMs: opts.timeoutMs });
      const nativeRes = await nativeSolver.run(item.netlist, { timeoutMs: opts.timeoutMs });

      const comparison = sdk.compareSimulationResults(wasmRes, nativeRes, {
        variables: item.variables,
        absTolerance: item.absTolerance,
        relTolerance: item.relTolerance,
      });

      const diagnosticWaveformComparison = item.diagnosticVariables
        ? sdk.compareSimulationResults(wasmRes, nativeRes, {
            variables: item.diagnosticVariables,
            absTolerance: item.absTolerance,
            relTolerance: item.relTolerance,
          })
        : undefined;

      const metricComparisons = item.spec
        ? compareMetricValues(
            sdk,
            wasmRes,
            nativeRes,
            item.spec.limits,
            item.nodeMap,
            item.metricAbsTolerance ?? item.absTolerance,
            item.metricRelTolerance ?? item.relTolerance
          )
        : [];

      const metricsPassed = metricComparisons.every((m) => m.passed);
      const passed = comparison.passed && metricsPassed;

      benchmarks.push({
        id: item.id,
        label: item.label,
        analysis: wasmRes.analysis,
        passed,
        wasm: {
          numVariables: wasmRes.numVariables,
          numPoints: wasmRes.numPoints,
          durationMs: wasmRes.durationMs,
        },
        native: {
          numVariables: nativeRes.numVariables,
          numPoints: nativeRes.numPoints,
          durationMs: nativeRes.durationMs,
        },
        comparison,
        ...(diagnosticWaveformComparison ? { diagnosticWaveformComparison } : {}),
        ...(metricComparisons.length > 0 ? { metricComparisons } : {}),
      });
    }
  } finally {
    await wasmSolver.dispose();
    await nativeSolver.dispose();
  }

  const passedCount = benchmarks.filter((b) => b.passed).length;
  const failedCount = benchmarks.length - passedCount;
  const allPassed = benchmarks.length > 0 && failedCount === 0;

  const report = {
    schemaVersion: 1,
    status: allPassed ? "passed" : "failed",
    ok: allPassed,
    executedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    sdkSource,
    nativeNgspice: doctor,
    wasmInitInfo,
    summary: {
      total: benchmarks.length,
      passed: passedCount,
      failed: failedCount,
    },
    benchmarks,
  };

  await writeReportsIfRequested(opts, report);

  for (const bench of benchmarks) {
    console.log(
      `[verify-native-ngspice] ${bench.id}: ${bench.passed ? "PASS" : "FAIL"} ` +
        `(maxAbs=${formatNum(bench.comparison.maxAbsError)}, maxRel=${formatNum(
          bench.comparison.maxRelError
        )}, pts=${bench.wasm.numPoints}/${bench.native.numPoints})`
    );
  }
  console.log(
    `[verify-native-ngspice] Summary: ${passedCount}/${benchmarks.length} passed (native=${
      doctor.version ?? doctor.executable
    }).`
  );

  process.exitCode = allPassed ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error(
      `[verify-native-ngspice] Fatal error: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exitCode = 1;
  });
}
