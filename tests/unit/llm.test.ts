import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { before } from "node:test";
import {
  analyzeProject, buildFixVerificationComparison, deterministicExplainResult, deterministicTranslateIntent,
  explainAnalysisResult, listLlmProviders, parseEprj3Project, preflightValidate, translateIntentToSimSpec,
  validateSimSpec, type AnalysisResult, type CircuitIR, type FixProjectResult, type SimSpec,
} from "../../src/index.js";
import { createDividerLoadProject } from "../helpers/golden-projects.js";

const key = randomUUID();
const privateText = "PrivateNotebook";
const prompt = "555 呼吸灯瞬态，周期 2.7~5.5 s，-20℃~85℃，C5 ±20%，蒙特卡洛 200 次，搜索温度边界，E24 修复";
const online = { provider: "openai", apiKey: key, env: {} };
const answer = (content: string) => Response.json({ choices: [{ message: { content } }] });
let timer: CircuitIR;
let filter: CircuitIR;
let valid: SimSpec;

before(async () => {
  timer = (await parseEprj3Project("examples/01-555-breathing/project")).circuitIr!;
  filter = (await parseEprj3Project("examples/02-active-filter-ref/project")).circuitIr!;
  valid = deterministicTranslateIntent(timer, prompt).spec!;
  assert.ok(valid);
});

test("L01 bilingual Case 1, Case 2 AC and load step agree byte-for-byte and pass both gates", () => {
  const pairs = [
    [timer, prompt, "555 transient period 2.7 to 5.5 s, -20°C to 85°C, C5 ±20%, MC 200, temperature boundary, E24 fix"],
    [filter, "有源滤波截止频率 750~1130 Hz，电容 ±10%，E96", "Sallen-Key cutoff 750 to 1130 Hz, capacitors ±10%, E96"],
    [filter, "TL431 负载阶跃 0~4mA，输出 4.93~5.07 V", "TL431 load step 0 to 4 mA, output 4.93 to 5.07 V"],
  ] as const;
  for (const [ir, zh, en] of pairs) {
    const first = deterministicTranslateIntent(ir, zh);
    assert.ok(first.spec);
    assert.equal(JSON.stringify(first), JSON.stringify(deterministicTranslateIntent(ir, en)));
    assert.ok(validateSimSpec(first.spec).ok && preflightValidate(ir, first.spec).ok);
  }
});

test("L01 offline is opt-in safe with configured keys, no key is deterministic and makes zero requests", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error(key); };
  for (const options of [{ env: { OPENAI_API_KEY: key } }, ...listLlmProviders().map(p => ({ provider: p.id, env: {} }))]) {
    const run = () => translateIntentToSimSpec(timer, prompt, { ...options, fetchImpl });
    const a = await run();
    assert.equal(a.mode, "offline-fallback");
    assert.equal(a.attempts, 0);
    assert.equal(JSON.stringify(a), JSON.stringify(await run()));
    assert.deepEqual(a.spec, valid);
  }
  const incomplete = await translateIntentToSimSpec(timer, "555 周期", { ...online, fetchImpl });
  assert.ok(!incomplete.spec && incomplete.missingParameters.length);
  const privateInput = await translateIntentToSimSpec(timer, prompt + " C:\\Users\\secret\\notes", { ...online, fetchImpl });
  assert.equal(privateInput.fallbackReason, "PRIVATE_INPUT");
  assert.equal(calls, 0);
});

