import {
  DEFAULT_JOINT_HEATMAP_STEPS,
  canonicalJointPointKey,
  createNominalPlan,
  expandAxisValues,
  getComponentValueCaseInsensitive,
  normalizeZero,
  resolveLoadResistorRef,
  runConditionalBoundary,
  runJointHeatmap,
  runJointWorstCaseSearch,
  setComponentValueCaseInsensitive,
  type JointBatchEvaluator,
  type JointConditionalSearchAxis,
  type JointEvaluationOutcome,
  type JointEvaluationRequest,
  type JointNominalCondition,
  type JointSingleEvaluator,
  type ResolvedJointHeatmapAxis,
} from "../analysis/index.js";
import {
  createDiagnostic,
  hasErrorDiagnostics,
  validateJointAnalysisSpec,
  type BoundarySearchParameterSpec,
  type CaseEvaluation,
  type CircuitIR,
  type ComponentIR,
  type ConditionalBoundaryResult,
  type CornerSummary,
  type Diagnostic,
  type JointAnalysisResult,
  type JointAnalysisSpec,
  type JointAxisMetadata,
  type JointBackgroundMode,
  type JointConditionalBoundarySpec,
  type JointHeatmapAxisSpec,
  type JointHeatmapResult,
  type JointHeatmapSpec,
  type JointWorstCaseSearchResult,
  type JointWorstCaseSearchSpec,
  type SamplePlan,
  type SimSpec,
  type ToleranceTargetClass,
} from "../core/index.js";
import { compareCanonicalRef } from "../fixer/index.js";

const TOLERANCE_TARGET_CLASS_SET: ReadonlySet<string> = new Set<ToleranceTargetClass>([
  "resistor",
  "capacitor",
  "inductor",
  "source",
]);

const PASSIVE_COMPONENT_KINDS: ReadonlySet<string> = new Set([
  "resistor",
  "capacitor",
  "inductor",
]);

export interface ResolveWorstCaseAxesParams {
  readonly circuitIr: CircuitIR;
  readonly spec: SimSpec;
  readonly worstCaseSpec: JointWorstCaseSearchSpec;
  readonly nominalPlan: SamplePlan;
  readonly resolvedLoadRef?: string;
  readonly baseComponentValueOverrides?: Readonly<Record<string, number>>;
}

export interface JointRunnerParams {
  readonly circuitIr: CircuitIR;
  readonly effectiveSpec: SimSpec;
  readonly jointSpec: JointAnalysisSpec;
  readonly nominalPlan: SamplePlan;
  readonly nominal?: CaseEvaluation;
  readonly corners?: CornerSummary;
  readonly resolvedLoadRef?: string;
  readonly baseComponentValueOverrides?: Readonly<Record<string, number>>;
  readonly runSingle: (plan: SamplePlan) => Promise<CaseEvaluation>;
  readonly runBatch: (plans: readonly SamplePlan[]) => Promise<CaseEvaluation[]>;
  readonly signal?: AbortSignal;
}

interface ToleranceMaps {
  readonly refTolMap: ReadonlyMap<string, number>;
  readonly classTolMap: ReadonlyMap<ToleranceTargetClass, number>;
  readonly mcVaryMap: ReadonlyMap<string, number>;
}

function buildComponentMap(ir: CircuitIR): Map<string, ComponentIR> {
  const map = new Map<string, ComponentIR>();
  for (const comp of ir.components) {
    map.set(comp.ref.trim().toLowerCase(), comp);
  }
  return map;
}

function buildOverrideMap(
  overrides: Readonly<Record<string, number>> | undefined
): Map<string, number> {
  const map = new Map<string, number>();
  if (!overrides) return map;
  for (const [ref, val] of Object.entries(overrides)) {
    const key = ref.trim().toLowerCase();
    if (key && Number.isFinite(val) && val > 0) {
      map.set(key, val);
    }
  }
  return map;
}

function extractToleranceMaps(spec: SimSpec): ToleranceMaps {
  const refTolMap = new Map<string, number>();
  const classTolMap = new Map<ToleranceTargetClass, number>();
  for (const tol of spec.tolerances ?? []) {
    if (
      !Number.isFinite(tol.relativeHalfWidth) ||
      tol.relativeHalfWidth <= 0 ||
      tol.relativeHalfWidth >= 1
    ) {
      continue;
    }
    if (tol.ref !== undefined) {
      refTolMap.set(tol.ref.trim().toLowerCase(), tol.relativeHalfWidth);
    } else if (tol.componentKind !== undefined) {
      classTolMap.set(tol.componentKind, tol.relativeHalfWidth);
    }
  }

  const mcVaryMap = new Map<string, number>();
  for (const vary of spec.monteCarlo?.vary ?? []) {
    if (
      Number.isFinite(vary.relativeHalfWidth) &&
      vary.relativeHalfWidth > 0 &&
      vary.relativeHalfWidth < 1
    ) {
      mcVaryMap.set(vary.ref.trim().toLowerCase(), vary.relativeHalfWidth);
    }
  }
  return { refTolMap, classTolMap, mcVaryMap };
}

function resolveComponentTolerance(
  comp: ComponentIR,
  tolMaps: ToleranceMaps
): number | undefined {
  const refKey = comp.ref.trim().toLowerCase();
  const classTol = TOLERANCE_TARGET_CLASS_SET.has(comp.kind)
    ? tolMaps.classTolMap.get(comp.kind as ToleranceTargetClass)
    : undefined;
  const width =
    tolMaps.refTolMap.get(refKey) ??
    tolMaps.mcVaryMap.get(refKey) ??
    comp.tolerance?.value ??
    classTol;
  if (width === undefined || !Number.isFinite(width) || width <= 0 || width >= 1) {
    return undefined;
  }
  return width;
}

function resolveEffectiveComponentValue(
  comp: ComponentIR | undefined,
  overrideMap: ReadonlyMap<string, number>
): number | undefined {
  if (!comp) return undefined;
  const override = overrideMap.get(comp.ref.trim().toLowerCase());
  const val = override ?? comp.parsedValue?.value;
  return val !== undefined && Number.isFinite(val) && val > 0 ? val : undefined;
}

function uniqueSortedNumbers(values: readonly number[]): number[] {
  const cleaned = values
    .filter((v) => Number.isFinite(v))
    .map((v) => normalizeZero(v))
    .sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of cleaned) {
    const prev = out[out.length - 1];
    if (prev === undefined || Math.abs(v - prev) > 1e-12 * Math.max(1, Math.abs(v), Math.abs(prev))) {
      out.push(v);
    }
  }
  return out;
}

