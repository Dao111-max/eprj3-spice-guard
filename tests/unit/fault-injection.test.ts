import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CaseEvaluation, CircuitIR, SamplePlan, SimSpec } from "../../src/core/index.js";
import {
  FAULT_CATEGORIES,
  FAULT_OUTCOMES,
  FAULT_PREFLIGHT_MUTATIONS,
  FAULT_REPORT_STATUSES,
  FAULT_SEVERITIES,
  isFaultCategory,
  isFaultOutcome,
  isFaultPreflightMutation,
  isFaultReportStatus,
  isFaultSeverity,
  validateFaultCaseSpecs,
  type FaultCaseResult,
  type FaultCaseSpec,
  type FaultInjectionReport,
} from "../../src/core/fault-injection.js";
import {
  evaluateFaultOutcome,
  generateAutoFaultCases,
  summarizeFaultInjectionReport,
} from "../../src/analysis/fault-injection.js";
import {
  mutateCircuitIrForPreflightGuard,
  runFaultInjection,
} from "../../src/app/fault-runner.js";
import {
  hasFaultInjectionContent,
  renderFaultHtmlSection,
  renderFaultStandaloneHtml,
  renderFaultSummarySvg,
} from "../../src/render/fault-charts.js";
import type { SpiceSimulationResult, SpiceSolver } from "../../src/spice/types.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const project555 = fileURLToPath(
  new URL("../../examples/01-555-breathing/project/typec-555-breathing-led.eprj3", import.meta.url)
);
const spec555: SimSpec = JSON.parse(
  readFileSync(new URL("../../examples/01-555-breathing/spec/sim-spec.json", import.meta.url), "utf8")
);
const projectTl431 = fileURLToPath(
  new URL("../../examples/02-active-filter-ref/project/active-filter-ref.eprj3", import.meta.url)
);
const specTl431: SimSpec = JSON.parse(
  readFileSync(
    new URL("../../examples/02-active-filter-ref/spec/tran-ref-load.sim-spec.json", import.meta.url),
    "utf8"
  )
);

