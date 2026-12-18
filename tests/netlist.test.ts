import assert from "node:assert/strict";
import test from "node:test";
import {
  detectAnalysisKind,
  findVariable,
  normalizeNetlist,
  validateNetlist,
} from "../src/spice/netlist.js";

test("rejects empty, whitespace-only, and title-only netlists", () => {
  for (const input of ["", "   \n  \r\n\t "]) {
    const res = validateNetlist(input);
    assert.equal(res.valid, false);
    assert.equal(res.analysis, "unknown");
    assert.equal(res.normalizedNetlist, "");
    assert.ok(res.issues.some((issue) => /empty/i.test(issue)));
  }

  const titleOnly = validateNetlist("Only A Title Line");
  assert.equal(titleOnly.valid, false);
  assert.equal(titleOnly.analysis, "unknown");
  assert.ok(titleOnly.issues.some((issue) => /title line/i.test(issue)));
  assert.ok(titleOnly.issues.some((issue) => /\.end/i.test(issue)));
});

test("requires .end and does not treat .ends or .endc as .end", () => {
  const missingEnd = validateNetlist([
    "Missing End",
    "V1 in 0 DC 5",
    "R1 in 0 1k",
    ".op",
  ].join("\n"));
  assert.equal(missingEnd.valid, false);
  assert.ok(missingEnd.issues.some((issue) => /'\.end'/i.test(issue)));

  const endsOnly = validateNetlist([
    "Ends Is Not End",
    ".subckt div in out",
    "R1 in out 1k",
    "R2 out 0 1k",
    ".ends div",
    "V1 in 0 DC 5",
    "X1 in out div",
    ".op",
  ].join("\n"));
  assert.equal(endsOnly.valid, false);
  assert.ok(endsOnly.issues.some((issue) => /'\.end'/i.test(issue)));

  const endcOnly = validateNetlist(
    [
      "Endc Is Not End",
      "V1 in 0 DC 5",
      "R1 in 0 1k",
      ".control",
      "op",
      ".endc",
    ].join("\n"),
    { allowControl: true }
  );
  assert.equal(endcOnly.valid, false);
  assert.ok(endcOnly.issues.some((issue) => /'\.end'/i.test(issue)));
});

test("requires top-level circuit elements outside .subckt blocks", () => {
  const noElements = validateNetlist(["No Elements", ".op", ".end"].join("\n"));
  assert.equal(noElements.valid, false);
  assert.ok(noElements.issues.some((issue) => /circuit element/i.test(issue)));

  const subcktOnly = validateNetlist([
    "Subckt Only",
    ".subckt div a b",
    "R1 a b 1k",
    "R2 b 0 1k",
    ".ends div",
    ".op",
    ".end",
  ].join("\n"));
  assert.equal(subcktOnly.valid, false);
  assert.ok(subcktOnly.issues.some((issue) => /circuit element/i.test(issue)));
});

test("requires a top-level analysis directive", () => {
  const missingAnalysis = validateNetlist([
    "Missing Analysis",
    "V1 in 0 DC 5",
    "R1 in 0 1k",
    ".end",
  ].join("\n"));
  assert.equal(missingAnalysis.valid, false);
  assert.equal(missingAnalysis.analysis, "unknown");
  assert.ok(missingAnalysis.issues.some((issue) => /analysis directive/i.test(issue)));

  const analysisInComment = validateNetlist([
    ".tran 1u 1m",
    "* .op",
    "V1 in 0 DC 5 ; .dc V1 0 5 1",
    "R1 in 0 1k",
    ".end",
  ].join("\n"));
  assert.equal(analysisInComment.valid, false);
  assert.equal(analysisInComment.analysis, "unknown");
});