test("L01 only whitelisted topology and sanitized diagnostics reach the second attempt", async () => {
  const ir = {
    ...timer, project: { ...timer.project, rootDir: `C:\\Users\\${privateText}` },
    components: timer.components.map(c => ({ ...c, attributes: { ...c.attributes, owner: privateText } })),
  };
  const withProbe = (probe: string) => ({ ...valid, limits: [{ ...valid.limits[0], probe }] });
  const bad: [unknown, string][] = [
    ["not JSON", "INVALID_SPEC_SCHEMA"],
    [withProbe(`v(${privateText})`), "UNKNOWN_SPEC_REFERENCE"],
    [withProbe("nonsense"), "UNKNOWN_SPEC_REFERENCE"],
    [{ ...valid, substitutions: [{ ref: "U1", kind: "subckt", subcktDefinition: ".include other" }] }, "UNSAFE_SPICE_DIRECTIVE"],
    [{ ...valid, limits: [{ ...valid.limits[0], description: ".control" }] }, "UNSAFE_SPICE_DIRECTIVE"],
    [{ ...valid, analysis: { kind: "tran", stepS: 0, stopS: 1 } }, "INVALID_ANALYSIS_WINDOW"],
    [{ ...valid, fix: { series: "E24", allowedRefs: ["R404"] } }, "UNKNOWN_SPEC_REFERENCE"],
    [{ ...valid, limits: [{ ...valid.limits[0], max: 50 }] }, "INVALID_SPEC_SEMANTICS"],
  ];
  for (const [invalid, code] of bad) {
    const sent: string[] = [];
    const output = await translateIntentToSimSpec(ir, prompt + " " + privateText, {
      ...online, fetchImpl: async (_, init) => {
        sent.push(String(init?.body));
        return answer(sent.length === 1 ? (typeof invalid === "string" ? invalid : JSON.stringify(invalid))
          : "```json\n" + JSON.stringify(valid) + "\n```");
      },
    });
    assert.equal(output.mode, "llm", JSON.stringify(output.validationDiagnostics));
    assert.equal(output.attempts, 2);
    assert.equal(output.fallbackReason, undefined);
    assert.deepEqual(output.spec, valid);
    assert.equal(sent.length, 2);
    assert.ok(sent[1]?.includes(code));
    assert.match(sent[0]!, /OUT_555/);
    assert.doesNotMatch(sent.join(""), /PrivateNotebook|esch2|eprj3|sheetId|primitiveId|uniqueId|rootDir|manifestPath|attributes|schematic/);
    assert.ok(!sent.join("").includes(key));
    assert.ok(!JSON.stringify(output).includes(privateText));
  }
});

test("L01 schema-checked online intent restores schematic tolerances only on the client", async () => {
  const sent: string[] = [];
  const output = await translateIntentToSimSpec(timer, prompt, {
    ...online, fetchImpl: async (_, init) => {
      sent.push(String(init?.body));
      const tolerances = valid.tolerances?.filter(v => v.source === "spec");
      return answer(JSON.stringify({
        ...valid, tolerances, monteCarlo: { ...valid.monteCarlo, vary: tolerances },
        limits: valid.limits.map(l => ({ ...l, id: "period" })),
      }));
    },
  });
  assert.equal(output.mode, "llm");
  assert.doesNotMatch(sent.join(""), /schematic/);
  assert.equal(output.spec?.limits[0]?.id, "period");
  assert.deepEqual(output.spec?.monteCarlo, valid.monteCarlo);
  assert.deepEqual(output.spec?.tolerances, valid.tolerances);
});

test("L01 online responses cannot move the TL431 window before its pulse or change the repair scope", async () => {
  const request = "TL431 负载阶跃 0~4 mA，输出电压 4.93~5.07 V，E96 修复 R_TOP。档案编号 198450003";
  const spec = deterministicTranslateIntent(filter, request).spec!;
  const changes = [
    { fix: { allowedRefs: ["R_LOAD"], series: "E96" } },
    { corners: { supplyScale: [0.01] } },
    { limits: spec.limits.map(l => ({ ...l, description: "实测 PASS" })) },
    { analysis: { ...spec.analysis, stopS: 0.0004 }, limits: spec.limits.map(l => ({ ...l, windowEndS: 0.0003 })) },
  ];
  for (const change of changes) {
    const sent: string[] = [];
    const output = await translateIntentToSimSpec(filter, request, {
      ...online, fetchImpl: async (_, init) => {
        sent.push(String(init?.body));
        return answer(JSON.stringify({ ...spec, ...change }));
      },
    });
    assert.equal(output.mode, "offline-fallback");
    assert.equal(output.attempts, 2);
    assert.doesNotMatch(sent.join(""), /198450003/);
    assert.deepEqual(output.spec, spec);
  }
});

