import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { CircuitIR, YieldStats } from "../../src/core/index.js";
import {
  E24_BASE_VALUES,
  E96_BASE_VALUES,
  buildChangeSet,
  compareFixCandidates,
  extractFixableTargets,
  findNearestSeriesValue,
  findNeighborSeriesValues,
  formatStandardValue,
  generateSeriesValues,
  getSeriesBaseValues,
  isStandardSeriesValue,
  searchAndRankFixes,
  type FixableComponentTarget,
} from "../../src/fixer/index.js";
import { parseEdaQuantity } from "../../src/parser/index.js";

test("U07 (series): IEC 60063 E24 and E96 base tables have exact counts, endpoints, and monotonicity", () => {
  assert.equal(E24_BASE_VALUES.length, 24);
  assert.equal(E96_BASE_VALUES.length, 96);
  assert.deepEqual(getSeriesBaseValues("E24"), E24_BASE_VALUES);
  assert.deepEqual(getSeriesBaseValues("E96"), E96_BASE_VALUES);

  assert.deepEqual(E24_BASE_VALUES, [
    1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0,
    3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1,
  ]);

  assert.equal(E96_BASE_VALUES[0], 1.0);
  assert.equal(E96_BASE_VALUES[1], 1.02);
  assert.equal(E96_BASE_VALUES[48], 3.16);
  assert.equal(E96_BASE_VALUES[65], 4.75);
  assert.equal(E96_BASE_VALUES[95], 9.76);

  // Verify every E96 mantissa matches IEC 60063 round(10^(k/96), 2) and is strictly increasing
  for (let k = 0; k < 96; k++) {
    const val = E96_BASE_VALUES[k];
    assert.ok(val !== undefined, `Missing E96 index ${k}`);
    const expected = Number((Math.round(Math.pow(10, k / 96) * 100) / 100).toFixed(2));
    assert.equal(val, expected, `E96[${k}] expected ${expected}, got ${val}`);
    if (k > 0) {
      const prev = E96_BASE_VALUES[k - 1]!;
      assert.ok(val > prev, `E96 must be strictly increasing at index ${k}: ${prev} -> ${val}`);
    }
  }
});

test("U07 (series): generates exact cross-decade E24/E96 values without floating-point drift", () => {
  const e24Cross = generateSeriesValues("E24", 820, 1200);
  assert.deepEqual(e24Cross, [820, 910, 1000, 1100, 1200]);

  const e96Cross = generateSeriesValues("E96", 953, 1050);
  assert.deepEqual(e96Cross, [953, 976, 1000, 1020, 1050]);

  // Multi-decade capacitor range: 100 nF to 1 µF (inclusive)
  const capE24 = generateSeriesValues("E24", 1e-7, 1e-6);
  assert.equal(capE24.length, 25); // 24 values in [100nF, 910nF] + 1uF
  assert.equal(capE24[0], 1e-7);
  assert.equal(capE24[capE24.length - 2], 9.1e-7);
  assert.equal(capE24[capE24.length - 1], 1e-6);

  // Check strict sorting, uniqueness, and clean 3-sig-fig representation across 9 decades (1e-9 .. 1e6)
  const wideE96 = generateSeriesValues("E96", 1e-9, 1e-3);
  assert.equal(wideE96.length, 6 * 96 + 1);
  for (let i = 1; i < wideE96.length; i++) {
    assert.ok(wideE96[i]! > wideE96[i - 1]!, `Wide E96 not strictly ascending at ${i}`);
  }

  // Exact single-point range
  assert.deepEqual(generateSeriesValues("E24", 4700, 4700), [4700]);
  // Range with no standard values inside
  assert.deepEqual(generateSeriesValues("E24", 920, 990), []);

  // Known IEEE-754 multiplication pitfalls (1.1 * 100 = 110.00000000000001, 1.13 * 100 = 112.99999999999999)
  const pitfallE24 = generateSeriesValues("E24", 100, 120);
  assert.deepEqual(pitfallE24, [100, 110, 120]);
  const pitfallE96 = generateSeriesValues("E96", 110, 115);
  assert.deepEqual(pitfallE96, [110, 113, 115]);

  // Rejects invalid bounds
  assert.throws(() => generateSeriesValues("E24", 0, 100), RangeError);
  assert.throws(() => generateSeriesValues("E24", -10, 100), RangeError);
  assert.throws(() => generateSeriesValues("E24", 200, 100), RangeError);
  assert.throws(() => generateSeriesValues("E24", Number.NaN, 100), RangeError);
});

