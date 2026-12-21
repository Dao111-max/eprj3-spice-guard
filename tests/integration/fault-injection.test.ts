import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { SimSpec } from "../../src/core/index.js";
import type { FaultCaseSpec } from "../../src/core/fault-injection.js";
import { generateAutoFaultCases } from "../../src/analysis/fault-injection.js";
import { hashProjectFiles } from "../../src/app/analyze.js";
import { runFaultInjection } from "../../src/app/fault-runner.js";
import { loadEprj3Manifest, parseEprj3Project } from "../../src/parser/index.js";

const dir555 = new URL("../../examples/01-555-breathing/", import.meta.url);
const project555 = fileURLToPath(new URL("project/typec-555-breathing-led.eprj3", dir555));
const newSpec555: SimSpec = JSON.parse(readFileSync(new URL("spec/sim-spec.json", dir555), "utf8"));
const oldSpec555: SimSpec = {
  ...newSpec555,
  limits: newSpec555.limits.filter((l) => !(l.id ?? "").startsWith("led3-")),
};

const dirTl431 = new URL("../../examples/02-active-filter-ref/", import.meta.url);
const projectTl431 = fileURLToPath(new URL("project/active-filter-ref.eprj3", dirTl431));
const specTl431: SimSpec = JSON.parse(
  readFileSync(new URL("spec/tran-ref-load.sim-spec.json", dirTl431), "utf8")
);

test("555 flagship FMEA: old spec misses R10 open (escaped blindspot), new spec catches 100% key branch opens", async () => {
  // Verify read-only integrity of .eprj3 files before & after fault injection
  const manifestRes = await loadEprj3Manifest(project555);
  assert.ok(manifestRes.manifest);
  const hashesBefore = await hashProjectFiles(manifestRes.manifest);

  // Verify auto fault generation selects R10 open even on OLD spec (without led3-* limits)
  const parsed = await parseEprj3Project(project555);
  assert.ok(parsed.circuitIr);
  const autoOld = generateAutoFaultCases(parsed.circuitIr, oldSpec555, { maxFaults: 12 });
  assert.equal(autoOld[0]?.category, "open");
  assert.equal(autoOld[0]?.targetRef, "R10");
  assert.equal(autoOld.some((f) => ["C1", "C2", "C3", "R1", "R2", "R4", "R5"].includes(f.targetRef ?? "")), false);

  const keyBranchFaults: FaultCaseSpec[] = [
    { id: "open-R10", category: "open", targetRef: "R10", severity: "critical" },
    { id: "open-LED3", category: "open", targetRef: "LED3", severity: "critical" },
    { id: "open-R9", category: "open", targetRef: "R9", severity: "critical" },
    { id: "open-R8", category: "open", targetRef: "R8", severity: "critical" },
    { id: "open-R6", category: "open", targetRef: "R6", severity: "critical" },
    { id: "short-C5", category: "short", targetRef: "C5", severity: "critical" },
    { id: "pf-drop-gnd", category: "preflight-guard", preflightMutation: "drop-ground", severity: "critical" },
  ];

  // 1. OLD spec (no led3-* limits): LED3 drive branch opens (R10, LED3, R9, R8) ESCAPE detection!
  const oldReport = await runFaultInjection(project555, {
    spec: oldSpec555,
    faults: keyBranchFaults,
    concurrency: 4,
  });

  assert.equal(oldReport.status, "blindspot");
  assert.equal(oldReport.exitCode, 1);
  assert.equal(oldReport.ok, false);
  assert.equal(oldReport.readOnlyGuaranteed, true);
  assert.equal(oldReport.escapedCount, 4);
  assert.equal(oldReport.detectedCount, 2);
  assert.equal(oldReport.blockedPreflightCount, 1);
  assert.equal(oldReport.solverCalls, 7); // 1 baseline + 6 sim faults (0 for preflight-guard)

  const oldR10 = oldReport.cases.find((c) => c.faultId === "open-R10");
  assert.equal(oldR10?.outcome, "escaped");
  assert.match(oldR10?.recommendation ?? "", /功能盲区/);
  assert.match(oldR10?.recommendation ?? "", /SimSpec\.limits/);
  assert.ok(
    oldReport.blindspotWarnings.some((w) => w.includes("R10") && w.includes("SimSpec.limits")),
    `Expected blindspotWarnings to cite R10 and advise adding probe/metric: ${oldReport.blindspotWarnings.join(" | ")}`
  );
  assert.equal(oldReport.cases.find((c) => c.faultId === "open-R6")?.outcome, "detected");
  assert.equal(oldReport.cases.find((c) => c.faultId === "short-C5")?.outcome, "detected");
  assert.equal(oldReport.cases.find((c) => c.faultId === "pf-drop-gnd")?.outcome, "blocked-preflight");

  // 2. NEW spec (with led3-peak & led3-modulation): 100% key branch detection!
  const newReport = await runFaultInjection(project555, {
    spec: newSpec555,
    faults: keyBranchFaults,
    concurrency: 4,
  });

  assert.equal(newReport.status, "pass");
  assert.equal(newReport.exitCode, 0);
  assert.equal(newReport.ok, true);
  assert.equal(newReport.escapedCount, 0);
  assert.equal(newReport.solverErrorCount, 0);
  assert.equal(newReport.detectedCount, 6);
  assert.equal(newReport.blockedPreflightCount, 1);
  assert.equal(newReport.detectionRate, 1);
  assert.equal(newReport.solverCalls, 7);

  const newR10 = newReport.cases.find((c) => c.faultId === "open-R10");
  assert.equal(newR10?.outcome, "detected");
  assert.ok(
    newR10?.triggeredLimitIds.some((id) => id.startsWith("led3-")),
    `Expected R10 open to trigger led3-* limits, got: ${newR10?.triggeredLimitIds.join(", ")}`
  );
  assert.deepEqual(newR10?.triggeredLimitIds, ["led3-peak", "led3-modulation"]);
  assert.equal(newReport.cases.find((c) => c.faultId === "open-LED3")?.outcome, "detected");
  assert.equal(newReport.cases.find((c) => c.faultId === "open-R9")?.outcome, "detected");
  assert.equal(newReport.cases.find((c) => c.faultId === "open-R8")?.outcome, "detected");

  const hashesAfter = await hashProjectFiles(manifestRes.manifest);
  assert.deepEqual(hashesAfter, hashesBefore, "Project files must remain byte-for-byte read-only");
});

