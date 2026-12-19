import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ANALYSIS_STATUSES,
  BOUNDARY_SEARCH_STATUSES,
  CASE_STATUSES,
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_STAGES,
  FIX_SERIES,
  LIMIT_METRICS,
  MLCC_DIELECTRICS,
  SAMPLE_KINDS,
  SENSITIVITY_DIRECTIONS,
  WAVEFORM_ANALYSIS_KINDS,
  countDiagnosticsBySeverity,
  createDiagnostic,
  findUnsafeSpiceDirectives,
  hasErrorDiagnostics,
  isDiagnosticCode,
  isMlccDielectric,
  resolveGroundSpec,
  validateSimSpec,
  type AnalysisResult,
  type CircuitIR,
  type DiagnosticCode,
  type DiagnosticStage,
  type SimSpec,
  type ValidationReport,
} from "../../src/core/index.js";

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
    "fix",
    "limits",
  ]) {
    assert.ok(prop in schema.properties, `Missing top-level schema property "${prop}"`);
  }

  assert.deepEqual(schema.$defs.mlccDielectric?.enum, [...MLCC_DIELECTRICS]);
  assert.deepEqual(schema.$defs.provenanceSource?.enum, ["spec", "schematic", "default-class"]);
  assert.deepEqual(schema.$defs.fixSeries?.enum, [...FIX_SERIES]);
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
  assert.deepEqual(schema.$defs.sensitivityDirection?.enum, [...SENSITIVITY_DIRECTIONS]);
  assert.deepEqual(schema.$defs.waveformAnalysisKind?.enum, [...WAVEFORM_ANALYSIS_KINDS]);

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
