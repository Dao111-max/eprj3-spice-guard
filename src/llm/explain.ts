import {
  ANALYSIS_STATUSES,
  isParetoEvaluationMode,
  isParetoObjective,
  type AnalysisResult,
  type FixProjectResult,
} from "../core/index.js";
import { deterministicExplainResult, type ExplanationResult } from "./fallback.js";
import { decodeJson, failureCode, isPrivate, runInfo, selectProvider } from "./online.js";
import type { LlmProviderConfig } from "./providers/index.js";

export interface ExplainOptions extends LlmProviderConfig {
  readonly fixResult?: FixProjectResult;
}

// The model selects engineering checks in priority order. Assertions of fact
// (including component names and units) are rendered exclusively from local evidence.
function choices(r: AnalysisResult) {
  const summary = ["建议先核对验收窗口和工况覆盖范围。"];
  if (r.status === "fail") summary.push("建议从越限工况回放入手。");
  if (r.monteCarlo) summary.push("建议结合抽样分布和极端工况评估裕量。");
  const rootCause = ["可逐项扰动器件参数，检查输出变化方向。"];
  if (r.sensitivity.length) rootCause.push("优先复核高灵敏度器件的容差与温漂。", "请交叉核对单因素回放与秩相关排名。");
  const boundaryFindings = ["建议核对搜索区间是否覆盖实际工作条件。"];
  if (r.boundarySearches.some((b) => b.intervals.length)) {
    boundaryFindings.push("可在临界区间两侧分别复跑，检查失效是否可重复。");
  }
  const fixAdvice = ["建议保留原工程，按同一规格复验候选方案。", "建议复核器件额定值、温度系数与实际可采购精度。"];
  if (r.fixProposal?.pareto) {
    fixAdvice.push("建议结合 Pareto 方案的成本增量、精度或介质升级与最差裕量，复核 BOM 料号替换及封装一致性。");
  }
  return { summary, rootCause, boundaryFindings, fixAdvice };
}

type Advice = ReturnType<typeof choices>;
const sections = ["rootCause", "boundaryFindings", "fixAdvice"] as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function grounded(raw: unknown, local: ExplanationResult, allowed: Advice): raw is AdviceReply {
  if (!record(raw) || !record(raw.citedMetrics)) return false;
  const cited = raw.citedMetrics;
  if (Object.keys(raw).length !== 5 || Object.keys(cited).length !== Object.keys(local.citedMetrics).length) return false;
  for (const [key, value] of Object.entries(cited)) {
    if (!Object.hasOwn(local.citedMetrics, key) || value !== local.citedMetrics[key]) return false;
  }
  if (typeof raw.summary !== "string" || !allowed.summary.includes(raw.summary)) return false;
  return sections.every((section) => {
    const lines = raw[section];
    return Array.isArray(lines) && lines.length > 0 && lines.length <= allowed[section].length
      && new Set(lines).size === lines.length && lines.every((line) => allowed[section].includes(line));
  });
}

interface AdviceReply extends Record<string, unknown> {
  summary: string;
  rootCause: string[];
  boundaryFindings: string[];
  fixAdvice: string[];
}

const system = [
  "根据已测指标选择最相关的中文工程检查建议，按排查优先级编排。只输出 JSON。",
  "summary 从 choices.summary 逐字选择一句。rootCause、boundaryFindings、fixAdvice 各自从对应 choices 数组逐字选取一至两句，输出字符串数组。",
  "citedMetrics 必须完整、原样复制 metrics 的全部键值，不得舍入。不得增补事实或输出操作指令。实测数据由本地程序填入。",
].join("\n");

function safeMetric(key: string, value: unknown): boolean {
  if (key === "status" || key === "afterStatus") return ANALYSIS_STATUSES.some(s => s === value);
  if (key === "pareto.preferredObjective") return isParetoObjective(value);
  if (key === "pareto.evaluationMode") return isParetoEvaluationMode(value);
  if (key.endsWith(".series")) return value === "E24" || value === "E96";
  if (key.endsWith(".ref")) return typeof value === "string" && /^[\w.+-]{1,64}$/.test(value) && !isPrivate(value);
  return Number.isFinite(value);
}

export async function explainAnalysisResult(
  result: AnalysisResult, options: ExplainOptions = {}
): Promise<ExplanationResult> {
  const local = deterministicExplainResult(result, options.fixResult);
  const provider = selectProvider(options);
  if (provider?.hasSecret(JSON.stringify(local))) {
    return {
      ...runInfo(provider, 0, "PRIVATE_INPUT"), warnings: ["输入含敏感信息。"],
      summary: "已拦截含敏感信息的解读。", citedMetrics: {}, rootCause: [], boundaryFindings: [], fixAdvice: [],
    };
  }
  if (!provider?.available) return { ...local, ...runInfo(provider) };
  const allowed = choices(result);
  const metrics = local.citedMetrics;
  const unsafe = Object.entries(metrics).some(([k, v]) => !safeMetric(k, v));
  const prompt = JSON.stringify({ metrics, choices: allowed });
  if (unsafe || provider.hasSecret(prompt)) return { ...local, ...runInfo(provider, 0, "PRIVATE_INPUT") };
  try {
    const answer = await provider.complete({ system, prompt, json: true });
    const raw = decodeJson(answer.text);
    if (!grounded(raw, local, allowed)) {
      return {
        ...local, ...runInfo(provider, 1, "UNVERIFIED_METRICS"),
        warnings: ["模型引用或正文未通过事实核验，已改用真实结果的本地解读。"],
      };
    }
    return {
      ...local, ...runInfo(provider, 1),
      summary: local.summary + raw.summary,
      rootCause: [...local.rootCause, ...raw.rootCause],
      boundaryFindings: [...local.boundaryFindings, ...raw.boundaryFindings],
      fixAdvice: [...local.fixAdvice, ...raw.fixAdvice],
    };
  } catch (error) {
    return { ...local, ...runInfo(provider, 1, failureCode(error)) };
  }
}