test("TL431 Case 2 FMEA: feedback drift/open, load fault, supply fault detected; preflight-guard blocked at 0 solver calls", async () => {
  const parsed = await parseEprj3Project(projectTl431);
  assert.ok(parsed.circuitIr);
  const autoTl431 = generateAutoFaultCases(parsed.circuitIr, specTl431, { maxFaults: 12 });
  assert.ok(autoTl431.some((f) => f.category === "open" && f.targetRef === "R_TOP"));
  assert.ok(autoTl431.some((f) => f.category === "drift" && f.targetRef === "R_TOP"));
  assert.ok(autoTl431.some((f) => f.category === "load-fault" && f.targetRef === "R_LOAD"));
  assert.ok(autoTl431.some((f) => f.category === "supply-fault" && f.supplyScale === 0.7));
  assert.equal(autoTl431.some((f) => ["R1", "R2", "C1", "C2"].includes(f.targetRef ?? "")), false);

  const tl431Faults: FaultCaseSpec[] = [
    { id: "open-R_TOP", category: "open", targetRef: "R_TOP", severity: "critical" },
    { id: "drift-R_TOP-2x", category: "drift", targetRef: "R_TOP", driftFactor: 2.0, severity: "major" },
    { id: "open-R_BOT", category: "open", targetRef: "R_BOT", severity: "critical" },
    { id: "load-R_LOAD-0.2x", category: "load-fault", targetRef: "R_LOAD", loadOhm: 200, severity: "major" },
    { id: "supply-under-0.7x", category: "supply-fault", targetRef: "V_CC", supplyScale: 0.7, severity: "critical" },
    { id: "pf-drop-gnd", category: "preflight-guard", preflightMutation: "drop-ground", severity: "critical" },
    { id: "pf-unmodeled-ic", category: "preflight-guard", preflightMutation: "inject-unmodeled-ic", severity: "critical" },
  ];

  const tempOut = await mkdtemp(join(tmpdir(), "sg-fmea-int-"));
  try {
    const report = await runFaultInjection(projectTl431, {
      spec: specTl431,
      faults: tl431Faults,
      outDir: tempOut,
      concurrency: 4,
    });

    assert.equal(report.status, "pass");
    assert.equal(report.exitCode, 0);
    assert.equal(report.ok, true);
    assert.equal(report.detectedCount, 5);
    assert.equal(report.escapedCount, 0);
    assert.equal(report.solverErrorCount, 0);
    assert.equal(report.blockedPreflightCount, 2);
    assert.equal(report.detectionRate, 1);
    // 1 baseline + 5 electrical faults; both preflight-guard faults cost 0 solver calls
    assert.equal(report.solverCalls, 6);

    for (const id of ["open-R_TOP", "drift-R_TOP-2x", "open-R_BOT", "load-R_LOAD-0.2x", "supply-under-0.7x"]) {
      const c = report.cases.find((item) => item.faultId === id);
      assert.equal(c?.outcome, "detected", `Expected ${id} to be detected`);
      assert.ok((c?.triggeredLimitIds.length ?? 0) > 0);
    }
    for (const id of ["pf-drop-gnd", "pf-unmodeled-ic"]) {
      const c = report.cases.find((item) => item.faultId === id);
      assert.equal(c?.outcome, "blocked-preflight", `Expected ${id} to be blocked-preflight`);
    }

    const html = await readFile(join(tempOut, "fault-report.html"), "utf8");
    assert.match(html, /<!DOCTYPE html>/i);
    assert.match(html, /R_TOP/);
    assert.equal(/https?:\/\//i.test(html), false);
  } finally {
    await rm(tempOut, { recursive: true, force: true });
  }
});