test("U07 (series): checks membership and finds nearest E24/E96 value deterministically", () => {
  assert.equal(isStandardSeriesValue(910, "E24"), true);
  assert.equal(isStandardSeriesValue(1.1 * 100, "E24"), true); // 110.00000000000001
  assert.equal(isStandardSeriesValue(910.0000000001, "E24"), true);
  assert.equal(isStandardSeriesValue(4700, "E24"), true);
  assert.equal(isStandardSeriesValue(4700, "E96"), false); // E96 has 4640 and 4750, not 4700
  assert.equal(isStandardSeriesValue(4750, "E96"), true);
  assert.equal(isStandardSeriesValue(1000, "E96"), true);
  assert.equal(isStandardSeriesValue(0, "E24"), false);
  assert.equal(isStandardSeriesValue(-100, "E24"), false);
  assert.equal(isStandardSeriesValue(Number.NaN, "E24"), false);

  // Explicit relative tolerance
  assert.equal(isStandardSeriesValue(4702, "E24", 1e-3), true);
  assert.equal(isStandardSeriesValue(4702, "E24", 1e-4), false);

  // Nearest across decade boundary
  assert.equal(findNearestSeriesValue(950, "E24"), 910);
  assert.equal(findNearestSeriesValue(960, "E24"), 1000);
  assert.equal(findNearestSeriesValue(980, "E96"), 976);
  assert.equal(findNearestSeriesValue(990, "E96"), 1000);
  assert.equal(findNearestSeriesValue(666.67, "E24"), 680);

  // Exact relative-distance tie breaks deterministically to smaller value
  assert.equal(findNearestSeriesValue(955, "E24"), 910); // |910-955| == |1000-955| == 45
  assert.equal(findNearestSeriesValue(1.15, "E24"), 1.1); // |1.1-1.15| == |1.2-1.15| == 0.05
});

test("U07 (series): finds deterministic cross-decade neighbors sorted by relative distance then value", () => {
  // Cross-decade around 1 kΩ (E24): 910 (-9%), 1100 (+10%), 820 (-18%), 1200 (+20%)
  const e24Neighbors = findNeighborSeriesValues(1000, "E24", { maxPerSide: 2 });
  assert.deepEqual(e24Neighbors, [910, 1100, 820, 1200]);

  // Include nominal explicitly
  const withNominal = findNeighborSeriesValues(1000, "E24", {
    maxPerSide: 2,
    includeNominal: true,
  });
  assert.deepEqual(withNominal, [1000, 910, 1100, 820, 1200]);

  // Cross-decade around 1 kΩ (E96): 1020 (+2.0%), 976 (-2.4%), 953 (-4.7%), 1050 (+5.0%)
  const e96Neighbors = findNeighborSeriesValues(1000, "E96", { maxPerSide: 2 });
  assert.deepEqual(e96Neighbors, [1020, 976, 953, 1050]);

  // Exact midpoint tie-break: 955 -> 910 before 1000
  const tieNeighbors = findNeighborSeriesValues(955, "E24", { maxPerSide: 1 });
  assert.deepEqual(tieNeighbors, [910, 1000]);

  // Bounded range around nominal
  const bounded = findNeighborSeriesValues(1000, "E24", {
    min: 900,
    max: 1300,
    maxPerSide: 5,
  });
  assert.deepEqual(bounded, [910, 1100, 1200, 1300]);

  // Nominal outside [min, max]: still returns nearest allowed values inside bounds
  const shiftedBounds = findNeighborSeriesValues(1000, "E24", {
    min: 1200,
    max: 2000,
    maxPerSide: 2,
    includeNominal: true,
  });
  assert.deepEqual(shiftedBounds, [1200, 1300]);

  // Small capacitor cross-decade around 100 nF (1e-7 F)
  const capNeighbors = findNeighborSeriesValues(1e-7, "E24", { maxPerSide: 2 });
  assert.deepEqual(capNeighbors, [9.1e-8, 1.1e-7, 8.2e-8, 1.2e-7]);

  // maxPerSide: 0 returns only nominal when includeNominal is true and nominal is standard
  assert.deepEqual(
    findNeighborSeriesValues(1000, "E24", { maxPerSide: 0, includeNominal: true }),
    [1000]
  );
  assert.deepEqual(
    findNeighborSeriesValues(1000, "E24", { maxPerSide: 0, includeNominal: false }),
    []
  );

  // Validation errors
  assert.throws(
    () => findNeighborSeriesValues(1000, "E24", { min: 2000, max: 1000 }),
    RangeError
  );
  assert.throws(
    () => findNeighborSeriesValues(1000, "E24", { maxPerSide: -1 }),
    RangeError
  );
  assert.throws(
    () => findNeighborSeriesValues(1000, "E24", { maxPerSide: Number.POSITIVE_INFINITY }),
    RangeError
  );
});

