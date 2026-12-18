import assert from "node:assert/strict";
import test from "node:test";
import {
  parseComponentValue,
  parseEdaQuantity,
  parseMlccDielectric,
  parseSpiceQuantity,
  parseTempcoPpm,
  parseTolerance,
} from "../../src/parser/index.js";

test("U01: parses standard EDA resistor, capacitor, inductor, and RKM quantities to exact SI values", () => {
  const cases: ReadonlyArray<{
    readonly raw: string;
    readonly expectedValue: number;
    readonly expectedUnit: string;
    readonly hintUnit?: "ohm" | "F" | "H" | "V";
  }> = [
    { raw: "4.7kΩ", expectedValue: 4700, expectedUnit: "ohm" },
    { raw: "5.1kΩ", expectedValue: 5100, expectedUnit: "ohm" },
    { raw: "100nF", expectedValue: 1e-7, expectedUnit: "F" },
    { raw: "47µF", expectedValue: 4.7e-5, expectedUnit: "F" }, // U+00B5 micro sign
    { raw: "47μF", expectedValue: 4.7e-5, expectedUnit: "F" }, // U+03BC greek mu
    { raw: "47uF", expectedValue: 4.7e-5, expectedUnit: "F" },
    { raw: "1MΩ", expectedValue: 1e6, expectedUnit: "ohm" },
    { raw: "100mΩ", expectedValue: 0.1, expectedUnit: "ohm" },
    { raw: "10pF", expectedValue: 1e-11, expectedUnit: "F" },
    { raw: "2.2uH", expectedValue: 2.2e-6, expectedUnit: "H" },
    { raw: "100R", expectedValue: 100, expectedUnit: "ohm" },
    { raw: "0R", expectedValue: 0, expectedUnit: "ohm" },
    { raw: "4R7", expectedValue: 4.7, expectedUnit: "ohm" },
    { raw: "R01", expectedValue: 0.01, expectedUnit: "ohm" },
    { raw: "4k7", expectedValue: 4700, expectedUnit: "ohm", hintUnit: "ohm" },
    { raw: "5k1", expectedValue: 5100, expectedUnit: "ohm", hintUnit: "ohm" },
    { raw: "3V3", expectedValue: 3.3, expectedUnit: "V" },
    { raw: "4.7 kΩ", expectedValue: 4700, expectedUnit: "ohm" },
  ];

  for (const tc of cases) {
    const res = parseEdaQuantity(tc.raw, tc.hintUnit);
    assert.equal(
      res.ok,
      true,
      `U01 expected EDA parse ok for "${tc.raw}", diagnostics=${JSON.stringify(res.diagnostics)}`
    );
    assert.equal(
      res.quantity?.value,
      tc.expectedValue,
      `U01 value mismatch for "${tc.raw}": expected ${tc.expectedValue}, got ${res.quantity?.value}`
    );
    assert.equal(res.quantity?.unit, tc.expectedUnit, `U01 unit mismatch for "${tc.raw}"`);
    assert.equal(res.quantity?.syntax, "eda");
  }
});

test("U01: rigorously distinguishes EDA vs SPICE unit syntax (M vs m vs meg)", () => {
  // EDA: M = 1e6, m = 1e-3
  const edaMega = parseEdaQuantity("1MΩ");
  assert.equal(edaMega.ok, true);
  assert.equal(edaMega.quantity?.value, 1e6);

  const edaMilli = parseEdaQuantity("100mΩ");
  assert.equal(edaMilli.ok, true);
  assert.equal(edaMilli.quantity?.value, 0.1);

  // SPICE: case-insensitive, 1meg = 1e6, 1m = 1e-3, 1M = 1e-3
  for (const raw of ["1meg", "1MEG", "1Meg", "1megOhm"]) {
    const res = parseSpiceQuantity(raw);
    assert.equal(res.ok, true, `Expected SPICE ok for "${raw}"`);
    assert.equal(res.quantity?.value, 1e6, `Expected 1e6 for SPICE "${raw}", got ${res.quantity?.value}`);
    assert.equal(res.quantity?.syntax, "spice");
  }

  for (const raw of ["1m", "1M", "1mOhm"]) {
    const res = parseSpiceQuantity(raw);
    assert.equal(res.ok, true, `Expected SPICE ok for "${raw}"`);
    assert.equal(res.quantity?.value, 1e-3, `Expected 1e-3 for SPICE "${raw}", got ${res.quantity?.value}`);
    assert.equal(res.quantity?.syntax, "spice");
  }

  const spiceMicro = parseSpiceQuantity("47u");
  assert.equal(spiceMicro.ok, true);
  assert.equal(spiceMicro.quantity?.value, 4.7e-5);

  const spiceMil = parseSpiceQuantity("1mil");
  assert.equal(spiceMil.ok, true);
  assert.equal(spiceMil.quantity?.value, 25.4e-6);

  // Cross-syntax and strict ambiguity diagnostics with exact column/offset
  const edaMeg = parseEdaQuantity("1meg");
  assert.equal(edaMeg.ok, false);
  assert.equal(edaMeg.error?.code, "AMBIGUOUS_UNIT_VALUE");
  assert.equal(edaMeg.error?.offset, 1);
  assert.equal(edaMeg.error?.column, 2);
  assert.equal(edaMeg.diagnostics[0]?.location?.column, 2);

  const strictEdaBareM = parseEdaQuantity("1M", { strict: true });
  assert.equal(strictEdaBareM.ok, false);
  assert.equal(strictEdaBareM.error?.code, "AMBIGUOUS_UNIT_VALUE");
  assert.equal(strictEdaBareM.error?.offset, 1);
  assert.equal(strictEdaBareM.error?.column, 2);

  const strictSpiceUpperM = parseSpiceQuantity("1M", { strict: true });
  assert.equal(strictSpiceUpperM.ok, false);
  assert.equal(strictSpiceUpperM.error?.code, "AMBIGUOUS_UNIT_VALUE");
  assert.equal(strictSpiceUpperM.error?.offset, 1);
  assert.equal(strictSpiceUpperM.error?.column, 2);

  const spiceUnicodeOhm = parseSpiceQuantity("1MΩ");
  assert.equal(spiceUnicodeOhm.ok, false);
  assert.equal(spiceUnicodeOhm.error?.code, "AMBIGUOUS_UNIT_VALUE");
  assert.equal(spiceUnicodeOhm.error?.offset, 1);
  assert.equal(spiceUnicodeOhm.error?.column, 2);
});

