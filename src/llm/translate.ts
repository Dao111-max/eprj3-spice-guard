import { isDeepStrictEqual } from "node:util";
import { type CircuitIR, type Diagnostic, type SimSpec } from "../core/index.js";
import { deterministicTranslateIntent, type TranslationResult } from "./fallback.js";
import { safeDiagnostics, specError, validateCandidate } from "./guard.js";
import { decodeJson, failureCode, isPrivate, runInfo, selectProvider } from "./online.js";
import type { LlmProvider, LlmProviderConfig } from "./providers/index.js";

const system = [
  "你是只读电路规格转译器。只返回一个 SimSpec JSON 对象，不生成测量值、命令、注释或文件。",
  "schemaVersion:1，ground 为已有地网。analysis 为 {kind:'tran',stepS,stopS,uic?} 或 {kind:'ac',sweep:'dec',points,startHz,stopHz}。",
  "limits 为 [{id,probe:'v(已有网络名)',metric,min?,max?,unit}]，使用 SI 单位 s、Hz、V。",
  "周期用 period，频率用 frequency，截止频率用 cutoff-hz，电压用 min/max 或 avg。不可放宽指标。",
  "按 targets 顺序逐项生成 limit，保留单位和时间窗，补齐 metric。负载阶跃的下、上限分别用 min、max，均值用 avg，分压用 value。",
  "将 fixed 中各字段原样放在根对象，禁止自行添加替代、模型、SPICE 指令、温漂或未知位号。禁止 description。",
  "仅在 samples 存在时构造 monteCarlo，其中 seed=20261219，samples 为指定数，vary 与 tolerances 相同。未披露的容差由本地加载。",
  "boundarySearch 为 [{parameter:{kind:'temperature'}、{kind:'supplyScale'} 或 {kind:'component',ref},min,max}]。",
  "只有指定搜索目标 search 时才按 corners 中对应的最小和最大值设置 boundarySearch。负载用 loadRef。",
  "有 repairRefs 时按要求的系列构造 fix 为 {series:'E24' 或 'E96',allowedRefs:repairRefs}。其余字段省略。",
].join("\n");

// Project free-form input onto engineering vocabulary. No raw prompt, raw values,
// project metadata, file names, attributes, pin labels or diagnostics cross the wire.
function intentTokens(prompt: string, names: Set<string>): string[] {
  const words = /^(?:ac|tran|transient|dc|period|frequency|cutoff|low|pass|filter|sallen|key|load|step|voltage|output|reference|oscillator|breathing|rc|divider|temperature|temp|range|tolerance|monte|carlo|mc|runs?|samples?|search|boundary|repair|fix|e24|e96|tl431|hz|khz|mhz|ms|us|s|seconds?|v|mv|c|ma|ohms?|k|to|and|min|max|below|above)$/i;
  const tokens = prompt.normalize("NFKC").match(
    /[a-zA-Z_]\w*|\d+(?:\.\d+)?|呼吸灯|振荡|瞬态|交流|周期|截止|频率|低通|滤波|负载|阶跃|电压|输出|基准|分压|温度|容差|电阻|电容|蒙特卡[洛罗]|样本|次|边界|修复|上下限|下限|上限|至少|不超过|至|到|毫秒|秒|赫兹|伏|[.°Ω±%~→+<>=-]/g
  ) ?? [];
  return tokens.filter((t) => /^\p{Script=Han}/u.test(t) || words.test(t) || names.has(t.toUpperCase()));
}

// Keep part tolerances sourced from the schematic on this machine.
function publicTarget(spec: SimSpec): SimSpec {
  const { tolerances, monteCarlo, ...base } = spec;
  const explicit = tolerances?.filter(t => t.source === "spec");
  const vary = monteCarlo?.vary.filter(t => t.source === "spec");
  return {
    ...base, ...(explicit?.length && { tolerances: explicit }),
    ...(monteCarlo && vary?.length && { monteCarlo: { ...monteCarlo, vary } }),
  };
}

function context(ir: CircuitIR, prompt: string, spec: SimSpec): string | undefined {
  const nets = ir.nets.map((net) => net.name);
  const labels = [...nets, ...ir.components.map((c) => c.ref)];
  if (labels.some((s) => !/^[\p{L}\d_+.$-]{1,64}$/u.test(s) || isPrivate(s))) return undefined;
  const netNames = new Set(nets);
  const components = ir.components.map(({ ref, kind, parsedValue, pins }) => ({
    ref, kind, valueSI: parsedValue?.value,
    nets: pins.map((p) => p.netName).filter((n) => n && netNames.has(n)),
  }));
  const intent = intentTokens(prompt, new Set(labels.map((s) => s.toUpperCase())));
  return JSON.stringify({
    intent, nets, components,
    fixed: {
      analysis: spec.analysis, sources: spec.sources, substitutions: spec.substitutions,
      tolerances: spec.tolerances, corners: spec.corners,
    },
    targets: spec.limits.map(({ metric, ...window }) => window),
    samples: spec.monteCarlo?.samples, repairRefs: spec.fix?.allowedRefs,
    search: spec.boundarySearch?.map((b) => b.parameter.kind),
  });
}

