import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyzeProject,
  validateProject,
  type ValidationReport,
} from "../../src/index.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..");
const SRC_CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");
const DIST_CLI_ENTRY = join(REPO_ROOT, "dist", "cli.js");
const CONCURRENCY = Math.min(4, Math.max(2, cpus().length));

const CASE1_PROJECT = join(
  REPO_ROOT,
  "examples",
  "01-555-breathing",
  "project",
  "typec-555-breathing-led.eprj3"
);
const CASE1_SPEC = join(REPO_ROOT, "examples", "01-555-breathing", "spec", "sim-spec.json");

const CASE2_PROJECT = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "project",
  "active-filter-ref.eprj3"
);
const CASE2_AC_SPEC = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "spec",
  "ac-filter.sim-spec.json"
);
const CASE2_TRAN_SPEC = join(
  REPO_ROOT,
  "examples",
  "02-active-filter-ref",
  "spec",
  "tran-ref-load.sim-spec.json"
);

function runValidateCli(projectPath: string, specPath: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const args = existsSync(DIST_CLI_ENTRY)
    ? [DIST_CLI_ENTRY, "validate", projectPath, "--spec", specPath, "--json"]
    : ["--import", "tsx", SRC_CLI_ENTRY, "validate", projectPath, "--spec", specPath, "--json"];
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

test("Case 1 & Case 2 CLI validate: exits 0 with 0 errors, 0 missing models, and 0 solver calls", () => {
  const targets = [
    { label: "Case 1 (555 breathing)", project: CASE1_PROJECT, spec: CASE1_SPEC },
    { label: "Case 2 AC (Sallen-Key LPF)", project: CASE2_PROJECT, spec: CASE2_AC_SPEC },
    { label: "Case 2 Tran (TL431 Ref)", project: CASE2_PROJECT, spec: CASE2_TRAN_SPEC },
  ];

  for (const target of targets) {
    const run = runValidateCli(target.project, target.spec);
    assert.equal(run.status, 0, `${target.label} CLI stderr: ${run.stderr}\nstdout: ${run.stdout}`);
    const report = JSON.parse(run.stdout) as ValidationReport;
    assert.equal(report.ok, true, `${target.label} expected ok=true`);
    assert.equal(report.exitCode, 0, `${target.label} expected exitCode=0`);
    assert.equal(report.solverCalls, 0, `${target.label} expected solverCalls=0`);
    assert.equal(report.summary.errorCount, 0, `${target.label} expected 0 errors`);
    assert.equal(report.summary.missingModelCount, 0, `${target.label} expected 0 missing models`);
    assert.equal(report.summary.specValidated, true);
    assert.equal(report.summary.netlistCompiled, true);
  }
});

test("Case 1 (01-555-breathing): baseline fails corners & 200 MC, converges thermal boundary, attributes RC branch, and E24 R6=62k restores 100% pass", async () => {
  const val = await validateProject(CASE1_PROJECT, { specPath: CASE1_SPEC });
  assert.equal(val.ok, true);
  assert.equal(val.exitCode, 0);
  assert.equal(val.solverCalls, 0);
  assert.equal(val.summary.errorCount, 0);
  assert.equal(val.summary.missingModelCount, 0);

  const baseline = await analyzeProject(CASE1_PROJECT, {
    specPath: CASE1_SPEC,
    proposeFixes: true,
    concurrency: CONCURRENCY,
  });

  assert.equal(baseline.exitCode, 1, `Expected fail exit 1, diagnostics: ${JSON.stringify(baseline.diagnostics)}`);
  assert.equal(baseline.status, "fail");
  assert.equal(baseline.nominal?.status, "pass");

  assert.equal(baseline.corners?.yield.planned, 18);
  assert.ok((baseline.corners?.yield.failed ?? 0) > 0, "Case 1 baseline must have failing corners");
  assert.equal(baseline.corners?.yield.unknown, 0);

  assert.equal(baseline.monteCarlo?.yield.planned, 200);
  assert.ok((baseline.monteCarlo?.yield.failed ?? 0) > 0, "Case 1 baseline MC must have real failures");
  assert.equal(baseline.monteCarlo?.yield.unknown, 0);

  const bs = baseline.boundarySearches.find((b) => b.id === "critical-temp-upper");
  assert.ok(bs, "Expected critical-temp-upper boundary search");
  assert.equal(bs.status, "found");
  assert.equal(bs.intervals[0]?.converged, true);
  assert.ok((bs.intervals[0]?.relativeWidth ?? 1) <= 0.01);

  const sens = baseline.sensitivity.find((s) => s.limitId === "breathing-period");
  assert.ok(sens, "Expected breathing-period sensitivity ranking");
  assert.equal(sens.entries[0]?.ref, "C5");
  assert.equal(sens.entries[1]?.ref, "R6");
  assert.equal(sens.topReplayConfirmation?.confirmed, true);

  assert.equal(baseline.fixProposal?.feasible, true);
  assert.equal(baseline.fixProposal?.readOnlyGuaranteed, true);
  assert.equal(baseline.fixProposal?.series, "E24");
  const rec = baseline.fixProposal?.bestCandidate?.changeSet.changes[0];
  assert.ok(rec, "Expected recommended E24 fix change");
  assert.equal(rec.ref, "R6");
  assert.equal(rec.candidateValue, 62000);

  const postFix = await analyzeProject(CASE1_PROJECT, {
    specPath: CASE1_SPEC,
    componentValueOverrides: { R6: rec.candidateValue },
    concurrency: CONCURRENCY,
    runSensitivity: false,
  });

  assert.equal(postFix.exitCode, 0, `Case 1 post-fix failed: ${JSON.stringify(postFix.diagnostics)}`);
  assert.equal(postFix.status, "pass");
  assert.equal(postFix.ok, true);
  assert.notEqual(postFix.manifest?.inputDigest, baseline.manifest?.inputDigest);
  assert.equal(postFix.corners?.yield.planned, 18);
  assert.equal(postFix.corners?.yield.passed, 18);
  assert.equal(postFix.corners?.yield.failed, 0);
  assert.equal(postFix.corners?.yield.unknown, 0);
  assert.equal(postFix.monteCarlo?.yield.planned, 200);
  assert.equal(postFix.monteCarlo?.yield.passed, 200);
  assert.equal(postFix.monteCarlo?.yield.failed, 0);
  assert.equal(postFix.monteCarlo?.yield.unknown, 0);

  const periodMc = postFix.monteCarlo?.metrics.find((m) => m.limitId === "breathing-period");
  assert.equal(periodMc?.cpk.available, true);
  assert.ok((periodMc?.cpk.value ?? 0) > 1.0, `Expected Case 1 post-fix Cpk > 1.0, got ${periodMc?.cpk.value}`);
  assert.equal(
    postFix.boundarySearches.find((b) => b.id === "critical-temp-upper")?.status,
    "always-pass"
  );
});

test("Case 2 AC (02-active-filter-ref / ac-filter): baseline fails corners & 200 MC, converges thermal boundary, attributes filter RC branch, and E96 R1=17.4k restores 100% pass", async () => {
  const val = await validateProject(CASE2_PROJECT, { specPath: CASE2_AC_SPEC });
  assert.equal(val.ok, true);
  assert.equal(val.exitCode, 0);
  assert.equal(val.solverCalls, 0);
  assert.equal(val.summary.errorCount, 0);
  assert.equal(val.summary.missingModelCount, 0);

  const baseline = await analyzeProject(CASE2_PROJECT, {
    specPath: CASE2_AC_SPEC,
    proposeFixes: true,
    concurrency: CONCURRENCY,
  });

  assert.equal(baseline.exitCode, 1, `Expected fail exit 1, diagnostics: ${JSON.stringify(baseline.diagnostics)}`);
  assert.equal(baseline.status, "fail");
  assert.equal(baseline.nominal?.status, "pass");

  assert.equal(baseline.corners?.yield.planned, 12);
  assert.ok((baseline.corners?.yield.failed ?? 0) > 0, "Case 2 AC baseline must have failing corners");
  assert.equal(baseline.corners?.yield.unknown, 0);

  assert.equal(baseline.monteCarlo?.yield.planned, 200);
  assert.ok((baseline.monteCarlo?.yield.failed ?? 0) > 0, "Case 2 AC baseline MC must have failures");
  assert.equal(baseline.monteCarlo?.yield.unknown, 0);

  const bs = baseline.boundarySearches.find((b) => b.id === "critical-temp-upper");
  assert.ok(bs, "Expected critical-temp-upper boundary search on Case 2 AC");
  assert.equal(bs.status, "found");
  assert.equal(bs.intervals[0]?.converged, true);
  assert.ok((bs.intervals[0]?.relativeWidth ?? 1) <= 0.01);

  const sens = baseline.sensitivity.find((s) => s.limitId === "filter-cutoff-hz");
  assert.ok(sens, "Expected filter-cutoff-hz sensitivity ranking");
  assert.equal(sens.entries[0]?.ref, "C2");
  assert.equal(sens.entries[1]?.ref, "R1");
  assert.equal(sens.topReplayConfirmation?.confirmed, true);

  assert.equal(baseline.fixProposal?.feasible, true);
  assert.equal(baseline.fixProposal?.readOnlyGuaranteed, true);
  assert.equal(baseline.fixProposal?.series, "E96");
  const rec = baseline.fixProposal?.bestCandidate?.changeSet.changes[0];
  assert.ok(rec, "Expected recommended E96 fix change for Case 2 AC");
  assert.equal(rec.ref, "R1");
  assert.equal(rec.candidateValue, 17400);

  const postFix = await analyzeProject(CASE2_PROJECT, {
    specPath: CASE2_AC_SPEC,
    componentValueOverrides: { R1: rec.candidateValue },
    concurrency: CONCURRENCY,
    runSensitivity: false,
  });

  assert.equal(postFix.exitCode, 0, `Case 2 AC post-fix failed: ${JSON.stringify(postFix.diagnostics)}`);
  assert.equal(postFix.status, "pass");
  assert.equal(postFix.ok, true);
  assert.notEqual(postFix.manifest?.inputDigest, baseline.manifest?.inputDigest);
  assert.equal(postFix.corners?.yield.planned, 12);
  assert.equal(postFix.corners?.yield.passed, 12);
  assert.equal(postFix.corners?.yield.failed, 0);
  assert.equal(postFix.corners?.yield.unknown, 0);
  assert.equal(postFix.monteCarlo?.yield.planned, 200);
  assert.equal(postFix.monteCarlo?.yield.passed, 200);
  assert.equal(postFix.monteCarlo?.yield.failed, 0);
  assert.equal(postFix.monteCarlo?.yield.unknown, 0);

  const cutoffMc = postFix.monteCarlo?.metrics.find((m) => m.limitId === "filter-cutoff-hz");
  assert.equal(cutoffMc?.cpk.available, true);
  assert.ok((cutoffMc?.cpk.value ?? 0) > 1.0, `Expected Case 2 AC post-fix Cpk > 1.0, got ${cutoffMc?.cpk.value}`);
  assert.equal(
    postFix.boundarySearches.find((b) => b.id === "critical-temp-upper")?.status,
    "always-pass"
  );
});

test("Case 2 Tran (02-active-filter-ref / tran-ref-load): baseline fails corners & 200 MC, converges load & thermal boundaries, locks Top-1 R_TOP, and E96 R_TOP=10k restores 100% pass", async () => {
  const val = await validateProject(CASE2_PROJECT, { specPath: CASE2_TRAN_SPEC });
  assert.equal(val.ok, true);
  assert.equal(val.exitCode, 0);
  assert.equal(val.solverCalls, 0);
  assert.equal(val.summary.errorCount, 0);
  assert.equal(val.summary.missingModelCount, 0);

  const baseline = await analyzeProject(CASE2_PROJECT, {
    specPath: CASE2_TRAN_SPEC,
    proposeFixes: true,
    concurrency: CONCURRENCY,
  });

  assert.equal(baseline.exitCode, 1, `Expected fail exit 1, diagnostics: ${JSON.stringify(baseline.diagnostics)}`);
  assert.equal(baseline.status, "fail");
  assert.equal(baseline.nominal?.status, "pass");

  assert.equal(baseline.corners?.yield.planned, 12);
  assert.ok((baseline.corners?.yield.failed ?? 0) > 0, "Case 2 Tran baseline must have failing corners");
  assert.equal(baseline.corners?.yield.unknown, 0);

  assert.equal(baseline.monteCarlo?.yield.planned, 200);
  assert.ok((baseline.monteCarlo?.yield.failed ?? 0) > 0, "Case 2 Tran baseline MC must have failures");
  assert.equal(baseline.monteCarlo?.yield.unknown, 0);

  const loadBs = baseline.boundarySearches.find((b) => b.id === "critical-load-min");
  assert.ok(loadBs, "Expected critical-load-min boundary search on Case 2 Tran");
  assert.equal(loadBs.status, "found");
  assert.equal(loadBs.intervals[0]?.converged, true);
  assert.ok((loadBs.intervals[0]?.relativeWidth ?? 1) <= 0.01);

  const tempBs = baseline.boundarySearches.find((b) => b.id === "critical-temp-upper");
  assert.ok(tempBs, "Expected critical-temp-upper boundary search on Case 2 Tran");
  assert.equal(tempBs.status, "found");
  assert.equal(tempBs.intervals[0]?.converged, true);
  assert.ok((tempBs.intervals[0]?.relativeWidth ?? 1) <= 0.01);

  const sens = baseline.sensitivity.find((s) => s.limitId === "vref-steady-avg");
  assert.ok(sens, "Expected vref-steady-avg sensitivity ranking");
  assert.equal(sens.entries[0]?.ref, "R_TOP");
  assert.equal(sens.topReplayConfirmation?.confirmed, true);

  assert.equal(baseline.fixProposal?.feasible, true);
  assert.equal(baseline.fixProposal?.readOnlyGuaranteed, true);
  assert.equal(baseline.fixProposal?.series, "E96");
  const rec = baseline.fixProposal?.bestCandidate?.changeSet.changes[0];
  assert.ok(rec, "Expected recommended E96 fix change for Case 2 Tran");
  assert.equal(rec.ref, "R_TOP");
  assert.equal(rec.candidateValue, 10000);

  const postFix = await analyzeProject(CASE2_PROJECT, {
    specPath: CASE2_TRAN_SPEC,
    componentValueOverrides: { R_TOP: rec.candidateValue },
    concurrency: CONCURRENCY,
    runSensitivity: false,
  });

  assert.equal(postFix.exitCode, 0, `Case 2 Tran post-fix failed: ${JSON.stringify(postFix.diagnostics)}`);
  assert.equal(postFix.status, "pass");
  assert.equal(postFix.ok, true);
  assert.notEqual(postFix.manifest?.inputDigest, baseline.manifest?.inputDigest);
  assert.equal(postFix.corners?.yield.planned, 12);
  assert.equal(postFix.corners?.yield.passed, 12);
  assert.equal(postFix.corners?.yield.failed, 0);
  assert.equal(postFix.corners?.yield.unknown, 0);
  assert.equal(postFix.monteCarlo?.yield.planned, 200);
  assert.equal(postFix.monteCarlo?.yield.passed, 200);
  assert.equal(postFix.monteCarlo?.yield.failed, 0);
  assert.equal(postFix.monteCarlo?.yield.unknown, 0);

  const vrefMc = postFix.monteCarlo?.metrics.find((m) => m.limitId === "vref-steady-avg");
  assert.equal(vrefMc?.cpk.available, true);
  assert.ok((vrefMc?.cpk.value ?? 0) > 1.0, `Expected Case 2 Tran post-fix Cpk > 1.0, got ${vrefMc?.cpk.value}`);
  assert.equal(
    postFix.boundarySearches.find((b) => b.id === "critical-temp-upper")?.status,
    "always-pass"
  );
  assert.equal(
    postFix.boundarySearches.find((b) => b.id === "critical-load-min")?.status,
    "found"
  );
});
