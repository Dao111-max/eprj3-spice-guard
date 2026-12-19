import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { analyzeProject, renderHtmlReport, validateSimSpec, type SimSpec } from "../../src/index.js";

const spec: SimSpec = JSON.parse(readFileSync("examples/01-555-breathing/spec/sim-spec.json", "utf8"));

test("555: the read-only R6 preview and HTML require replacing the original LCSC part", async () => {
  const result = await analyzeProject("examples/01-555-breathing/project", {
    spec: {
      ...spec, monteCarlo: undefined, boundarySearch: undefined,
      fix: { ...spec.fix, boundsByRef: { R6: { min: 62_000, max: 62_000 } } },
    },
    concurrency: 3, runSensitivity: false, proposeFixes: true,
  });
  const changeSet = result.fixProposal?.bestCandidate?.changeSet;
  const change = changeSet?.changes[0];
  assert.equal(changeSet?.bomActionRequired, true);
  assert.equal(change?.bomActionRequired, true);
  assert.deepEqual(change?.bomTarget, {
    targetValue: 62_000, unit: "ohm", originalTolerance: 0.01, recommendedTolerance: 0.01,
    footprint: "R0603", tc1Ppm: 100, lcscPart: "C25819", manufacturerPart: "0603WAF4702T5E",
    partName: "厚膜电阻 47kΩ ±1%",
  });
  const html = renderHtmlReport(result);
  assert.match(html, /同步替换 BOM 料号/);
  assert.match(html, /62 kΩ.*±1%.*R0603.*100 ppm.*C25819/);
});

test("BOM precision is an explicit purchasing requirement, never an E-series inference", () => {
  const validate = (value: unknown) => validateSimSpec({
    ...spec, fix: { ...spec.fix, recommendedToleranceByRef: { R6: value } },
  });
  assert.equal(validate(0.005).spec?.fix?.recommendedToleranceByRef?.R6, 0.005);
  for (const value of [-0.01, 0, 1, "1%"]) assert.equal(validate(value).ok, false);
});