function makeSyntheticIr(): CircuitIR {
  return {
    schemaVersion: 1,
    project: {
      name: "synthetic-led-driver",
      manifestPath: "synthetic.eprj3",
      rootDir: ".",
      schematicNames: ["Main"],
      sheets: [{ id: "s1", name: "Main", schematicName: "Main", file: "main.esch2" }],
    },
    components: [
      {
        uniqueId: "u-ic1",
        primitiveId: "p-ic1",
        ref: "U1",
        sheetId: "s1",
        sheetName: "Main",
        kind: "ic",
        name: "TLC555",
        valueRaw: "TLC555",
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [
          { pinNumber: "1", pinName: "GND", x: 0, y: 0, netName: "GND", connection: "connected" },
          { pinNumber: "2", pinName: "TRIG", x: 0, y: 1, netName: "V_RAMP", connection: "connected" },
          { pinNumber: "3", pinName: "OUT", x: 0, y: 2, netName: "OUT_SIG", connection: "connected" },
          { pinNumber: "8", pinName: "VDD", x: 0, y: 3, netName: "VCC", connection: "connected" },
        ],
        source: { file: "main.esch2" },
      },
      {
        uniqueId: "u-r6",
        primitiveId: "p-r6",
        ref: "R6",
        sheetId: "s1",
        sheetName: "Main",
        kind: "resistor",
        name: "R6",
        valueRaw: "47k",
        parsedValue: { value: 47000, unit: "ohm", syntax: "eda", raw: "47k" },
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [
          { pinNumber: "1", pinName: "1", x: 0, y: 0, netName: "OUT_SIG", connection: "connected" },
          { pinNumber: "2", pinName: "2", x: 1, y: 0, netName: "V_RAMP", connection: "connected" },
        ],
        source: { file: "main.esch2" },
      },
      {
        uniqueId: "u-c5",
        primitiveId: "p-c5",
        ref: "C5",
        sheetId: "s1",
        sheetName: "Main",
        kind: "capacitor",
        name: "C5",
        valueRaw: "47uF",
        parsedValue: { value: 47e-6, unit: "F", syntax: "eda", raw: "47uF" },
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [
          { pinNumber: "1", pinName: "1", x: 0, y: 0, netName: "V_RAMP", connection: "connected" },
          { pinNumber: "2", pinName: "2", x: 1, y: 0, netName: "GND", connection: "connected" },
        ],
        source: { file: "main.esch2" },
      },
      {
        uniqueId: "u-cdec",
        primitiveId: "p-cdec",
        ref: "C_DEC",
        sheetId: "s1",
        sheetName: "Main",
        kind: "capacitor",
        name: "C_DEC",
        valueRaw: "100nF",
        parsedValue: { value: 1e-7, unit: "F", syntax: "eda", raw: "100nF" },
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [
          { pinNumber: "1", pinName: "1", x: 0, y: 0, netName: "VCC", connection: "connected" },
          { pinNumber: "2", pinName: "2", x: 1, y: 0, netName: "GND", connection: "connected" },
        ],
        source: { file: "main.esch2" },
      },
      {
        uniqueId: "u-led",
        primitiveId: "p-led",
        ref: "LED3",
        sheetId: "s1",
        sheetName: "Main",
        kind: "led",
        name: "LED3",
        valueRaw: "LED",
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [
          { pinNumber: "1", pinName: "A", x: 0, y: 0, netName: "LED3_A", connection: "connected" },
          { pinNumber: "2", pinName: "K", x: 1, y: 0, netName: "OUT_SIG", connection: "connected" },
        ],
        source: { file: "main.esch2" },
      },
      {
        uniqueId: "u-r10",
        primitiveId: "p-r10",
        ref: "R10",
        sheetId: "s1",
        sheetName: "Main",
        kind: "resistor",
        name: "R10",
        valueRaw: "22",
        parsedValue: { value: 22, unit: "ohm", syntax: "eda", raw: "22" },
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [
          { pinNumber: "1", pinName: "1", x: 0, y: 0, netName: "VCC", connection: "connected" },
          { pinNumber: "2", pinName: "2", x: 1, y: 0, netName: "LED3_A", connection: "connected" },
        ],
        source: { file: "main.esch2" },
      },
      {
        uniqueId: "u-rload",
        primitiveId: "p-rload",
        ref: "R_LOAD",
        sheetId: "s1",
        sheetName: "Main",
        kind: "resistor",
        name: "R_LOAD",
        valueRaw: "1k",
        parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1k" },
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [
          { pinNumber: "1", pinName: "1", x: 0, y: 0, netName: "OUT_SIG", connection: "connected" },
          { pinNumber: "2", pinName: "2", x: 1, y: 0, netName: "GND", connection: "connected" },
        ],
        source: { file: "main.esch2" },
      },
    ],
    nets: [
      { name: "GND", normalizedName: "GND", isGround: true, isPower: false, pins: [], labels: ["GND"], wireSegments: 1 },
      { name: "VCC", normalizedName: "VCC", isGround: false, isPower: true, pins: [], labels: ["VCC"], wireSegments: 1 },
      { name: "V_RAMP", normalizedName: "V_RAMP", isGround: false, isPower: false, pins: [], labels: ["V_RAMP"], wireSegments: 1 },
      { name: "OUT_SIG", normalizedName: "OUT_SIG", isGround: false, isPower: false, pins: [], labels: ["OUT_SIG"], wireSegments: 1 },
      { name: "LED3_A", normalizedName: "LED3_A", isGround: false, isPower: false, pins: [], labels: ["LED3_A"], wireSegments: 1 },
    ],
    unconnectedPins: [],
    diagnostics: [],
  };
}

function makeSyntheticSpec(): SimSpec {
  return {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "tran", stepS: 0.01, stopS: 2 },
    sources: [
      { name: "V_SUP", kind: "voltage", posNet: "VCC", negNet: "GND", waveform: { kind: "dc", value: 5 } },
    ],
    fix: { allowedRefs: ["R6"] },
    monteCarlo: {
      seed: 1,
      samples: 10,
      vary: [
        { ref: "R6", distribution: "uniform", relativeHalfWidth: 0.01 },
        { ref: "C5", distribution: "uniform", relativeHalfWidth: 0.2 },
      ],
    },
    limits: [
      { id: "out-v", probe: "v(OUT_SIG)", metric: "avg", min: 2.0, max: 3.0, unit: "V" },
    ],
  };
}