test("L01 malformed JSON gets one retry, transport failures immediately use the local spec", async () => {
  const failures: [typeof fetch, string, number][] = [
    [async () => answer("{"), "INVALID_JSON", 2],
    [async () => answer("{}"), "VALIDATION_FAILED", 2],
    [async () => new Response(key, { status: 500 }), "HTTP", 1],
    [async () => { throw new Error(key); }, "NETWORK", 1],
    [async () => new Promise(() => {}), "TIMEOUT", 1],
  ];
  for (const [fetchImpl, reason, attempts] of failures) {
    const run = await translateIntentToSimSpec(timer, prompt, { ...online, fetchImpl, timeoutMs: 50 });
    assert.equal(run.mode, "offline-fallback");
    assert.equal(run.fallbackReason, reason);
    assert.equal(run.attempts, attempts);
    assert.deepEqual(run.spec, valid);
    assert.ok(!JSON.stringify(run).includes(key));
  }
});

async function analyzeDivider(dir: string) {
  const fixture = await createDividerLoadProject(dir, {
    monteCarlo: { seed: 20261219, samples: 10, vary: [{ ref: "R1", distribution: "uniform", relativeHalfWidth: 0.01 }] },
    limits: [{ id: "out", probe: "v(OUT)", minV: 2, maxV: 3 }],
  });
  const result = await analyzeProject(dir, { spec: fixture.spec, proposeFixes: true, concurrency: 1 });
  assert.equal(result.status, "fail");
  return result;
}

function completion(edit: (raw: Record<string, any>) => void, sent: string[]): typeof fetch {
  return async (_, init) => {
    sent.push(String(init?.body));
    const { choices, metrics } = JSON.parse(JSON.parse(sent.at(-1)!).messages[1].content);
    const raw = {
      summary: choices.summary[0], rootCause: choices.rootCause.slice(0, 1),
      boundaryFindings: choices.boundaryFindings.slice(0, 1), fixAdvice: choices.fixAdvice.slice(0, 1),
      citedMetrics: metrics,
    };
    edit(raw);
    return answer(JSON.stringify(raw));
  };
}

test("L01 solver-backed explanation rejects contradictions in status, yield, Cpk, changes and prose", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spice-llm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result: AnalysisResult = { ...await analyzeDivider(dir), projectPath: privateText };
  const local = deterministicExplainResult(result);
  assert.match(local.summary, /FAIL.*Corners.*MC.*Cpk/);
  assert.match(local.boundaryFindings.join(), /临界区间/);
  assert.match(local.rootCause.join(), /Top-1.*OUT/);
  assert.match(local.fixAdvice.join(), /E24.*R1/);
  const sent: string[] = [];
  const run = (edit: Parameters<typeof completion>[0]) =>
    explainAnalysisResult(result, { ...online, fetchImpl: completion(edit, sent) });
  const ok = await run(() => {});
  assert.equal(ok.mode, "llm");
  assert.equal(ok.fallbackReason, undefined);
  assert.deepEqual(ok.citedMetrics, local.citedMetrics);
  for (const [field, value] of Object.entries({
    status: "pass", "MC.effectiveYield": 9, "Corners.passed": 1000, "MC.cpk.0": -999,
    "fix.0.ref": "R99", "fix.0.candidateValue": 99999,
  })) {
    const rejected = await run(raw => { raw.citedMetrics[field] = value; });
    assert.equal(rejected.fallbackReason, "UNVERIFIED_METRICS");
    assert.deepEqual(rejected.citedMetrics, local.citedMetrics);
    assert.ok(rejected.warnings.length);
  }
  const partial = await run(raw => { raw.citedMetrics = { status: result.status }; });
  assert.equal(partial.fallbackReason, "UNVERIFIED_METRICS");
  const fake = await run(raw => { raw.summary = "PASS，良率 99.99%"; });
  assert.equal(fake.summary, local.summary);
  assert.equal(fake.mode, "offline-fallback");
  assert.doesNotMatch(sent.join(""), /PrivateNotebook|manifest|netlist|componentMeta|waveforms|projectPath|\\.esch2/i);
  assert.ok(!sent.join("").includes(key));
  const after = await analyzeProject(dir, { specPath: join(dir, "sim-spec.json"), componentValueOverrides: { R1: 910 } });
  const fix: FixProjectResult = {
    ...after, before: result, after, mode: "preview", degraded: false,
    comparison: buildFixVerificationComparison(result, after),
  };
  assert.match(deterministicExplainResult(result, fix).fixAdvice.join(), /修正前后对比.*FAIL → PASS/);
});

