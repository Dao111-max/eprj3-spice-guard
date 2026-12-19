import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ANALYSIS_STATUSES, type AnalysisResult, type YieldStats } from "../core/index.js";
import { parseEprj3Project } from "../parser/index.js";
import { safeDiagnostics, specError } from "./guard.js";
import {
  explainAnalysisResult, isLlmProviderName, translateIntentToSimSpec,
  type ExplanationResult, type LlmProviderConfig, type LlmRunInfo, type TranslationResult,
} from "./index.js";

function parseOptions(command: "spec" | "explain", args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: {
      prompt: { type: "string" }, provider: { type: "string", default: "offline" },
      model: { type: "string" }, "base-url": { type: "string" },
      out: { type: "string" }, json: { type: "boolean" }, "strict-online": { type: "boolean" },
    },
  });
  if (positionals.length !== 1 || !positionals[0] || !isLlmProviderName(values.provider)) return;
  if (command === "spec" ? !values.prompt?.trim() : values.prompt !== undefined) return;
  const config: LlmProviderConfig = { provider: values.provider, model: values.model, baseUrl: values["base-url"] };
  return { ...values, config, path: positionals[0] };
}

type Options = NonNullable<ReturnType<typeof parseOptions>>;

function modelNote(info: LlmRunInfo): string {
  const reason = info.fallbackReason ? `（${info.fallbackReason}）` : "";
  return `${info.mode} · ${info.provider} · ${info.model} · 请求 ${info.attempts} 次${reason}`;
}

export function explanationMarkdown(report: ExplanationResult): string {
  const safe = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/</g, "&lt;").replace(/\]\(/g, "]\\(");
  const section = (heading: string, lines: readonly string[]) =>
    [`## ${heading}`, "", ...lines.map((s) => `- ${safe(s)}`), ""];
  return [
    "# 仿真结果解读", "", modelNote(report), "", safe(report.summary), "",
    ...section("灵敏度与根因", report.rootCause),
    ...section("失效边界", report.boundaryFindings),
    ...section("修正建议", report.fixAdvice),
    ...(report.warnings.length ? section("核验告警", report.warnings) : []),
  ].join("\n");
}

function failure(json: boolean, message: string): number {
  if (json) console.log(JSON.stringify({ exitCode: 2, validationDiagnostics: [specError("INVALID_SPEC_SCHEMA", message)] }));
  else console.error(message);
  return 2;
}

async function runSpec(opts: Options): Promise<number> {
  const parsed = await parseEprj3Project(opts.path);
  const output: TranslationResult = parsed.ok && parsed.circuitIr
    ? await translateIntentToSimSpec(parsed.circuitIr, opts.prompt!, opts.config)
    : {
      mode: "offline-fallback", provider: "offline", model: "offline", attempts: 0, fallbackReason: "INVALID_INPUT",
      assumptions: [], missingParameters: [], validationDiagnostics: safeDiagnostics(parsed.diagnostics),
    };
  const exitCode = !output.spec ? 2 : opts["strict-online"] && output.mode !== "llm" ? 3 : 0;
  const content = output.spec && JSON.stringify(output.spec, null, 2);
  if (exitCode === 0 && content && opts.out) await writeFile(opts.out, content + "\n", { flag: "wx" });
  if (opts.json) {
    console.log(JSON.stringify({ ...output, spec: exitCode ? undefined : output.spec, exitCode, solverCalls: 0 }, null, 2));
  } else {
    console.error(modelNote(output));
    for (const item of output.missingParameters) console.error(`${item.parameter} · ${item.suggestion}`);
    for (const d of output.validationDiagnostics) console.error(`${d.code} · ${d.message}`);
    for (const note of output.assumptions) console.error(note);
    if (!exitCode) console.log(opts.out ?? content);
  }
  return exitCode;
}

function validYield(y: YieldStats): boolean {
  const { planned, passed, failed, unknown, evaluated, effectiveYield } = y;
  return [planned, passed, failed, unknown, evaluated].every(n => Number.isSafeInteger(n) && n >= 0)
    && evaluated === passed + failed && planned === evaluated + unknown
    && (effectiveYield === undefined || effectiveYield === passed / evaluated);
}

async function runExplain(opts: Options): Promise<number> {
  const input = JSON.parse((await readFile(opts.path, "utf8")).replace(/^\uFEFF/, "")) as AnalysisResult;
  if (input?.schemaVersion !== 1 || !ANALYSIS_STATUSES.includes(input.status)
    || !Number.isInteger(input.solverCalls) || !input.validation || !Array.isArray(input.diagnostics)
    || (input.corners && !validYield(input.corners.yield))
    || (input.monteCarlo && !validYield(input.monteCarlo.yield))
    || !Array.isArray(input.sensitivity) || !Array.isArray(input.boundarySearches)) {
    return failure(!!opts.json, "需要有效的 AnalysisResult v1 文件。");
  }
  const report = await explainAnalysisResult(input, opts.config);
  const exitCode = opts["strict-online"] && report.mode !== "llm" ? 3 : 0;
  const content = explanationMarkdown(report);
  if (!exitCode && opts.out) await writeFile(opts.out, content, { flag: "wx" });
  if (opts.json) console.log(JSON.stringify({ ...report, exitCode }, null, 2));
  else if (exitCode) console.error(modelNote(report));
  else console.log(opts.out ?? content);
  return exitCode;
}

export async function runLlmCommand(command: "spec" | "explain", args: string[]): Promise<number> {
  const json = args.includes("--json");
  try {
    const opts = parseOptions(command, args);
    if (!opts) return failure(json, "请检查输入路径、--prompt 和 --provider，详见 --help。");
    return await (command === "spec" ? runSpec(opts) : runExplain(opts));
  } catch (error) {
    // Do not echo command arguments, parser excerpts or file paths.
    const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
    return failure(json, exists ? "输出文件已存在，请指定新文件。" : "参数、输入文件或输出路径无效。");
  }
}