function matchesTargets(spec: SimSpec, expected: SimSpec): boolean {
  const { limits, boundarySearch, ...controls } = spec;
  const { limits: targets, boundarySearch: searches, ...fixed } = expected;
  if (!isDeepStrictEqual(controls, fixed) || limits.length !== targets.length) return false;
  const validId = (id?: string) => !id || /^[\w-]{1,64}$/.test(id);
  return limits.every(({ id, ...l }, i) => validId(id) && isDeepStrictEqual(l, targets[i]))
    && boundarySearch?.length === searches?.length
    && (boundarySearch ?? []).every(({ id, ...b }, i) => validId(id) && isDeepStrictEqual(b, searches?.[i]));
}

function checkReply(ir: CircuitIR, raw: unknown, expected: SimSpec, client: LlmProvider) {
  if (raw === undefined) return { diagnostics: [specError("INVALID_SPEC_SCHEMA", "无法解析 JSON。")] };
  const serialized = JSON.stringify(raw);
  if (/\\[rn]|[.](?:inc(?:lude)?|control|endc|lib|shell|system|exec|subckt)\b/i.test(serialized)) {
    return { diagnostics: [specError("UNSAFE_SPICE_DIRECTIVE", "禁止插入 SPICE 指令。")] };
  }
  if (client.hasSecret(serialized) || isPrivate(serialized)) {
    return { diagnostics: [specError("INVALID_SPEC_SCHEMA", "禁止在规格中携带敏感信息。")] };
  }
  const checked = validateCandidate(ir, raw);
  if (!checked.spec) return { diagnostics: safeDiagnostics(checked.diagnostics) };
  if (matchesTargets(checked.spec, expected)) {
    return { spec: checked.spec, diagnostics: safeDiagnostics(checked.diagnostics) };
  }
  if (!matchesTargets(checked.spec, publicTarget(expected))) {
    return { diagnostics: [specError("INVALID_SPEC_SEMANTICS", "请保留给定激励、替代、目标窗口、温度、样本、边界和修正系列。")] };
  }
  const restored = validateCandidate(ir, {
    ...checked.spec, tolerances: expected.tolerances, monteCarlo: expected.monteCarlo,
  });
  return { spec: restored.spec, diagnostics: safeDiagnostics(restored.diagnostics) };
}

export async function translateIntentToSimSpec(
  ir: CircuitIR, prompt: string, options: LlmProviderConfig = {}
): Promise<TranslationResult> {
  const local = deterministicTranslateIntent(ir, prompt);
  const client = selectProvider(options);
  if (!client?.available) return { ...local, ...runInfo(client) };
  if (client.hasSecret(JSON.stringify(local))) {
    return {
      ...runInfo(client, 0, "PRIVATE_INPUT"), assumptions: [], missingParameters: [],
      validationDiagnostics: [specError("INVALID_SPEC_SCHEMA", "工程字段含敏感信息，已拦截。")],
    };
  }
  // Do not let a model fill in missing engineering targets or bypass a blocked project.
  if (!local.spec) return { ...local, ...runInfo(client, 0, "INVALID_INPUT") };
  const input = context(ir, prompt, publicTarget(local.spec));
  if (!input || isPrivate(prompt) || client.hasSecret(prompt) || client.hasSecret(input)) {
    return { ...local, ...runInfo(client, 0, "PRIVATE_INPUT") };
  }
  const diagnostics: Diagnostic[] = [];
  let reason = "VALIDATION_FAILED";
  let attempts = 0;
  while (attempts < 2) {
    const feedback = attempts ? `\n请修正这些错误后重新输出完整 JSON：${JSON.stringify(diagnostics.slice(0, 8))}` : "";
    attempts++;
    try {
      const response = await client.complete({ system, prompt: input + feedback, json: true });
      const raw = decodeJson(response.text);
      const checked = checkReply(ir, raw, local.spec, client);
      diagnostics.push(...checked.diagnostics);
      if (checked.spec) {
        return {
          ...runInfo(client, attempts), spec: checked.spec, validationDiagnostics: diagnostics,
          assumptions: local.assumptions, missingParameters: [],
        };
      }
      reason = raw === undefined ? "INVALID_JSON" : "VALIDATION_FAILED";
    } catch (error) {
      reason = failureCode(error);
      if (reason !== "INVALID_RESPONSE") break;
      diagnostics.push(specError("INVALID_SPEC_SCHEMA", "缺少合法的 JSON 响应。"));
    }
  }
  return {
    ...local, ...runInfo(client, attempts, reason),
    validationDiagnostics: [...diagnostics, ...local.validationDiagnostics],
  };
}