function makeCaseEval(
  id: string,
  status: CaseEvaluation["status"],
  val: number,
  margin: number,
  solverErrorCode?: string
): CaseEvaluation {
  const plan: SamplePlan = {
    id,
    kind: id === "nominal" ? "nominal" : "corner",
    index: 0,
    temperatureC: 25,
    supplyScale: 1,
    componentValues: {},
  };
  return {
    id,
    kind: plan.kind,
    index: 0,
    status,
    parameters: plan,
    limits: [
      {
        limitId: "vout-avg",
        probe: "v(VOUT)",
        metric: "avg",
        status,
        measuredValue: val,
        min: 4.9,
        max: 5.1,
        unit: "V",
        margin,
      },
    ],
    worstMargin: margin,
    ...(solverErrorCode !== undefined ? { solverErrorCode, errorMessage: "mock solver err" } : {}),
  };
}

test("core contracts: type guards, JSON schema v1, and validateFaultCaseSpecs cover all 6 categories", () => {
  assert.deepEqual([...FAULT_CATEGORIES], [
    "open",
    "short",
    "drift",
    "supply-fault",
    "load-fault",
    "preflight-guard",
  ]);
  assert.deepEqual([...FAULT_OUTCOMES], ["detected", "escaped", "solver-error", "blocked-preflight"]);
  assert.deepEqual([...FAULT_SEVERITIES], ["critical", "major", "minor"]);
  assert.deepEqual([...FAULT_PREFLIGHT_MUTATIONS], ["drop-ground", "inject-unmodeled-ic"]);
  assert.deepEqual([...FAULT_REPORT_STATUSES], ["pass", "blindspot", "invalid", "incomplete"]);

  for (const c of FAULT_CATEGORIES) assert.equal(isFaultCategory(c), true);
  assert.equal(isFaultCategory("thermal"), false);
  for (const o of FAULT_OUTCOMES) assert.equal(isFaultOutcome(o), true);
  assert.equal(isFaultOutcome("unknown"), false);
  for (const s of FAULT_SEVERITIES) assert.equal(isFaultSeverity(s), true);
  assert.equal(isFaultSeverity("blocker"), false);
  for (const m of FAULT_PREFLIGHT_MUTATIONS) assert.equal(isFaultPreflightMutation(m), true);
  assert.equal(isFaultPreflightMutation("drop-vcc"), false);
  for (const st of FAULT_REPORT_STATUSES) assert.equal(isFaultReportStatus(st), true);
  assert.equal(isFaultReportStatus("fail"), false);

  const schemaJson = JSON.parse(
    readFileSync(join(repoRoot, "schemas", "fault-injection.v1.schema.json"), "utf8")
  ) as { title?: string; required?: string[]; $defs?: Record<string, unknown> };
  assert.equal(schemaJson.title, "SpiceGuard FaultInjectionReport v1");
  assert.ok(schemaJson.required?.includes("readOnlyGuaranteed"));
  assert.ok(schemaJson.required?.includes("detectionRate"));
  assert.ok(schemaJson.$defs?.faultCaseResult);

  const validAll6: FaultCaseSpec[] = [
    { id: "f-open", category: "open", targetRef: "R10", openResistanceOhm: 1e9, severity: "critical" },
    { id: "f-short", category: "short", targetRef: "C5", shortResistanceOhm: 1e-3, severity: "critical" },
    { id: "f-drift", category: "drift", targetRef: "R6", driftFactor: 2.0, severity: "major" },
    { id: "f-sup", category: "supply-fault", supplyScale: 0.7, severity: "critical" },
    { id: "f-load", category: "load-fault", loadOhm: 200, severity: "major" },
    { id: "f-pf", category: "preflight-guard", preflightMutation: "drop-ground", severity: "critical" },
  ];
  const validRes = validateFaultCaseSpecs(validAll6);
  assert.equal(validRes.ok, true);
  assert.equal(validRes.faults?.length, 6);

  // Invalid cases: empty, duplicate id, missing targetRef on open, negative supplyScale, unknown key
  assert.equal(validateFaultCaseSpecs([]).ok, false);
  assert.equal(
    validateFaultCaseSpecs([
      { id: "dup", category: "open", targetRef: "R1" },
      { id: "dup", category: "short", targetRef: "R2" },
    ]).ok,
    false
  );
  assert.equal(validateFaultCaseSpecs([{ id: "no-ref", category: "open" }]).ok, false);
  assert.equal(
    validateFaultCaseSpecs([{ id: "bad-scale", category: "supply-fault", supplyScale: -0.5 }]).ok,
    false
  );
  assert.equal(
    validateFaultCaseSpecs([{ id: "bad-temp", category: "supply-fault", temperatureC: -300 }]).ok,
    false
  );
  assert.equal(
    validateFaultCaseSpecs([{ id: "extra", category: "supply-fault", bogus: true }]).ok,
    false
  );
});