test("U07 (series): formats engineering values cleanly without floating-point artifacts and round-trips via EDA parser", () => {
  const cases: ReadonlyArray<{
    readonly value: number;
    readonly unit: "ohm" | "F" | "H";
    readonly expected: string;
  }> = [
    { value: 910, unit: "ohm", expected: "910 Ω" },
    { value: 910.0000000001, unit: "ohm", expected: "910 Ω" },
    { value: 999.9999999999, unit: "ohm", expected: "1 kΩ" },
    { value: 1000, unit: "ohm", expected: "1 kΩ" },
    { value: 4700, unit: "ohm", expected: "4.7 kΩ" },
    { value: 47500, unit: "ohm", expected: "47.5 kΩ" },
    { value: 1e6, unit: "ohm", expected: "1 MΩ" },
    { value: 0.47000000000000003, unit: "ohm", expected: "470 mΩ" },
    { value: 1e-11, unit: "F", expected: "10 pF" },
    { value: 9.1e-8, unit: "F", expected: "91 nF" },
    { value: 1e-7, unit: "F", expected: "100 nF" },
    { value: 1e-6, unit: "F", expected: "1 µF" },
    { value: 4.7e-5, unit: "F", expected: "47 µF" },
    { value: 2.2e-6, unit: "H", expected: "2.2 µH" },
    { value: 1e-2, unit: "H", expected: "10 mH" },
    { value: 0, unit: "ohm", expected: "0 Ω" },
  ];

  for (const tc of cases) {
    const formatted = formatStandardValue(tc.value, tc.unit);
    assert.equal(
      formatted,
      tc.expected,
      `formatStandardValue(${tc.value}, "${tc.unit}") expected "${tc.expected}", got "${formatted}"`
    );

    const reparsed = parseEdaQuantity(formatted, tc.unit);
    assert.equal(reparsed.ok, true, `EDA parser failed on "${formatted}"`);
    assert.equal(reparsed.quantity?.unit, tc.unit);
    if (tc.value !== 0) {
      const relErr = Math.abs((reparsed.quantity?.value ?? 0) - tc.value) / Math.abs(tc.value);
      assert.ok(relErr < 1e-6, `Round-trip mismatch for "${formatted}": relErr=${relErr}`);
    } else {
      assert.equal(reparsed.quantity?.value, 0);
    }
  }

  assert.throws(() => formatStandardValue(Number.NaN, "ohm"), RangeError);
  assert.throws(() => formatStandardValue(Number.POSITIVE_INFINITY, "F"), RangeError);
});

function makeYield(passed: number, failed: number, unknown = 0): YieldStats {
  const planned = passed + failed + unknown;
  const evaluated = passed + failed;
  return {
    planned,
    passed,
    failed,
    unknown,
    evaluated,
    ...(evaluated > 0 ? { effectiveYield: passed / evaluated } : {}),
    overallYieldLowerBound: planned > 0 ? passed / planned : 0,
    overallYieldUpperBound: planned > 0 ? (passed + unknown) / planned : 0,
    allPassed: planned > 0 && failed === 0 && unknown === 0,
  };
}

function makeResistorTarget(
  ref: string,
  originalValue: number,
  originalRaw: string,
  uniqueId = `uid-${ref}`
): FixableComponentTarget {
  return {
    ref,
    uniqueId,
    sheetName: "Sheet1",
    file: "sch/main.esch2",
    line: 42,
    originalValue,
    originalRaw,
    unit: "ohm",
  };
}

