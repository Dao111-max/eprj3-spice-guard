import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createDiagnostic,
  hasErrorDiagnostics,
  resolveGroundSpec,
  validateSimSpec,
  type CaseEvaluation,
  type CircuitIR,
  type ComponentIR,
  type Diagnostic,
  type ParsedQuantity,
  type QuantityUnit,
  type SamplePlan,
  type SimSpec,
  type SubstitutionSpec,
} from "../core/index.js";
import {
  validateFaultCaseSpecs,
  type FaultCaseResult,
  type FaultCaseSpec,
  type FaultInjectionReport,
} from "../core/fault-injection.js";
import {
  DEFAULT_DRIFT_FACTOR,
  DEFAULT_LOAD_FAULT_RATIO,
  DEFAULT_OPEN_CAPACITANCE_F,
  DEFAULT_OPEN_RESISTANCE_OHM,
  DEFAULT_SHORT_RESISTANCE_OHM,
  DEFAULT_SUPPLY_UNDER_SCALE,
  buildBlindspotRecommendation,
  evaluateFaultOutcome,
  generateAutoFaultCases,
  resolveDefaultFaultSeverity,
  resolveFaultDescription,
  resolveFaultTargetRef,
  summarizeFaultInjectionReport,
} from "../analysis/fault-injection.js";
import { createFailedCaseEvaluation, evaluateCase } from "../analysis/metrics.js";
import { createNominalPlan, resolveLoadResistorRef } from "../analysis/sampling.js";
import { parseEprj3Project } from "../parser/index.js";
import { writeHtmlReport } from "../render/bundle.js";
import { renderFaultStandaloneHtml } from "../render/fault-charts.js";
import { compileToNetlist } from "../spice/compile.js";
import { SpiceSimulationError, type SpiceSolver } from "../spice/types.js";
import {
  parseFallbackNumericValue,
  preflightValidate,
  type PreflightValidationResult,
} from "../spice/validate.js";
import { createWasmSpiceSolver } from "../spice/wasm-solver.js";

export interface RunFaultInjectionOptions {
  readonly faults?: readonly FaultCaseSpec[];
  readonly auto?: boolean;
  readonly maxFaults?: number;
  readonly includePreflightGuards?: boolean;
  readonly specPath?: string;
  readonly spec?: SimSpec;
  readonly outDir?: string;
  readonly htmlPath?: string;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly solverFactory?: () => SpiceSolver;
  readonly componentValueOverrides?: Readonly<Record<string, number>>;
}

class FaultSolverPool {
  private readonly concurrency: number;
  private readonly solverFactory: () => SpiceSolver;
  private readonly solvers: SpiceSolver[] = [];
  private readonly idle: SpiceSolver[] = [];
  private readonly waiters: Array<(solver: SpiceSolver) => void> = [];
  private disposed = false;

  public constructor(concurrency: number, solverFactory: () => SpiceSolver) {
    this.concurrency = Math.max(1, Math.floor(concurrency));
    this.solverFactory = solverFactory;
  }

  public async acquire(): Promise<SpiceSolver> {
    if (this.disposed) {
      throw new Error("FaultSolverPool has already been disposed.");
    }
    const available = this.idle.pop();
    if (available !== undefined) return available;
    if (this.solvers.length < this.concurrency) {
      const created = this.solverFactory();
      this.solvers.push(created);
      return created;
    }
    return new Promise<SpiceSolver>((resolveWaiter) => {
      this.waiters.push(resolveWaiter);
    });
  }