function inferComponentUnit(comp: ComponentIR | undefined): string | undefined {
  const unit = comp?.parsedValue?.unit;
  if (unit === "ohm") return "Ω";
  if (unit === "F") return "F";
  if (unit === "H") return "H";
  if (unit === "V") return "V";
  if (comp?.kind === "resistor") return "Ω";
  if (comp?.kind === "capacitor") return "F";
  if (comp?.kind === "inductor") return "H";
  if (comp?.kind === "source") return "V";
  return undefined;
}

function resolveAxisDescriptor(
  param: BoundarySearchParameterSpec,
  compMap: ReadonlyMap<string, ComponentIR>,
  customLabel?: string
): {
  readonly id: string;
  readonly kind: BoundarySearchParameterSpec["kind"];
  readonly ref?: string;
  readonly label: string;
  readonly unit?: string;
} {
  if (param.kind === "temperature") {
    return {
      id: "temperatureC",
      kind: "temperature",
      label: customLabel?.trim() || "温度",
      unit: "°C",
    };
  }
  if (param.kind === "supplyScale") {
    return {
      id: "supplyScale",
      kind: "supplyScale",
      label: customLabel?.trim() || "供电缩放",
      unit: "×",
    };
  }
  const comp = compMap.get(param.ref.trim().toLowerCase());
  const canonRef = comp?.ref ?? param.ref.trim();
  const unit = inferComponentUnit(comp);
  return {
    id: canonRef,
    kind: "component",
    ref: canonRef,
    label: customLabel?.trim() || canonRef,
    ...(unit !== undefined ? { unit } : {}),
  };
}

function resolveNominalPrimaryVoltageV(spec: SimSpec): number | undefined {
  const voltageSources = (spec.sources ?? []).filter((src) => src.kind === "voltage");
  const preferred = voltageSources.find(
    (src) =>
      /^v_?(cc|dd|bat|bus|sup)/i.test(src.name.trim()) &&
      src.waveform.kind === "dc" &&
      Number.isFinite(src.waveform.value) &&
      src.waveform.value > 0
  );
  if (preferred && preferred.waveform.kind === "dc") {
    return preferred.waveform.value;
  }
  for (const src of voltageSources) {
    if (src.waveform.kind === "dc" && Number.isFinite(src.waveform.value) && src.waveform.value > 0) {
      return src.waveform.value;
    }
  }
  for (const src of voltageSources) {
    if (
      src.waveform.kind === "ac" &&
      src.waveform.dcOffset !== undefined &&
      Number.isFinite(src.waveform.dcOffset) &&
      src.waveform.dcOffset > 0
    ) {
      return src.waveform.dcOffset;
    }
  }
  return undefined;
}

function formatSupplyConditionLabel(scale: number, nominalPrimaryVoltageV?: number): string {
  const scaleStr = String(Number(normalizeZero(scale).toPrecision(6)));
  if (
    nominalPrimaryVoltageV !== undefined &&
    Number.isFinite(nominalPrimaryVoltageV) &&
    nominalPrimaryVoltageV > 0
  ) {
    const volts = normalizeZero(scale * nominalPrimaryVoltageV);
    const voltStr = Number(volts.toFixed(3)).toString();
    return `${scaleStr}× (${voltStr} V)`;
  }
  return `${scaleStr}×`;
}

/**
 * Validates SDK-supplied `AnalyzeProjectOptions.jointAnalysis` before preflight resolution.
 */
export function validateJointAnalysisOptions(
  option: boolean | JointAnalysisSpec | undefined,
  diagnostics: Diagnostic[]
): boolean | JointAnalysisSpec | undefined {
  if (option === undefined || typeof option === "boolean") {
    return option;
  }
  const localDiags: Diagnostic[] = [];
  const validated = validateJointAnalysisSpec(option, "options.jointAnalysis", localDiags);
  diagnostics.push(...localDiags);
  return hasErrorDiagnostics(localDiags) ? undefined : validated;
}

function buildAutoDefaultJointSpec(
  spec: SimSpec,
  circuitIr: CircuitIR | undefined,
  resolvedLoadRef?: string
): JointAnalysisSpec {
  const tempLevels = uniqueSortedNumbers(spec.corners?.temperatureC ?? []);
  const supplyLevels = uniqueSortedNumbers(spec.corners?.supplyScale ?? []);
  const loadLevels =
    resolvedLoadRef !== undefined ? uniqueSortedNumbers(spec.corners?.loadOhm ?? []) : [];

  const heatmaps: JointHeatmapSpec[] = [];
  if (supplyLevels.length >= 2 && loadLevels.length >= 2 && resolvedLoadRef !== undefined) {
    heatmaps.push({
      id: `auto-hm-supply-vs-${resolvedLoadRef.toLowerCase()}`,
      title: `供电缩放 × ${resolvedLoadRef} 安全工作区`,
      xAxis: {
        parameter: { kind: "supplyScale" },
        min: supplyLevels[0]!,
        max: supplyLevels[supplyLevels.length - 1]!,
        steps: 5,
      },
      yAxis: {
        parameter: { kind: "component", ref: resolvedLoadRef },
        min: loadLevels[0]!,
        max: loadLevels[loadLevels.length - 1]!,
        steps: 5,
      },
      backgroundMode: "nominal",
    });
  } else if (tempLevels.length >= 2 && supplyLevels.length >= 2) {
    heatmaps.push({
      id: "auto-hm-temp-vs-supply",
      title: "温度 × 供电缩放 安全工作区",
      xAxis: {
        parameter: { kind: "temperature" },
        min: tempLevels[0]!,
        max: tempLevels[tempLevels.length - 1]!,
        steps: 5,
      },
      yAxis: {
        parameter: { kind: "supplyScale" },
        min: supplyLevels[0]!,
        max: supplyLevels[supplyLevels.length - 1]!,
        steps: 5,
      },
      backgroundMode: "nominal",
    });
  } else if (tempLevels.length >= 2 && loadLevels.length >= 2 && resolvedLoadRef !== undefined) {
    heatmaps.push({
      id: `auto-hm-temp-vs-${resolvedLoadRef.toLowerCase()}`,
      title: `温度 × ${resolvedLoadRef} 安全工作区`,
      xAxis: {
        parameter: { kind: "temperature" },
        min: tempLevels[0]!,
        max: tempLevels[tempLevels.length - 1]!,
        steps: 5,
      },
      yAxis: {
        parameter: { kind: "component", ref: resolvedLoadRef },
        min: loadLevels[0]!,
        max: loadLevels[loadLevels.length - 1]!,
        steps: 5,
      },
      backgroundMode: "nominal",
    });
  }

  const conditionalBoundaries: JointConditionalBoundarySpec[] = [];
  const bs0 = spec.boundarySearch?.[0];
  if (bs0 !== undefined) {
    let condParam: BoundarySearchParameterSpec | undefined;
    let condValues: number[] | undefined;

    if (bs0.parameter.kind !== "supplyScale" && supplyLevels.length >= 2) {
      condParam = { kind: "supplyScale" };
      const includeNominal =
        supplyLevels[0]! < 1 && supplyLevels[supplyLevels.length - 1]! > 1 ? [1] : [];
      condValues = uniqueSortedNumbers([...supplyLevels, ...includeNominal]);
    } else if (bs0.parameter.kind !== "temperature" && tempLevels.length >= 2) {
      condParam = { kind: "temperature" };
      condValues = tempLevels;
    } else if (
      resolvedLoadRef !== undefined &&
      loadLevels.length >= 2 &&
      (bs0.parameter.kind !== "component" ||
        bs0.parameter.ref.trim().toLowerCase() !== resolvedLoadRef.trim().toLowerCase())
    ) {
      condParam = { kind: "component", ref: resolvedLoadRef };
      condValues = loadLevels;
    }

    if (condParam !== undefined && condValues !== undefined && condValues.length >= 2) {
      let searchLabel: string = bs0.parameter.kind;
      if (bs0.parameter.kind === "component") {
        const targetRef = bs0.parameter.ref.trim();
        const targetLower = targetRef.toLowerCase();
        searchLabel =
          circuitIr?.components.find((c) => c.ref.trim().toLowerCase() === targetLower)?.ref ??
          targetRef;
      }
      conditionalBoundaries.push({
        id: bs0.id ? `auto-cb-${bs0.id}` : `auto-cb-${searchLabel}`,
        conditionAxis: {
          parameter: condParam,
          values: condValues,
        },
        searchParameter: bs0.parameter,
        min: bs0.min,
        max: bs0.max,
        ...(bs0.coarseSteps !== undefined ? { coarseSteps: bs0.coarseSteps } : {}),
        ...(bs0.relativeTolerance !== undefined
          ? { relativeTolerance: bs0.relativeTolerance }
          : {}),
        ...(bs0.maxEvaluations !== undefined ? { maxEvaluations: bs0.maxEvaluations } : {}),
        ...(bs0.limitId !== undefined ? { limitId: bs0.limitId } : {}),
      });
    }
  }

  return {
    worstCaseSearch: { enabled: true },
    ...(heatmaps.length > 0 ? { heatmaps } : {}),
    ...(conditionalBoundaries.length > 0 ? { conditionalBoundaries } : {}),
  };
}