test("U07 (patch): buildChangeSet produces immutable canonical read-only preview and extracts passive targets", () => {
  const r2 = makeResistorTarget("R2", 4700, "4.7kΩ", "uid-r2");
  const r1 = makeResistorTarget("R1", 1000, "1kΩ ±1% ±100ppm/℃", "uid-r1");

  const csA = buildChangeSet({
    projectPath: "examples/divider/project.eprj3",
    inputDigest: "sha256:deadbeef",
    generatedAt: "2026-12-18T12:00:00.000Z",
    series: "E24",
    changes: [
      { target: r2, candidateValue: 5100 },
      { target: r1, candidateValue: 910 },
    ],
  });
  const csB = buildChangeSet({
    projectPath: "examples/divider/project.eprj3",
    inputDigest: "sha256:deadbeef",
    generatedAt: "2026-12-18T12:00:00.000Z",
    series: "E24",
    changes: [
      { target: r1, candidateValue: 910 },
      { target: r2, candidateValue: 5100 },
    ],
  });

  assert.equal(csA.schemaVersion, 1);
  assert.equal(csA.readOnlyPreview, true);
  assert.equal(csA.id, csB.id, "Deterministic ChangeSet ID must be independent of input order");
  assert.deepEqual(
    csA.changes.map((c) => c.ref),
    ["R1", "R2"]
  );
  assert.equal(csA.changes[0]?.property, "Value");
  assert.equal(csA.changes[0]?.candidateFormatted, "910 Ω");
  assert.ok(Math.abs((csA.changes[0]?.relativeChange ?? 0) - -0.09) < 1e-12);
  assert.equal(csA.changes[0]?.originalRaw, "1kΩ ±1% ±100ppm/℃");
  assert.equal(csA.changes[1]?.candidateFormatted, "5.1 kΩ");
  assert.equal(Object.isFrozen(csA), true);
  assert.equal(Object.isFrozen(csA.changes), true);
  assert.equal(Object.isFrozen(csA.changes[0]), true);

  // Duplicate ref is rejected
  assert.throws(
    () =>
      buildChangeSet({
        projectPath: "p.eprj3",
        inputDigest: "abc",
        series: "E24",
        changes: [
          { target: r1, candidateValue: 910 },
          { target: r1, candidateValue: 820 },
        ],
      }),
    RangeError
  );

  // Extract passive targets from CircuitIR, skipping non-passive IC components
  const mockIr: CircuitIR = {
    schemaVersion: 1,
    project: {
      name: "demo",
      manifestPath: "demo.eprj3",
      rootDir: ".",
      schematicNames: ["main"],
      sheets: [{ id: "s1", name: "Sheet1", schematicName: "main", file: "sch/main.esch2" }],
    },
    components: [
      {
        uniqueId: "uid-u1",
        primitiveId: "p-u1",
        ref: "U1",
        sheetId: "s1",
        sheetName: "Sheet1",
        kind: "ic",
        name: "NE555",
        valueRaw: "NE555",
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [],
        source: { file: "sch/main.esch2", line: 10 },
      },
      {
        uniqueId: "uid-c1",
        primitiveId: "p-c1",
        ref: "C1",
        sheetId: "s1",
        sheetName: "Sheet1",
        kind: "capacitor",
        name: "100nF",
        valueRaw: "100nF X7R",
        parsedValue: { value: 1e-7, unit: "F", syntax: "eda", raw: "100nF X7R" },
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [],
        source: { file: "sch/main.esch2", line: 20 },
      },
      {
        uniqueId: "uid-r1",
        primitiveId: "p-r1",
        ref: "R1",
        sheetId: "s1",
        sheetName: "Sheet1",
        kind: "resistor",
        name: "1k",
        valueRaw: "1kΩ",
        parsedValue: { value: 1000, unit: "ohm", syntax: "eda", raw: "1kΩ" },
        attributes: {},
        transform: { x: 0, y: 0, rotationDeg: 0, mirrorX: false, mirrorY: false },
        pins: [],
        source: { file: "sch/main.esch2", line: 30 },
      },
    ],
    nets: [],
    unconnectedPins: [],
    diagnostics: [],
  };

  const extractedAll = extractFixableTargets(mockIr);
  assert.deepEqual(
    extractedAll.map((t) => ({ ref: t.ref, unit: t.unit, val: t.originalValue })),
    [
      { ref: "C1", unit: "F", val: 1e-7 },
      { ref: "R1", unit: "ohm", val: 1000 },
    ]
  );
  const extractedOnlyR1 = extractFixableTargets(mockIr, ["R1", "U1"]);
  assert.deepEqual(
    extractedOnlyR1.map((t) => t.ref),
    ["R1"]
  );
});