  public release(solver: SpiceSolver): void {
    if (this.disposed) return;
    const next = this.waiters.shift();
    if (next !== undefined) {
      next(solver);
    } else {
      this.idle.push(solver);
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    const all = [...this.solvers];
    this.solvers.length = 0;
    this.idle.length = 0;
    this.waiters.length = 0;
    await Promise.allSettled(all.map((s) => s.dispose()));
  }
}

function attachSpecLocation(
  diagnostics: readonly Diagnostic[],
  specFile: string
): Diagnostic[] {
  return diagnostics.map((diag) =>
    diag.location !== undefined
      ? diag
      : createDiagnostic({
          code: diag.code,
          severity: diag.severity,
          stage: diag.stage,
          message: diag.message,
          location: { file: specFile },
          ...(diag.suggestion !== undefined ? { suggestion: diag.suggestion } : {}),
          ...(diag.ref !== undefined ? { ref: diag.ref } : {}),
          ...(diag.net !== undefined ? { net: diag.net } : {}),
          ...(diag.caseId !== undefined ? { caseId: diag.caseId } : {}),
          ...(diag.details !== undefined ? { details: diag.details } : {}),
        })
  );
}

function findComponentByRef(ir: CircuitIR, ref: string): ComponentIR | undefined {
  const key = ref.trim().toLowerCase();
  if (!key) return undefined;
  return ir.components.find((c) => c.ref.trim().toLowerCase() === key);
}

function inferUnitForKind(kind: ComponentIR["kind"], existing?: ParsedQuantity): QuantityUnit {
  if (existing) return existing.unit;
  switch (kind) {
    case "resistor":
      return "ohm";
    case "capacitor":
      return "F";
    case "inductor":
      return "H";
    default:
      return "dimensionless";
  }
}

function normalizeComponentValueOverrides(
  ir: CircuitIR,
  overrides: Readonly<Record<string, number>> | undefined
): Readonly<Record<string, number>> | undefined {
  if (!overrides) return undefined;
  const out: Record<string, number> = {};
  for (const [rawRef, val] of Object.entries(overrides)) {
    const cleanRef = rawRef.trim();
    if (!cleanRef || !Number.isFinite(val)) continue;
    const comp = findComponentByRef(ir, cleanRef);
    const key = comp ? comp.ref : cleanRef;
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function applyOverridesToCircuitIr(
  ir: CircuitIR,
  overrides: Readonly<Record<string, number>>
): CircuitIR {
  const lowerMap = new Map<string, number>();
  for (const [ref, val] of Object.entries(overrides)) {
    lowerMap.set(ref.trim().toLowerCase(), val);
  }
  return {
    ...ir,
    components: ir.components.map((comp) => {
      const overrideVal = lowerMap.get(comp.ref.trim().toLowerCase());
      if (overrideVal === undefined) return comp;
      return {
        ...comp,
        parsedValue: {
          value: overrideVal,
          unit: inferUnitForKind(comp.kind, comp.parsedValue),
          syntax: comp.parsedValue?.syntax ?? "spice",
          raw: String(overrideVal),
        },
      };
    }),
  };
}

function mergeOverrides(
  base: Readonly<Record<string, number>> | undefined,
  extra: Readonly<Record<string, number>> | undefined
): Readonly<Record<string, number>> | undefined {
  if (!base && !extra) return undefined;
  const merged: Record<string, number> = {};
  const lowerToKey = new Map<string, string>();
  for (const source of [base, extra]) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      const clean = k.trim();
      if (!clean || !Number.isFinite(v)) continue;
      const lower = clean.toLowerCase();
      const prev = lowerToKey.get(lower);
      if (prev !== undefined && prev !== clean) delete merged[prev];
      lowerToKey.set(lower, clean);
      merged[clean] = v;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function cloneCircuitIr(ir: CircuitIR): CircuitIR {
  return structuredClone(ir);
}

/**
 * Produces an in-memory mutated clone of `CircuitIR` for `preflight-guard` faults
 * without ever mutating the original IR or touching disk files.
 */
export function mutateCircuitIrForPreflightGuard(
  ir: CircuitIR,
  spec: SimSpec,
  fault: FaultCaseSpec
): CircuitIR {
  const cloned = cloneCircuitIr(ir);
  const mutation = fault.preflightMutation ?? "drop-ground";

  if (mutation === "drop-ground") {
    const groundSpec = resolveGroundSpec(spec.ground);
    const groundKeys = new Set<string>(
      ["0", groundSpec.net, ...groundSpec.aliases].map((s) => s.trim().toLowerCase())
    );
    for (const net of cloned.nets) {
      if (
        net.isGround ||
        groundKeys.has(net.name.trim().toLowerCase()) ||
        groundKeys.has(net.normalizedName.trim().toLowerCase()) ||
        net.labels.some((lbl) => groundKeys.has(lbl.trim().toLowerCase()))
      ) {
        groundKeys.add(net.name.trim().toLowerCase());
        groundKeys.add(net.normalizedName.trim().toLowerCase());
        for (const lbl of net.labels) groundKeys.add(lbl.trim().toLowerCase());
      }
    }

    const renamedNet = "NO_GROUND_FAULT_NET";
    const mutatedNets = cloned.nets.map((net) => {
      const isGnd =
        net.isGround ||
        groundKeys.has(net.name.trim().toLowerCase()) ||
        groundKeys.has(net.normalizedName.trim().toLowerCase()) ||
        net.labels.some((lbl) => groundKeys.has(lbl.trim().toLowerCase()));
      if (!isGnd) return net;
      return {
        ...net,
        name: renamedNet,
        normalizedName: renamedNet,
        isGround: false,
        labels: [],
      };
    });

    const mutatedComponents = cloned.components.map((comp) => ({
      ...comp,
      pins: comp.pins.map((pin) => {
        if (pin.netName && groundKeys.has(pin.netName.trim().toLowerCase())) {
          return { ...pin, netName: renamedNet };
        }
        return pin;
      }),
    }));

    return {
      ...cloned,
      nets: mutatedNets,
      components: mutatedComponents,
    };
  }

  // inject-unmodeled-ic
  const ref = fault.targetRef?.trim() || "U_FAULT_GUARD";
  const firstSheet = cloned.project.sheets[0];
  const groundNetName = resolveGroundSpec(spec.ground).net;
  const fallbackSignalNet =
    cloned.nets.find((n) => !n.isGround && n.name.trim().toLowerCase() !== groundNetName.trim().toLowerCase())
      ?.name ?? groundNetName;
  const syntheticIc: ComponentIR = {
    uniqueId: `fault-guard:${ref}`,
    primitiveId: `fault-guard-prim:${ref}`,
    ref,
    sheetId: firstSheet?.id ?? "sheet-1",
    sheetName: firstSheet?.name ?? "Schematic1",
    kind: "ic",
    name: "UNMODELED_FAULT_GUARD_IC",
    valueRaw: "UNMODELED_FAULT_GUARD_IC",
    deviceName: "UNMODELED_FAULT_GUARD_IC",
    modelName: "UNMODELED_FAULT_GUARD_IC",
    attributes: {},
    transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
    pins: [
      { pinNumber: "1", pinName: "IN", x: 0, y: 0, netName: fallbackSignalNet, connection: "connected" },
      { pinNumber: "2", pinName: "OUT", x: 10, y: 0, netName: fallbackSignalNet, connection: "connected" },
      { pinNumber: "3", pinName: "GND", x: 0, y: 10, netName: groundNetName, connection: "connected" },
    ],
    source: { file: firstSheet?.file ?? "in-memory-fault-guard" },
  };

  return {
    ...cloned,
    components: [...cloned.components, syntheticIc],
  };
}

function runPreflightGuardFault(
  ir: CircuitIR,
  spec: SimSpec,
  fault: FaultCaseSpec
): FaultCaseResult {
  const t0 = performance.now();
  const targetRef = resolveFaultTargetRef(fault, ir, spec);
  const description = resolveFaultDescription(fault, targetRef);
  const severity = fault.severity ?? resolveDefaultFaultSeverity(fault.category);

  const mutatedIr = mutateCircuitIrForPreflightGuard(ir, spec, fault);
  const pf = preflightValidate(mutatedIr, spec);
  const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
  const errorDiags = pf.diagnostics.filter((d) => d.severity === "error");

  if (!pf.ok) {
    const codes = [...new Set(errorDiags.map((d) => d.code))];
    return {
      faultId: fault.id,
      category: fault.category,
      targetRef,
      description,
      outcome: "blocked-preflight",
      triggeredLimitIds: [],
      metricDeltas: [],
      severity,
      recommendation: `Preflight 门禁已零求解器调用拦截该结构性故障（诊断码: ${
        codes.join(", ") || "PREFLIGHT_ERROR"
      }），有效阻断无效网表进入 SPICE 求解阶段。`,
      durationMs,
      diagnostics: errorDiags,
    };
  }

  return {
    faultId: fault.id,
    category: fault.category,
    targetRef,
    description,
    outcome: "escaped",
    triggeredLimitIds: [],
    metricDeltas: [],
    severity,
    recommendation: buildBlindspotRecommendation(fault, targetRef),
    durationMs,
    diagnostics: pf.diagnostics,
  };
}

function upsertSubstitution(
  existing: readonly SubstitutionSpec[] | undefined,
  next: SubstitutionSpec
): readonly SubstitutionSpec[] {
  const targetKey = next.ref.trim().toLowerCase();
  const list = existing ?? [];
  let replaced = false;
  const out = list.map((sub) => {
    if (sub.ref.trim().toLowerCase() === targetKey) {
      replaced = true;
      return sub.pinMap && !next.pinMap ? { ...next, pinMap: sub.pinMap } : next;
    }
    return sub;
  });
  return replaced ? out : [...out, next];
}

interface PreparedFaultCompile {
  readonly ok: true;
  readonly spec: SimSpec;
  readonly preflight: PreflightValidationResult;
  readonly plan: SamplePlan;
  readonly valueOverrides?: Readonly<Record<string, number>>;
}

interface PreparedFaultError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly diagnostics?: readonly Diagnostic[];
}

function prepareFaultCompilation(
  ir: CircuitIR,
  baseSpec: SimSpec,
  basePreflight: PreflightValidationResult,
  baseOverrides: Readonly<Record<string, number>> | undefined,
  fault: FaultCaseSpec,
  index: number
): PreparedFaultCompile | PreparedFaultError {
  const defaultTemp =
    fault.temperatureC ?? baseSpec.temperatureDrift?.nominalTempC ?? 25;
  let supplyScale = 1;
  let faultOverrides: Record<string, number> | undefined;
  let faultSpec: SimSpec = baseSpec;
  let needsRePreflight = false;

  const resolveNominalValue = (comp: ComponentIR): number | undefined => {
    const key = comp.ref.trim().toLowerCase();
    if (baseOverrides) {
      for (const [k, v] of Object.entries(baseOverrides)) {
        if (k.trim().toLowerCase() === key && Number.isFinite(v) && v > 0) return v;
      }
    }
    const parsed = comp.parsedValue?.value ?? parseFallbackNumericValue(comp.valueRaw);
    return parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };

  if (fault.category === "open") {
    const ref = fault.targetRef?.trim();
    const comp = ref ? findComponentByRef(ir, ref) : undefined;
    if (!comp) {
      return {
        ok: false,
        code: "UNKNOWN_SPEC_REFERENCE",
        message: `Fault "${fault.id}" references unknown component "${ref ?? ""}".`,
      };
    }
    if (comp.kind === "resistor") {
      faultOverrides = { [comp.ref]: fault.openResistanceOhm ?? DEFAULT_OPEN_RESISTANCE_OHM };
    } else if (comp.kind === "capacitor") {
      faultOverrides = { [comp.ref]: fault.openCapacitanceF ?? DEFAULT_OPEN_CAPACITANCE_F };
    } else {
      const openR = fault.openResistanceOhm ?? DEFAULT_OPEN_RESISTANCE_OHM;
      faultSpec = {
        ...baseSpec,
        substitutions: upsertSubstitution(baseSpec.substitutions, {
          ref: comp.ref,
          kind: "resistor",
          value: openR,
          reason: `Fault injection open on ${comp.ref} (${openR} Ohm)`,
        }),
      };
      needsRePreflight = true;
    }
  } else if (fault.category === "short") {
    const ref = fault.targetRef?.trim();
    const comp = ref ? findComponentByRef(ir, ref) : undefined;
    if (!comp) {
      return {
        ok: false,
        code: "UNKNOWN_SPEC_REFERENCE",
        message: `Fault "${fault.id}" references unknown component "${ref ?? ""}".`,
      };
    }
    const shortR = fault.shortResistanceOhm ?? DEFAULT_SHORT_RESISTANCE_OHM;
    if (comp.kind === "resistor") {
      faultOverrides = { [comp.ref]: shortR };
    } else if (
      fault.shortResistanceOhm !== undefined &&
      fault.shortResistanceOhm !== DEFAULT_SHORT_RESISTANCE_OHM
    ) {
      faultSpec = {
        ...baseSpec,
        substitutions: upsertSubstitution(baseSpec.substitutions, {
          ref: comp.ref,
          kind: "resistor",
          value: shortR,
          reason: `Fault injection short on ${comp.ref} (${shortR} Ohm)`,
        }),
      };
      needsRePreflight = true;
    } else {
      faultSpec = {
        ...baseSpec,
        substitutions: upsertSubstitution(baseSpec.substitutions, {
          ref: comp.ref,
          kind: "short",
          reason: `Fault injection short on ${comp.ref}`,
        }),
      };
      needsRePreflight = true;
    }
  } else if (fault.category === "drift") {
    const ref = fault.targetRef?.trim();
    const comp = ref ? findComponentByRef(ir, ref) : undefined;
    if (!comp) {
      return {
        ok: false,
        code: "UNKNOWN_SPEC_REFERENCE",
        message: `Fault "${fault.id}" references unknown component "${ref ?? ""}".`,
      };
    }
    if (comp.kind !== "resistor" && comp.kind !== "capacitor" && comp.kind !== "inductor") {
      return {
        ok: false,
        code: "INVALID_SPEC_SEMANTICS",
        message: `Drift fault "${fault.id}" requires passive R/C/L component (got ${comp.ref} kind=${comp.kind}).`,
      };
    }
    const nominal = resolveNominalValue(comp);
    if (nominal === undefined) {
      return {
        ok: false,
        code: "INVALID_UNIT_VALUE",
        message: `Cannot apply drift fault "${fault.id}": component "${comp.ref}" has no positive nominal value.`,
      };
    }
    faultOverrides = { [comp.ref]: nominal * (fault.driftFactor ?? DEFAULT_DRIFT_FACTOR) };
  } else if (fault.category === "supply-fault") {
    supplyScale = fault.supplyScale ?? DEFAULT_SUPPLY_UNDER_SCALE;
  } else if (fault.category === "load-fault") {
    const loadRef = fault.targetRef?.trim() || resolveLoadResistorRef(ir, baseSpec);
    const comp = loadRef ? findComponentByRef(ir, loadRef) : undefined;
    if (!comp) {
      return {
        ok: false,
        code: "UNKNOWN_SPEC_REFERENCE",
        message: `Load fault "${fault.id}" could not resolve target load resistor "${loadRef ?? ""}".`,
      };
    }
    const nominal = resolveNominalValue(comp);
    const targetOhm =
      fault.loadOhm ?? (nominal !== undefined ? nominal * DEFAULT_LOAD_FAULT_RATIO : undefined);
    if (targetOhm === undefined || !Number.isFinite(targetOhm) || targetOhm <= 0) {
      return {
        ok: false,
        code: "INVALID_UNIT_VALUE",
        message: `Cannot compute loadOhm for load fault "${fault.id}" on "${comp.ref}".`,
      };
    }
    faultOverrides = { [comp.ref]: targetOhm };
  }

  const preflight = needsRePreflight ? preflightValidate(ir, faultSpec) : basePreflight;
  if (!preflight.ok) {
    const errDiags = preflight.diagnostics.filter((d) => d.severity === "error");
    return {
      ok: false,
      code: errDiags[0]?.code ?? "COMPILE_ERROR",
      message: errDiags.map((d) => d.message).join(" ") || `Preflight failed for fault "${fault.id}".`,
      diagnostics: errDiags,
    };
  }

  const mergedValues = mergeOverrides(baseOverrides, faultOverrides);
  const plan: SamplePlan = {
    id: `fault:${fault.id}`,
    kind: "corner",
    index,
    temperatureC: defaultTemp,
    supplyScale,
    componentValues: mergedValues ?? {},
    labels: {
      faultId: fault.id,
      faultCategory: fault.category,
    },
  };

  return {
    ok: true,
    spec: faultSpec,
    preflight,
    plan,
    ...(mergedValues !== undefined ? { valueOverrides: mergedValues } : {}),
  };
}

async function loadValidatedSpec(
  options: RunFaultInjectionOptions,
  diagnostics: Diagnostic[]
): Promise<SimSpec | undefined> {
  if (options.spec !== undefined) {
    const res = validateSimSpec(options.spec);
    diagnostics.push(...res.diagnostics);
    return res.ok ? res.spec : undefined;
  }
  if (options.specPath !== undefined) {
    const resolvedPath = resolve(options.specPath);
    let rawText: string | undefined;
    try {
      rawText = await readFile(resolvedPath, "utf8");
    } catch (error) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SCHEMA",
          severity: "error",
          stage: "spec",
          location: { file: options.specPath },
          message: `Failed to read SimSpec file "${options.specPath}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        })
      );
      return undefined;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText.replace(/^\uFEFF/, ""));
    } catch (error) {
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SCHEMA",
          severity: "error",
          stage: "spec",
          location: { file: options.specPath },
          message: `Invalid JSON in SimSpec file "${options.specPath}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        })
      );
      return undefined;
    }
    const res = validateSimSpec(parsedJson);
    diagnostics.push(...attachSpecLocation(res.diagnostics, options.specPath));
    return res.ok ? res.spec : undefined;
  }
  diagnostics.push(
    createDiagnostic({
      code: "INVALID_SPEC_SCHEMA",
      severity: "error",
      stage: "spec",
      message: "Missing required SimSpec: provide options.spec or options.specPath.",
    })
  );
  return undefined;
}

function validateRunnerOptions(
  options: RunFaultInjectionOptions,
  diagnostics: Diagnostic[]
): readonly FaultCaseSpec[] | undefined {
  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) || options.concurrency < 1)
  ) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "concurrency" must be an integer >= 1 (got ${String(options.concurrency)}).`,
      })
    );
  }
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "timeoutMs" must be a finite number > 0 (got ${String(options.timeoutMs)}).`,
      })
    );
  }
  if (
    options.maxFaults !== undefined &&
    (!Number.isInteger(options.maxFaults) || options.maxFaults < 1)
  ) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: `Option "maxFaults" must be an integer >= 1 (got ${String(options.maxFaults)}).`,
      })
    );
  }
  if (options.componentValueOverrides !== undefined) {
    for (const [ref, val] of Object.entries(options.componentValueOverrides)) {
      if (!ref.trim() || !Number.isFinite(val) || val <= 0) {
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SEMANTICS",
            severity: "error",
            stage: "spec",
            ...(ref.trim() ? { ref: ref.trim() } : {}),
            message: `componentValueOverrides["${ref}"] must be a finite positive number (got ${String(val)}).`,
          })
        );
      }
    }
  }
  if (options.faults !== undefined) {
    const validated = validateFaultCaseSpecs(options.faults, "options.faults");
    diagnostics.push(...validated.diagnostics);
    return validated.ok ? validated.faults : undefined;
  }
  return undefined;
}