/**
 * Resolves the effective `JointAnalysisSpec` from CLI/SDK options and `SimSpec.jointAnalysis`.
 */
export function resolveEffectiveJointSpec(
  spec: SimSpec,
  option: boolean | JointAnalysisSpec | undefined,
  circuitIr: CircuitIR | undefined,
  resolvedLoadRef?: string,
  jointBudget?: number
): JointAnalysisSpec | undefined {
  if (option === false) {
    return undefined;
  }

  let base: JointAnalysisSpec | undefined;
  if (option !== undefined && typeof option === "object") {
    base = option;
  } else if (spec.jointAnalysis !== undefined) {
    base = spec.jointAnalysis;
  } else if (option === true) {
    base = buildAutoDefaultJointSpec(spec, circuitIr, resolvedLoadRef);
  } else {
    return undefined;
  }

  if (
    jointBudget !== undefined &&
    Number.isInteger(jointBudget) &&
    jointBudget >= 1 &&
    base.worstCaseSearch !== undefined &&
    base.worstCaseSearch.enabled !== false
  ) {
    return {
      ...base,
      worstCaseSearch: {
        ...base.worstCaseSearch,
        maxEvaluations: jointBudget,
      },
    };
  }

  return base;
}

/**
 * Preflight cross-reference validation for `JointAnalysisSpec` (runs with `solverCalls: 0`,
 * failing fast with `exitCode: 2` on unknown component refs, non-numeric/non-positive values,
 * missing tolerances in `worstCaseSearch.refs`, or unknown `limitId`s).
 */
