import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ANALYSIS_STATUSES,
  BOUNDARY_SEARCH_STATUSES,
  BOUNDARY_TRANSITION_DIRECTIONS,
  CASE_STATUSES,
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_STAGES,
  FIX_SERIES,
  JOINT_BACKGROUND_MODES,
  JOINT_SAFETY_RADIUS_STATUSES,
  JOINT_SEARCH_STATUSES,
  LIMIT_METRICS,
  MLCC_DIELECTRICS,
  PARETO_CANDIDATE_STATUSES,
  PARETO_EVALUATION_MODES,
  PARETO_OBJECTIVES,
  PARETO_TC1_UPGRADE_SOURCES,
  SAMPLE_KINDS,
  SENSITIVITY_DIRECTIONS,
  WAVEFORM_ANALYSIS_KINDS,
  countDiagnosticsBySeverity,
  createDiagnostic,
  findUnsafeSpiceDirectives,
  hasErrorDiagnostics,
  isDiagnosticCode,
  isMlccDielectric,
  isParetoEvaluationMode,
  isParetoObjective,
  resolveGroundSpec,
  validateParetoOptimizationSpec,
  validateSimSpec,
  type AnalysisResult,
  type CaseEvaluation,
  type CircuitIR,
  type ComponentIR,
  type Diagnostic,
  type DiagnosticCode,
  type DiagnosticStage,
  type FixProposal,
  type JointAnalysisResult,
  type JointWorstCaseSearchResult,
  type ParetoOptimizationResult,
  type SimSpec,
  type ValidationReport,
} from "../../src/core/index.js";
import { decideAnalysis, jointAnalysisDiagnostics } from "../../src/app/analysis-status.js";
import { bomRequirements, bomRequirementsWithOverrides } from "../../src/fixer/bom.js";
import { buildChangeSet, extractFixableComponentTarget } from "../../src/fixer/patch.js";
import { compileToNetlist } from "../../src/spice/compile.js";

test("diagnostic helpers freeze required codes and omit undefined optional fields", () => {
  const expectedCodes: readonly DiagnosticCode[] = [
    "MANIFEST_NOT_FOUND",
    "AMBIGUOUS_MANIFEST",
    "INVALID_MANIFEST",
    "MISSING_SCHEMATIC_FILE",
    "CORRUPTED_DOCHEAD",
    "MALFORMED_RECORD",
    "INVALID_UNIT_VALUE",
    "AMBIGUOUS_UNIT_VALUE",
    "DUPLICATE_DESIGNATOR",
    "INVALID_SPEC_SCHEMA",
    "INVALID_SPEC_SEMANTICS",
    "INVALID_ANALYSIS_WINDOW",
    "INVALID_LIMIT_BOUNDS",
    "UNKNOWN_SPEC_REFERENCE",
    "MISSING_GROUND",
    "UNMODELED_COMPONENT",
    "MODEL_PIN_MISMATCH",
    "MISSING_POWER_CONNECTION",
    "FLOATING_NODE",
    "UNSAFE_SPICE_DIRECTIVE",
    "INVALID_NETLIST",
    "BUDGET_EXCEEDED",
    "BOUNDARY_BUDGET_EXHAUSTED",
    "BOUNDARY_NOT_CONVERGED",
    "BOUNDARY_EVALUATION_FAILED",
    "JOINT_BUDGET_EXHAUSTED",
    "JOINT_EVALUATION_FAILED",
    "UNKNOWN_SAMPLE",
    "SOLVER_ERROR",
    "SOLVER_TIMEOUT",
    "ANALYSIS_CANCELLED",
    "METRIC_EXTRACTION_FAILED",
    "NO_FEASIBLE_FIX",
    "EDA_CLIENT_UNAVAILABLE",
    "EDA_BRIDGE_ERROR",
    "NETLIST_EXPORT_FAILED",
    "NETLIST_MISMATCH",
    "UNSAFE_WRITE_TARGET",
    "INPUT_DRIFT_DETECTED",
    "FIXED_PART_VALUE_CONFLICT",
    "PERSIST_WAIT_FAILED",
    "FORMAT_VALIDATE_FAILED",
    "WRITEBACK_VERIFY_FAILED",
    "INTERNAL_ERROR",
  ];

  assert.deepEqual([...DIAGNOSTIC_CODES], expectedCodes);
  const expectedStages: readonly DiagnosticStage[] = [
    "manifest",
    "parse",
    "spec",
    "preflight",
    "compile",
    "solve",
    "analysis",
    "fix",
    "reconcile",
    "writeback",
    "report",
  ];
  assert.deepEqual([...DIAGNOSTIC_STAGES], expectedStages);
  for (const code of expectedCodes) {
    assert.equal(isDiagnosticCode(code), true);
  }
  assert.equal(isDiagnosticCode("UNKNOWN_CODE"), false);
  assert.equal(isDiagnosticCode(42), false);

  const analysisDiag = createDiagnostic({
    code: "BUDGET_EXCEEDED",
    stage: "analysis",
    message: "Corner Cartesian product exceeds budget.",
  });
  assert.equal(analysisDiag.stage, "analysis");
  assert.equal(analysisDiag.code, "BUDGET_EXCEEDED");

  const fixDiag = createDiagnostic({
    code: "NO_FEASIBLE_FIX",
    stage: "fix",
    message: "No E24 candidate passes all corners.",
  });
  assert.equal(fixDiag.stage, "fix");
  assert.equal(fixDiag.code, "NO_FEASIBLE_FIX");

  const errDiag = createDiagnostic({
    code: "CORRUPTED_DOCHEAD",
    stage: "parse",
    message: "Invalid DOCHEAD record.",
    location: { file: "sch/Schematic1/P1.esch2", line: 1 },
  });
  assert.equal(errDiag.severity, "error");
  assert.equal("ref" in errDiag, false);
  assert.equal("suggestion" in errDiag, false);
  assert.deepEqual(errDiag.location, { file: "sch/Schematic1/P1.esch2", line: 1 });

  const warnDiag = createDiagnostic({
    code: "DUPLICATE_DESIGNATOR",
    severity: "warning",
    stage: "parse",
    message: "Duplicate R1.",
    ref: "R1",
  });
  const infoDiag = createDiagnostic({
    code: "FLOATING_NODE",
    severity: "info",
    stage: "preflight",
    message: "Explicit NC pin skipped.",
  });

  assert.equal(hasErrorDiagnostics([]), false);
  assert.equal(hasErrorDiagnostics([warnDiag, infoDiag]), false);
  assert.equal(hasErrorDiagnostics([warnDiag, errDiag]), true);
  assert.deepEqual(countDiagnosticsBySeverity([warnDiag, infoDiag, errDiag]), {
    error: 1,
    warning: 1,
    info: 1,
  });
});

test("validateSimSpec accepts project-plan section 2.2 RC example verbatim", () => {
  const planExample = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "tran", stepS: 0.00001, stopS: 0.005 },
    corners: { temperatureC: [0, 25, 70] },
    monteCarlo: {
      seed: 20261218,
      samples: 200,
      temperatureC: 25,
      vary: [
        { ref: "R1", distribution: "uniform", relativeHalfWidth: 0.01 },
        { ref: "C1", distribution: "uniform", relativeHalfWidth: 0.1 },
      ],
    },
    limits: [{ probe: "v(out)", atS: 0.005, minV: 4.85, maxV: 5.05 }],
  };

  const result = validateSimSpec(planExample);
  assert.equal(result.ok, true, `Unexpected diagnostics: ${JSON.stringify(result.diagnostics)}`);
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.spec);
  assert.deepEqual(resolveGroundSpec(result.spec.ground), { net: "GND", aliases: [] });
  assert.equal(result.spec.analysis.kind, "tran");
  assert.equal(result.spec.limits.length, 1);
});

