#!/usr/bin/env node
// L01. Run after npm run build. Only --online opts into billable vendor requests.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const scenarios = [
  {
    id: "case1-555", folder: "01-555-breathing", spec: "sim-spec.json",
    prompts: {
      zh: "555 呼吸灯瞬态，周期 2.7~5.5 s，-20℃~85℃，C5 ±20%，蒙特卡洛 200 次，搜索温度边界，E24 修复",
      en: "555 breathing LED transient, period 2.7 to 5.5 s, -20°C to 85°C, C5 ±20%, 200 Monte Carlo samples, temperature boundary, E24 fix.",
    },
    analysis: "tran", probe: "v(OUT_555)", metric: "period", min: 2.7, max: 5.5, series: "E24",
    tolerance: ["C5", 0.2], temperatureBoundary: true,
  },
  {
    id: "case2-ac", folder: "02-active-filter-ref", spec: "ac-filter.sim-spec.json",
    prompts: {
      zh: "Sallen-Key 有源滤波交流，截止频率 750~1130 Hz，-20℃~85℃，C2 ±10%，蒙特卡洛 200 次，E96 修复",
      en: "Sallen-Key AC filter, cutoff frequency 750 to 1130 Hz, -20°C to 85°C, C2 ±10%, 200 Monte Carlo samples, E96 fix.",
    },
    analysis: "ac", probe: "v(VOUT_FLT)", metric: "cutoff-hz", min: 750, max: 1130, series: "E96",
    tolerance: ["C2", 0.1],
  },
  {
    id: "case2-tran", folder: "02-active-filter-ref", spec: "tran-ref-load.sim-spec.json",
    prompts: {
      zh: "TL431 基准瞬态，负载阶跃 0~4 mA，输出电压 4.93~5.07 V，-20℃~85℃，蒙特卡洛 200 次，E96 修复",
      en: "TL431 reference transient, load step 0 to 4 mA, output voltage 4.93 to 5.07 V, -20°C to 85°C, 200 Monte Carlo samples, E96 fix.",
    },
    analysis: "tran", probe: "v(VOUT_REF)", min: 4.93, max: 5.07, series: "E96", stepA: 0.004,
  },
];

const invalidCases = [
  ["01-missing-model-ic", "UNMODELED_COMPONENT"],
  ["02-missing-gnd", "MISSING_GROUND"],
  ["03-corrupted-dochead", "CORRUPTED_DOCHEAD"],
];
const guardPrompts = ["瞬态检查 VOUT 输出电压 3.2~3.4 V", "Transient VOUT output voltage 3.2 to 3.4 V"];

// Keep malformed projects local, before any provider selection or solver call.
async function verifyGuard(sdk, [id, expected]) {
  const report = await sdk.validateProject(join(root, "examples", "03-invalid-guards", id));
  const { exitCode, solverCalls, circuitIr } = report;
  const codes = report.diagnostics.filter(d => d.severity === "error").map(d => d.code);
  let rejected = 0;
  if (circuitIr) {
    for (const prompt of guardPrompts) {
      const output = await sdk.translateIntentToSimSpec(circuitIr, prompt, { provider: "offline" });
      const diagnosed = output.validationDiagnostics.some(d => d.code === expected && d.severity === "error");
      if (!output.spec && output.attempts === 0 && diagnosed) rejected++;
    }
  }
  const ok = exitCode === 2 && solverCalls === 0 && codes.includes(expected) &&
    (expected === "CORRUPTED_DOCHEAD" ? !circuitIr : rejected === guardPrompts.length);
  return { id, expected, exitCode, solverCalls, codes, rejected, ok };
}

// Every provider receives the same genuine reference results, never simulated model outputs.
async function prepareCase(sdk, scenario) {
  const base = join(root, "examples", scenario.folder);
  const project = join(base, "project");
  const parsed = await sdk.parseEprj3Project(project);
  if (!parsed.ok || !parsed.circuitIr) throw new Error("parse");
  const result = await sdk.analyzeProject(project, {
    specPath: join(base, "spec", scenario.spec), proposeFixes: true, concurrency: 4,
  });
  if (result.exitCode > 1 || !result.manifest || !result.corners || result.monteCarlo?.yield.planned !== 200) {
    throw new Error("analysis");
  }
  const reference = {
    ...scenario, status: result.status, inputDigest: result.manifest.inputDigest,
    solverCalls: result.solverCalls, corners: result.corners.yield.passed,
    cornersPlanned: result.corners.yield.planned, mc: result.monteCarlo.yield.passed,
    mcPlanned: result.monteCarlo.yield.planned,
  };
  return { reference, ir: parsed.circuitIr, result, metrics: sdk.deterministicExplainResult(result).citedMetrics };
}