export function validateJointAnalysisCrossReferences(
  circuitIr: CircuitIR,
  spec: SimSpec,
  jointSpec: JointAnalysisSpec | undefined,
  diagnostics: Diagnostic[],
  componentValueOverrides?: Readonly<Record<string, number>>
): void {
  if (!jointSpec) {
    return;
  }

  const compMap = buildComponentMap(circuitIr);
  const overrideMap = buildOverrideMap(componentValueOverrides);
  const tolMaps = extractToleranceMaps(spec);
  const availableRefs = circuitIr.components.map((c) => c.ref).join(", ") || "none";

  const knownLimitIds = new Set<string>();
  const defaultMetric = spec.analysis.kind === "ac" ? "magnitude" : "value";
  for (const lim of spec.limits) {
    if (lim.id?.trim()) {
      knownLimitIds.add(lim.id.trim());
    }
    knownLimitIds.add(`${lim.probe.trim()}:${lim.metric ?? defaultMetric}`);
  }

  const requireLimitId = (limitId: string | undefined, section: string): void => {
    if (limitId === undefined) return;
    const clean = limitId.trim();
    if (!clean || !knownLimitIds.has(clean)) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          message: `${section} references unknown limitId "${limitId}" not defined in spec.limits.`,
          suggestion: `Use an existing limit id (available: ${[...knownLimitIds].join(", ") || "none"}).`,
          details: { section, limitId },
        })
      );
    }
  };

  const requireComponent = (
    rawRef: string,
    section: string,
    requireNumericPositive = true
  ): ComponentIR | undefined => {
    const clean = rawRef.trim();
    const comp = clean ? compMap.get(clean.toLowerCase()) : undefined;
    if (!comp) {
      diagnostics.push(
        createDiagnostic({
          code: "UNKNOWN_SPEC_REFERENCE",
          severity: "error",
          stage: "preflight",
          ref: clean || rawRef,
          message: `${section} references unknown component "${rawRef}" not present in schematic.`,
          suggestion: `Use an existing schematic component designator (available: ${availableRefs}).`,
          details: { section, ref: rawRef },
        })
      );
      return undefined;
    }
    if (requireNumericPositive) {
      const effectiveVal = resolveEffectiveComponentValue(comp, overrideMap);
      if (effectiveVal === undefined) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "preflight",
            ref: comp.ref,
            message: `${section} references component "${comp.ref}" which does not have a positive numeric value.`,
            suggestion: `Specify a passive/numeric component with a positive value or provide componentValueOverrides["${comp.ref}"].`,
            details: { section, ref: comp.ref },
          })
        );
        return undefined;
      }
    }
    return comp;
  };

  const wcs = jointSpec.worstCaseSearch;
  const hasActiveWorstCaseSearch = wcs !== undefined && wcs.enabled !== false;
  if (hasActiveWorstCaseSearch) {
    const diagCountBeforeWcs = diagnostics.length;
    requireLimitId(wcs.limitId, "jointAnalysis.worstCaseSearch.limitId");

    const explicitAxisRangeByRefLower = new Set<string>();
    for (let i = 0; i < (wcs.axes ?? []).length; i++) {
      const axis = wcs.axes![i]!;
      const axisPath = `jointAnalysis.worstCaseSearch.axes[${i}]`;
      if (axis.parameter.kind === "component") {
        const comp = requireComponent(axis.parameter.ref, `${axisPath}.parameter.ref`, true);
        const hasRange =
          axis.values !== undefined ||
          (axis.min !== undefined && axis.max !== undefined) ||
          axis.relativeTolerance !== undefined;
        if (comp) {
          if (hasRange) {
            explicitAxisRangeByRefLower.add(comp.ref.trim().toLowerCase());
          } else if (resolveComponentTolerance(comp, tolMaps) === undefined) {
            diagnostics.push(
              createDiagnostic({
                code: "INVALID_SPEC_SEMANTICS",
                severity: "error",
                stage: "preflight",
                ref: comp.ref,
                message: `${axisPath} for component "${comp.ref}" specifies no range/values/relativeTolerance and no tolerance is declared in spec or schematic.`,
                suggestion: `Add min/max, values, or relativeTolerance on ${axisPath}, or declare tolerance for "${comp.ref}" in spec.tolerances.`,
                details: { section: axisPath, ref: comp.ref },
              })
            );
          }
        }
      }
    }

    for (let i = 0; i < (wcs.refs ?? []).length; i++) {
      const rawRef = wcs.refs![i]!;
      const refPath = `jointAnalysis.worstCaseSearch.refs[${i}]`;
      const comp = requireComponent(rawRef, refPath, true);
      if (
        comp &&
        !explicitAxisRangeByRefLower.has(comp.ref.trim().toLowerCase()) &&
        resolveComponentTolerance(comp, tolMaps) === undefined
      ) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "preflight",
            ref: comp.ref,
            message: `${refPath} references component "${comp.ref}" which has no tolerance declared in spec.tolerances, spec.monteCarlo.vary, or schematic attributes.`,
            suggestion: `Declare a tolerance for "${comp.ref}" in spec.tolerances or configure explicit bounds in jointAnalysis.worstCaseSearch.axes.`,
            details: { section: refPath, ref: comp.ref },
          })
        );
      }
    }

    if (diagnostics.length === diagCountBeforeWcs) {
      const preLoadRef = resolveLoadResistorRef(circuitIr, spec);
      const preNominalPlan = createNominalPlan(circuitIr, spec, {
        ...(preLoadRef !== undefined ? { loadRef: preLoadRef } : {}),
        ...(componentValueOverrides !== undefined ? { componentValues: componentValueOverrides } : {}),
      });
      const resolvedAxes = resolveWorstCaseAxes({
        circuitIr,
        spec,
        worstCaseSpec: wcs,
        nominalPlan: preNominalPlan,
        ...(preLoadRef !== undefined ? { resolvedLoadRef: preLoadRef } : {}),
        ...(componentValueOverrides !== undefined
          ? { baseComponentValueOverrides: componentValueOverrides }
          : {}),
      });
      const hasPotentialExplicitLoadSweep =
        wcs.includeEnvironment !== false &&
        wcs.includeLoad !== false &&
        uniqueSortedNumbers(spec.corners?.loadOhm ?? []).length >= 2;
      if (resolvedAxes.length === 0 && !hasPotentialExplicitLoadSweep) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "preflight",
            message:
              "jointAnalysis.worstCaseSearch resolved to 0 search axes; enable environment/tolerance axes or configure explicit worstCaseSearch.axes.",
            suggestion:
              "Enable includeEnvironment/includeTolerances with multi-level corners or tolerances, or specify at least one axis in worstCaseSearch.axes.",
            details: { section: "jointAnalysis.worstCaseSearch", resolvedAxisCount: 0 },
          })
        );
      }
    }
  }

  for (let i = 0; i < (jointSpec.heatmaps ?? []).length; i++) {
    const hm = jointSpec.heatmaps![i]!;
    const hmPath = `jointAnalysis.heatmaps[${i}]`;
    requireLimitId(hm.limitId, `${hmPath}.limitId`);
    if (hm.backgroundMode === "worst-tolerance" && !hasActiveWorstCaseSearch) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "preflight",
          message: `${hmPath}.backgroundMode is "worst-tolerance", but jointAnalysis.worstCaseSearch is absent or disabled.`,
          suggestion: `Enable jointAnalysis.worstCaseSearch or set ${hmPath}.backgroundMode to "nominal".`,
          details: { section: `${hmPath}.backgroundMode`, backgroundMode: hm.backgroundMode },
        })
      );
    }
    if (hm.xAxis.parameter.kind === "component") {
      requireComponent(hm.xAxis.parameter.ref, `${hmPath}.xAxis.parameter.ref`, true);
    }
    if (hm.yAxis.parameter.kind === "component") {
      requireComponent(hm.yAxis.parameter.ref, `${hmPath}.yAxis.parameter.ref`, true);
    }
    for (const [ref, val] of Object.entries(hm.fixed?.componentValues ?? {})) {
      const comp = requireComponent(ref, `${hmPath}.fixed.componentValues["${ref}"]`, false);
      if (comp && (!Number.isFinite(val) || val <= 0)) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "preflight",
            ref: comp.ref,
            message: `${hmPath}.fixed.componentValues["${ref}"] (${String(val)}) must be a finite number > 0.`,
            details: { section: `${hmPath}.fixed.componentValues`, ref: comp.ref },
          })
        );
      }
    }
  }

  for (let i = 0; i < (jointSpec.conditionalBoundaries ?? []).length; i++) {
    const cb = jointSpec.conditionalBoundaries![i]!;
    const cbPath = `jointAnalysis.conditionalBoundaries[${i}]`;
    requireLimitId(cb.limitId, `${cbPath}.limitId`);
    if (cb.backgroundMode === "worst-tolerance" && !hasActiveWorstCaseSearch) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SEMANTICS",
          severity: "error",
          stage: "preflight",
          message: `${cbPath}.backgroundMode is "worst-tolerance", but jointAnalysis.worstCaseSearch is absent or disabled.`,
          suggestion: `Enable jointAnalysis.worstCaseSearch or set ${cbPath}.backgroundMode to "nominal".`,
          details: { section: `${cbPath}.backgroundMode`, backgroundMode: cb.backgroundMode },
        })
      );
    }
    if (cb.conditionAxis.parameter.kind === "component") {
      requireComponent(cb.conditionAxis.parameter.ref, `${cbPath}.conditionAxis.parameter.ref`, true);
    }
    if (cb.searchParameter.kind === "component") {
      requireComponent(cb.searchParameter.ref, `${cbPath}.searchParameter.ref`, true);
    }
    for (const [ref, val] of Object.entries(cb.fixed?.componentValues ?? {})) {
      const comp = requireComponent(ref, `${cbPath}.fixed.componentValues["${ref}"]`, false);
      if (comp && (!Number.isFinite(val) || val <= 0)) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "preflight",
            ref: comp.ref,
            message: `${cbPath}.fixed.componentValues["${ref}"] (${String(val)}) must be a finite number > 0.`,
            details: { section: `${cbPath}.fixed.componentValues`, ref: comp.ref },
          })
        );
      }
    }
  }
}