test("validateSimSpec accepts full SimSpec with sources, switches, substitutions, tolerances, and tempDrift", () => {
  const fullSpec = {
    schemaVersion: 1,
    ground: { net: "GND", aliases: ["AGND", "0"] },
    analysis: { kind: "ac", sweep: "dec", points: 20, startHz: 10, stopHz: 100000 },
    sources: [
      {
        name: "V1",
        kind: "voltage",
        posNet: "VIN",
        negNet: "GND",
        waveform: { kind: "ac", magnitude: 1, phaseDeg: 0, dcOffset: 2.5 },
        acMag: 1,
        acPhaseDeg: 0,
      },
      {
        name: "V2",
        kind: "voltage",
        posNet: "VSTEP",
        negNet: "GND",
        waveform: {
          kind: "pulse",
          initial: 0,
          pulsed: 5,
          delayS: 0,
          riseS: 1e-6,
          fallS: 1e-6,
          widthS: 0.005,
          periodS: 0.01,
        },
      },
      {
        name: "I1",
        kind: "current",
        posNet: "VOUT",
        negNet: "GND",
        waveform: {
          kind: "pwl",
          points: [
            { timeS: 0, value: 0 },
            { timeS: 0.001, value: 0.01 },
          ],
        },
      },
      {
        name: "V3",
        kind: "voltage",
        posNet: "VSIN",
        negNet: "GND",
        waveform: { kind: "sin", offset: 0, amplitude: 1, freqHz: 1000 },
      },
      {
        name: "V4",
        kind: "voltage",
        posNet: "VCC",
        negNet: "GND",
        waveform: { kind: "dc", value: 5 },
      },
    ],
    switches: [
      { ref: "SW1", state: "closed", onResistanceOhm: 0.05, offResistanceOhm: 1e9 },
      { ref: "SW2", state: "open" },
    ],
    substitutions: [
      {
        ref: "U1",
        kind: "subckt",
        modelName: "IDEAL_BUF",
        subcktDefinition: [
          "* Safe buffer subcircuit (.include comment allowed)",
          ".subckt IDEAL_BUF in out gnd",
          "E1 out gnd in gnd 1",
          "R1 out gnd 100k",
          ".ends IDEAL_BUF",
        ].join("\n"),
        pinMap: { "1": "in", "2": "out", "3": "gnd" },
        reason: "Unit test macro replacement",
      },
      { ref: "J1", kind: "resistor", value: 1000, reason: "Equivalent load" },
      { ref: "TP1", kind: "open" },
      { ref: "FB1", kind: "short" },
    ],
    tolerances: [
      { ref: "R1", distribution: "uniform", relativeHalfWidth: 0.01, source: "spec" },
      { componentKind: "capacitor", distribution: "gaussian", relativeHalfWidth: 0.1, source: "default-class" },
    ],
    temperatureDrift: {
      nominalTempC: 25,
      defaultResistorTc1Ppm: 100,
      components: [
        { ref: "R1", tc1Ppm: 50, source: "schematic" },
        { ref: "C1", dielectric: "X7R", source: "spec" },
      ],
    },
    corners: {
      temperatureC: [-20, 25, 85],
      supplyScale: [0.95, 1.0, 1.05],
      loadOhm: [620, 1000, 1200],
    },
    limits: [
      {
        id: "fc-gain",
        probe: "v(out)",
        metric: "magnitude",
        atHz: 1000,
        min: 0.69,
        max: 0.72,
        unit: "V/V",
        description: "-3dB corner at 1 kHz",
      },
    ],
  };

  const result = validateSimSpec(fullSpec);
  assert.equal(result.ok, true, `Unexpected diagnostics: ${JSON.stringify(result.diagnostics)}`);
  assert.ok(result.spec);
  assert.deepEqual(resolveGroundSpec(result.spec.ground), { net: "GND", aliases: ["AGND", "0"] });
  assert.equal(result.spec.sources?.length, 5);
  assert.equal(result.spec.switches?.length, 2);
  assert.equal(result.spec.substitutions?.length, 4);
  assert.equal(result.spec.tolerances?.length, 2);
  assert.equal(result.spec.temperatureDrift?.components?.length, 2);

  // Also verify single-point DC (.dc V1 5 5 1), downward DC, and OP analysis
  const dcSingle: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "dc", source: "V1", start: 5, stop: 5, step: 1 },
    limits: [{ probe: "v(out)", minV: 2.0 }],
  };
  assert.equal(validateSimSpec(dcSingle).ok, true);

  const dcDown = validateSimSpec({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "dc", source: "V1", start: 5, stop: 0, step: -0.5 },
    limits: [{ probe: "v(out)", maxV: 5.1 }],
  });
  assert.equal(dcDown.ok, true);

  const opSpec = validateSimSpec({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    limits: [{ probe: "v(out)", minV: 2.4, maxV: 2.6 }],
  });
  assert.equal(opSpec.ok, true);
});

test("validateSimSpec rejects schema, version, missing ground, and unknown properties", () => {
  const notObj = validateSimSpec(null);
  assert.equal(notObj.ok, false);
  assert.equal(notObj.spec, undefined);
  assert.ok(notObj.diagnostics.some((d) => d.code === "INVALID_SPEC_SCHEMA"));

  const badVersion = validateSimSpec({
    schemaVersion: 2,
    ground: "GND",
    analysis: { kind: "op" },
    limits: [{ probe: "v(out)", minV: 1 }],
  });
  assert.equal(badVersion.ok, false);
  assert.ok(badVersion.diagnostics.some((d) => d.code === "INVALID_SPEC_SCHEMA"));

  const missingGround = validateSimSpec({
    schemaVersion: 1,
    analysis: { kind: "op" },
    limits: [{ probe: "v(out)", minV: 1 }],
  });
  assert.equal(missingGround.ok, false);
  assert.ok(missingGround.diagnostics.some((d) => d.code === "INVALID_SPEC_SCHEMA"));

  const blankGround = validateSimSpec({
    schemaVersion: 1,
    ground: "   ",
    analysis: { kind: "op" },
    limits: [{ probe: "v(out)", minV: 1 }],
  });
  assert.equal(blankGround.ok, false);
  assert.ok(blankGround.diagnostics.some((d) => d.code === "INVALID_SPEC_SCHEMA"));

  const extraKey = validateSimSpec({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    limits: [{ probe: "v(out)", minV: 1 }],
    unexpectedField: true,
  });
  assert.equal(extraKey.ok, false);
  assert.ok(extraKey.diagnostics.some((d) => d.code === "INVALID_SPEC_SCHEMA"));
});

test("validateSimSpec rejects invalid analysis time/frequency windows and out-of-range limit windows", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    [
      "tran stepS >= stopS",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "tran", stepS: 0.01, stopS: 0.005 },
        limits: [{ probe: "v(out)", minV: 0 }],
      },
    ],
    [
      "tran stepS <= 0",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "tran", stepS: 0, stopS: 0.005 },
        limits: [{ probe: "v(out)", minV: 0 }],
      },
    ],
    [
      "tran startS >= stopS",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "tran", stepS: 1e-5, stopS: 0.005, startS: 0.005 },
        limits: [{ probe: "v(out)", minV: 0 }],
      },
    ],
    [
      "ac startHz >= stopHz",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "ac", sweep: "dec", points: 10, startHz: 1000, stopHz: 100 },
        limits: [{ probe: "v(out)", min: 0.5 }],
      },
    ],
    [
      "dc wrong sweep direction",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "dc", source: "V1", start: 0, stop: 5, step: -0.5 },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
    ],
    [
      "limit atS exceeds tran stopS",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "tran", stepS: 1e-5, stopS: 0.005 },
        limits: [{ probe: "v(out)", atS: 0.01, minV: 4.5 }],
      },
    ],
    [
      "limit windowStartS >= windowEndS",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "tran", stepS: 1e-5, stopS: 0.005 },
        limits: [{ probe: "v(out)", windowStartS: 0.004, windowEndS: 0.002, minV: 4.5 }],
      },
    ],
    [
      "limit atHz outside AC sweep",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "ac", sweep: "dec", points: 10, startHz: 10, stopHz: 10000 },
        limits: [{ probe: "v(out)", atHz: 50000, min: 0.5 }],
      },
    ],
  ];

  for (const [label, spec] of cases) {
    const res = validateSimSpec(spec);
    assert.equal(res.ok, false, `Expected failure for ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === "INVALID_ANALYSIS_WINDOW"),
      `Expected INVALID_ANALYSIS_WINDOW for ${label}, got: ${JSON.stringify(res.diagnostics)}`
    );
  }
});

test("validateSimSpec rejects missing, mixed, or inverted limit bounds", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    [
      "inverted minV > maxV",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        limits: [{ probe: "v(out)", minV: 5.1, maxV: 4.9 }],
      },
    ],
    [
      "inverted min > max",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        limits: [{ probe: "v(out)", min: 10, max: 5 }],
      },
    ],
    [
      "missing bounds",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        limits: [{ probe: "v(out)" }],
      },
    ],
    [
      "mixed minV and max",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        limits: [{ probe: "v(out)", minV: 1, max: 5 }],
      },
    ],
  ];

  for (const [label, spec] of cases) {
    const res = validateSimSpec(spec);
    assert.equal(res.ok, false, `Expected failure for ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === "INVALID_LIMIT_BOUNDS"),
      `Expected INVALID_LIMIT_BOUNDS for ${label}, got: ${JSON.stringify(res.diagnostics)}`
    );
  }
});