test("L01 never returns a credential embedded in untrusted result labels", async () => {
  const result = await analyzeProject("examples/03-invalid-guards/01-missing-model-ic");
  const diagnostics = result.diagnostics.map(d => ({ ...d, ref: key }));
  const report = await explainAnalysisResult({ ...result, diagnostics }, {
    ...online, fetchImpl: async () => { throw new Error(key); },
  });
  assert.ok(!JSON.stringify(report).includes(key));
  assert.equal(report.attempts, 0);
});

const matrixUrl = new URL("../../scripts/verify-llm-matrix.mjs", import.meta.url);

test("L01 offline matrix skips every vendor before key lookup and never selects a remote adapter", async () => {
  const { verifyProvider } = await import(matrixUrl.href);
  for (const { id, model } of listLlmProviders()) {
    const meta = { id, model, get apiKeyEnv() { return assert.fail("accessed vendor key"); } };
    const row = await verifyProvider({}, [], meta, false);
    assert.deepEqual(row, { provider: id, model, status: "skipped", reason: "OFFLINE" });
  }
});

test("L01 matrix excludes successful local recovery from vendor pass rates", async () => {
  const { summarize } = await import(matrixUrl.href);
  const translation = { id: "test", valid: true, misses: [], attempts: 2, fallback: false };
  const explanation = { id: "test", cited: true, complete: true, attempts: 1, fallback: false };
  const run = (t: object, e: object) => summarize("mock", "fixture", [t], [e], performance.now());
  assert.equal(run(translation, explanation).status, "pass");
  assert.equal(run({ ...translation, misses: ["window"] }, explanation).status, "fail");
  const row = run({ ...translation, fallback: true, reason: "VALIDATION_FAILED" },
    { ...explanation, fallback: true, reason: "UNVERIFIED_METRICS" });
  assert.equal(row.status, "fallback");
  assert.equal(row.retries, 1);
  assert.equal(row.dualValidation.rate, 0);
  assert.equal(row.semanticPasses, 0);
  assert.equal(row.verified, 0);
});