/**
 * Extracts all environment, component-tolerance, and explicit axes for `worstCaseSearch`.
 */
export function resolveWorstCaseAxes(
  params: ResolveWorstCaseAxesParams
): readonly JointAxisMetadata[] {
  const { circuitIr, spec, worstCaseSpec, nominalPlan, resolvedLoadRef } = params;
  const compMap = buildComponentMap(circuitIr);
  const overrideMap = buildOverrideMap(params.baseComponentValueOverrides);
  const tolMaps = extractToleranceMaps(spec);

  const axes: JointAxisMetadata[] = [];
  const indexByParamKey = new Map<string, number>();

  const upsertAxis = (axis: JointAxisMetadata): void => {
    const pKey =
      axis.kind === "component"
        ? `component:${(axis.ref ?? axis.id).trim().toLowerCase()}`
        : axis.kind;
    const existingIdx = indexByParamKey.get(pKey);
    if (existingIdx !== undefined) {
      axes[existingIdx] = axis;
    } else {
      indexByParamKey.set(pKey, axes.length);
      axes.push(axis);
    }
  };

  let addedLoadAxisLower: string | undefined;

  // 1. Environment axes (temperature, supplyScale, load)
  if (worstCaseSpec.includeEnvironment !== false) {
    if (worstCaseSpec.includeTemperature !== false) {
      const tempLevels = uniqueSortedNumbers(spec.corners?.temperatureC ?? []);
      if (tempLevels.length >= 2) {
        upsertAxis({
          id: "temperatureC",
          kind: "temperature",
          label: "温度",
          unit: "°C",
          nominal: normalizeZero(nominalPlan.temperatureC),
          min: tempLevels[0]!,
          max: tempLevels[tempLevels.length - 1]!,
          levels: tempLevels,
          source: "environment",
        });
      }
    }

    if (worstCaseSpec.includeSupply !== false) {
      const supplyLevels = uniqueSortedNumbers(spec.corners?.supplyScale ?? []);
      if (supplyLevels.length >= 2) {
        upsertAxis({
          id: "supplyScale",
          kind: "supplyScale",
          label: "供电缩放",
          unit: "×",
          nominal: normalizeZero(nominalPlan.supplyScale),
          min: supplyLevels[0]!,
          max: supplyLevels[supplyLevels.length - 1]!,
          levels: supplyLevels,
          source: "environment",
        });
      }
    }

    if (worstCaseSpec.includeLoad !== false && resolvedLoadRef !== undefined) {
      const loadLevels = uniqueSortedNumbers(spec.corners?.loadOhm ?? []);
      if (loadLevels.length >= 2) {
        const loadComp = compMap.get(resolvedLoadRef.trim().toLowerCase());
        const canonLoadRef = loadComp?.ref ?? resolvedLoadRef.trim();
        const nomLoad =
          nominalPlan.loadOhm ??
          resolveEffectiveComponentValue(loadComp, overrideMap) ??
          loadLevels[0]!;
        const unit = inferComponentUnit(loadComp) ?? "Ω";
        upsertAxis({
          id: canonLoadRef,
          kind: "component",
          ref: canonLoadRef,
          label: canonLoadRef,
          unit,
          nominal: normalizeZero(nomLoad),
          min: loadLevels[0]!,
          max: loadLevels[loadLevels.length - 1]!,
          levels: loadLevels,
          source: "environment",
        });
        addedLoadAxisLower = canonLoadRef.toLowerCase();
      }
    }
  }

  // 2. Component tolerance axes
  if (worstCaseSpec.includeTolerances !== false) {
    if (worstCaseSpec.refs !== undefined) {
      const seenLower = new Set<string>();
      for (const rawRef of worstCaseSpec.refs) {
        const lower = rawRef.trim().toLowerCase();
        if (!lower || seenLower.has(lower)) continue;
        seenLower.add(lower);
        const comp = compMap.get(lower);
        if (!comp) continue;
        const nom = resolveEffectiveComponentValue(comp, overrideMap);
        const tol = resolveComponentTolerance(comp, tolMaps);
        if (nom === undefined || tol === undefined) continue;
        const min = normalizeZero(nom * (1 - tol));
        const max = normalizeZero(nom * (1 + tol));
        const unit = inferComponentUnit(comp);
        upsertAxis({
          id: comp.ref,
          kind: "component",
          ref: comp.ref,
          label: comp.ref,
          ...(unit !== undefined ? { unit } : {}),
          nominal: normalizeZero(nom),
          min,
          max,
          levels: [min, max],
          source: "tolerance",
        });
      }
    } else {
      const substitutedSkip = new Set<string>();
      for (const sub of spec.substitutions ?? []) {
        if (sub.kind === "open" || sub.kind === "short") {
          substitutedSkip.add(sub.ref.trim().toLowerCase());
        }
      }

      const passiveComps = circuitIr.components
        .filter((comp) => PASSIVE_COMPONENT_KINDS.has(comp.kind))
        .sort((a, b) => compareCanonicalRef(a.ref, b.ref));

      for (const comp of passiveComps) {
        const refLower = comp.ref.trim().toLowerCase();
        if (!refLower || substitutedSkip.has(refLower)) continue;
        if (addedLoadAxisLower !== undefined && refLower === addedLoadAxisLower) continue;

        const nom = resolveEffectiveComponentValue(comp, overrideMap);
        const tol = resolveComponentTolerance(comp, tolMaps);
        if (nom === undefined || tol === undefined) continue;

        const min = normalizeZero(nom * (1 - tol));
        const max = normalizeZero(nom * (1 + tol));
        const unit = inferComponentUnit(comp);
        upsertAxis({
          id: comp.ref,
          kind: "component",
          ref: comp.ref,
          label: comp.ref,
          ...(unit !== undefined ? { unit } : {}),
          nominal: normalizeZero(nom),
          min,
          max,
          levels: [min, max],
          source: "tolerance",
        });
      }
    }
  }

  // 3. Explicit axes overrides / additions
  for (const axisSpec of worstCaseSpec.axes ?? []) {
    const desc = resolveAxisDescriptor(axisSpec.parameter, compMap);
    const axisId = axisSpec.id?.trim() || desc.id;
    const comp =
      axisSpec.parameter.kind === "component"
        ? compMap.get(axisSpec.parameter.ref.trim().toLowerCase())
        : undefined;

    let nominal: number | undefined;
    if (axisSpec.parameter.kind === "temperature") {
      nominal = normalizeZero(nominalPlan.temperatureC);
    } else if (axisSpec.parameter.kind === "supplyScale") {
      nominal = normalizeZero(nominalPlan.supplyScale);
    } else {
      nominal = resolveEffectiveComponentValue(comp, overrideMap);
    }
    if (nominal === undefined || !Number.isFinite(nominal)) {
      continue;
    }

    let levels: number[] | undefined;
    let min: number | undefined;
    let max: number | undefined;

    if (axisSpec.values !== undefined) {
      const sorted = uniqueSortedNumbers(axisSpec.values);
      if (sorted.length >= 2) {
        levels = sorted;
        min = sorted[0]!;
        max = sorted[sorted.length - 1]!;
      }
    } else if (
      axisSpec.min !== undefined &&
      axisSpec.max !== undefined &&
      Number.isFinite(axisSpec.min) &&
      Number.isFinite(axisSpec.max) &&
      axisSpec.min < axisSpec.max
    ) {
      min = normalizeZero(axisSpec.min);
      max = normalizeZero(axisSpec.max);
      levels = [min, max];
    } else if (
      axisSpec.relativeTolerance !== undefined &&
      Number.isFinite(axisSpec.relativeTolerance) &&
      axisSpec.relativeTolerance > 0 &&
      axisSpec.relativeTolerance < 1
    ) {
      min = normalizeZero(nominal * (1 - axisSpec.relativeTolerance));
      max = normalizeZero(nominal * (1 + axisSpec.relativeTolerance));
      levels = [min, max];
    } else if (comp !== undefined) {
      const tol = resolveComponentTolerance(comp, tolMaps);
      if (tol !== undefined) {
        min = normalizeZero(nominal * (1 - tol));
        max = normalizeZero(nominal * (1 + tol));
        levels = [min, max];
      }
    }

    if (levels === undefined || min === undefined || max === undefined) {
      continue;
    }

    upsertAxis({
      id: axisId,
      kind: desc.kind,
      ...(desc.ref !== undefined ? { ref: desc.ref } : {}),
      label: desc.label,
      ...(desc.unit !== undefined ? { unit: desc.unit } : {}),
      nominal: normalizeZero(nominal),
      min,
      max,
      levels,
      source: "explicit",
    });
  }

  return axes;
}