test("generateAutoFaultCases selects LED series R, timing RC, load, supply 0.7x/1.3x, preflight guards and skips decoupling caps", () => {
  const ir = makeSyntheticIr();
  const spec = makeSyntheticSpec();
  const cases1 = generateAutoFaultCases(ir, spec, { maxFaults: 12, includePreflightGuards: true });
  const cases2 = generateAutoFaultCases(ir, spec, { maxFaults: 12, includePreflightGuards: true });

  // Strictly deterministic ordering
  assert.deepEqual(cases1, cases2);
  assert.ok(cases1.length <= 12 && cases1.length >= 8);

  // All 6 categories represented
  const categories = new Set(cases1.map((c) => c.category));
  for (const cat of FAULT_CATEGORIES) {
    assert.ok(categories.has(cat), `Expected auto faults to include category "${cat}"`);
  }

  // LED series resistor R10 open is #1 top priority
  assert.equal(cases1[0]?.category, "open");
  assert.equal(cases1[0]?.targetRef, "R10");

  // Timing R6 open & drift, C5 open & short, load R_LOAD, supply 0.7x & 1.3x, both preflight guards
  assert.ok(cases1.some((c) => c.category === "open" && c.targetRef === "R6"));
  assert.ok(cases1.some((c) => c.category === "drift" && c.targetRef === "R6" && c.driftFactor === 2));
  assert.ok(cases1.some((c) => c.category === "open" && c.targetRef === "C5"));
  assert.ok(cases1.some((c) => c.category === "short" && c.targetRef === "C5"));
  assert.ok(cases1.some((c) => c.category === "load-fault" && c.targetRef === "R_LOAD" && c.loadOhm === 200));
  assert.ok(cases1.some((c) => c.category === "supply-fault" && c.supplyScale === 0.7));
  assert.ok(cases1.some((c) => c.category === "supply-fault" && c.supplyScale === 1.3));
  assert.ok(cases1.some((c) => c.category === "preflight-guard" && c.preflightMutation === "drop-ground"));
  assert.ok(cases1.some((c) => c.category === "preflight-guard" && c.preflightMutation === "inject-unmodeled-ic"));

  // Rail decoupling cap C_DEC must NOT be spammed
  assert.equal(cases1.some((c) => c.targetRef === "C_DEC"), false);

  // includePreflightGuards: false omits preflight-guard cases
  const noGuards = generateAutoFaultCases(ir, spec, { includePreflightGuards: false });
  assert.equal(noGuards.some((c) => c.category === "preflight-guard"), false);
});