test("L01 Pareto explanation grounds multi-objective metrics, passes safeMetric, and rejects tampered pareto.* metrics", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spice-llm-pareto-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await analyzeDivider(dir);
  const cs = base.fixProposal!.bestCandidate!.changeSet;
  const paretoResult: AnalysisResult = {
    ...base,
    projectPath: privateText,
    fixProposal: {
      ...base.fixProposal!,
      pareto: {
        schemaVersion: 1,
        evaluationMode: "joint-worst-case",
        preferredObjective: "balanced",
        costBasis: {
          model: "offline-reference-estimate-v1",
          currency: "USD",
          disclaimer: "离线参考估算模型，非实时报价。",
          customOverridesApplied: false,
        },
        evaluatedCandidates: 6,
        feasibleCount: 2,
        dominatedCount: 0,
        infeasibleCount: 4,
        unknownRejectedCount: 0,
        budgetExhausted: false,
        frontier: [
          {
            id: "sol-a",
            label: "方案 A",
            objectiveTags: ["min-cost", "min-changes"],
            passesAll: true,
            passRate: 1,
            worstMargin: 0.08,
            safetyRadiusAlpha: 1,
            changeCount: 1,
            precisionUpgradeCount: 0,
            dielectricUpgradeCount: 0,
            tc1UpgradeCount: 0,
            totalRelativeChange: 0.09,
            estimatedBomDeltaUsd: 0.002,
            relativeCostIndex: 1.05,
            tradeoffNotes: ["仅改 R1 阻值，成本最低"],
            upgrades: [],
            changeSet: cs,
          },
          {
            id: "sol-b",
            label: "方案 B",
            objectiveTags: ["balanced", "max-margin"],
            passesAll: true,
            passRate: 1,
            worstMargin: 0.21,
            safetyRadiusAlpha: 1,
            changeCount: 1,
            precisionUpgradeCount: 1,
            dielectricUpgradeCount: 0,
            tc1UpgradeCount: 1,
            totalRelativeChange: 0.09,
            estimatedBomDeltaUsd: 0.015,
            relativeCostIndex: 1.38,
            tradeoffNotes: ["R1 升级 ±0.5% 50ppm，均衡成本与裕量"],
            upgrades: [],
            changeSet: cs,
          },
        ],
        allCandidates: [],
        recommendedByObjective: { "min-cost": "sol-a", balanced: "sol-b", "max-margin": "sol-b" },
        selectedSolutionId: "sol-b",
        baselineReference: {
          passesAll: false,
          passRate: 0.5,
          worstMargin: -0.15,
          estimatedBomDeltaUsd: 0,
          relativeCostIndex: 1,
          baselineComponentGroupUsd: 0.04,
        },
        valueOnlyDiagnosis: {
          evaluatedValueOnlyCount: 3,
          feasibleValueOnlyCount: 1,
          bestValueOnlyPassRate: 1,
          bestValueOnlyWorstMargin: 0.08,
          requiresSpecUpgradeOrMultiChange: false,
          summary: "仅调阻值存在可行方案，升级精度可进一步扩大裕量。",
        },
      },
    },
  };

  const local = deterministicExplainResult(paretoResult);
  const advice = local.fixAdvice.join("\n");
  assert.match(advice, /仅改标称值诊断/);
  assert.match(advice, /多目标 Pareto 优化/);
  assert.match(advice, /方案 A.*0\.002.*0\.08/);
  assert.match(advice, /方案 B.*0\.015.*0\.21/);
  assert.match(advice, /推荐结论.*方案 B/);
  assert.equal(local.citedMetrics["pareto.frontierCount"], 2);
  assert.equal(local.citedMetrics["pareto.preferredObjective"], "balanced");
  assert.equal(local.citedMetrics["pareto.selectedWorstMargin"], 0.21);
  assert.equal(local.citedMetrics["pareto.selectedBomDeltaUsd"], 0.015);

  const sent: string[] = [];
  const run = (edit: Parameters<typeof completion>[0]) =>
    explainAnalysisResult(paretoResult, { ...online, fetchImpl: completion(edit, sent) });
  const ok = await run(() => {});
  assert.equal(ok.mode, "llm");
  assert.equal(ok.fallbackReason, undefined);
  assert.deepEqual(ok.citedMetrics, local.citedMetrics);
  assert.doesNotMatch(sent.join(""), /PrivateNotebook|manifest|netlist|componentMeta|waveforms|projectPath|\.esch2/i);

  for (const [field, badVal] of Object.entries({
    "pareto.frontierCount": 99,
    "pareto.selectedWorstMargin": 9.99,
    "pareto.selectedBomDeltaUsd": 0,
    "pareto.preferredObjective": "min-cost",
  })) {
    const rejected = await run((raw) => {
      raw.citedMetrics[field] = badVal;
    });
    assert.equal(rejected.fallbackReason, "UNVERIFIED_METRICS");
    assert.equal(rejected.mode, "offline-fallback");
    assert.deepEqual(rejected.citedMetrics, local.citedMetrics);
    assert.ok(rejected.warnings.length > 0);
  }

  // Infeasible Pareto fallback with closestInfeasible also passes safeMetric
  const infeasibleParetoRes: AnalysisResult = {
    ...paretoResult,
    fixProposal: {
      ...paretoResult.fixProposal!,
      feasible: false,
      pareto: {
        ...paretoResult.fixProposal!.pareto!,
        feasibleCount: 0,
        frontier: [],
        recommendedByObjective: {},
        selectedSolutionId: undefined,
        closestInfeasible: {
          ...paretoResult.fixProposal!.pareto!.frontier[0]!,
          passesAll: false,
          passRate: 0.75,
          worstMargin: -0.04,
        },
        failureReason: "搜索预算内无全通过解",
      },
    },
  };
  const infLocal = deterministicExplainResult(infeasibleParetoRes);
  assert.match(infLocal.fixAdvice.join("\n"), /最接近不可行方案.*-0\.04/);
  assert.equal(infLocal.citedMetrics["pareto.closestInfeasibleWorstMargin"], -0.04);
  const infOnline = await explainAnalysisResult(infeasibleParetoRes, {
    ...online,
    fetchImpl: completion(() => {}, sent),
  });
  assert.equal(infOnline.mode, "llm");
  assert.equal(infOnline.fallbackReason, undefined);
});