test("U01: reports structured diagnostics with exact offset and column for invalid suffixes and inputs", () => {
  const badSuffix = parseEdaQuantity("10xΩ");
  assert.equal(badSuffix.ok, false);
  assert.equal(badSuffix.error?.code, "INVALID_UNIT_VALUE");
  assert.equal(badSuffix.error?.offset, 2);
  assert.equal(badSuffix.error?.column, 3);
  assert.equal(badSuffix.error?.token, "xΩ");
  assert.equal(badSuffix.diagnostics[0]?.code, "INVALID_UNIT_VALUE");
  assert.equal(badSuffix.diagnostics[0]?.location?.column, 3);

  const paddedBadSuffix = parseEdaQuantity("  10xΩ");
  assert.equal(paddedBadSuffix.ok, false);
  assert.equal(paddedBadSuffix.error?.offset, 4);
  assert.equal(paddedBadSuffix.error?.column, 5);

  const alpha = parseEdaQuantity("abc");
  assert.equal(alpha.ok, false);
  assert.equal(alpha.error?.code, "INVALID_UNIT_VALUE");
  assert.equal(alpha.error?.offset, 0);
  assert.equal(alpha.error?.column, 1);

  const empty = parseEdaQuantity("   ");
  assert.equal(empty.ok, false);
  assert.equal(empty.error?.code, "INVALID_UNIT_VALUE");
  assert.equal(empty.error?.offset, 0);
  assert.equal(empty.error?.column, 1);

  const unitMismatch = parseEdaQuantity("100nF", "ohm");
  assert.equal(unitMismatch.ok, false);
  assert.equal(unitMismatch.error?.code, "INVALID_UNIT_VALUE");
  assert.equal(unitMismatch.error?.offset, 4);
  assert.equal(unitMismatch.error?.column, 5);
  assert.equal(unitMismatch.error?.token, "F");

  const badSpice = parseSpiceQuantity("10q");
  assert.equal(badSpice.ok, false);
  assert.equal(badSpice.error?.code, "INVALID_UNIT_VALUE");
  assert.equal(badSpice.error?.offset, 2);
  assert.equal(badSpice.error?.column, 3);
  assert.equal(badSpice.error?.token, "q");
});

test("U01: parses compound component values, tolerances, tempcos, and MLCC dielectrics", () => {
  const cap = parseComponentValue("10uF/16V X7R ±10%", "capacitor");
  assert.equal(cap.ok, true);
  assert.equal(cap.quantity?.value, 1e-5);
  assert.equal(cap.quantity?.unit, "F");
  assert.equal(cap.voltageRatingV, 16);
  assert.equal(cap.dielectric, "X7R");
  assert.equal(cap.tolerance, 0.1);

  const res = parseComponentValue("4.7k ±1% ±100ppm/℃", "resistor");
  assert.equal(res.ok, true);
  assert.equal(res.quantity?.value, 4700);
  assert.equal(res.quantity?.unit, "ohm");
  assert.equal(res.tolerance, 0.01);
  assert.equal(res.tempcoPpm, 100);

  const spaced = parseComponentValue("4.7 kΩ ± 1%", "resistor");
  assert.equal(spaced.ok, true);
  assert.equal(spaced.quantity?.value, 4700);
  assert.equal(spaced.tolerance, 0.01);

  const rkmRes = parseComponentValue("4k7", "resistor");
  assert.equal(rkmRes.ok, true);
  assert.equal(rkmRes.quantity?.value, 4700);
  assert.equal(rkmRes.quantity?.unit, "ohm");

  assert.equal(parseTolerance("±1%"), 0.01);
  assert.equal(parseTolerance("5%"), 0.05);
  assert.equal(parseTolerance("F"), 0.01);
  assert.equal(parseTolerance("J"), 0.05);
  assert.equal(parseTolerance("K"), 0.1);

  assert.equal(parseTempcoPpm("±100ppm/℃"), 100);
  assert.equal(parseTempcoPpm("200ppm/C"), 200);
  assert.equal(parseTempcoPpm("-50 ppm/K"), -50);

  assert.equal(parseMlccDielectric("C0G"), "C0G");
  assert.equal(parseMlccDielectric("NP0"), "NP0");
  assert.equal(parseMlccDielectric("温度系数:X5R;"), "X5R");
  assert.equal(parseMlccDielectric("100nF Y5V"), "Y5V");
});