test("validateSimSpec and findUnsafeSpiceDirectives block unsafe SPICE directives inside substitutions", () => {
  assert.deepEqual(
    findUnsafeSpiceDirectives("* .include safe comment\n.subckt a 1 2\nR1 1 2 1k ; .lib comment\n.ends a"),
    []
  );
  assert.deepEqual(
    findUnsafeSpiceDirectives(".subckt evil 1 2\n.inc secret.lib\n.control\nrun\n.endc\n.ends"),
    [".include", ".control", ".endc"]
  );

  const unsafeDirectives = [
    ".include /etc/passwd",
    ".lib external.lib TT",
    ".control\nshell whoami\n.endc",
    ".shell echo pwned",
    ".end",
  ];

  for (const badLine of unsafeDirectives) {
    const res = validateSimSpec({
      schemaVersion: 1,
      ground: "GND",
      analysis: { kind: "op" },
      substitutions: [
        {
          ref: "U1",
          kind: "subckt",
          modelName: "BADMOD",
          subcktDefinition: `.subckt BADMOD 1 2\n${badLine}\nR1 1 2 1k\n.ends BADMOD`,
        },
      ],
      limits: [{ probe: "v(out)", minV: 0 }],
    });
    assert.equal(res.ok, false, `Expected rejection for directive: ${badLine}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === "UNSAFE_SPICE_DIRECTIVE"),
      `Expected UNSAFE_SPICE_DIRECTIVE for ${badLine}, got: ${JSON.stringify(res.diagnostics)}`
    );
  }
});

test("validateSimSpec catches semantic errors across sources, switches, tolerances, tempDrift, and PWL", () => {
  const res = validateSimSpec({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "tran", stepS: 1e-5, stopS: 1e-3 },
    sources: [
      {
        name: "V1",
        kind: "voltage",
        posNet: "VCC",
        negNet: "vcc",
        waveform: {
          kind: "pwl",
          points: [
            { timeS: 0.002, value: 0 },
            { timeS: 0.001, value: 5 },
          ],
        },
      },
    ],
    switches: [{ ref: "SW1", state: "closed", onResistanceOhm: 1000, offResistanceOhm: 10 }],
    tolerances: [
      { ref: "R1", componentKind: "resistor", distribution: "uniform", relativeHalfWidth: 0.01, source: "spec" },
      { ref: "R2", distribution: "uniform", relativeHalfWidth: 0, source: "spec" },
    ],
    temperatureDrift: {
      nominalTempC: -300,
      components: [{ ref: "R1" }],
    },
    limits: [{ probe: "v(out)", minV: 0 }],
  });

  assert.equal(res.ok, false);
  const semanticErrors = res.diagnostics.filter((d) => d.code === "INVALID_SPEC_SEMANTICS");
  assert.ok(semanticErrors.length >= 5, `Expected >= 5 semantic errors, got ${semanticErrors.length}`);
});

test("schemas/sim-spec.v1.schema.json is valid Draft 2020-12 JSON Schema aligned with SimSpec v1", () => {
  const schemaUrl = new URL("../../schemas/sim-spec.v1.schema.json", import.meta.url);
  const raw = readFileSync(schemaUrl, "utf8");
  const schema = JSON.parse(raw) as {
    $schema: string;
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, unknown>;
    $defs: Record<string, { enum?: string[] }>;
  };

  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["schemaVersion", "ground", "analysis", "limits"]);

  for (const prop of [
    "schemaVersion",
    "ground",
    "analysis",
    "sources",
    "switches",
    "substitutions",
    "tolerances",
    "temperatureDrift",
    "corners",
    "monteCarlo",
    "boundarySearch",
    "jointAnalysis",
    "fix",
    "limits",
  ]) {
    assert.ok(prop in schema.properties, `Missing top-level schema property "${prop}"`);
  }

  assert.deepEqual(schema.$defs.mlccDielectric?.enum, [...MLCC_DIELECTRICS]);
  assert.deepEqual(schema.$defs.provenanceSource?.enum, ["spec", "schematic", "default-class"]);
  assert.deepEqual(schema.$defs.fixSeries?.enum, [...FIX_SERIES]);
  assert.deepEqual(schema.$defs.jointBackgroundMode?.enum, [...JOINT_BACKGROUND_MODES]);
  assert.equal(isMlccDielectric("X7R"), true);
  assert.equal(isMlccDielectric("Z5U"), false);

  // Type-level structural smoke check for CircuitIR & ValidationReport
  const sampleIr: CircuitIR = {
    schemaVersion: 1,
    project: {
      name: "rc-demo",
      manifestPath: "rc-demo.eprj3",
      rootDir: ".",
      schematicNames: ["Schematic1"],
      sheets: [{ id: "P1", name: "Page1", schematicName: "Schematic1", file: "sch/Schematic1/P1.esch2" }],
    },
    components: [],
    nets: [],
    unconnectedPins: [],
    diagnostics: [],
  };
  const sampleReport: ValidationReport = {
    schemaVersion: 1,
    ok: true,
    exitCode: 0,
    solverCalls: 0,
    projectPath: "rc-demo.eprj3",
    summary: {
      sheetCount: 1,
      componentCount: 0,
      netCount: 0,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: false,
      netlistCompiled: false,
    },
    circuitIr: sampleIr,
    missingModelTemplates: [],
    diagnostics: [],
  };
  assert.equal(sampleReport.solverCalls, 0);
  assert.equal(sampleReport.exitCode, 0);
});

test("validateSimSpec accepts PR3 corners extensions, boundarySearch, and fix specifications", () => {
  const res = validateSimSpec({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "dc", source: "V1", start: 5, stop: 5, step: 1 },
    corners: {
      temperatureC: [0, 25, 70],
      supplyScale: [0.95, 1.05],
      loadRef: "R2",
      loadOhm: [620, 1200],
      includeToleranceExtrema: true,
      componentExtrema: [
        { ref: "R1", values: [990, 1010] },
        { ref: "R3", values: [4653, 4747] },
      ],
    },
    boundarySearch: [
      {
        id: "r2-load-boundary",
        parameter: { kind: "component", ref: "R2" },
        min: 620,
        max: 1200,
        coarseSteps: 8,
        relativeTolerance: 0.01,
        maxEvaluations: 30,
        limitId: "vout-min",
      },
      {
        id: "temp-boundary",
        parameter: { kind: "temperature" },
        min: -40,
        max: 125,
        coarseSteps: 6,
      },
      {
        parameter: { kind: "supplyScale" },
        min: 0.8,
        max: 1.2,
        relativeTolerance: 0.005,
        maxEvaluations: 25,
      },
    ],
    fix: {
      allowedRefs: ["R1", "R2"],
      series: "E24",
      maxNeighbors: 4,
      maxChanges: 1,
      boundsByRef: {
        R1: { min: 470, max: 2200 },
        R2: { min: 510 },
      },
    },
    limits: [{ id: "vout-min", probe: "v(out)", minV: 2.0 }],
  });

  assert.equal(res.ok, true, `Unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  assert.ok(res.spec);
  assert.equal(res.spec.corners?.loadRef, "R2");
  assert.equal(res.spec.corners?.includeToleranceExtrema, true);
  assert.equal(res.spec.corners?.componentExtrema?.length, 2);
  assert.equal(res.spec.boundarySearch?.length, 3);
  assert.equal(res.spec.boundarySearch?.[0]?.parameter.kind, "component");
  assert.equal(res.spec.fix?.series, "E24");
  assert.equal(res.spec.fix?.maxNeighbors, 4);
  assert.equal(res.spec.fix?.boundsByRef?.R1?.min, 470);
});

test("validateSimSpec rejects invalid corners extensions, boundarySearch, and fix options", () => {
  const invalidCases: Array<[string, Record<string, unknown>, DiagnosticCode]> = [
    [
      "corners.componentExtrema empty values",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        corners: { componentExtrema: [{ ref: "R1", values: [] }] },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SCHEMA",
    ],
    [
      "corners.componentExtrema non-positive value",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        corners: { componentExtrema: [{ ref: "R1", values: [1000, 0] }] },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "boundarySearch min >= max",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        boundarySearch: [{ parameter: { kind: "component", ref: "R2" }, min: 1000, max: 1000 }],
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "boundarySearch component min <= 0",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        boundarySearch: [{ parameter: { kind: "component", ref: "R2" }, min: 0, max: 1000 }],
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "boundarySearch supplyScale min <= 0",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        boundarySearch: [{ parameter: { kind: "supplyScale" }, min: -0.1, max: 1.1 }],
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "boundarySearch temperature min <= -273.15",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        boundarySearch: [{ parameter: { kind: "temperature" }, min: -273.15, max: 85 }],
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "boundarySearch coarseSteps < 2",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        boundarySearch: [{ parameter: { kind: "temperature" }, min: 0, max: 85, coarseSteps: 1 }],
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "boundarySearch relativeTolerance out of (0, 1)",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        boundarySearch: [{ parameter: { kind: "temperature" }, min: 0, max: 85, relativeTolerance: 1 }],
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "boundarySearch maxEvaluations < 2",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        boundarySearch: [{ parameter: { kind: "temperature" }, min: 0, max: 85, maxEvaluations: 1 }],
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "fix invalid series",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        fix: { series: "E12" },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SCHEMA",
    ],
    [
      "fix maxNeighbors < 1",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        fix: { maxNeighbors: 0 },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "fix maxChanges < 1",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        fix: { maxChanges: 0 },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "fix boundsByRef inverted min > max",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        fix: { boundsByRef: { R1: { min: 2000, max: 1000 } } },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "fix boundsByRef non-positive min",
      {
        schemaVersion: 1,
        ground: "GND",
        analysis: { kind: "op" },
        fix: { boundsByRef: { R1: { min: 0, max: 1000 } } },
        limits: [{ probe: "v(out)", minV: 1 }],
      },
      "INVALID_SPEC_SEMANTICS",
    ],
  ];

  for (const [label, spec, expectedCode] of invalidCases) {
    const res = validateSimSpec(spec);
    assert.equal(res.ok, false, `Expected failure for ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === expectedCode),
      `Expected ${expectedCode} for ${label}, got: ${JSON.stringify(res.diagnostics)}`
    );
  }
});

test("schemas/result.v1.schema.json is valid Draft 2020-12 JSON Schema aligned with AnalysisResult v1", () => {
  const collectLocalRefs = (node: unknown, refs: Set<string>): void => {
    if (Array.isArray(node)) {
      for (const item of node) collectLocalRefs(item, refs);
    } else if (node !== null && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "$ref" && typeof value === "string") {
          refs.add(value);
        } else {
          collectLocalRefs(value, refs);
        }
      }
    }
  };

  for (const schemaFile of ["sim-spec.v1.schema.json", "result.v1.schema.json"]) {
    const url = new URL(`../../schemas/${schemaFile}`, import.meta.url);
    const parsed = JSON.parse(readFileSync(url, "utf8")) as {
      $defs?: Record<string, unknown>;
    };
    const refs = new Set<string>();
    collectLocalRefs(parsed, refs);
    for (const ref of refs) {
      assert.ok(ref.startsWith("#/$defs/"), `Unexpected external ref ${ref} in ${schemaFile}`);
      const defName = ref.slice("#/$defs/".length);
      assert.ok(parsed.$defs && defName in parsed.$defs, `Broken $ref "${ref}" in ${schemaFile}`);
    }
  }

  const resultSchemaUrl = new URL("../../schemas/result.v1.schema.json", import.meta.url);
  const schema = JSON.parse(readFileSync(resultSchemaUrl, "utf8")) as {
    $schema: string;
    $id: string;
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, unknown>;
    $defs: Record<string, { enum?: unknown[] }>;
  };

  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(
    schema.$id,
    "https://github.com/Dao111-max/eprj3-spice-guard/schemas/result.v1.schema.json"
  );
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);

  for (const prop of [
    "schemaVersion",
    "ok",
    "status",
    "specStatus",
    "completeness",
    "incompleteReasons",
    "exitCode",
    "solverCalls",
    "projectPath",
    "projectName",
    "specPath",
    "outDir",
    "htmlReportPath",
    "validation",
    "missingModelTemplates",
    "nominal",
    "corners",
    "monteCarlo",
    "boundarySearches",
    "sensitivity",
    "jointAnalysis",
    "fixProposal",
    "waveforms",
    "reproducibleNetlists",
    "componentMetaByRef",
    "manifest",
    "diagnostics",
  ]) {
    assert.ok(prop in schema.properties, `Missing top-level result schema property "${prop}"`);
  }

  assert.deepEqual(schema.$defs.diagnosticCode?.enum, [...DIAGNOSTIC_CODES]);
  assert.deepEqual(schema.$defs.diagnosticStage?.enum, [...DIAGNOSTIC_STAGES]);
  assert.deepEqual(schema.$defs.limitMetric?.enum, [...LIMIT_METRICS]);
  assert.deepEqual(schema.$defs.mlccDielectric?.enum, [...MLCC_DIELECTRICS]);
  assert.deepEqual(schema.$defs.caseStatus?.enum, [...CASE_STATUSES]);
  assert.deepEqual(schema.$defs.analysisStatus?.enum, [...ANALYSIS_STATUSES]);
  assert.deepEqual(schema.$defs.sampleKind?.enum, [...SAMPLE_KINDS]);
  assert.deepEqual(schema.$defs.boundarySearchStatus?.enum, [...BOUNDARY_SEARCH_STATUSES]);
  assert.deepEqual(schema.$defs.boundaryTransitionDirection?.enum, [...BOUNDARY_TRANSITION_DIRECTIONS]);
  assert.deepEqual(schema.$defs.sensitivityDirection?.enum, [...SENSITIVITY_DIRECTIONS]);
  assert.deepEqual(schema.$defs.waveformAnalysisKind?.enum, [...WAVEFORM_ANALYSIS_KINDS]);
  assert.deepEqual(schema.$defs.jointBackgroundMode?.enum, [...JOINT_BACKGROUND_MODES]);
  assert.deepEqual(schema.$defs.jointSearchStatus?.enum, [...JOINT_SEARCH_STATUSES]);
  assert.deepEqual(schema.$defs.jointSafetyRadiusStatus?.enum, [...JOINT_SAFETY_RADIUS_STATUSES]);
  assert.deepEqual(schema.$defs.paretoObjective?.enum, [...PARETO_OBJECTIVES]);
  assert.deepEqual(schema.$defs.paretoEvaluationMode?.enum, [...PARETO_EVALUATION_MODES]);
  assert.deepEqual(schema.$defs.paretoCandidateStatus?.enum, [...PARETO_CANDIDATE_STATUSES]);
  assert.deepEqual(schema.$defs.paretoTc1UpgradeSource?.enum, [...PARETO_TC1_UPGRADE_SOURCES]);

  // Type-level structural smoke check for full AnalysisResult v1
  const sampleAnalysisResult: AnalysisResult = {
    specStatus: "fail", completeness: "complete", incompleteReasons: [],
    schemaVersion: 1,
    ok: false,
    status: "fail",
    exitCode: 1,
    solverCalls: 13,
    projectPath: "tests/fixtures/divider-load/divider-load.eprj3",
    specPath: "tests/fixtures/divider-load/spec.json",
    outDir: "out/run-001",
    validation: {
      sheetCount: 1,
      componentCount: 2,
      netCount: 3,
      unconnectedPinCount: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      missingModelCount: 0,
      specValidated: true,
      netlistCompiled: true,
    },
    missingModelTemplates: [],
    nominal: {
      id: "nominal",
      kind: "nominal",
      index: 0,
      status: "pass",
      parameters: {
        id: "nominal",
        kind: "nominal",
        index: 0,
        temperatureC: 25,
        supplyScale: 1,
        loadRef: "R2",
        loadOhm: 1000,
        componentValues: { R1: 1000, R2: 1000 },
      },
      limits: [
        {
          limitId: "vout-min",
          probe: "v(out)",
          metric: "value",
          status: "pass",
          measuredValue: 2.5,
          min: 2.0,
          unit: "V",
          margin: 0.5,
        },
      ],
      worstMargin: 0.5,
      durationMs: 4.2,
    },
    boundarySearches: [
      {
        id: "r2-load-boundary",
        parameterLabel: "R2",
        parameterKind: "component",
        ref: "R2",
        unit: "ohm",
        limitId: "vout-min",
        searchRange: [620, 1200],
        initialSpan: 580,
        targetWidth: 5.8,
        status: "found",
        intervals: [
          {
            lastPassValue: 669.84375,
            firstFailValue: 665.3125,
            lowerBound: 665.3125,
            upperBound: 669.84375,
            width: 4.53125,
            relativeWidth: 4.53125 / 580,
            direction: "fail-to-pass",
            converged: true,
            evaluationsUsed: 9,
          },
        ],
        evaluationsUsed: 9,
        budget: 30,
      },
    ],
    sensitivity: [
      {
        limitId: "vout-min",
        probe: "v(out)",
        metric: "value",
        sampleCount: 20,
        oatPerturbationRatio: 0.01,
        entries: [
          {
            ref: "R1",
            uniqueId: "uid-r1",
            nets: ["VIN", "OUT"],
            rank: 1,
            oatAvailable: true,
            oatDelta: -0.025,
            oatNormalized: -0.5,
            oatDirection: "negative",
            spearmanAvailable: true,
            spearmanRho: -0.98,
            spearmanDirection: "negative",
            combinedScore: 0.99,
          },
        ],
        topCandidates: ["R1"],
        hasRankConflict: false,
      },
    ],
    fixProposal: {
      feasible: true,
      series: "E24",
      evaluatedCandidates: 4,
      allowedRefs: ["R1"],
      candidates: [],
      readOnlyGuaranteed: true,
    },
    manifest: {
      schemaVersion: 1,
      runId: "run-001",
      createdAt: "2026-12-18T13:37:41Z",
      toolVersion: "0.1.0",
      nodeVersion: process.version,
      engine: "eecircuit-engine@1.9.0",
      projectPath: "tests/fixtures/divider-load/divider-load.eprj3",
      inputDigest: "sha256:abc",
      projectFiles: { "divider-load.eprj3": "sha256:def" },
      modelProvenance: [{ ref: "R1", tc1Ppm: 100, tc1Source: "default-class" }],
      concurrency: 1,
      totalSolverCalls: 13,
      totalDurationMs: 55,
      peakMemoryBytes: 104857600,
      exportedNetlists: [{ caseId: "nominal", role: "nominal", relativePath: "netlists/nominal.cir" }],
    },
    diagnostics: [],
  };
  assert.equal(sampleAnalysisResult.exitCode, 1);
  assert.equal(sampleAnalysisResult.boundarySearches[0]?.status, "found");
});


test("validateSimSpec accepts full Phase 2 jointAnalysis specification", () => {
  const res = validateSimSpec({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    jointAnalysis: {
      worstCaseSearch: {
        enabled: true,
        includeEnvironment: true,
        includeTemperature: true,
        includeSupply: true,
        includeLoad: true,
        includeTolerances: true,
        refs: ["R1", "R2"],
        axes: [
          { id: "temp", parameter: { kind: "temperature" }, min: -20, max: 85 },
          { id: "vcc", parameter: { kind: "supplyScale" }, values: [0.95, 1.0, 1.05] },
          { id: "r1", parameter: { kind: "component", ref: "R1" }, relativeTolerance: 0.05 },
        ],
        topK: 4,
        maxEvaluations: 48,
        findNearestFailure: true,
        radiusRelativeTolerance: 0.02,
        radiusMaxEvaluations: 16,
        limitId: "vout-min",
      },
      heatmaps: [
        {
          id: "temp-vs-load",
          title: "Temperature vs Load Margin",
          xAxis: { parameter: { kind: "temperature" }, min: 0, max: 85, steps: 5, label: "Temp (C)" },
          yAxis: { parameter: { kind: "component", ref: "R_LOAD" }, values: [620, 820, 1000, 1200] },
          limitId: "vout-min",
          backgroundMode: "worst-tolerance",
          fixed: {
            supplyScale: 0.95,
            temperatureC: 25,
            componentValues: { R1: 1000 },
          },
        },
      ],
      conditionalBoundaries: [
        {
          id: "load-boundary-by-temp",
          title: "Critical R_LOAD vs Temperature",
          conditionAxis: {
            parameter: { kind: "temperature" },
            values: [0, 25, 70],
            label: "Ambient Temp",
          },
          searchParameter: { kind: "component", ref: "R_LOAD" },
          min: 200,
          max: 1500,
          coarseSteps: 8,
          relativeTolerance: 0.01,
          maxEvaluations: 24,
          limitId: "vout-min",
          backgroundMode: "nominal",
          fixed: { supplyScale: 0.95 },
        },
      ],
    },
    limits: [{ id: "vout-min", probe: "v(out)", minV: 2.0 }],
  });

  assert.equal(res.ok, true, `Unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
  assert.ok(res.spec?.jointAnalysis);
  assert.equal(res.spec.jointAnalysis.worstCaseSearch?.topK, 4);
  assert.equal(res.spec.jointAnalysis.worstCaseSearch?.axes?.length, 3);
  assert.equal(res.spec.jointAnalysis.heatmaps?.length, 1);
  assert.equal(res.spec.jointAnalysis.heatmaps?.[0]?.backgroundMode, "worst-tolerance");
  assert.equal(res.spec.jointAnalysis.conditionalBoundaries?.length, 1);
  assert.equal(res.spec.jointAnalysis.conditionalBoundaries?.[0]?.conditionAxis.values.length, 3);
});

test("validateSimSpec rejects invalid Phase 2 jointAnalysis schemas and semantics", () => {
  const base = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    limits: [{ id: "vout-min", probe: "v(out)", minV: 2.0 }],
  };

  const invalidCases: Array<[string, Record<string, unknown>, DiagnosticCode]> = [
    [
      "unknown key in jointAnalysis",
      { ...base, jointAnalysis: { unknownBlock: true } },
      "INVALID_SPEC_SCHEMA",
    ],
    [
      "unknown key in worstCaseSearch",
      { ...base, jointAnalysis: { worstCaseSearch: { bogus: 1 } } },
      "INVALID_SPEC_SCHEMA",
    ],
    [
      "worstCaseSearch topK > 8",
      { ...base, jointAnalysis: { worstCaseSearch: { topK: 9 } } },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch topK < 1",
      { ...base, jointAnalysis: { worstCaseSearch: { topK: 0 } } },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch maxEvaluations < 1",
      { ...base, jointAnalysis: { worstCaseSearch: { maxEvaluations: 0 } } },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch radiusRelativeTolerance > 0.5",
      { ...base, jointAnalysis: { worstCaseSearch: { radiusRelativeTolerance: 0.6 } } },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch radiusMaxEvaluations < 1",
      { ...base, jointAnalysis: { worstCaseSearch: { radiusMaxEvaluations: 0 } } },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch axis min without max",
      {
        ...base,
        jointAnalysis: {
          worstCaseSearch: { axes: [{ parameter: { kind: "temperature" }, min: 0 }] },
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch temperature axis with relativeTolerance",
      {
        ...base,
        jointAnalysis: {
          worstCaseSearch: {
            axes: [{ parameter: { kind: "temperature" }, relativeTolerance: 0.1 }],
          },
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch temperature axis missing bounds/values",
      {
        ...base,
        jointAnalysis: {
          worstCaseSearch: {
            axes: [{ parameter: { kind: "temperature" } }],
          },
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch supplyScale axis missing bounds/values/relativeTolerance",
      {
        ...base,
        jointAnalysis: {
          worstCaseSearch: {
            axes: [{ parameter: { kind: "supplyScale" } }],
          },
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "worstCaseSearch axis values with fewer than 2 distinct numbers",
      {
        ...base,
        jointAnalysis: {
          worstCaseSearch: {
            axes: [{ parameter: { kind: "temperature" }, values: [25, 25] }],
          },
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "heatmap axis values with fewer than 2 distinct numbers",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "temperature" }, values: [25, 25] },
              yAxis: { parameter: { kind: "supplyScale" }, min: 0.9, max: 1.1 },
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "heatmap axis missing both values and min/max",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "temperature" } },
              yAxis: { parameter: { kind: "supplyScale" }, min: 0.9, max: 1.1 },
            },
          ],
        },
      },
      "INVALID_SPEC_SCHEMA",
    ],
    [
      "heatmap axis mixing values and steps",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "temperature" }, values: [0, 25, 70], steps: 3 },
              yAxis: { parameter: { kind: "supplyScale" }, min: 0.9, max: 1.1 },
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "heatmap axis steps > 25",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "temperature" }, min: 0, max: 85, steps: 26 },
              yAxis: { parameter: { kind: "supplyScale" }, min: 0.9, max: 1.1 },
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "heatmap axis values length < 2",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "temperature" }, values: [25] },
              yAxis: { parameter: { kind: "supplyScale" }, min: 0.9, max: 1.1 },
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "heatmap duplicate xAxis/yAxis parameter (case-insensitive ref)",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "component", ref: "R1" }, min: 900, max: 1100 },
              yAxis: { parameter: { kind: "component", ref: "r1" }, values: [950, 1050] },
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "heatmap component value <= 0",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "component", ref: "R1" }, min: 0, max: 1000 },
              yAxis: { parameter: { kind: "temperature" }, min: 0, max: 70 },
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "heatmap invalid backgroundMode",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "temperature" }, min: 0, max: 70 },
              yAxis: { parameter: { kind: "supplyScale" }, min: 0.9, max: 1.1 },
              backgroundMode: "random",
            },
          ],
        },
      },
      "INVALID_SPEC_SCHEMA",
    ],
    [
      "heatmap fixed non-positive supplyScale and componentValues",
      {
        ...base,
        jointAnalysis: {
          heatmaps: [
            {
              xAxis: { parameter: { kind: "temperature" }, min: 0, max: 70 },
              yAxis: { parameter: { kind: "component", ref: "R2" }, min: 500, max: 1500 },
              fixed: { supplyScale: 0, componentValues: { R1: -10 } },
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "conditionalBoundary duplicate conditionAxis and searchParameter",
      {
        ...base,
        jointAnalysis: {
          conditionalBoundaries: [
            {
              conditionAxis: { parameter: { kind: "supplyScale" }, values: [0.95, 1.05] },
              searchParameter: { kind: "supplyScale" },
              min: 0.8,
              max: 1.2,
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "conditionalBoundary empty conditionAxis.values",
      {
        ...base,
        jointAnalysis: {
          conditionalBoundaries: [
            {
              conditionAxis: { parameter: { kind: "temperature" }, values: [] },
              searchParameter: { kind: "component", ref: "R_LOAD" },
              min: 500,
              max: 1500,
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "conditionalBoundary coarseSteps > 64",
      {
        ...base,
        jointAnalysis: {
          conditionalBoundaries: [
            {
              conditionAxis: { parameter: { kind: "temperature" }, values: [25] },
              searchParameter: { kind: "component", ref: "R_LOAD" },
              min: 500,
              max: 1500,
              coarseSteps: 65,
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "conditionalBoundary relativeTolerance > 0.5",
      {
        ...base,
        jointAnalysis: {
          conditionalBoundaries: [
            {
              conditionAxis: { parameter: { kind: "temperature" }, values: [25] },
              searchParameter: { kind: "component", ref: "R_LOAD" },
              min: 500,
              max: 1500,
              relativeTolerance: 0.51,
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
    [
      "conditionalBoundary maxEvaluations < 3",
      {
        ...base,
        jointAnalysis: {
          conditionalBoundaries: [
            {
              conditionAxis: { parameter: { kind: "temperature" }, values: [25] },
              searchParameter: { kind: "component", ref: "R_LOAD" },
              min: 500,
              max: 1500,
              maxEvaluations: 2,
            },
          ],
        },
      },
      "INVALID_SPEC_SEMANTICS",
    ],
  ];

  for (const [label, spec, expectedCode] of invalidCases) {
    const res = validateSimSpec(spec);
    assert.equal(res.ok, false, `Expected failure for ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === expectedCode),
      `Expected ${expectedCode} for ${label}, got: ${JSON.stringify(res.diagnostics)}`
    );
  }
});

function makePassingCase(id = "nominal"): CaseEvaluation {
  return {
    id,
    kind: "nominal",
    index: 0,
    status: "pass",
    parameters: {
      id,
      kind: "nominal",
      index: 0,
      temperatureC: 25,
      supplyScale: 1,
      componentValues: { R1: 1000 },
    },
    limits: [
      {
        limitId: "vout-min",
        probe: "v(out)",
        metric: "value",
        status: "pass",
        measuredValue: 2.5,
        min: 2.0,
        unit: "V",
        margin: 0.5,
      },
    ],
    worstMargin: 0.5,
  };
}

function makeBaseWorstCaseSearch(
  overrides: Partial<JointWorstCaseSearchResult> = {}
): JointWorstCaseSearchResult {
  const nominalPoint = {
    caseId: "joint-nominal",
    status: "pass" as const,
    worstMargin: 0.5,
    worstLimitId: "vout-min",
    measuredValue: 2.5,
    unit: "V",
    normalizedMargin: 0.25,
    temperatureC: 25,
    supplyScale: 1,
    componentValues: { R1: 1000 },
    axisValues: { temp: 25 },
    normalizedOffsets: { temp: 0 },
  };
  return {
    status: "converged",
    converged: true,
    algorithm: "adaptive-sensitivity-joint-v1",
    fullCombinatorialSpace: 192,
    evaluationsUsed: 24,
    budget: 48,
    cacheHits: 4,
    speedupRatio: 8,
    topK: 3,
    stageBreakdown: {
      screening: 8,
      predictedCorner: 2,
      interactionRefinement: 8,
      localSearch: 2,
      safetyRadius: 4,
    },
    axes: [
      {
        id: "temp",
        kind: "temperature",
        label: "Temperature",
        unit: "°C",
        nominal: 25,
        min: 0,
        max: 70,
        levels: [0, 25, 70],
        source: "environment",
      },
    ],
    axisSensitivities: [
      {
        axisId: "temp",
        label: "Temperature",
        kind: "temperature",
        unit: "°C",
        sensitivityScore: 0.8,
        worstDirection: "max",
        worstValue: 70,
        deltaMarginAtMin: 0.1,
        deltaMarginAtMax: -0.3,
        selectedInTopK: true,
      },
    ],
    topKAxisIds: ["temp"],
    nominalPoint,
    worstCase: nominalPoint,
    safetyRadius: {
      status: "safe-in-box",
      converged: true,
      nominalStatus: "pass",
      alpha: 1,
      evaluationsUsed: 4,
    },
    ...overrides,
  };
}

test("decideAnalysis and jointAnalysisDiagnostics enforce Phase 2 completeness and specStatus rules", () => {
  const passCase = makePassingCase();

  // 1. Passing converged joint analysis stays complete + pass (exitCode 0)
  {
    const diagnostics: Diagnostic[] = [];
    const joint: JointAnalysisResult = { worstCaseSearch: makeBaseWorstCaseSearch() };
    const decision = decideAnalysis([passCase], [], diagnostics, false, false, joint);
    assert.equal(decision.specStatus, "pass");
    assert.equal(decision.completeness, "complete");
    assert.equal(decision.status, "pass");
    assert.equal(decision.ok, true);
    assert.equal(decision.exitCode, 0);
    assert.deepEqual(decision.incompleteReasons, []);
    assert.deepEqual(diagnostics, []);
  }

  // 2. Joint worst-case failure flips specStatus to fail (never pass / exitCode 0)
  {
    const diagnostics: Diagnostic[] = [];
    const wcs = makeBaseWorstCaseSearch({
      worstCase: {
        ...makeBaseWorstCaseSearch().nominalPoint,
        caseId: "joint-worst",
        status: "fail",
        worstMargin: -0.15,
      },
      safetyRadius: {
        status: "found",
        converged: true,
        nominalStatus: "pass",
        alpha: 0.62,
        alphaLower: 0.61,
        alphaUpper: 0.63,
        intervalWidth: 0.02,
        evaluationsUsed: 7,
      },
    });
    const decision = decideAnalysis([passCase], [], diagnostics, false, false, { worstCaseSearch: wcs });
    assert.equal(decision.specStatus, "fail");
    assert.equal(decision.completeness, "complete");
    assert.equal(decision.status, "fail");
    assert.equal(decision.ok, false);
    assert.equal(decision.exitCode, 1);
  }

  // 3. Joint worst-case fail + budget-exhausted -> incomplete (exitCode 3) AND preserves specStatus: "fail"
  {
    const diagnostics: Diagnostic[] = [];
    const wcs = makeBaseWorstCaseSearch({
      status: "budget-exhausted",
      converged: false,
      worstCase: {
        ...makeBaseWorstCaseSearch().nominalPoint,
        caseId: "joint-worst-partial",
        status: "fail",
        worstMargin: -0.05,
      },
    });
    const decision = decideAnalysis([passCase], [], diagnostics, false, false, { worstCaseSearch: wcs });
    assert.equal(decision.specStatus, "fail");
    assert.equal(decision.completeness, "incomplete");
    assert.equal(decision.status, "incomplete");
    assert.equal(decision.ok, false);
    assert.equal(decision.exitCode, 3);
    assert.ok(diagnostics.some((d) => d.code === "JOINT_BUDGET_EXHAUSTED"));
    assert.ok(decision.incompleteReasons.length >= 1);
  }

  // 4. Joint worst-case solver-failed -> JOINT_EVALUATION_FAILED (no spurious JOINT_BUDGET_EXHAUSTED)
  {
    const diagnostics: Diagnostic[] = [];
    const wcs = makeBaseWorstCaseSearch({
      status: "solver-failed",
      converged: false,
      worstCase: { ...makeBaseWorstCaseSearch().nominalPoint, status: "unknown" },
    });
    const decision = decideAnalysis([passCase], [], diagnostics, false, false, { worstCaseSearch: wcs });
    assert.equal(decision.specStatus, "unknown");
    assert.equal(decision.status, "incomplete");
    assert.equal(decision.exitCode, 3);
    assert.deepEqual(diagnostics.map((d) => d.code), ["JOINT_EVALUATION_FAILED"]);
  }

  // 5. Safety radius unconverged / budget-exhausted / solver-failed
  {
    const unconvergedFound = jointAnalysisDiagnostics({
      worstCaseSearch: makeBaseWorstCaseSearch({
        safetyRadius: { status: "found", converged: false, nominalStatus: "pass", alpha: 0.5, evaluationsUsed: 8 },
      }),
    });
    assert.deepEqual(unconvergedFound.map((d) => d.code), ["JOINT_BUDGET_EXHAUSTED"]);

    const budgetExhaustedSr = jointAnalysisDiagnostics({
      worstCaseSearch: makeBaseWorstCaseSearch({
        safetyRadius: { status: "budget-exhausted", converged: false, nominalStatus: "pass", evaluationsUsed: 8 },
      }),
    });
    assert.deepEqual(budgetExhaustedSr.map((d) => d.code), ["JOINT_BUDGET_EXHAUSTED"]);

    const cancelledSr = jointAnalysisDiagnostics({
      worstCaseSearch: makeBaseWorstCaseSearch({
        safetyRadius: { status: "cancelled", converged: false, nominalStatus: "pass", evaluationsUsed: 2 },
      }),
    });
    assert.deepEqual(cancelledSr.map((d) => d.code), ["JOINT_EVALUATION_FAILED"]);

    const unconvergedNonSkippedSr = jointAnalysisDiagnostics({
      worstCaseSearch: makeBaseWorstCaseSearch({
        safetyRadius: { status: "safe-in-box", converged: false, nominalStatus: "pass", evaluationsUsed: 0 },
      }),
    });
    assert.deepEqual(unconvergedNonSkippedSr.map((d) => d.code), ["JOINT_BUDGET_EXHAUSTED"]);

    const skippedSr = jointAnalysisDiagnostics({
      worstCaseSearch: makeBaseWorstCaseSearch({
        safetyRadius: { status: "skipped", converged: false, nominalStatus: "pass", evaluationsUsed: 0 },
      }),
    });
    assert.deepEqual(skippedSr, []);
  }

  // 6. Heatmap with unknown cells or missing cells -> JOINT_EVALUATION_FAILED; complete grid with fails stays complete
  {
    const baseHeatmap = {
      id: "hm-1",
      backgroundMode: "nominal" as const,
      fixedConditions: { supplyScale: 1 },
      xAxis: { id: "temp", kind: "temperature" as const, label: "Temp", values: [0, 70] },
      yAxis: { id: "vcc", kind: "supplyScale" as const, label: "Vcc", values: [0.95, 1.05] },
      cells: [
        { xi: 0, yi: 0, x: 0, y: 0.95, status: "pass" as const, worstMargin: 0.2 },
        { xi: 1, yi: 0, x: 70, y: 0.95, status: "fail" as const, worstMargin: -0.1 },
        { xi: 0, yi: 1, x: 0, y: 1.05, status: "pass" as const, worstMargin: 0.3 },
        { xi: 1, yi: 1, x: 70, y: 1.05, status: "pass" as const, worstMargin: 0.1 },
      ],
      totalCells: 4,
      passCount: 3,
      failCount: 1,
      unknownCount: 0,
      safeRatio: 0.75,
      failRatio: 0.25,
      evaluationsUsed: 4,
      cacheHits: 0,
    };

    const completeDec = decideAnalysis([passCase], [], [], false, false, { heatmaps: [baseHeatmap] });
    assert.equal(completeDec.completeness, "complete");
    assert.equal(completeDec.specStatus, "pass");
    assert.equal(completeDec.exitCode, 0);

    const unknownDiags: Diagnostic[] = [];
    const unknownDec = decideAnalysis([passCase], [], unknownDiags, false, false, {
      heatmaps: [{ ...baseHeatmap, unknownCount: 1 }],
    });
    assert.equal(unknownDec.status, "incomplete");
    assert.equal(unknownDec.exitCode, 3);
    assert.deepEqual(unknownDiags.map((d) => d.code), ["JOINT_EVALUATION_FAILED"]);

    const truncatedDiags: Diagnostic[] = [];
    const truncatedDec = decideAnalysis([passCase], [], truncatedDiags, false, false, {
      heatmaps: [{ ...baseHeatmap, cells: baseHeatmap.cells.slice(0, 3) }],
    });
    assert.equal(truncatedDec.status, "incomplete");
    assert.equal(truncatedDec.exitCode, 3);
    assert.deepEqual(truncatedDiags.map((d) => d.code), ["JOINT_EVALUATION_FAILED"]);

    const emptyHmDiags: Diagnostic[] = [];
    const emptyHmDec = decideAnalysis([passCase], [], emptyHmDiags, false, false, {
      heatmaps: [{ ...baseHeatmap, cells: [], totalCells: 0, passCount: 0, failCount: 0 }],
    });
    assert.equal(emptyHmDec.status, "incomplete");
    assert.equal(emptyHmDec.exitCode, 3);
    assert.deepEqual(emptyHmDiags.map((d) => d.code), ["JOINT_EVALUATION_FAILED"]);
  }

  // 7. Conditional boundary slices map to BOUNDARY_* incomplete codes
  {
    const diagnostics: Diagnostic[] = [];
    const decision = decideAnalysis([passCase], [], diagnostics, false, false, {
      conditionalBoundaries: [
        {
          id: "cb-1",
          backgroundMode: "nominal",
          fixedConditions: {},
          conditionAxis: { id: "temp", kind: "temperature", label: "Temp", values: [0, 25, 70, 85] },
          searchAxis: { id: "rload", kind: "component", ref: "R_LOAD", label: "R_LOAD", min: 200, max: 1200 },
          slices: [
            { index: 0, conditionValue: 0, conditionLabel: "0°C", status: "found", converged: true, evaluationsUsed: 10 },
            { index: 1, conditionValue: 25, conditionLabel: "25°C", status: "budget-exhausted", converged: false, evaluationsUsed: 12 },
            { index: 2, conditionValue: 70, conditionLabel: "70°C", status: "solver-failed", converged: false, evaluationsUsed: 4 },
            { index: 3, conditionValue: 85, conditionLabel: "85°C", status: "found", converged: false, evaluationsUsed: 12 },
          ],
          evaluationsUsed: 38,
        },
      ],
    });
    assert.equal(decision.status, "incomplete");
    assert.equal(decision.exitCode, 3);
    assert.deepEqual(diagnostics.map((d) => d.code), [
      "BOUNDARY_BUDGET_EXHAUSTED",
      "BOUNDARY_EVALUATION_FAILED",
      "BOUNDARY_NOT_CONVERGED",
    ]);
    assert.equal(decision.incompleteReasons.length, 3);

    const emptyCbDiags: Diagnostic[] = [];
    const emptyCbDec = decideAnalysis([passCase], [], emptyCbDiags, false, false, {
      conditionalBoundaries: [
        {
          id: "cb-empty",
          backgroundMode: "nominal",
          fixedConditions: {},
          conditionAxis: { id: "temp", kind: "temperature", label: "Temp", values: [] },
          searchAxis: { id: "rload", kind: "component", ref: "R_LOAD", label: "R_LOAD", min: 200, max: 1200 },
          slices: [],
          evaluationsUsed: 0,
        },
      ],
    });
    assert.equal(emptyCbDec.status, "incomplete");
    assert.equal(emptyCbDec.exitCode, 3);
    assert.deepEqual(emptyCbDiags.map((d) => d.code), ["JOINT_EVALUATION_FAILED"]);
  }
});

test("validateSimSpec & validateParetoOptimizationSpec accept full Phase 3 fix.pareto contract and align schemas", () => {
  assert.equal(isParetoObjective("balanced"), true);
  assert.equal(isParetoObjective("max-yield"), true);
  assert.equal(isParetoObjective("min-power"), false);
  assert.equal(isParetoEvaluationMode("joint-worst-case"), true);
  assert.equal(isParetoEvaluationMode("corners"), true);
  assert.equal(isParetoEvaluationMode("monte-carlo"), false);

  const validPareto = {
    enabled: true,
    preferredObjective: "balanced" as const,
    evaluationMode: "joint-worst-case" as const,
    allowToleranceUpgrade: true,
    allowedTolerancesByRef: { R_TOP: [0.005, 0.001], R_BOT: [0.005] },
    allowDielectricUpgrade: true,
    allowedDielectricsByRef: { C1: ["C0G", "X7R"], C2: ["NP0"] },
    allowTc1Upgrade: true,
    allowedTc1ByRef: { R_TOP: [25, 50, 100] },
    lockedRefs: ["R_BIAS", "R_LOAD"],
    preserveFootprint: true,
    maxChanges: 2,
    maxEvaluations: 40,
    jointMaxEvaluationsPerCandidate: 48,
    costOverrides: { "resistor:0603:0.5%": 0.012, R_TOP: 0 },
  };

  const direct = validateParetoOptimizationSpec(validPareto, "fix.pareto");
  assert.equal(direct.ok, true, `Unexpected diagnostics: ${JSON.stringify(direct.diagnostics)}`);
  assert.deepEqual(direct.spec, validPareto);

  const specRes = validateSimSpec({
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    fix: {
      allowedRefs: ["R_TOP"],
      series: "E96",
      pareto: validPareto,
    },
    limits: [{ id: "vout", probe: "v(out)", minV: 4.94, maxV: 5.065 }],
  });
  assert.equal(specRes.ok, true, `Unexpected diagnostics: ${JSON.stringify(specRes.diagnostics)}`);
  assert.deepEqual(specRes.spec?.fix?.pareto, validPareto);

  // Verify JSON Schema definitions for both sim-spec and result
  const simSchema = JSON.parse(
    readFileSync(new URL("../../schemas/sim-spec.v1.schema.json", import.meta.url), "utf8")
  ) as {
    $defs: Record<string, { enum?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> }>;
  };
  assert.deepEqual(simSchema.$defs.paretoObjective?.enum, [...PARETO_OBJECTIVES]);
  assert.deepEqual(simSchema.$defs.paretoEvaluationMode?.enum, [...PARETO_EVALUATION_MODES]);
  assert.equal(simSchema.$defs.paretoOptimizationSpec?.additionalProperties, false);
  assert.ok(simSchema.$defs.fixSearchSpec?.properties && "pareto" in simSchema.$defs.fixSearchSpec.properties);

  const resSchema = JSON.parse(
    readFileSync(new URL("../../schemas/result.v1.schema.json", import.meta.url), "utf8")
  ) as {
    $defs: Record<string, { additionalProperties?: boolean; properties?: Record<string, unknown> }>;
  };
  assert.ok(resSchema.$defs.fixProposal?.properties && "pareto" in resSchema.$defs.fixProposal.properties);
  for (const defName of [
    "paretoCostBasis",
    "paretoComponentUpgradeDetail",
    "paretoSolution",
    "paretoCandidatePoint",
    "paretoBaselineReference",
    "paretoValueOnlyDiagnosis",
    "paretoRecommendedByObjective",
    "paretoOptimizationResult",
  ]) {
    assert.equal(resSchema.$defs[defName]?.additionalProperties, false, `${defName} must disallow additionalProperties`);
  }

  // Structural type smoke check for FixProposal.pareto
  const paretoResult: ParetoOptimizationResult = {
    schemaVersion: 1,
    evaluationMode: "joint-worst-case",
    preferredObjective: "balanced",
    costBasis: {
      model: "offline-reference-estimate-v1",
      currency: "USD",
      disclaimer: "Offline reference BOM pricing estimate for relative comparison only.",
      customOverridesApplied: false,
    },
    evaluatedCandidates: 2,
    feasibleCount: 1,
    dominatedCount: 0,
    infeasibleCount: 1,
    unknownRejectedCount: 0,
    budgetExhausted: false,
    frontier: [],
    allCandidates: [
      {
        id: "cand-1",
        status: "infeasible",
        summary: "R_TOP=10kΩ ±1%",
        passesAll: false,
        passRate: 176 / 192,
        worstMargin: -0.00305,
        changeCount: 1,
        precisionUpgradeCount: 0,
        dielectricUpgradeCount: 0,
        tc1UpgradeCount: 0,
        estimatedBomDeltaUsd: 0,
        relativeCostIndex: 1,
        valueOnly: true,
        rejectionReason: "vref-steady-avg exceeded 5.065 V",
      },
    ],
    recommendedByObjective: { balanced: "sol-1" },
    selectedSolutionId: "sol-1",
    baselineReference: {
      passesAll: false,
      passRate: 8 / 12,
      worstMargin: -0.0118,
      estimatedBomDeltaUsd: 0,
      relativeCostIndex: 1,
      baselineComponentGroupUsd: 0.02,
    },
    valueOnlyDiagnosis: {
      evaluatedValueOnlyCount: 1,
      feasibleValueOnlyCount: 0,
      bestValueOnlyPassRate: 176 / 192,
      bestValueOnlyWorstMargin: -0.00305,
      bestValueOnlySummary: "R_TOP=10kΩ ±1%",
      requiresSpecUpgradeOrMultiChange: true,
      summary: "Value-only candidates fail joint corners; tightening R_TOP tolerance to ±0.5% is required.",
    },
  };
  const proposal: FixProposal = {
    feasible: true,
    series: "E96",
    evaluatedCandidates: 2,
    allowedRefs: ["R_TOP"],
    candidates: [],
    pareto: paretoResult,
    readOnlyGuaranteed: true,
  };
  assert.equal(proposal.pareto?.schemaVersion, 1);
});

test("validateSimSpec rejects invalid Phase 3 fix.pareto schemas and semantics", () => {
  const base = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    limits: [{ id: "vout", probe: "v(out)", minV: 1 }],
  };

  const invalidCases: Array<[string, Record<string, unknown>, DiagnosticCode]> = [
    ["pareto not an object", { ...base, fix: { pareto: true } }, "INVALID_SPEC_SCHEMA"],
    ["unknown key in pareto", { ...base, fix: { pareto: { unknownKey: 1 } } }, "INVALID_SPEC_SCHEMA"],
    ["invalid preferredObjective", { ...base, fix: { pareto: { preferredObjective: "fastest" } } }, "INVALID_SPEC_SCHEMA"],
    ["invalid evaluationMode", { ...base, fix: { pareto: { evaluationMode: "mc" } } }, "INVALID_SPEC_SCHEMA"],
    ["non-boolean allowToleranceUpgrade", { ...base, fix: { pareto: { allowToleranceUpgrade: "yes" } } }, "INVALID_SPEC_SCHEMA"],
    ["tolerance <= 0", { ...base, fix: { pareto: { allowedTolerancesByRef: { R1: [0] } } } }, "INVALID_SPEC_SEMANTICS"],
    ["tolerance > 0.5", { ...base, fix: { pareto: { allowedTolerancesByRef: { R1: [0.51] } } } }, "INVALID_SPEC_SEMANTICS"],
    ["empty tolerance list", { ...base, fix: { pareto: { allowedTolerancesByRef: { R1: [] } } } }, "INVALID_SPEC_SCHEMA"],
    ["duplicate tolerance ref", { ...base, fix: { pareto: { allowedTolerancesByRef: { R1: [0.01], r1: [0.005] } } } }, "INVALID_SPEC_SEMANTICS"],
    ["invalid dielectric", { ...base, fix: { pareto: { allowedDielectricsByRef: { C1: ["Z5U"] } } } }, "INVALID_SPEC_SCHEMA"],
    ["empty dielectric list", { ...base, fix: { pareto: { allowedDielectricsByRef: { C1: [] } } } }, "INVALID_SPEC_SCHEMA"],
    ["tc1 negative", { ...base, fix: { pareto: { allowedTc1ByRef: { R1: [-5] } } } }, "INVALID_SPEC_SEMANTICS"],
    ["tc1 > 5000", { ...base, fix: { pareto: { allowedTc1ByRef: { R1: [5001] } } } }, "INVALID_SPEC_SEMANTICS"],
    ["empty lockedRef", { ...base, fix: { pareto: { lockedRefs: ["  "] } } }, "INVALID_SPEC_SCHEMA"],
    ["duplicate lockedRefs", { ...base, fix: { pareto: { lockedRefs: ["R1", "r1"] } } }, "INVALID_SPEC_SEMANTICS"],
    ["maxChanges < 1", { ...base, fix: { pareto: { maxChanges: 0 } } }, "INVALID_SPEC_SEMANTICS"],
    ["maxEvaluations float", { ...base, fix: { pareto: { maxEvaluations: 2.5 } } }, "INVALID_SPEC_SCHEMA"],
    ["jointMaxEvaluationsPerCandidate < 1", { ...base, fix: { pareto: { jointMaxEvaluationsPerCandidate: 0 } } }, "INVALID_SPEC_SEMANTICS"],
    ["negative costOverride", { ...base, fix: { pareto: { costOverrides: { R1: -0.01 } } } }, "INVALID_SPEC_SEMANTICS"],
  ];

  for (const [label, spec, expectedCode] of invalidCases) {
    const res = validateSimSpec(spec);
    assert.equal(res.ok, false, `Expected failure for ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === expectedCode),
      `Expected ${expectedCode} for ${label}, got: ${JSON.stringify(res.diagnostics)}`
    );
  }
});

test("Phase 3 infrastructure: compileToNetlist tc1/dielectric overrides, bomRequirementsWithOverrides, and buildChangeSet specSignature", () => {
  const rTop: ComponentIR = {
    uniqueId: "uid-rtop",
    primitiveId: "p-rtop",
    ref: "R_TOP",
    sheetId: "s1",
    sheetName: "Sheet1",
    kind: "resistor",
    name: "10k",
    valueRaw: "10kΩ",
    parsedValue: { value: 10_000, unit: "ohm", syntax: "eda", raw: "10kΩ" },
    footprint: "R0603",
    tolerance: { value: 0.01, source: "schematic" },
    tempcoPpm: { value: 100, source: "schematic" },
    attributes: { "Manufacturer Part": "0603WAF1002T5E", "Temperature Coefficient": "±100ppm/℃" },
    transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
    pins: [
      { pinNumber: "1", pinName: "1", x: 0, y: 0, netName: "IN", connection: "connected" },
      { pinNumber: "2", pinName: "2", x: 10, y: 0, netName: "OUT", connection: "connected" },
    ],
    source: { file: "sch/P1.esch2", line: 10 },
  };
  const cFilt: ComponentIR = {
    uniqueId: "uid-c1",
    primitiveId: "p-c1",
    ref: "C1",
    sheetId: "s1",
    sheetName: "Sheet1",
    kind: "capacitor",
    name: "10nF",
    valueRaw: "10nF",
    parsedValue: { value: 1e-8, unit: "F", syntax: "eda", raw: "10nF" },
    footprint: "C0603",
    tolerance: { value: 0.1, source: "schematic" },
    dielectric: { value: "X7R", source: "schematic" },
    attributes: { "Temperature Coefficient": "X7R" }, // No LCSC/MPN binding!
    transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
    pins: [
      { pinNumber: "1", pinName: "1", x: 0, y: 0, netName: "OUT", connection: "connected" },
      { pinNumber: "2", pinName: "2", x: 10, y: 0, netName: "GND", connection: "connected" },
    ],
    source: { file: "sch/P1.esch2", line: 20 },
  };
  const ir: CircuitIR = {
    schemaVersion: 1,
    project: {
      name: "pareto-infra",
      manifestPath: "pareto-infra.eprj3",
      rootDir: ".",
      schematicNames: ["Schematic1"],
      sheets: [{ id: "s1", name: "Sheet1", schematicName: "Schematic1", file: "sch/P1.esch2" }],
    },
    components: [rTop, cFilt],
    nets: [
      { name: "IN", normalizedName: "in", isGround: false, isPower: false, pins: [{ ref: "R_TOP", uniqueId: "uid-rtop", pinNumber: "1", pinName: "1" }], labels: ["IN"], wireSegments: 1 },
      { name: "OUT", normalizedName: "out", isGround: false, isPower: false, pins: [{ ref: "R_TOP", uniqueId: "uid-rtop", pinNumber: "2", pinName: "2" }, { ref: "C1", uniqueId: "uid-c1", pinNumber: "1", pinName: "1" }], labels: ["OUT"], wireSegments: 1 },
      { name: "GND", normalizedName: "gnd", isGround: true, isPower: false, pins: [{ ref: "C1", uniqueId: "uid-c1", pinNumber: "2", pinName: "2" }], labels: ["GND"], wireSegments: 1 },
    ],
    unconnectedPins: [],
    diagnostics: [],
  };
  const spec: SimSpec = {
    schemaVersion: 1,
    ground: "GND",
    analysis: { kind: "op" },
    sources: [{ name: "V1", kind: "voltage", posNet: "IN", negNet: "GND", waveform: { kind: "dc", value: 5 } }],
    limits: [{ id: "vout", probe: "v(OUT)", minV: 0, maxV: 6 }],
  };

  // 1. compileToNetlist overrides schematic tc1Ppm (100 -> 25) and dielectric (X7R -> C0G) without mutating IR
  const baseCompile = compileToNetlist(ir, spec, { temperatureC: 85 });
  assert.equal(baseCompile.ok, true);
  assert.equal(baseCompile.elementMap.R_TOP?.tc1Ppm, 100);
  assert.equal(baseCompile.elementMap.R_TOP?.tc1Source, "schematic");
  assert.equal(baseCompile.elementMap.C1?.dielectric, "X7R");
  assert.equal(baseCompile.elementMap.C1?.mlccTempFactor, 0.92);

  const overrideCompile = compileToNetlist(ir, spec, {
    temperatureC: 85,
    componentTc1Overrides: { r_top: 25 },
    componentDielectricOverrides: { c1: "C0G" },
  });
  assert.equal(overrideCompile.ok, true);
  assert.equal(overrideCompile.elementMap.R_TOP?.tc1Ppm, 25);
  assert.equal(overrideCompile.elementMap.R_TOP?.tc1Source, "spec");
  assert.match(overrideCompile.netlist ?? "", /tc1=0\.000025|tc1=2\.5e-5/i);
  assert.equal(overrideCompile.elementMap.C1?.dielectric, "C0G");
  assert.equal(overrideCompile.elementMap.C1?.dielectricSource, "spec");
  assert.equal(overrideCompile.elementMap.C1?.mlccTempFactor, 1.0018);
  // Original IR remains untouched
  assert.equal(rTop.tempcoPpm?.value, 100);
  assert.equal(cFilt.dielectric?.value, "X7R");

  // 2. bomRequirementsWithOverrides preserves legacy behavior and supports forceInclude + explicit spec upgrades
  assert.equal(bomRequirements(cFilt, spec), undefined);
  assert.equal(bomRequirementsWithOverrides(cFilt, spec), undefined);
  const c1Bom = bomRequirementsWithOverrides(cFilt, spec, {
    recommendedTolerance: 0.05,
    dielectric: "C0G",
    forceInclude: true,
  });
  assert.deepEqual(c1Bom, {
    footprint: "C0603",
    originalTolerance: 0.1,
    recommendedTolerance: 0.05,
    dielectric: "C0G",
  });
  const rTopBom = bomRequirementsWithOverrides(rTop, spec, {
    recommendedTolerance: 0.005,
    tc1Ppm: 25,
  });
  assert.deepEqual(rTopBom, {
    manufacturerPart: "0603WAF1002T5E",
    footprint: "R0603",
    originalTolerance: 0.01,
    recommendedTolerance: 0.005,
    tc1Ppm: 25,
  });
  assert.throws(() => bomRequirementsWithOverrides(rTop, spec, { recommendedTolerance: 1 }), RangeError);

  // 3. buildChangeSet produces distinct deterministic IDs for same nominal value with different specs
  const targetRTop = extractFixableComponentTarget(rTop, spec)!;
  const targetC1 = extractFixableComponentTarget(cFilt, spec)!;
  const csTol1 = buildChangeSet({
    projectPath: "p.eprj3",
    inputDigest: "sha256:abc",
    generatedAt: "2026-12-20T00:00:00.000Z",
    series: "E96",
    changes: [{ target: targetRTop, candidateValue: 10_000, specSignature: "tol=0.01;tc1=100" }],
  });
  const csTol05 = buildChangeSet({
    projectPath: "p.eprj3",
    inputDigest: "sha256:abc",
    generatedAt: "2026-12-20T00:00:00.000Z",
    series: "E96",
    changes: [
      {
        target: targetRTop,
        candidateValue: 10_000,
        bomRequirementsOverride: rTopBom,
        specSignature: "tol=0.005;tc1=25",
      },
    ],
  });
  assert.notEqual(csTol1.id, csTol05.id);
  assert.equal(csTol05.bomActionRequired, true);
  assert.deepEqual(csTol05.changes[0]?.bomTarget, {
    targetValue: 10_000,
    unit: "ohm",
    manufacturerPart: "0603WAF1002T5E",
    footprint: "R0603",
    originalTolerance: 0.01,
    recommendedTolerance: 0.005,
    tc1Ppm: 25,
  });

  // Order independence with specSignature & bomRequirementsOverride
  const csMultiA = buildChangeSet({
    projectPath: "p.eprj3",
    inputDigest: "sha256:abc",
    generatedAt: "2026-12-20T00:00:00.000Z",
    series: "E96",
    changes: [
      { target: targetRTop, candidateValue: 10_000, bomRequirementsOverride: rTopBom, specSignature: "r-spec" },
      { target: targetC1, candidateValue: 1e-8, bomRequirementsOverride: c1Bom, specSignature: "c-spec" },
    ],
  });
  const csMultiB = buildChangeSet({
    projectPath: "p.eprj3",
    inputDigest: "sha256:abc",
    generatedAt: "2026-12-20T00:00:00.000Z",
    series: "E96",
    changes: [
      { target: targetC1, candidateValue: 1e-8, bomRequirementsOverride: c1Bom, specSignature: "c-spec" },
      { target: targetRTop, candidateValue: 10_000, bomRequirementsOverride: rTopBom, specSignature: "r-spec" },
    ],
  });
  assert.equal(csMultiA.id, csMultiB.id);
  assert.equal(csMultiA.changes[0]?.ref, "C1");
  assert.equal(csMultiA.changes[0]?.bomTarget?.dielectric, "C0G");
});