test("rejects missing ground node '0' and resists numeric false-positive traps", () => {
  const traps: Array<[string, string]> = [
    [
      "standard floating circuit",
      "Floating\nV1 in out DC 5\nR1 in out 1k\n.op\n.end",
    ],
    [
      "DC 0 value trap",
      "DC Zero\nV1 in out DC 0\nR1 in out 1k\n.op\n.end",
    ],
    [
      "PULSE(0 5 0 ...) parameter trap",
      "Pulse Zero\nV1 in out PULSE(0 5 0 1u 1u 10m 20m)\nR1 in out 1k\n.tran 10u 5m\n.end",
    ],
    [
      "tc1=0 parameter trap",
      "Tempco Zero\nV1 in out DC 5\nR1 in out 1k tc1=0\n.op\n.end",
    ],
    [
      "BJT 3-node with temp=0 trap",
      "BJT Trap\nV1 c b DC 5\nQ1 c b e QMOD temp=0\n.model QMOD NPN\n.op\n.end",
    ],
    [
      "subckt call params: 0 and k=0 traps",
      [
        "Subckt Call Param Trap",
        ".subckt buf a b",
        "R1 a b 1k",
        ".ends buf",
        "V1 in out DC 5",
        "X1 in out buf k=0 params: offset=0 gain=0",
        ".op",
        ".end",
      ].join("\n"),
    ],
    [
      "subckt internal node 0 with floating top-level",
      [
        "Subckt Ground Only",
        ".subckt inner a b",
        "R1 a 0 1k",
        "R2 b 0 1k",
        ".ends inner",
        "V1 in out DC 5",
        "R3 in out 1k",
        ".op",
        ".end",
      ].join("\n"),
    ],
    [
      "comment/title 0 trap and K mutual inductor trap",
      [
        "Title 0 Node",
        "* R0 a 0 1k",
        "V1 in out DC 5 ; node 0 comment",
        "L1 in out 1m",
        "L2 out ref 1m",
        "K1 L1 L2 0",
        ".op",
        ".end",
      ].join("\n"),
    ],
  ];

  for (const [label, netlist] of traps) {
    const res = validateNetlist(netlist);
    assert.equal(res.valid, false, `Expected invalid netlist for ${label}`);
    assert.ok(
      res.issues.includes("Missing reference ground node '0' in top-level circuit elements."),
      `Expected missing ground issue for ${label}, got: ${JSON.stringify(res.issues)}`
    );
  }
});

test("accepts valid ground node '0' across V, R, C, D, E, Q, and X elements", () => {
  const cases: Array<[string, string]> = [
    [
      "V + R",
      "VR\nV1 in 0 DC 5\nR1 in out 1k\n.op\n.end",
    ],
    [
      "R + C",
      "RC\nV1 in out DC 5\nR1 in out 1k\nC1 out 0 1u\n.op\n.end",
    ],
    [
      "D diode",
      "Diode\nI1 in out DC 1m\nD1 out 0 DMOD\n.model DMOD D\n.op\n.end",
    ],
    [
      "E 4-node VCVS",
      "VCVS\nV1 in ref DC 1\nE1 out 0 in ref 2\n.op\n.end",
    ],
    [
      "Q 3-node BJT",
      "BJT3\nV1 c ref DC 5\nQ1 c b 0 QMOD\n.model QMOD NPN\n.op\n.end",
    ],
    [
      "Q 4-node BJT with substrate 0",
      "BJT4\nV1 c e DC 5\nQ1 c b e 0 QMOD area=1\n.model QMOD NPN\n.op\n.end",
    ],
    [
      "X subcircuit call with params",
      [
        "Subckt Call",
        ".subckt load a b",
        "R1 a b 1k",
        ".ends load",
        "V1 in out DC 5",
        "X1 out 0 load params: scale=1",
        ".op",
        ".end",
      ].join("\n"),
    ],
  ];

  for (const [label, netlist] of cases) {
    const res = validateNetlist(netlist);
    assert.equal(res.valid, true, `Expected valid netlist for ${label}, got: ${res.issues.join("; ")}`);
    assert.deepEqual(res.issues, []);
  }
});