test("U07 (rank): enforces ranking priority (pass > fail, fewer changes, smaller relChange, higher worstMargin, canonical tie-break)", async () => {
  const r1 = makeResistorTarget("R1", 1000, "1kΩ");
  const r2 = makeResistorTarget("R2", 1000, "1kΩ");

  // Direct comparator unit checks covering every tie-break tier
  const makeEval = (
    changes: readonly { target: FixableComponentTarget; candidateValue: number }[],
    passesAllCorners: boolean,
    worstMargin: number
  ) => {
    const cs = buildChangeSet({
      projectPath: "p.eprj3",
      inputDigest: "dig",
      generatedAt: "2026-12-18T12:00:00.000Z",
      series: "E24",
      changes,
    });
    const rels = cs.changes.map((c) => Math.abs(c.relativeChange));
    return {
      passesAllCorners,
      changeCount: cs.changes.length,
      totalRelativeChange: rels.reduce((s, v) => s + v, 0),
      maxRelativeChange: Math.max(...rels),
      worstMargin,
      cornerYield: passesAllCorners ? makeYield(4, 0) : makeYield(3, 1),
      failedCornerIds: passesAllCorners ? [] : ["corner-0004"],
      changeSet: cs,
    };
  };

  const passOneLarge = makeEval([{ target: r1, candidateValue: 820 }], true, 0.05); // 1 change, 18%
  const failOneSmall = makeEval([{ target: r1, candidateValue: 910 }], false, -0.01); // fails
  const passTwoSmall = makeEval(
    [
      { target: r1, candidateValue: 910 },
      { target: r2, candidateValue: 910 },
    ],
    true,
    0.5
  ); // 2 changes, 18% total, high margin
  const passOneSmallLowMargin = makeEval([{ target: r1, candidateValue: 910 }], true, 0.02); // 1 change, 9%, margin 0.02
  const passOneSmallHighMargin = makeEval([{ target: r2, candidateValue: 910 }], true, 0.12); // 1 change, 9%, margin 0.12
  const passTwoBalanced = makeEval(
    [
      { target: r1, candidateValue: 910 }, // 9%
      { target: r2, candidateValue: 1100 }, // 10%, total 19%, max 10%
    ],
    true,
    0.2
  );
  const passTwoSkewed = makeEval(
    [
      { target: r1, candidateValue: 990 }, // 1%
      { target: r2, candidateValue: 820 }, // 18%, total 19%, max 18%
    ],
    true,
    0.5
  );

  // 1. Pass always beats fail
  assert.ok(compareFixCandidates(passOneLarge, failOneSmall) < 0);
  // 2. Fewer changes beats more changes even with higher margin
  assert.ok(compareFixCandidates(passOneLarge, passTwoSmall) < 0);
  // 3. Smaller totalRelativeChange beats larger
  assert.ok(compareFixCandidates(passOneSmallLowMargin, passOneLarge) < 0);
  // 4. Tied totalRelativeChange broken by smaller maxRelativeChange
  assert.ok(compareFixCandidates(passTwoBalanced, passTwoSkewed) < 0);
  // 5. Tied totalRelativeChange & maxRelativeChange broken by larger worstMargin
  assert.ok(compareFixCandidates(passOneSmallHighMargin, passOneSmallLowMargin) < 0);

  // End-to-end equivalence stability: identical scores across R1 & R2 must yield identical order regardless of input order
  const evalEquivalent = (overrides: Readonly<Record<string, number>>) => {
    const entries = Object.entries(overrides);
    // Reject 1100 (fail), accept 910 & 820 with identical worstMargin for R1 and R2
    if (entries.some(([, val]) => val > 1000)) {
      return {
        cornerYield: makeYield(3, 1),
        worstMargin: -0.05,
        failedCornerIds: ["corner-high"],
      };
    }
    return {
      cornerYield: makeYield(4, 0),
      worstMargin: 0.1,
      failedCornerIds: [],
    };
  };

  const propForward = await searchAndRankFixes(
    {
      projectPath: "eq.eprj3",
      inputDigest: "sha256:eq",
      generatedAt: "2026-12-18T12:00:00.000Z",
      components: [r1, r2],
      allowedRefs: ["R1", "R2"],
      series: "E24",
      maxNeighbors: 2,
      maxChanges: 2,
    },
    evalEquivalent
  );

  const propReversed = await searchAndRankFixes(
    {
      projectPath: "eq.eprj3",
      inputDigest: "sha256:eq",
      generatedAt: "2026-12-18T12:00:00.000Z",
      components: [r2, r1],
      allowedRefs: ["R2", "R1"],
      series: "E24",
      maxNeighbors: 2,
      maxChanges: 2,
    },
    evalEquivalent
  );

  assert.equal(propForward.feasible, true);
  assert.deepEqual(propForward, propReversed);
  // Verify R1=910 ranks #1 before R2=910 (#2), then R1=820 (#3), R2=820 (#4), then 2-change combos (#5+)
  assert.deepEqual(
    propForward.candidates.slice(0, 5).map((c) => ({
      rank: c.rank,
      changes: c.changeSet.changes.map((e) => `${e.ref}=${e.candidateValue}`),
    })),
    [
      { rank: 1, changes: ["R1=910"] },
      { rank: 2, changes: ["R2=910"] },
      { rank: 3, changes: ["R1=820"] },
      { rank: 4, changes: ["R2=820"] },
      { rank: 5, changes: ["R1=910", "R2=910"] },
    ]
  );
});