test("evaluateFaultOutcome and summarizeFaultInjectionReport compute detectionRate, blindspot warnings, and exit codes", () => {
  const baseline = makeCaseEval("nominal", "pass", 5.0, 0.1);

  const detectedRes = evaluateFaultOutcome(baseline, makeCaseEval("f1", "fail", 2.5, -2.4), {
    id: "open-R_TOP",
    category: "open",
    targetRef: "R_TOP",
  });
  assert.equal(detectedRes.outcome, "detected");
  assert.deepEqual(detectedRes.triggeredLimitIds, ["vout-avg"]);
  assert.equal(detectedRes.metricDeltas[0]?.delta, -2.5);

  const escapedRes = evaluateFaultOutcome(baseline, makeCaseEval("f2", "pass", 5.0, 0.1), {
    id: "open-R10",
    category: "open",
    targetRef: "R10",
  });
  assert.equal(escapedRes.outcome, "escaped");
  assert.deepEqual(escapedRes.triggeredLimitIds, []);
  assert.match(escapedRes.recommendation, /功能盲区/);
  assert.match(escapedRes.recommendation, /SimSpec\.limits/);

  const solverErrRes = evaluateFaultOutcome(
    baseline,
    makeCaseEval("f3", "unknown", 0, 0, "RUN_TIMEOUT"),
    { id: "short-C5", category: "short", targetRef: "C5" }
  );
  assert.equal(solverErrRes.outcome, "solver-error");
  assert.equal(solverErrRes.solverErrorCode, "RUN_TIMEOUT");

  // Flat-signal regression from baseline "pass" to "unknown" with no solverErrorCode counts as detected
  const collapsedRes = evaluateFaultOutcome(
    baseline,
    makeCaseEval("f4", "unknown", 0, 0),
    { id: "open-R6", category: "open", targetRef: "R6" }
  );
  assert.equal(collapsedRes.outcome, "detected");
  assert.deepEqual(collapsedRes.triggeredLimitIds, ["vout-avg"]);

  const blockedCase: FaultCaseResult = {
    faultId: "pf-gnd",
    category: "preflight-guard",
    targetRef: "GND",
    description: "drop ground",
    outcome: "blocked-preflight",
    triggeredLimitIds: [],
    metricDeltas: [],
    severity: "critical",
    recommendation: "blocked",
  };

  // Blindspot report: 1 detected, 1 escaped, 1 blocked-preflight -> detectionRate = 1/(1+1) = 0.5, exitCode = 1
  const blindReport = summarizeFaultInjectionReport({
    projectPath: "demo.eprj3",
    autoGenerated: false,
    solverCalls: 3,
    baselineNominal: baseline,
    cases: [detectedRes, escapedRes, blockedCase],
    diagnostics: [],
  });
  assert.equal(blindReport.status, "blindspot");
  assert.equal(blindReport.exitCode, 1);
  assert.equal(blindReport.ok, false);
  assert.equal(blindReport.detectionRate, 0.5);
  assert.equal(blindReport.blockedPreflightCount, 1);
  assert.equal(blindReport.blindspotWarnings.length, 1);
  assert.ok(blindReport.blindspotWarnings[0]?.includes("R10"));
  assert.equal(blindReport.readOnlyGuaranteed, true);

  // Only preflight-guard cases -> denominator 0 -> detectionRate === null, status pass, exitCode 0
  const preflightOnly = summarizeFaultInjectionReport({
    projectPath: "demo.eprj3",
    autoGenerated: false,
    solverCalls: 0,
    cases: [blockedCase],
    diagnostics: [],
  });
  assert.equal(preflightOnly.detectionRate, null);
  assert.equal(preflightOnly.status, "pass");
  assert.equal(preflightOnly.exitCode, 0);
  assert.equal(preflightOnly.ok, true);

  // Solver error -> incomplete, exitCode 3
  const errReport = summarizeFaultInjectionReport({
    projectPath: "demo.eprj3",
    autoGenerated: false,
    solverCalls: 2,
    cases: [detectedRes, solverErrRes],
    diagnostics: [],
  });
  assert.equal(errReport.status, "incomplete");
  assert.equal(errReport.exitCode, 3);
  assert.equal(errReport.ok, false);
});

test("preflight-guard mutates in-memory clone only and intercepts with strictly 0 solver calls", async () => {
  const originalIr = makeSyntheticIr();
  const snapshotBefore = JSON.stringify(originalIr);
  const spec = makeSyntheticSpec();

  const droppedGnd = mutateCircuitIrForPreflightGuard(originalIr, spec, {
    id: "pf-gnd",
    category: "preflight-guard",
    preflightMutation: "drop-ground",
  });
  const unmodeledIc = mutateCircuitIrForPreflightGuard(originalIr, spec, {
    id: "pf-ic",
    category: "preflight-guard",
    preflightMutation: "inject-unmodeled-ic",
  });

  // Original CircuitIR strictly untouched
  assert.equal(JSON.stringify(originalIr), snapshotBefore);
  assert.equal(droppedGnd.nets.some((n) => n.name === "GND"), false);
  assert.equal(unmodeledIc.components.some((c) => c.ref === "U_FAULT_GUARD"), true);

  let solverCreated = false;
  const throwingFactory = (): SpiceSolver => {
    solverCreated = true;
    throw new Error("Solver must never be created for preflight-guard only runs");
  };

  const report = await runFaultInjection(project555, {
    spec: spec555,
    faults: [
      { id: "pf-drop-gnd", category: "preflight-guard", preflightMutation: "drop-ground" },
      { id: "pf-unmodeled", category: "preflight-guard", preflightMutation: "inject-unmodeled-ic" },
    ],
    solverFactory: throwingFactory,
  });

  assert.equal(solverCreated, false);
  assert.equal(report.solverCalls, 0);
  assert.equal(report.status, "pass");
  assert.equal(report.exitCode, 0);
  assert.equal(report.blockedPreflightCount, 2);
  assert.equal(report.detectionRate, null);
  assert.equal(report.readOnlyGuaranteed, true);
  assert.ok(report.cases[0]?.diagnostics?.some((d) => d.code === "MISSING_GROUND"));
  assert.ok(report.cases[1]?.diagnostics?.some((d) => d.code === "UNMODELED_COMPONENT"));

  // Invalid fault targetRef -> exitCode 2, solverCalls 0
  const invalidReport = await runFaultInjection(project555, {
    spec: spec555,
    faults: [{ id: "bad-ref", category: "open", targetRef: "R_NONEXISTENT_999" }],
    solverFactory: throwingFactory,
  });
  assert.equal(solverCreated, false);
  assert.equal(invalidReport.status, "invalid");
  assert.equal(invalidReport.exitCode, 2);
  assert.equal(invalidReport.solverCalls, 0);
});