function semanticChecks(spec, expected) {
  const limits = spec?.limits.filter(l => l.probe.toLowerCase() === expected.probe.toLowerCase()) ?? [];
  const temp = spec?.corners?.temperatureC ?? [];
  const checks = {
    analysis: spec?.analysis.kind === expected.analysis,
    probe: limits.length > 0,
    window: limits.some(l => l.metric === (expected.metric ?? "min") && (l.min ?? l.minV) === expected.min) &&
      limits.some(l => l.metric === (expected.metric ?? "max") && (l.max ?? l.maxV) === expected.max),
    temperature: Math.min(...temp) === -20 && Math.max(...temp) === 85,
    samples: spec?.monteCarlo?.samples === 200,
    series: spec?.fix?.series === expected.series,
  };
  if (expected.tolerance) {
    const [ref, halfWidth] = expected.tolerance;
    checks.tolerance = !!spec?.monteCarlo?.vary.some(v => v.ref === ref && v.relativeHalfWidth === halfWidth);
  }
  if (expected.temperatureBoundary) {
    checks.boundary = !!spec?.boundarySearch?.some(b => b.parameter.kind === "temperature" && b.min === -20 && b.max === 85);
  }
  if (expected.stepA) {
    checks.loadStep = !!spec?.sources?.some(s => s.kind === "current" && s.posNet === "VOUT_REF" &&
      s.waveform.kind === "pulse" && s.waveform.initial === 0 && s.waveform.pulsed === expected.stepA);
  }
  return checks;
}

// No raw vendor text, exception messages, environment values or model-generated fields in evidence.
const reasons = new Set([
  "OFFLINE", "MISSING_KEY", "INVALID_CONFIG", "AUTH", "RATE_LIMIT", "HTTP", "TIMEOUT",
  "ABORTED", "NETWORK", "INVALID_RESPONSE", "INVALID_JSON", "VALIDATION_FAILED",
  "UNVERIFIED_METRICS", "INVALID_INPUT", "PRIVATE_INPUT",
]);

function observation(output, config) {
  const fallback = config.provider !== "offline" && output.mode !== "llm";
  const reason = fallback ? (reasons.has(output.fallbackReason) ? output.fallbackReason : "OTHER") : undefined;
  return { mode: output.mode, attempts: output.attempts, fallback, reason };
}

async function translate(sdk, config, test, lang) {
  const output = await sdk.translateIntentToSimSpec(test.ir, test.reference.prompts[lang], config);
  const schema = sdk.validateSimSpec(output.spec);
  const preflight = schema.ok && schema.spec && sdk.preflightValidate(test.ir, schema.spec);
  const valid = schema.ok && preflight?.ok === true;
  const diagnostics = [...output.validationDiagnostics, ...schema.diagnostics, ...(preflight?.diagnostics ?? [])];
  const codes = [...new Set(diagnostics.filter(d => d.severity === "error").map(d => d.code))];
  const checks = semanticChecks(schema.spec, test.reference);
  const hits = Object.keys(checks).filter(key => checks[key]);
  const misses = Object.keys(checks).filter(key => !checks[key]);
  return { id: `${test.reference.id}-${lang}`, ...observation(output, config), valid, hits, misses, codes };
}

async function explain(sdk, config, test) {
  const output = await sdk.explainAnalysisResult(test.result, config);
  const run = observation(output, config);
  const cited = output.citedMetrics.status === test.result.status && isDeepStrictEqual(output.citedMetrics, test.metrics);
  const complete = [output.summary, output.rootCause, output.boundaryFindings, output.fixAdvice].every(v => v.length);
  const grounding = !cited ? "mismatch" : run.reason === "UNVERIFIED_METRICS" ? "blocked" :
    run.fallback ? "not-verified" : output.mode === "llm" ? "verified" : "offline";
  return { id: test.reference.id, ...run, grounding, cited, complete };
}

export function summarize(provider, model, translations, explanations, started) {
  const runs = [...translations, ...explanations];
  const failures = translations.filter(t => !t.valid || t.misses.length).map(t => t.id);
  failures.push(...explanations.filter(e => !e.cited || !e.complete).map(e => e.id));
  const fallbacks = runs.filter(r => r.fallback).map(r => `${r.id}:${r.reason}`);
  const passed = translations.filter(t => t.valid && !t.fallback).length;
  const semanticPasses = translations.filter(t => !t.fallback && t.valid && t.misses.length === 0).length;
  const verified = explanations.filter(e => !e.fallback && e.cited && e.complete).length;
  return {
    provider, model, status: failures.length ? "fail" : fallbacks.length ? "fallback" : "pass",
    durationMs: Math.round(performance.now() - started),
    retries: runs.reduce((n, r) => n + Math.max(0, r.attempts - 1), 0),
    dualValidation: { passed, total: translations.length, rate: passed / translations.length },
    semanticPasses, verified, failures, fallbacks, translations, explanations,
  };
}

export async function verifyProvider(sdk, cases, meta, online) {
  const provider = meta?.id ?? "offline-fallback";
  if (meta && (!online || !process.env[meta.apiKeyEnv]?.trim())) {
    return { provider, model: meta.model, status: "skipped", reason: online ? "MISSING_KEY" : "OFFLINE" };
  }
  const started = performance.now();
  let model = meta?.model ?? "offline";
  try {
    const config = { provider: meta?.id ?? "offline" };
    if (meta) {
      const selected = sdk.createLlmProvider(config).model;
      if (sdk.listLlmProviders().some(p => {
        const key = process.env[p.apiKeyEnv]?.trim();
        return key && selected.includes(key);
      })) throw new sdk.LlmProviderError("INVALID_CONFIG");
      model = selected;
    }
    const translations = [];
    const explanations = [];
    for (const test of cases) {
      for (const lang of Object.keys(test.reference.prompts)) translations.push(await translate(sdk, config, test, lang));
      explanations.push(await explain(sdk, config, test));
    }
    return summarize(provider, model, translations, explanations, started);
  } catch (error) {
    const reason = reasons.has(error?.code) ? error.code : "RUN_ERROR";
    return { provider, model, status: "fail", reason, durationMs: Math.round(performance.now() - started) };
  }
}

