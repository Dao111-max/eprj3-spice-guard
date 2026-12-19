import {
  createDiagnostic, hasErrorDiagnostics, resolveGroundSpec, validateSimSpec,
  type CircuitIR, type Diagnostic, type DiagnosticCode, type SimSpec, type SimSpecValidationResult,
} from "../core/index.js";
import { preflightValidate } from "../spice/validate.js";
import { compileToNetlist } from "../spice/compile.js";

export function specError(code: DiagnosticCode, message: string): Diagnostic {
  return createDiagnostic({ code, stage: "spec", message });
}

// Preflight does not inspect all analysis/fix references or reject unparsed expressions.
function checkReferences(ir: CircuitIR, spec: SimSpec): Diagnostic[] {
  const refs = new Set(ir.components.map((c) => c.ref.toLowerCase()));
  const targets = [
    spec.corners?.loadRef,
    ...(spec.corners?.componentExtrema ?? []).map((e) => e.ref),
    ...(spec.fix?.allowedRefs ?? []),
    ...Object.keys(spec.fix?.boundsByRef ?? {}),
  ];
  for (const search of spec.boundarySearch ?? []) {
    if (search.parameter.kind === "component") targets.push(search.parameter.ref);
    if (search.limitId && !spec.limits.some((limit) => limit.id === search.limitId)) {
      return [specError("UNKNOWN_SPEC_REFERENCE", "边界搜索须引用已声明的指标 ID。")];
    }
  }
  if (targets.some((ref) => ref !== undefined && !refs.has(ref.toLowerCase()))) {
    return [specError("UNKNOWN_SPEC_REFERENCE", "角点、边界或修正目标位号不在原理图中。")];
  }
  const ground = resolveGroundSpec(spec.ground);
  const nets = new Set(ir.nets.map((net) => net.name.toLowerCase()));
  if ([ground.net, ...ground.aliases].some((name) => !nets.has(name.toLowerCase()))) {
    return [specError("MISSING_GROUND", "地网及其别名必须存在于原理图中。")];
  }
  for (const { probe, metric, atS, atHz, windowStartS } of spec.limits) {
    if (!/^(?:v\([^(),\s]+(?:,[^(),\s]+)?\)|i\([^(),\s]+\))$/i.test(probe)) {
      return [specError("UNKNOWN_SPEC_REFERENCE", "请使用 v(网络名) 或 i(源名) 探针。")];
    }
    const time = atS !== undefined || windowStartS !== undefined || metric === "period" || metric === "frequency";
    const freq = atHz !== undefined || metric === "cutoff-hz" || metric === "gain-db";
    if ((time && spec.analysis.kind !== "tran") || (freq && spec.analysis.kind !== "ac")) {
      return [specError("INVALID_ANALYSIS_WINDOW", "时域或频域指标与分析类型不匹配。")];
    }
  }
  return [];
}

export function validateCandidate(ir: CircuitIR, raw: unknown): SimSpecValidationResult {
  const checked = validateSimSpec(raw);
  if (!checked.ok || !checked.spec) return checked;
  const { spec } = checked;
  const preflight = preflightValidate(ir, spec);
  const diagnostics = [...ir.diagnostics, ...preflight.diagnostics, ...checkReferences(ir, spec)];
  if (!hasErrorDiagnostics(diagnostics)) {
    const compiled = compileToNetlist(ir, spec, { preflightResult: preflight });
    diagnostics.push(...compiled.diagnostics.slice(preflight.diagnostics.length));
  }
  return hasErrorDiagnostics(diagnostics)
    ? { ok: false, diagnostics }
    : { ok: true, spec, diagnostics };
}

// Never echo untrusted JSON or local paths in repair prompts, CLI logs or evidence.
const hints: Partial<Record<DiagnosticCode, string>> = {
  INVALID_SPEC_SCHEMA: "按 SimSpec v1 检查字段、类型与必填项。",
  UNKNOWN_SPEC_REFERENCE: "仅使用拓扑中已有的位号、网络与 v(网络名) 探针。",
  INVALID_ANALYSIS_WINDOW: "时间和频率窗口须位于对应分析范围内，起点小于终点。",
  INVALID_LIMIT_BOUNDS: "请按 SI 单位设置指标上下限，最小值不得大于最大值。",
  UNSAFE_SPICE_DIRECTIVE: "禁止插入 SPICE 指令或自定义模型。",
  MISSING_GROUND: "请提供原理图中已有的参考地。",
  UNMODELED_COMPONENT: "工程缺少仿真模型，请人工补齐。",
};

export function safeDiagnostics(input: readonly Diagnostic[]): Diagnostic[] {
  return input.map(({ stage, severity, code }) => createDiagnostic({
    stage, severity, code, message: hints[code] ?? "请检查工程预检条件和规格约束。",
  }));
}