function makeAbortError(message = "Joint analysis cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function caseEvalToJointOutcome(caseEval: CaseEvaluation): JointEvaluationOutcome {
  const worstLimit = caseEval.limits.find(
    (lim) => lim.margin !== undefined && lim.margin === caseEval.worstMargin
  );
  return {
    caseId: caseEval.id,
    status: caseEval.status,
    limitEvaluations: caseEval.limits,
    ...(caseEval.worstMargin !== undefined ? { worstMargin: caseEval.worstMargin } : {}),
    ...(worstLimit !== undefined ? { worstLimitId: worstLimit.limitId } : {}),
    ...(caseEval.errorMessage !== undefined ? { errorMessage: caseEval.errorMessage } : {}),
  };
}

function resolveHeatmapAxis(
  axisSpec: JointHeatmapAxisSpec,
  compMap: ReadonlyMap<string, ComponentIR>
): ResolvedJointHeatmapAxis {
  const desc = resolveAxisDescriptor(axisSpec.parameter, compMap, axisSpec.label);
  const values =
    axisSpec.values !== undefined
      ? axisSpec.values.map((v) => normalizeZero(v))
      : expandAxisValues(
          axisSpec.min!,
          axisSpec.max!,
          axisSpec.steps ?? DEFAULT_JOINT_HEATMAP_STEPS
        );
  return {
    id: desc.id,
    kind: desc.kind,
    ...(desc.ref !== undefined ? { ref: desc.ref } : {}),
    label: desc.label,
    ...(desc.unit !== undefined ? { unit: desc.unit } : {}),
    values,
  };
}