function validateExplicitFaultCrossRefs(
  ir: CircuitIR,
  spec: SimSpec,
  faults: readonly FaultCaseSpec[],
  diagnostics: Diagnostic[]
): void {
  for (const fault of faults) {
    if (fault.category === "open" || fault.category === "short" || fault.category === "drift") {
      const ref = fault.targetRef?.trim();
      if (!ref || !findComponentByRef(ir, ref)) {
        diagnostics.push(
          createDiagnostic({
            code: "UNKNOWN_SPEC_REFERENCE",
            severity: "error",
            stage: "preflight",
            ...(ref ? { ref } : {}),
            message: `Fault "${fault.id}" (${fault.category}) references unknown component "${ref ?? ""}" not present in schematic.`,
          })
        );
      }
    } else if (fault.category === "load-fault") {
      const loadRef = fault.targetRef?.trim() || resolveLoadResistorRef(ir, spec);
      if (!loadRef || !findComponentByRef(ir, loadRef)) {
        diagnostics.push(
          createDiagnostic({
            code: "UNKNOWN_SPEC_REFERENCE",
            severity: "error",
            stage: "preflight",
            ...(loadRef ? { ref: loadRef } : {}),
            message: `Load fault "${fault.id}" could not resolve a load resistor in schematic.`,
          })
        );
      }
    }
  }
}