test("U07 (divider-load): pure math benchmark recommends E24 R1 = 910 Ω as Rank #1 with worst corner ≈ 2.014164 V", async () => {
  const r1 = makeResistorTarget("R1", 1000, "1kΩ ±1%", "uid-r1");
  const r2 = makeResistorTarget("R2", 620, "620Ω", "uid-r2");

  const evaluateDivider = (
    overrides: Readonly<Record<string, number>>,
    minVout: number
  ) => {
    const r1Nom = overrides.R1 ?? 1000;
    const corners: ReadonlyArray<{ readonly id: string; readonly r1Val: number; readonly r2Val: number }> = [
      { id: "corner-r1min-load620", r1Val: r1Nom * 0.99, r2Val: 620 },
      { id: "corner-r1max-load620", r1Val: r1Nom * 1.01, r2Val: 620 },
      { id: "corner-r1min-load1200", r1Val: r1Nom * 0.99, r2Val: 1200 },
      { id: "corner-r1max-load1200", r1Val: r1Nom * 1.01, r2Val: 1200 },
    ];

    let passed = 0;
    let failed = 0;
    let worstMargin = Number.POSITIVE_INFINITY;
    const failedCornerIds: string[] = [];

    for (const c of corners) {
      const vout = (5.0 * c.r2Val) / (c.r1Val + c.r2Val);
      const margin = vout - minVout;
      if (margin < worstMargin) {
        worstMargin = margin;
      }
      if (margin >= 0) {
        passed += 1;
      } else {
        failed += 1;
        failedCornerIds.push(c.id);
      }
    }

    return {
      cornerYield: makeYield(passed, failed),
      worstMargin,
      failedCornerIds,
    };
  };

  // E24 search restricted strictly to allowedRefs: ["R1"]
  const touchedRefs = new Set<string>();
  const e24Proposal = await searchAndRankFixes(
    {
      projectPath: "tests/fixtures/divider-load/project.eprj3",
      inputDigest: "sha256:divider-load-v1",
      generatedAt: "2026-12-18T12:00:00.000Z",
      components: [r1, r2],
      allowedRefs: ["R1"],
      series: "E24",
      maxNeighbors: 6,
      maxChanges: 1,
    },
    (overrides) => {
      for (const key of Object.keys(overrides)) {
        touchedRefs.add(key);
      }
      return evaluateDivider(overrides, 2.0);
    }
  );

  assert.deepEqual([...touchedRefs], ["R1"], "Must NEVER modify components outside allowedRefs");
  assert.equal(e24Proposal.feasible, true);
  assert.equal(e24Proposal.series, "E24");
  assert.equal(e24Proposal.readOnlyGuaranteed, true);
  assert.deepEqual(e24Proposal.allowedRefs, ["R1"]);
  assert.ok(e24Proposal.bestCandidate !== undefined);
  assert.equal(e24Proposal.bestCandidate.rank, 1);
  assert.equal(e24Proposal.bestCandidate.passesAllCorners, true);
  assert.equal(e24Proposal.bestCandidate.changeCount, 1);
  assert.equal(e24Proposal.bestCandidate.changeSet.changes[0]?.ref, "R1");
  assert.equal(e24Proposal.bestCandidate.changeSet.changes[0]?.candidateValue, 910);
  assert.equal(e24Proposal.bestCandidate.changeSet.changes[0]?.candidateFormatted, "910 Ω");
  assert.ok(Math.abs(e24Proposal.bestCandidate.totalRelativeChange - 0.09) < 1e-12);

  // Verify worst corner voltage matches 5 * 620 / (910 * 1.01 + 620) ≈ 2.014164 V
  const worstVout = 2.0 + (e24Proposal.bestCandidate.worstMargin ?? -1);
  assert.ok(
    Math.abs(worstVout - 2.014164121889416) < 1e-6,
    `Expected worst corner Vout ≈ 2.014164 V, got ${worstVout}`
  );

  // E96 check on the same divider-load benchmark: 931 Ω fails (1.987 V), 909 Ω passes (2.0155 V) as Rank #1
  const e96Proposal = await searchAndRankFixes(
    {
      projectPath: "tests/fixtures/divider-load/project.eprj3",
      inputDigest: "sha256:divider-load-v1",
      generatedAt: "2026-12-18T12:00:00.000Z",
      components: [r1, r2],
      allowedRefs: ["R1"],
      series: "E96",
      maxNeighbors: 6,
      maxChanges: 1,
    },
    (overrides) => evaluateDivider(overrides, 2.0)
  );
  assert.equal(e96Proposal.feasible, true);
  assert.equal(e96Proposal.bestCandidate?.changeSet.changes[0]?.candidateValue, 909);
  assert.equal(e96Proposal.bestCandidate?.changeSet.changes[0]?.candidateFormatted, "909 Ω");

  // Infeasible case: Vout >= 10 V is physically impossible with 5 V supply
  const infeasible = await searchAndRankFixes(
    {
      projectPath: "tests/fixtures/divider-load/project.eprj3",
      inputDigest: "sha256:divider-load-v1",
      generatedAt: "2026-12-18T12:00:00.000Z",
      components: [r1, r2],
      allowedRefs: ["R1"],
      series: "E24",
      maxNeighbors: 4,
      maxChanges: 1,
    },
    (overrides) => evaluateDivider(overrides, 10.0)
  );

  assert.equal(infeasible.feasible, false);
  assert.equal(infeasible.bestCandidate, undefined);
  assert.deepEqual(infeasible.candidates, []);
  assert.equal(infeasible.readOnlyGuaranteed, true);
  assert.ok(
    infeasible.failureReason !== undefined && infeasible.failureReason.length > 0,
    "Infeasible proposal must provide explicit failureReason"
  );
  assert.ok(
    infeasible.failedCornerIds !== undefined && infeasible.failedCornerIds.length === 4,
    `Infeasible proposal must retain failedCornerIds, got ${JSON.stringify(infeasible.failedCornerIds)}`
  );
});