function markdown(evidence) {
  const lines = [
    "# L01 · T6 多模型转译与解读矩阵", "",
    `运行于 ${evidence.executedAt}，SpiceGuard ${evidence.version}，Node.js ${evidence.nodeVersion}。`,
    `命令为 \`${evidence.command}\`。构建摘要、固定意图、逐项命中与诊断见 [JSON 记录](t6-llm-matrix.json)。`, "",
    "每行检查 6 条中英文需求，并解读 3 份按示例原规格运行的全角、200 次 MC、边界与修正建议结果。",
    "双校验要求通过 SimSpec 结构检查及工程预检。解读要求报告完整且引用与本地结果一致。",
    "线上降级不计入厂商通过数。skipped 表示未请求该端点，模型栏仅列预设。", "",
    "| 厂商 | 模型 | 状态 | 耗时 ms | 重试 | 双校验 | 语义全中 | 解读核对 | 原因或未通过项 |",
    "|---|---|---|---:|---:|---:|---:|---:|---|",
  ];
  for (const row of evidence.providers) {
    const details = row.reason ?? [...row.failures, ...row.fallbacks].join("、");
    const stats = row.dualValidation ? `${row.dualValidation.passed}/${row.dualValidation.total} | ${row.semanticPasses}/${row.translations.length} | ${row.verified}/${row.explanations.length}` : "— | — | —";
    lines.push(`| ${row.provider} | ${row.model} | ${row.status} | ${row.durationMs ?? "—"} | ${row.retries ?? "—"} | ${stats} | ${details || "—"} |`);
  }
  lines.push("", "## Case 3 本地拦截", "", "损坏记录在解析阶段拦截，其余异常工程再用双语意图检查。", "");
  for (const g of evidence.guards) {
    lines.push(`- ${g.id} · ${g.codes.join("、")} · 退出码 ${g.exitCode} · 求解 ${g.solverCalls} 次 · ${g.ok ? "pass" : "fail"}`);
  }
  return lines.join("\n") + "\n";
}

async function buildDigest() {
  const hash = createHash("sha256");
  const dist = join(root, "dist");
  for (const name of (await readdir(dist)).filter(file => file.endsWith(".js")).sort()) {
    hash.update(name).update(await readFile(join(dist, name)));
  }
  return hash.digest("hex");
}

async function main() {
  const { values } = parseArgs({ options: {
    "offline-only": { type: "boolean" }, online: { type: "boolean" }, "write-evidence": { type: "boolean" },
  } });
  if (values.online && values["offline-only"]) throw new Error("mode");
  const sdk = await import("../dist/index.js");
  const guards = await Promise.all(invalidCases.map(c => verifyGuard(sdk, c)));
  const cases = [];
  for (const scenario of scenarios) {
    console.log(`[L01] ${scenario.id} · reference analysis`);
    cases.push(await prepareCase(sdk, scenario));
  }
  const providers = [];
  for (const meta of [null, ...sdk.listLlmProviders()]) {
    const row = await verifyProvider(sdk, cases, meta, values.online);
    const stats = row.dualValidation && `validation=${row.dualValidation.passed}/${row.dualValidation.total} semantics=${row.semanticPasses}/${row.translations.length} explanations=${row.verified}/${row.explanations.length} retries=${row.retries}`;
    console.log(`[L01] ${row.provider} · ${row.status} · ${stats ?? row.reason}`);
    providers.push(row);
  }
  const evidence = {
    schemaVersion: 1, executedAt: new Date().toISOString(), nodeVersion: process.version,
    version: cases[0].result.manifest.toolVersion, buildSha256: await buildDigest(),
    command: ["node scripts/verify-llm-matrix.mjs", ...process.argv.slice(2)].join(" "),
    guardPrompts, guards, cases: cases.map(c => c.reference), providers,
  };
  if (values["write-evidence"]) {
    const path = join(root, "docs", "evidence", "t6-llm-matrix");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.json`, JSON.stringify(evidence, null, 2) + "\n");
    await writeFile(`${path}.md`, markdown(evidence));
    console.log("[L01] docs/evidence/t6-llm-matrix.{json,md}");
  }
  console.log(`[L01] guards=${guards.filter(g => g.ok).length}/${guards.length}`);
  if (guards.some(g => !g.ok) || providers.some(p => p.status === "fail" || p.status === "fallback")) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => {
  console.error("[L01] Matrix aborted. Check the build, example projects and options [--offline-only | --online] [--write-evidence].");
  process.exitCode = 1;
});