async function writeFaultOutputs(
  report: FaultInjectionReport,
  resolvedOutDir: string | undefined,
  explicitHtmlPath: string | undefined
): Promise<void> {
  const outDirHtmlPath =
    resolvedOutDir !== undefined ? join(resolvedOutDir, "fault-report.html") : undefined;
  if (resolvedOutDir !== undefined) {
    await mkdir(resolvedOutDir, { recursive: true });
    await writeFile(
      join(resolvedOutDir, "fault-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8"
    );
  }
  const needsHtml = outDirHtmlPath !== undefined || explicitHtmlPath !== undefined;
  if (!needsHtml) return;
  const html = renderFaultStandaloneHtml(report);
  if (outDirHtmlPath !== undefined) {
    await writeHtmlReport(outDirHtmlPath, html);
  }
  if (explicitHtmlPath !== undefined && explicitHtmlPath !== outDirHtmlPath) {
    await writeHtmlReport(explicitHtmlPath, html);
  }
}

/**
 * Runs read-only automated fault injection & specification blindspot detection (FMEA)
 * against an EasyEDA Pro `.eprj3` project and `SimSpec`.
 *
 * Guarantees:
 * - Strictly read-only on `.eprj3` project files (`readOnlyGuaranteed: true`).
 * - Input/preflight validation failures return `status: "invalid"`, `exitCode: 2`, `solverCalls: 0`.
 * - `preflight-guard` faults mutate an in-memory clone of `CircuitIR` with `0` solver calls.
 */
export async function runFaultInjection(
  projectPath: string,
  options: RunFaultInjectionOptions = {}
): Promise<FaultInjectionReport> {
  const diagnostics: Diagnostic[] = [];
  const validatedExplicitFaults = validateRunnerOptions(options, diagnostics);

  const parseResult = await parseEprj3Project(projectPath);
  diagnostics.push(...parseResult.diagnostics);
  const rawIr = parseResult.circuitIr;
  const projectName = rawIr?.project.name;

  const validatedSpec = await loadValidatedSpec(options, diagnostics);

  let effectiveIr: CircuitIR | undefined;
  let normalizedOverrides: Readonly<Record<string, number>> | undefined;
  let basePreflight: PreflightValidationResult | undefined;

  if (rawIr !== undefined) {
    normalizedOverrides = normalizeComponentValueOverrides(rawIr, options.componentValueOverrides);
    effectiveIr =
      normalizedOverrides !== undefined
        ? applyOverridesToCircuitIr(rawIr, normalizedOverrides)
        : rawIr;

    basePreflight = preflightValidate(effectiveIr, validatedSpec);
    diagnostics.push(...basePreflight.diagnostics);

    if (validatedSpec !== undefined && !hasErrorDiagnostics(diagnostics)) {
      const dryRun = compileToNetlist(effectiveIr, validatedSpec, {
        preflightResult: basePreflight,
        ...(normalizedOverrides !== undefined
          ? { componentValueOverrides: normalizedOverrides }
          : {}),
      });
      diagnostics.push(...dryRun.diagnostics.slice(basePreflight.diagnostics.length));
    }

    if (
      validatedSpec !== undefined &&
      validatedExplicitFaults !== undefined &&
      !hasErrorDiagnostics(diagnostics)
    ) {
      validateExplicitFaultCrossRefs(effectiveIr, validatedSpec, validatedExplicitFaults, diagnostics);
    }
  }

  const resolvedOutDir = options.outDir !== undefined ? resolve(options.outDir) : undefined;
  const explicitHtmlPath = options.htmlPath !== undefined ? resolve(options.htmlPath) : undefined;
  const finalHtmlPath =
    explicitHtmlPath ?? (resolvedOutDir !== undefined ? join(resolvedOutDir, "fault-report.html") : undefined);

  const buildInvalidReport = async (autoGenerated: boolean): Promise<FaultInjectionReport> => {
    const report = summarizeFaultInjectionReport({
      projectPath,
      ...(projectName !== undefined ? { projectName } : {}),
      ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
      ...(resolvedOutDir !== undefined ? { outDir: resolvedOutDir } : {}),
      ...(finalHtmlPath !== undefined ? { htmlReportPath: finalHtmlPath } : {}),
      autoGenerated,
      solverCalls: 0,
      cases: [],
      diagnostics,
      invalid: true,
    });
    await writeFaultOutputs(report, resolvedOutDir, explicitHtmlPath);
    return report;
  };

  if (
    hasErrorDiagnostics(diagnostics) ||
    effectiveIr === undefined ||
    validatedSpec === undefined ||
    basePreflight === undefined
  ) {
    return buildInvalidReport(options.faults === undefined && options.auto !== false);
  }

  // Assemble fault list (explicit and/or auto-generated)
  let faultList: FaultCaseSpec[] = [];
  let autoGenerated = false;
  if (validatedExplicitFaults !== undefined && validatedExplicitFaults.length > 0) {
    faultList = [...validatedExplicitFaults];
    if (options.auto === true) {
      const generated = generateAutoFaultCases(effectiveIr, validatedSpec, {
        ...(options.maxFaults !== undefined ? { maxFaults: options.maxFaults } : {}),
        ...(options.includePreflightGuards !== undefined
          ? { includePreflightGuards: options.includePreflightGuards }
          : {}),
      });
      const existingIds = new Set(faultList.map((f) => f.id.toLowerCase()));
      for (const g of generated) {
        if (!existingIds.has(g.id.toLowerCase())) {
          faultList.push(g);
        }
      }
      if (options.maxFaults !== undefined) {
        faultList = faultList.slice(0, options.maxFaults);
      }
      autoGenerated = true;
    }
  } else if (options.auto !== false) {
    faultList = generateAutoFaultCases(effectiveIr, validatedSpec, {
      ...(options.maxFaults !== undefined ? { maxFaults: options.maxFaults } : {}),
      ...(options.includePreflightGuards !== undefined
        ? { includePreflightGuards: options.includePreflightGuards }
        : {}),
    });
    autoGenerated = true;
  }

  if (faultList.length === 0) {
    diagnostics.push(
      createDiagnostic({
        code: "INVALID_SPEC_SEMANTICS",
        severity: "error",
        stage: "spec",
        message: "No fault cases were provided or generated (enable auto or pass explicit faults).",
      })
    );
    return buildInvalidReport(autoGenerated);
  }

  const results = new Array<FaultCaseResult | undefined>(faultList.length);
  const simIndices: number[] = [];

  for (let i = 0; i < faultList.length; i++) {
    const fault = faultList[i]!;
    if (fault.category === "preflight-guard") {
      results[i] = runPreflightGuardFault(effectiveIr, validatedSpec, fault);
    } else {
      simIndices.push(i);
    }
  }

  let solverCalls = 0;
  let baselineNominal: CaseEvaluation | undefined;
  let baselineFailed = false;
  let cancelled = options.signal?.aborted === true;
  let timedOut = false;

  if (simIndices.length > 0 && !cancelled) {
    const concurrency = Math.max(1, options.concurrency ?? 1);
    const pool = new FaultSolverPool(concurrency, options.solverFactory ?? createWasmSpiceSolver);

    const runCompiledEval = async (
      specToUse: SimSpec,
      preflightToUse: PreflightValidationResult,
      plan: SamplePlan,
      overridesToUse: Readonly<Record<string, number>> | undefined
    ): Promise<CaseEvaluation> => {
      if (cancelled || options.signal?.aborted) {
        cancelled = true;
        return createFailedCaseEvaluation(plan, specToUse.limits, {
          code: "CANCELLED",
          message: "Fault injection cancelled before execution.",
        });
      }
      const compiled = compileToNetlist(effectiveIr, specToUse, {
        preflightResult: preflightToUse,
        temperatureC: plan.temperatureC,
        supplyScale: plan.supplyScale,
        ...(overridesToUse !== undefined ? { componentValueOverrides: overridesToUse } : {}),
        title: `${effectiveIr.project.name} [${plan.id}]`,
      });
      if (!compiled.ok || compiled.netlist === undefined) {
        const msg =
          compiled.diagnostics
            .filter((d) => d.severity === "error")
            .map((d) => d.message)
            .join(" ") || `Failed to compile SPICE netlist for "${plan.id}".`;
        return createFailedCaseEvaluation(plan, specToUse.limits, {
          code: "COMPILE_ERROR",
          message: msg,
        });
      }

      const solver = await pool.acquire();
      try {
        if (cancelled || options.signal?.aborted) {
          cancelled = true;
          return createFailedCaseEvaluation(plan, specToUse.limits, {
            code: "CANCELLED",
            message: "Fault injection cancelled before solver run.",
          });
        }
        solverCalls += 1;
        const t0 = performance.now();
        const simResult = await solver.run(compiled.netlist, {
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        const durationMs = Math.max(0, Number((performance.now() - t0).toFixed(3)));
        return evaluateCase(plan, simResult, specToUse.limits, {
          nodeMap: compiled.nodeMap,
          durationMs,
        });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        if (error instanceof SpiceSimulationError) {
          if (error.code === "CANCELLED" || options.signal?.aborted) {
            cancelled = true;
          } else if (error.code === "INIT_TIMEOUT" || error.code === "RUN_TIMEOUT") {
            timedOut = true;
          }
          diagnostics.push(
            createDiagnostic({
              code:
                error.code === "CANCELLED"
                  ? "ANALYSIS_CANCELLED"
                  : error.code === "INIT_TIMEOUT" || error.code === "RUN_TIMEOUT"
                    ? "SOLVER_TIMEOUT"
                    : "SOLVER_ERROR",
              severity: "error",
              stage: "solve",
              caseId: plan.id,
              message: msg,
              details: { solverErrorCode: error.code },
            })
          );
          return createFailedCaseEvaluation(plan, specToUse.limits, {
            code: error.code,
            message: msg,
          });
        }
        if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          cancelled = true;
          return createFailedCaseEvaluation(plan, specToUse.limits, {
            code: "CANCELLED",
            message: msg,
          });
        }
        diagnostics.push(
          createDiagnostic({
            code: "SOLVER_ERROR",
            severity: "error",
            stage: "solve",
            caseId: plan.id,
            message: msg,
          })
        );
        return createFailedCaseEvaluation(plan, specToUse.limits, {
          code: "SOLVER_ERROR",
          message: msg,
        });
      } finally {
        pool.release(solver);
      }
    };

    try {
      const nominalPlan = createNominalPlan(effectiveIr, validatedSpec, {
        ...(normalizedOverrides !== undefined ? { componentValues: normalizedOverrides } : {}),
      });
      baselineNominal = await runCompiledEval(
        validatedSpec,
        basePreflight,
        nominalPlan,
        normalizedOverrides
      );

      if (baselineNominal.solverErrorCode !== undefined) {
        baselineFailed = true;
      }

      if (!baselineFailed && !cancelled) {
        const workerCount = Math.min(concurrency, simIndices.length);
        let cursor = 0;

        const worker = async (): Promise<void> => {
          while (!cancelled && !options.signal?.aborted) {
            const pos = cursor++;
            if (pos >= simIndices.length) break;
            const faultIdx = simIndices[pos]!;
            const fault = faultList[faultIdx]!;
            const prepared = prepareFaultCompilation(
              effectiveIr,
              validatedSpec,
              basePreflight,
              normalizedOverrides,
              fault,
              faultIdx
            );
            if (!prepared.ok) {
              const targetRef = resolveFaultTargetRef(fault, effectiveIr, validatedSpec);
              results[faultIdx] = {
                faultId: fault.id,
                category: fault.category,
                targetRef,
                description: resolveFaultDescription(fault, targetRef),
                outcome: "solver-error",
                triggeredLimitIds: [],
                metricDeltas: [],
                severity: fault.severity ?? resolveDefaultFaultSeverity(fault.category),
                recommendation: `故障编译准备失败 (${prepared.code})：${prepared.message}`,
                solverErrorCode: prepared.code,
                errorMessage: prepared.message,
                ...(prepared.diagnostics !== undefined ? { diagnostics: prepared.diagnostics } : {}),
              };
              continue;
            }
            const faultEval = await runCompiledEval(
              prepared.spec,
              prepared.preflight,
              prepared.plan,
              prepared.valueOverrides
            );
            results[faultIdx] = evaluateFaultOutcome(baselineNominal, faultEval, fault);
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      }
    } finally {
      await pool.dispose();
    }
  }

  // Fill any unexecuted simulation cases when cancelled or baseline failed
  const finalizedCases: FaultCaseResult[] = faultList.map((fault, i) => {
    const existing = results[i];
    if (existing !== undefined) return existing;
    const targetRef = resolveFaultTargetRef(fault, effectiveIr, validatedSpec);
    const code = cancelled ? "CANCELLED" : "BASELINE_SOLVER_ERROR";
    const msg = cancelled
      ? "Fault injection was cancelled before this case executed."
      : "Baseline nominal simulation failed; fault case skipped.";
    return {
      faultId: fault.id,
      category: fault.category,
      targetRef,
      description: resolveFaultDescription(fault, targetRef),
      outcome: "solver-error",
      triggeredLimitIds: [],
      metricDeltas: [],
      severity: fault.severity ?? resolveDefaultFaultSeverity(fault.category),
      recommendation: `未能完成仿真评估（${code}）：${msg}`,
      solverErrorCode: code,
      errorMessage: msg,
    };
  });

  const report = summarizeFaultInjectionReport({
    projectPath,
    ...(projectName !== undefined ? { projectName } : {}),
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    ...(resolvedOutDir !== undefined ? { outDir: resolvedOutDir } : {}),
    ...(finalHtmlPath !== undefined ? { htmlReportPath: finalHtmlPath } : {}),
    autoGenerated,
    solverCalls,
    ...(baselineNominal !== undefined ? { baselineNominal } : {}),
    cases: finalizedCases,
    diagnostics,
    cancelled,
    timedOut,
    baselineFailed,
  });

  await writeFaultOutputs(report, resolvedOutDir, explicitHtmlPath);
  return report;
}