test("blocks .include, .inc, and .lib by default and allows with allowExternalDirectives", () => {
  const directives = [
    ".include models/diode.lib",
    ".inc models/bjt.inc",
    ".lib models/mos.lib TT",
  ];

  for (const directive of directives) {
    const netlist = [
      "External Directive",
      "V1 in 0 DC 5",
      "R1 in 0 1k",
      directive,
      ".op",
      ".end",
    ].join("\n");

    const blocked = validateNetlist(netlist);
    assert.equal(blocked.valid, false, `Expected '${directive}' to be blocked by default`);
    assert.ok(blocked.issues.some((issue) => /allowExternalDirectives/i.test(issue)));

    const allowed = validateNetlist(netlist, { allowExternalDirectives: true });
    assert.equal(allowed.valid, true, `Expected '${directive}' to pass when allowed`);
  }

  const insideSubckt = [
    "External Inside Subckt",
    ".subckt s a b",
    ".include secret.cir",
    "R1 a b 1k",
    ".ends s",
    "V1 in 0 DC 5",
    "X1 in 0 s",
    ".op",
    ".end",
  ].join("\n");
  assert.equal(validateNetlist(insideSubckt).valid, false);
  assert.equal(validateNetlist(insideSubckt, { allowExternalDirectives: true }).valid, true);
});

test("blocks .control by default and allows with allowControl", () => {
  const controlOnlyAnalysis = [
    "Control Block",
    "V1 in 0 DC 5",
    "R1 in 0 1k",
    ".control",
    "op",
    "print v(in)",
    ".endc",
    ".end",
  ].join("\n");

  const blocked = validateNetlist(controlOnlyAnalysis);
  assert.equal(blocked.valid, false);
  assert.ok(blocked.issues.some((issue) => /allowControl/i.test(issue)));
  assert.ok(blocked.issues.some((issue) => /Missing analysis directive/i.test(issue)));

  const allowed = validateNetlist(controlOnlyAnalysis, { allowControl: true });
  assert.equal(allowed.valid, true, `Unexpected issues: ${allowed.issues.join("; ")}`);
  assert.equal(allowed.analysis, "unknown");

  const controlWithNoGround = [
    "Control No Ground",
    "V1 in out DC 5",
    ".control",
    "set x = 0",
    "run",
    ".endc",
    ".end",
  ].join("\n");
  const missingGround = validateNetlist(controlWithNoGround, { allowControl: true });
  assert.equal(missingGround.valid, false);
  assert.ok(
    missingGround.issues.includes("Missing reference ground node '0' in top-level circuit elements.")
  );
});

test("handles + line continuation, UTF-8 BOM stripping, CRLF normalization, and detectAnalysisKind", () => {
  const bomCrlfNetlist = [
    "\uFEFFRC Filter with Continuation",
    "V1 in",
    "* comment between continuation lines",
    "+ 0 PULSE(0 5 0 1u 1u 10m 20m) ; inline comment",
    "R1 in out 1k",
    "C1 out 0 1u",
    ".tran",
    "+ 10u 5m uic",
    ".end",
    "",
    "",
  ].join("\r\n");

  const normalized = normalizeNetlist(bomCrlfNetlist);
  assert.equal(normalized.startsWith("\uFEFF"), false);
  assert.equal(normalized.includes("\r"), false);
  assert.equal(normalized.endsWith("\n"), true);
  assert.equal(normalized.endsWith("\n\n"), false);

  const validation = validateNetlist(bomCrlfNetlist);
  assert.equal(validation.valid, true, `Unexpected issues: ${validation.issues.join("; ")}`);
  assert.equal(validation.analysis, "tran");

  assert.equal(detectAnalysisKind("T\n.ac dec 10 1 1k\n.end"), "ac");
  assert.equal(detectAnalysisKind("T\n.dc V1 0 5 1\n.end"), "dc");
  assert.equal(detectAnalysisKind("T\n.op\n.end"), "op");
  assert.equal(detectAnalysisKind("T\n.noise v(out) V1 dec 10 1 1k\n.end"), "noise");
  assert.equal(detectAnalysisKind("T\n.tran\n+ 1u 1m\n.end"), "tran");
  assert.equal(detectAnalysisKind(".op\nV1 in 0 DC 5\n.end"), "unknown");
});

test("findVariable resolves variable names case-insensitively", () => {
  const found = findVariable(
    {
      header: "test",
      analysis: "op",
      numVariables: 1,
      numPoints: 1,
      variableNames: ["v(out)"],
      info: "",
      errors: [],
      durationMs: 1,
      dataType: "real",
      data: [{ name: "v(out)", type: "voltage", values: [2.5] }],
    },
    "  V(OUT) "
  );
  assert.equal(found?.values[0], 2.5);
});
