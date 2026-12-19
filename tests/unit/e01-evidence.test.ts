import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEprj3Project } from "../../src/parser/index.js";

test("E01 archived and generated verification rows have the same nine columns", async () => {
  const evidence = new URL("../../docs/evidence/e01-eda-local-verification.md", import.meta.url);
  const markdown = (await readFile(evidence, "utf8")).replaceAll("\r\n", "\n");
  const rows = markdown.split("\n").filter((row) => row.startsWith("| Case "));
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(row.split("|").length - 2, 9);
  const script = new URL("../../scripts/verify-eda-local.mjs", import.meta.url);
  const { buildMarkdownSummary } = await import(script.href);
  const data = JSON.parse(await readFile(new URL(evidence.href.replace(/md$/, "json")), "utf8"));
  assert.equal(buildMarkdownSummary(data).trim(), markdown.trim());
});

test("Case 2 includes all eleven standard devices in PCB and BOM exports", async () => {
  const project = new URL("../../examples/02-active-filter-ref/project/active-filter-ref.eprj3", import.meta.url);
  const { circuitIr } = await parseEprj3Project(fileURLToPath(project));
  assert.ok(circuitIr);
  assert.equal(circuitIr.components.length, 11);
  assert.equal(circuitIr.nets.length, 8);
  const page = await readFile(new URL("sch/Schematic1/P1.esch2", project), "utf8");
  // The live editor interpreted dashed primitive IDs as derived IDs and lost designators.
  const records = page.split(/\r?\n/);
  const primitives = records.filter(line => line.includes('"type":"COMPONENT"'));
  assert.equal(primitives.length, 19); // 11 standard parts and 8 power symbols
  for (const line of primitives) {
    const { id } = JSON.parse(line.split("||")[0]!);
    assert.match(id, /^[0-9a-f]{16}$/);
  }
  const devices = records.filter(line => line.includes('"type":"META"') && line.includes('"Manufacturer Part"'));
  assert.equal(devices.length, 11);
  for (const line of devices) {
    const { attributes } = JSON.parse(line.split("||")[1]!.slice(0, -1));
    assert.equal(attributes["Convert to PCB"], "yes");
    assert.equal(attributes["Add into BOM"], "yes");
  }
  for (const component of circuitIr.components) {
    assert.equal(component.attributes["Convert to PCB"], "yes", component.ref);
    assert.equal(component.attributes["Add into BOM"], "yes", component.ref);
  }
});

async function loadVerificationFixture() {
  const { evaluateEvidence, buildMarkdownSummary } = await import(
    new URL("../../scripts/verify-eda-local.mjs", import.meta.url).href
  );
  const file = new URL("../../docs/evidence/e01-eda-local-verification.json", import.meta.url);
  const data = JSON.parse(await readFile(file, "utf8"));
  return { data, evaluateEvidence, buildMarkdownSummary };
}

test("E01 fails on missing or mismatched ordinary netlists even when every copy succeeded", async () => {
  const { data, evaluateEvidence, buildMarkdownSummary } = await loadVerificationFixture();
  assert.equal(data.cases.every((c: { ok: boolean }) => c.ok), true);
  const rec = data.reconciliations[1];
  rec.ok = false;
  rec.normalExported = false;
  rec.mismatches = [{ source: "normal", kind: "export-empty", message: "Empty Protel2" }];
  assert.match(buildMarkdownSummary(data), /总结果.*FAIL/);
  const empty = evaluateEvidence(data);
  assert.equal(empty.ok, false);
  assert.equal(empty.reconciliations[1].checks.normal.status, "FAIL");
  rec.normalExported = true;
  rec.mismatches = [{ source: "normal", kind: "pin-net-mismatch", message: "Disconnected pin" }];
  assert.equal(evaluateEvidence(data).ok, false);
  data.reconciliations.pop();
  assert.equal(evaluateEvidence(data).ok, false);
});

test("E01 marks optional empty Ngspice and bypassed copy checks SKIPPED with reasons", async () => {
  const { data, evaluateEvidence, buildMarkdownSummary } = await loadVerificationFixture();
  const first = data.reconciliations[0];
  first.ngspiceExported = false;
  const optional = evaluateEvidence(data);
  assert.equal(optional.ok, true);
  const ngspice = optional.reconciliations[0].checks.ngspice;
  assert.equal(ngspice.status, "SKIPPED");
  assert.ok(ngspice.reason);
  data.options.requireNgspice = true;
  assert.equal(evaluateEvidence(data).ok, false);
  data.options.requireNgspice = false;
  data.options.skipReconcile = true;
  data.cases[1].reconciled = null;
  const skipped = evaluateEvidence(data);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.cases[1].checks.reconciliation.status, "SKIPPED");
  assert.match(buildMarkdownSummary(skipped), /SKIPPED.*--skip-reconcile/);
});