function filterBackgroundComponents(
  source: Readonly<Record<string, number>> | undefined,
  excludedParams: readonly BoundarySearchParameterSpec[]
): Readonly<Record<string, number>> | undefined {
  if (!source) return undefined;
  const excludedLower = new Set<string>();
  for (const param of excludedParams) {
    if (param.kind === "component") {
      excludedLower.add(param.ref.trim().toLowerCase());
    }
  }
  const filtered: Record<string, number> = {};
  for (const [ref, val] of Object.entries(source)) {
    if (!excludedLower.has(ref.trim().toLowerCase()) && Number.isFinite(val)) {
      filtered[ref] = val;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function enrichConditionalBoundaryLabels(
  cbResult: ConditionalBoundaryResult,
  nominalPrimaryVoltageV: number | undefined
): ConditionalBoundaryResult {
  if (cbResult.conditionAxis.kind !== "supplyScale") {
    return cbResult;
  }
  const labelMap = new Map<string, string>();
  const slices = cbResult.slices.map((slice) => {
    const formatted = formatSupplyConditionLabel(slice.conditionValue, nominalPrimaryVoltageV);
    labelMap.set(slice.conditionLabel, formatted);
    return {
      ...slice,
      conditionLabel: formatted,
    };
  });

  let safeEnvelope = cbResult.safeEnvelope;
  if (safeEnvelope !== undefined) {
    let summary = safeEnvelope.summary;
    for (const [oldLabel, newLabel] of labelMap) {
      if (oldLabel !== newLabel && summary.includes(oldLabel)) {
        summary = summary.split(oldLabel).join(newLabel);
      }
    }
    safeEnvelope = { ...safeEnvelope, summary };
  }

  return {
    ...cbResult,
    slices,
    ...(safeEnvelope !== undefined ? { safeEnvelope } : {}),
  };
}

/**
 * Executes the Phase 2 multi-dimensional joint analysis pipeline (`worstCaseSearch`,
 * `heatmaps`, and `conditionalBoundaries`) with shared canonical point caching.
 */
export async function runJointAnalysisStage(
  params: JointRunnerParams
): Promise<JointAnalysisResult | undefined> {
  const {
    circuitIr,
    effectiveSpec,
    jointSpec,
    nominalPlan,
    nominal,
    corners,
    resolvedLoadRef,
    baseComponentValueOverrides,
    runSingle,
    runBatch,
    signal,
  } = params;

  const compMap = buildComponentMap(circuitIr);
  const overrideMap = buildOverrideMap(baseComponentValueOverrides);
  const nominalPrimaryVoltageV = resolveNominalPrimaryVoltageV(effectiveSpec);

  const runWorstCase =
    jointSpec.worstCaseSearch !== undefined && jointSpec.worstCaseSearch.enabled !== false;
  const worstCaseAxes: readonly JointAxisMetadata[] = runWorstCase
    ? resolveWorstCaseAxes({
        circuitIr,
        spec: effectiveSpec,
        worstCaseSpec: jointSpec.worstCaseSearch!,
        nominalPlan,
        ...(resolvedLoadRef !== undefined ? { resolvedLoadRef } : {}),
        ...(baseComponentValueOverrides !== undefined ? { baseComponentValueOverrides } : {}),
      })
    : [];

  // Collect all tracked component refs across all joint stages so canonical cache keys match
  const trackedRefSet = new Map<string, string>();
  const addTrackedRef = (rawRef: string | undefined): void => {
    if (!rawRef) return;
    const lower = rawRef.trim().toLowerCase();
    if (!lower) return;
    const comp = compMap.get(lower);
    trackedRefSet.set(lower, comp?.ref ?? rawRef.trim());
  };

  for (const ref of Object.keys(nominalPlan.componentValues)) addTrackedRef(ref);
  addTrackedRef(resolvedLoadRef);
  for (const axis of worstCaseAxes) {
    if (axis.kind === "component") addTrackedRef(axis.ref ?? axis.id);
  }
  for (const hm of jointSpec.heatmaps ?? []) {
    if (hm.xAxis.parameter.kind === "component") addTrackedRef(hm.xAxis.parameter.ref);
    if (hm.yAxis.parameter.kind === "component") addTrackedRef(hm.yAxis.parameter.ref);
    for (const ref of Object.keys(hm.fixed?.componentValues ?? {})) addTrackedRef(ref);
  }
  for (const cb of jointSpec.conditionalBoundaries ?? []) {
    if (cb.conditionAxis.parameter.kind === "component") addTrackedRef(cb.conditionAxis.parameter.ref);
    if (cb.searchParameter.kind === "component") addTrackedRef(cb.searchParameter.ref);
    for (const ref of Object.keys(cb.fixed?.componentValues ?? {})) addTrackedRef(ref);
  }

  const nominalComponents: Record<string, number> = {};
  const sortedTrackedRefs = [...trackedRefSet.values()].sort(compareCanonicalRef);
  for (const ref of sortedTrackedRefs) {
    const fromPlan = getComponentValueCaseInsensitive(nominalPlan.componentValues, ref);
    const fromIr = resolveEffectiveComponentValue(compMap.get(ref.toLowerCase()), overrideMap);
    const val = fromPlan ?? fromIr;
    if (val !== undefined && Number.isFinite(val) && val > 0) {
      nominalComponents[ref] = normalizeZero(val);
    }
  }

  const nominalCondition: JointNominalCondition = {
    temperatureC: normalizeZero(nominalPlan.temperatureC),
    supplyScale: normalizeZero(nominalPlan.supplyScale),
    componentValues: nominalComponents,
  };

  // Shared canonical point cache seeded from already-solved nominal & corner cases
  const sharedCache = new Map<string, JointEvaluationOutcome>();
  const seedCase = (caseEval: CaseEvaluation | undefined): void => {
    if (!caseEval) return;
    const expanded: Record<string, number> = { ...nominalCondition.componentValues };
    for (const [ref, val] of Object.entries(caseEval.parameters.componentValues)) {
      if (Number.isFinite(val)) {
        setComponentValueCaseInsensitive(expanded, ref, val);
      }
    }
    const key = canonicalJointPointKey(
      caseEval.parameters.temperatureC,
      caseEval.parameters.supplyScale,
      expanded
    );
    if (!sharedCache.has(key)) {
      sharedCache.set(key, caseEvalToJointOutcome(caseEval));
    }
  };
  seedCase(nominal);
  for (const c of corners?.cases ?? []) {
    seedCase(c);
  }

  let planSeq = 0;
  const toSamplePlan = (req: JointEvaluationRequest): SamplePlan => {
    const loadVal =
      resolvedLoadRef !== undefined
        ? getComponentValueCaseInsensitive(req.componentValues, resolvedLoadRef)
        : undefined;
    return {
      id: req.caseId,
      kind: "joint",
      index: planSeq++,
      temperatureC: req.temperatureC,
      supplyScale: req.supplyScale,
      ...(resolvedLoadRef !== undefined ? { loadRef: resolvedLoadRef } : {}),
      ...(loadVal !== undefined ? { loadOhm: loadVal } : {}),
      componentValues: req.componentValues,
    };
  };

  const evaluateSingle: JointSingleEvaluator = async (req, evalSignal) => {
    const activeSignal = evalSignal ?? signal;
    if (activeSignal?.aborted) {
      throw makeAbortError("Joint evaluation cancelled before execution.");
    }
    const plan = toSamplePlan(req);
    const caseEval = await runSingle(plan);
    if (activeSignal?.aborted || caseEval.solverErrorCode === "CANCELLED") {
      throw makeAbortError(caseEval.errorMessage ?? "Joint evaluation cancelled.");
    }
    const outcome = caseEvalToJointOutcome(caseEval);
    const key = canonicalJointPointKey(req.temperatureC, req.supplyScale, req.componentValues);
    sharedCache.set(key, outcome);
    return outcome;
  };

  const evaluateBatch: JointBatchEvaluator = async (requests, evalSignal) => {
    const activeSignal = evalSignal ?? signal;
    if (activeSignal?.aborted) {
      throw makeAbortError("Joint batch evaluation cancelled before execution.");
    }
    const plans = requests.map(toSamplePlan);
    const caseEvals = await runBatch(plans);
    if (activeSignal?.aborted || caseEvals.some((c) => c.solverErrorCode === "CANCELLED")) {
      throw makeAbortError("Joint batch evaluation cancelled.");
    }
    const outcomes: JointEvaluationOutcome[] = [];
    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      const caseEval = caseEvals[i]!;
      const outcome = caseEvalToJointOutcome(caseEval);
      const key = canonicalJointPointKey(req.temperatureC, req.supplyScale, req.componentValues);
      sharedCache.set(key, outcome);
      outcomes.push(outcome);
    }
    return outcomes;
  };

  // Stage A: Adaptive Worst-Case Search & Nearest-Failure Safety Radius
  let worstCaseSearchResult: JointWorstCaseSearchResult | undefined;
  let worstToleranceComponentValues: Record<string, number> | undefined;

  if (runWorstCase) {
    const wcs = jointSpec.worstCaseSearch!;
    worstCaseSearchResult = await runJointWorstCaseSearch({
      axes: worstCaseAxes,
      limits: effectiveSpec.limits,
      nominalCondition,
      ...(wcs.topK !== undefined ? { topK: wcs.topK } : {}),
      ...(wcs.maxEvaluations !== undefined ? { maxEvaluations: wcs.maxEvaluations } : {}),
      ...(wcs.findNearestFailure !== undefined
        ? { findNearestFailure: wcs.findNearestFailure }
        : {}),
      ...(wcs.radiusRelativeTolerance !== undefined
        ? { radiusRelativeTolerance: wcs.radiusRelativeTolerance }
        : {}),
      ...(wcs.radiusMaxEvaluations !== undefined
        ? { radiusMaxEvaluations: wcs.radiusMaxEvaluations }
        : {}),
      ...(wcs.limitId !== undefined ? { limitId: wcs.limitId } : {}),
      seedCache: sharedCache,
      evaluateSingle,
      evaluateBatch,
      ...(signal !== undefined ? { signal } : {}),
    });

    if (worstCaseSearchResult.worstCase.status !== "unknown") {
      const tolOverrides: Record<string, number> = {};
      for (const axis of worstCaseSearchResult.axes) {
        if (axis.kind === "component" && axis.ref !== undefined && axis.source !== "environment") {
          const val = getComponentValueCaseInsensitive(
            worstCaseSearchResult.worstCase.componentValues,
            axis.ref
          );
          if (val !== undefined && Number.isFinite(val)) {
            tolOverrides[axis.ref] = normalizeZero(val);
          }
        }
      }
      if (Object.keys(tolOverrides).length > 0) {
        worstToleranceComponentValues = tolOverrides;
      }
    }
  }

  // Stage B: 2D Margin / Failure Heatmaps
  const heatmapResults: JointHeatmapResult[] = [];
  for (let i = 0; i < (jointSpec.heatmaps ?? []).length; i++) {
    const hm = jointSpec.heatmaps![i]!;
    const xAxis = resolveHeatmapAxis(hm.xAxis, compMap);
    const yAxis = resolveHeatmapAxis(hm.yAxis, compMap);
    const hmId = hm.id?.trim() || `heatmap-${i + 1}-${xAxis.id}-vs-${yAxis.id}`;
    const requestedBg: JointBackgroundMode = hm.backgroundMode ?? "nominal";
    const bgComponents =
      requestedBg === "worst-tolerance"
        ? filterBackgroundComponents(worstToleranceComponentValues, [
            hm.xAxis.parameter,
            hm.yAxis.parameter,
          ])
        : undefined;
    const effectiveBg: JointBackgroundMode =
      requestedBg === "worst-tolerance" && bgComponents !== undefined
        ? "worst-tolerance"
        : "nominal";

    const hmResult = await runJointHeatmap({
      id: hmId,
      ...(hm.title !== undefined ? { title: hm.title } : {}),
      xAxis,
      yAxis,
      limits: effectiveSpec.limits,
      nominalCondition,
      backgroundMode: effectiveBg,
      ...(bgComponents !== undefined ? { worstCaseComponentValues: bgComponents } : {}),
      ...(hm.fixed !== undefined ? { fixed: hm.fixed } : {}),
      ...(hm.limitId !== undefined ? { limitId: hm.limitId } : {}),
      seedCache: sharedCache,
      evaluateSingle,
      evaluateBatch,
      ...(signal !== undefined ? { signal } : {}),
    });
    heatmapResults.push(hmResult);
  }

  // Stage C: Multi-Condition Critical Boundary Curves
  const conditionalBoundaryResults: ConditionalBoundaryResult[] = [];
  for (let i = 0; i < (jointSpec.conditionalBoundaries ?? []).length; i++) {
    const cb = jointSpec.conditionalBoundaries![i]!;
    const condDesc = resolveAxisDescriptor(
      cb.conditionAxis.parameter,
      compMap,
      cb.conditionAxis.label
    );
    const conditionAxis: ResolvedJointHeatmapAxis = {
      id: condDesc.id,
      kind: condDesc.kind,
      ...(condDesc.ref !== undefined ? { ref: condDesc.ref } : {}),
      label: condDesc.label,
      ...(condDesc.unit !== undefined ? { unit: condDesc.unit } : {}),
      values: cb.conditionAxis.values.map((v) => normalizeZero(v)),
    };

    const searchDesc = resolveAxisDescriptor(cb.searchParameter, compMap);
    const searchAxis: JointConditionalSearchAxis = {
      id: searchDesc.id,
      kind: searchDesc.kind,
      ...(searchDesc.ref !== undefined ? { ref: searchDesc.ref } : {}),
      label: searchDesc.label,
      ...(searchDesc.unit !== undefined ? { unit: searchDesc.unit } : {}),
      min: normalizeZero(cb.min),
      max: normalizeZero(cb.max),
    };

    const cbId = cb.id?.trim() || `cond-boundary-${i + 1}-${searchAxis.id}-by-${conditionAxis.id}`;
    const requestedBg: JointBackgroundMode = cb.backgroundMode ?? "nominal";
    const bgComponents =
      requestedBg === "worst-tolerance"
        ? filterBackgroundComponents(worstToleranceComponentValues, [
            cb.conditionAxis.parameter,
            cb.searchParameter,
          ])
        : undefined;
    const effectiveBg: JointBackgroundMode =
      requestedBg === "worst-tolerance" && bgComponents !== undefined
        ? "worst-tolerance"
        : "nominal";

    const rawCbResult = await runConditionalBoundary({
      id: cbId,
      ...(cb.title !== undefined ? { title: cb.title } : {}),
      conditionAxis,
      searchAxis,
      limits: effectiveSpec.limits,
      nominalCondition,
      ...(cb.coarseSteps !== undefined ? { coarseSteps: cb.coarseSteps } : {}),
      ...(cb.relativeTolerance !== undefined ? { relativeTolerance: cb.relativeTolerance } : {}),
      ...(cb.maxEvaluations !== undefined ? { maxEvaluations: cb.maxEvaluations } : {}),
      ...(cb.limitId !== undefined ? { limitId: cb.limitId } : {}),
      backgroundMode: effectiveBg,
      ...(bgComponents !== undefined ? { worstCaseComponentValues: bgComponents } : {}),
      ...(cb.fixed !== undefined ? { fixed: cb.fixed } : {}),
      seedCache: sharedCache,
      evaluateSingle,
      ...(signal !== undefined ? { signal } : {}),
    });

    conditionalBoundaryResults.push(
      enrichConditionalBoundaryLabels(rawCbResult, nominalPrimaryVoltageV)
    );
  }

  if (
    worstCaseSearchResult === undefined &&
    heatmapResults.length === 0 &&
    conditionalBoundaryResults.length === 0
  ) {
    return undefined;
  }

  return {
    ...(worstCaseSearchResult !== undefined ? { worstCaseSearch: worstCaseSearchResult } : {}),
    ...(heatmapResults.length > 0 ? { heatmaps: heatmapResults } : {}),
    ...(conditionalBoundaryResults.length > 0
      ? { conditionalBoundaries: conditionalBoundaryResults }
      : {}),
  };
}