test("U07 (guards): respects boundsByRef, maxEvaluations budget, unknown rejection, and AbortSignal cancellation", async () => {
  const r1 = makeResistorTarget("R1", 1000, "1kΩ");
  const r2 = makeResistorTarget("R2", 1000, "1kΩ");

  // 1. boundsByRef strictly constrains explored values
  const seenR1: number[] = [];
  const boundedProposal = await searchAndRankFixes(
    {
      projectPath: "bounds.eprj3",
      inputDigest: "sha256:bounds",
      components: [r1, r2],
      allowedRefs: ["R1"],
      series: "E24",
      boundsByRef: { R1: { min: 750, max: 950 } },
      maxNeighbors: 6,
    },
    (overrides) => {
      seenR1.push(overrides.R1!);
      return { cornerYield: makeYield(2, 0), worstMargin: 0.1, failedCornerIds: [] };
    }
  );
  assert.deepEqual(seenR1, [910, 820, 750]);
  assert.equal(boundedProposal.feasible, true);

  // 2. maxEvaluations caps total evaluations strictly
  let evalCount = 0;
  const budgetProposal = await searchAndRankFixes(
    {
      projectPath: "budget.eprj3",
      inputDigest: "sha256:budget",
      components: [r1, r2],
      allowedRefs: ["R1", "R2"],
      series: "E24",
      maxNeighbors: 6,
      maxChanges: 2,
      maxEvaluations: 5,
    },
    () => {
      evalCount += 1;
      return { cornerYield: makeYield(1, 1), worstMargin: -0.2, failedCornerIds: ["corner-1"] };
    }
  );
  assert.equal(evalCount, 5);
  assert.equal(budgetProposal.evaluatedCandidates, 5);
  assert.equal(budgetProposal.feasible, false);
  assert.match(budgetProposal.failureReason ?? "", /budget/i);

  // 3. Candidates with unknown corners are NEVER accepted as passing all corners
  const unknownProposal = await searchAndRankFixes(
    {
      projectPath: "unknown.eprj3",
      inputDigest: "sha256:unknown",
      components: [r1],
      allowedRefs: ["R1"],
      series: "E24",
      maxNeighbors: 2,
      baselineFailedCornerIds: ["corner-timeout"],
    },
    () => ({
      cornerYield: makeYield(3, 0, 1), // 1 unknown -> allPassed is false
      worstMargin: 0.5,
      failedCornerIds: ["corner-timeout"],
    })
  );
  assert.equal(unknownProposal.feasible, false);
  assert.deepEqual(unknownProposal.failedCornerIds, ["corner-timeout"]);

  // 4. AbortSignal stops evaluation cleanly
  const controller = new AbortController();
  let abortedCalls = 0;
  const cancelledProposal = await searchAndRankFixes(
    {
      projectPath: "cancel.eprj3",
      inputDigest: "sha256:cancel",
      components: [r1],
      allowedRefs: ["R1"],
      series: "E24",
      maxNeighbors: 6,
      baselineFailedCornerIds: ["corner-base"],
      signal: controller.signal,
    },
    () => {
      abortedCalls += 1;
      if (abortedCalls === 2) {
        controller.abort();
      }
      return { cornerYield: makeYield(0, 1), worstMargin: -0.1, failedCornerIds: ["corner-1"] };
    }
  );
  assert.equal(abortedCalls, 2);
  assert.equal(cancelledProposal.evaluatedCandidates, 2);
  assert.equal(cancelledProposal.feasible, false);
  assert.match(cancelledProposal.failureReason ?? "", /cancelled/i);
});