test("runFaultInjection compiles all 6 fault categories accurately and writes outDir JSON + offline HTML", async () => {
  const seenNetlists: Array<{ readonly title: string; readonly netlist: string }> = [];

  const mockSolverFactory = (): SpiceSolver => ({
    init: async () => {},
    isReady: () => true,
    getInitInfo: () => "mock",
    dispose: async () => {},
    run: async (netlist: string): Promise<SpiceSimulationResult> => {
      const title = netlist.split(/\r?\n/)[0] ?? "";
      seenNetlists.push({ title, netlist });
      // Nominal passes (5.00 V), injected electrical faults collapse VOUT_REF to 1.0 V (detected)
      const isNominal = title.includes("[nominal]");
      const vout = isNominal ? 5.0 : 1.0;
      return {
        header: "mock tran",
        analysis: "tran",
        dataType: "real",
        numVariables: 2,
        numPoints: 5,
        variableNames: ["time", "v(vout_ref)"],
        info: "",
        errors: [],
        durationMs: 1,
        data: [
          { name: "time", type: "time", values: [0, 0.0005, 0.001, 0.002, 0.003] },
          { name: "v(vout_ref)", type: "voltage", values: [vout, vout, vout, vout, vout] },
        ],
      };
    },
  });

  const tempOut = await mkdtemp(join(tmpdir(), "sg-fmea-unit-"));
  try {
    const report = await runFaultInjection(projectTl431, {
      spec: specTl431,
      outDir: tempOut,
      concurrency: 2,
      solverFactory: mockSolverFactory,
      faults: [
        { id: "open-r", category: "open", targetRef: "R_TOP" },
        { id: "open-c", category: "open", targetRef: "C_REF" },
        { id: "short-r", category: "short", targetRef: "R_BOT" },
        { id: "short-c", category: "short", targetRef: "C_REF" },
        { id: "drift-r", category: "drift", targetRef: "R_TOP", driftFactor: 2.0 },
        { id: "sup-under", category: "supply-fault", supplyScale: 0.7 },
        { id: "load-heavy", category: "load-fault", loadOhm: 200 },
        { id: "pf-gnd", category: "preflight-guard", preflightMutation: "drop-ground" },
      ],
    });

    assert.equal(report.status, "pass");
    assert.equal(report.exitCode, 0);
    assert.equal(report.detectedCount, 7);
    assert.equal(report.blockedPreflightCount, 1);
    assert.equal(report.escapedCount, 0);
    assert.equal(report.detectionRate, 1);
    // 1 baseline + 7 sim faults (preflight-guard = 0 solver calls)
    assert.equal(report.solverCalls, 8);
    assert.equal(report.readOnlyGuaranteed, true);

    const findNetlist = (faultId: string) =>
      seenNetlists.find((n) => n.title.includes(`[fault:${faultId}]`))?.netlist ?? "";

    assert.match(findNetlist("open-r"), /R_TOP\s+\S+\s+\S+\s+1e9\b/i);
    assert.match(findNetlist("open-c"), /C_REF\s+\S+\s+\S+\s+1e-15\b/i);
    assert.match(findNetlist("short-r"), /R_BOT\s+\S+\s+\S+\s+0\.001\b/i);
    assert.match(findNetlist("short-c"), /R_SHORT_C_REF\s+\S+\s+\S+\s+0\.001\b/i);
    assert.match(findNetlist("drift-r"), /R_TOP\s+\S+\s+\S+\s+19520\b/i);
    assert.match(findNetlist("sup-under"), /V_CC\s+\S+\s+\S+\s+DC\s+6\.3\b/i);
    assert.match(findNetlist("load-heavy"), /R_LOAD\s+\S+\s+\S+\s+200\b/i);

    const writtenJson = JSON.parse(await readFile(join(tempOut, "fault-report.json"), "utf8")) as FaultInjectionReport;
    assert.equal(writtenJson.totalFaults, 8);
    const writtenHtml = await readFile(join(tempOut, "fault-report.html"), "utf8");
    assert.match(writtenHtml, /<!DOCTYPE html>/i);
    assert.equal(/https?:\/\//i.test(writtenHtml), false);
  } finally {
    await rm(tempOut, { recursive: true, force: true });
  }
});

test("renderFaultHtmlSection and renderFaultStandaloneHtml strictly escape XSS and emit zero external URLs", () => {
  const xssScript = "<script>alert(1)</script>";
  const xssImg = '<img src=x onerror="alert(2)">';
  const xssBreakout = '</script><script>alert("pwn")</script>';

  const report: FaultInjectionReport = {
    schemaVersion: 1,
    ok: false,
    status: "blindspot",
    exitCode: 1,
    solverCalls: 2,
    projectPath: `demo/${xssScript}.eprj3`,
    projectName: `FMEA ${xssImg}`,
    specPath: `spec/${xssBreakout}.json`,
    autoGenerated: true,
    totalFaults: 2,
    detectedCount: 1,
    escapedCount: 1,
    solverErrorCount: 0,
    blockedPreflightCount: 0,
    detectionRate: 0.5,
    blindspotWarnings: [`[R10 / open] ${xssScript} 当前验收规格存在功能盲区`],
    cases: [
      {
        faultId: `open-R10-${xssImg}`,
        category: "open",
        targetRef: `R10${xssScript}`,
        description: `LED branch open ${xssBreakout}`,
        outcome: "escaped",
        triggeredLimitIds: [],
        metricDeltas: [
          {
            limitId: `lim-${xssImg}`,
            probe: `v(${xssScript})`,
            metric: "avg",
            baselineValue: 3.1,
            faultValue: 3.1,
            delta: 0,
            faultStatus: "pass",
            triggered: false,
          },
        ],
        severity: "critical",
        recommendation: `当前验收规格存在功能盲区 ${xssScript}，建议在 SimSpec.limits 中补充探针。`,
      },
      {
        faultId: "open-R6",
        category: "open",
        targetRef: "R6",
        description: "Timing resistor open",
        outcome: "detected",
        triggeredLimitIds: ["breathing-period"],
        metricDeltas: [],
        severity: "critical",
        recommendation: "已拦截",
      },
    ],
    diagnostics: [],
    readOnlyGuaranteed: true,
  };

  assert.equal(hasFaultInjectionContent(report), true);
  assert.equal(hasFaultInjectionContent(undefined), false);

  const svg = renderFaultSummarySvg(report);
  assert.ok(svg.startsWith("<svg "));
  assert.equal(/xmlns\s*=/i.test(svg), false);
  assert.equal(/https?:\/\//i.test(svg), false);

  const section = renderFaultHtmlSection(report, 7);
  assert.match(section, /ESCAPED/);
  assert.match(section, /功能盲区/);
  assert.equal(section.includes(xssScript), false);
  assert.equal(section.includes(xssImg), false);
  assert.equal(section.includes(xssBreakout), false);

  const html = renderFaultStandaloneHtml(report, { title: `Title ${xssScript}` });
  assert.match(html, /<!DOCTYPE html>/i);
  assert.equal(/https?:\/\//i.test(html), false, "Standalone FMEA HTML must have zero http(s):// URLs");
  assert.equal(html.includes(xssScript), false);
  assert.equal(html.includes(xssImg), false);
  assert.equal(html.includes(xssBreakout), false);
});