test("U07 (read-only): searchAndRankFixes and buildChangeSet leave project directory files and SHA-256 hashes 100% untouched", async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "spice-guard-fixer-ro-"));
  try {
    const manifestPath = path.join(tempDir, "project.eprj3");
    const schPath = path.join(tempDir, "sheet1.esch2");
    writeFileSync(manifestPath, JSON.stringify({ name: "divider-ro", version: 1 }), "utf8");
    writeFileSync(schPath, '["DOCHEAD","1.0"]\n["ATTR","R1","Value","1kΩ"]\n', "utf8");

    const snapshotDir = (dir: string): Record<string, string> => {
      const files = readdirSync(dir).sort();
      const hashes: Record<string, string> = {};
      for (const file of files) {
        const buf = readFileSync(path.join(dir, file));
        hashes[file] = createHash("sha256").update(buf).digest("hex");
      }
      return hashes;
    };

    const before = snapshotDir(tempDir);
    const inputDigest = `sha256:${createHash("sha256").update(JSON.stringify(before)).digest("hex")}`;
    const r1 = makeResistorTarget("R1", 1000, "1kΩ", "uid-r1");

    const proposal = await searchAndRankFixes(
      {
        projectPath: manifestPath,
        inputDigest,
        components: [r1],
        allowedRefs: ["R1"],
        series: "E24",
        maxNeighbors: 3,
      },
      (overrides) => {
        const val = overrides.R1!;
        const vout = (5 * 620) / (val * 1.01 + 620);
        const pass = vout >= 2.0;
        return {
          cornerYield: pass ? makeYield(4, 0) : makeYield(2, 2),
          worstMargin: vout - 2.0,
          failedCornerIds: pass ? [] : ["corner-worst"],
        };
      }
    );

    const manualChangeSet = buildChangeSet({
      projectPath: manifestPath,
      inputDigest,
      series: "E24",
      changes: [{ target: r1, candidateValue: 910 }],
    });

    const after = snapshotDir(tempDir);

    assert.equal(proposal.feasible, true);
    assert.equal(proposal.readOnlyGuaranteed, true);
    assert.equal(manualChangeSet.readOnlyPreview, true);
    assert.deepEqual(after, before, "All files and SHA-256 digests in project directory must remain untouched");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
