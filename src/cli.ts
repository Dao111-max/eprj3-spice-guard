#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import {
  MeasurementCompareInputError,
  compareWithMeasurements,
  formatMeasurementCompareMarkdown,
  parseMeasuredMetricsJson,
  parseMeasuredWaveformCsv,
  type MeasuredInput,
  type MeasurementCompareResult,
} from "./analysis/measurement-compare.js";
import { explanationMarkdown, runLlmCommand } from "./llm/cli.js";
import {
  PARETO_OBJECTIVES,
  SpiceSimulationError,
  WasmSpiceSolver,
  analyzeProject,
  createDiagnostic,
  explainAnalysisResult,
  findVariable,
  fixProject,
  getDefaultCliConcurrency,
  isLlmProviderName,
  isParetoObjective,
  probeEdaClient,
  probeNativeNgspice,
  runFaultInjection,
  validateProject,
  type AnalysisResult,
  type Diagnostic,
  type EdaDoctorStatus,
  type FaultInjectionReport,
  type FixProjectResult,
  type NativeNgspiceDoctorStatus,
  type ParetoObjective,
  type ParetoOptimizationResult,
  type SpiceSimulationResult,
  type ValidationReport,
} from "./index.js";

const DOCTOR_SELF_TEST_NETLIST = [
  "SpiceGuard WASM RC Step Self-Test",
  "V1 in 0 PULSE(0 5 0 1u 1u 10m 20m)",
  "R1 in out 1k",
  "C1 out 0 1u",
  ".tran 0.1m 5m uic",
  ".end",
].join("\n");

function getPackageVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: string };
    return pkg.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function printUsage(): void {
  const version = getPackageVersion();
  console.log(`spice-guard v${version}

Usage:
  spice-guard doctor [--json]
  spice-guard sim <netlist-path> [--json] [--timeout <ms>]
  spice-guard validate <eprj3> [--spec <json>] [--json]
  spice-guard spec <eprj3> --prompt <text> [--provider <id|auto|offline>] [--model <name>] [--base-url <url>] [--strict-online] [--out <sim-spec.json>] [--json]
  spice-guard explain <result.json> [--provider <id|auto|offline>] [--model <name>] [--base-url <url>] [--strict-online] [--out <file.md>] [--json]
  spice-guard analyze <eprj3> --spec <json> [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--joint] [--no-joint] [--joint-budget <n>] [--propose-fixes] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--timeout <ms>] [--explain] [--provider <id|auto|offline>]
  spice-guard fault <eprj3> --spec <json> [--auto] [--no-auto] [--max-faults <n>] [--out <dir>] [--html <file>] [--concurrency <n>] [--timeout <ms>] [--json]
  spice-guard fix <eprj3> --spec <json> [--out-project <copy>] [--confirm|--yes] [--verify] [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--strict-part-match] [--skip-reconcile] [--headless] [--timeout <ms>]
  spice-guard compare <result.json> --measured <json|csv> [--probe <name>] [--out <dir>] [--json]
  spice-guard --help | -h
  spice-guard --version | -v`);
}

function summarizeResult(result: SpiceSimulationResult): Record<string, unknown> {
  const variables = result.data.map((entry) => {
    if (result.dataType === "real") {
      const realValues = entry.values as number[];
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      for (const value of realValues) {
        if (value < min) min = value;
        if (value > max) max = value;
      }
      return {
        name: entry.name,
        type: entry.type,
        finalValue: realValues[realValues.length - 1] ?? null,
        min: Number.isFinite(min) ? min : null,
        max: Number.isFinite(max) ? max : null,
      };
    }

    const complexValues = entry.values as Array<{ real: number; img: number }>;
    let peakMag = 0;
    for (const value of complexValues) {
      const mag = Math.hypot(value.real, value.img);
      if (mag > peakMag) peakMag = mag;
    }
    const last = complexValues[complexValues.length - 1];
    return {
      name: entry.name,
      type: entry.type,
      finalMagnitude: last ? Math.hypot(last.real, last.img) : null,
      peakMagnitude: peakMag,
    };
  });

  return {
    analysis: result.analysis,
    dataType: result.dataType,
    numVariables: result.numVariables,
    numPoints: result.numPoints,
    variableNames: result.variableNames,
    durationMs: result.durationMs,
    variables,
  };
}

function formatDiagnosticLine(diag: Diagnostic): string {
  const loc =
    diag.location !== undefined
      ? diag.location.line !== undefined
        ? `${diag.location.file}:${diag.location.line}`
        : diag.location.file
      : undefined;

  const parts = [`[${diag.code}] ${diag.message}`];
  if (loc !== undefined) {
    parts.push(`(${loc})`);
  }
  if (diag.ref !== undefined) {
    parts.push(`[ref=${diag.ref}]`);
  }
  if (diag.net !== undefined) {
    parts.push(`[net=${diag.net}]`);
  }
  return `  ${diag.severity.toUpperCase()} ${parts.join(" ")}`;
}

function printValidationReportHuman(report: ValidationReport): void {
  const status = report.ok ? "[OK] Validation passed" : "[FAIL] Validation failed";
  const s = report.summary;
  console.log(
    `${status} | project=${report.projectPath}${report.specPath ? ` | spec=${report.specPath}` : ""}`
  );
  console.log(
    `  Summary: sheets=${s.sheetCount}, components=${s.componentCount}, nets=${s.netCount}, errors=${s.errorCount}, warnings=${s.warningCount}, missingModels=${s.missingModelCount}, solverCalls=${report.solverCalls}`
  );

  if (report.diagnostics.length > 0) {
    console.log("Diagnostics:");
    for (const diag of report.diagnostics) {
      console.log(formatDiagnosticLine(diag));
      if (
        diag.details !== undefined &&
        Array.isArray(diag.details.isolatedNets) &&
        diag.details.isolatedNets.length > 0
      ) {
        const nets = (diag.details.isolatedNets as unknown[]).map((n) => String(n));
        console.log(`    Isolated nets: ${nets.join(", ")}`);
      }
      if (diag.suggestion !== undefined) {
        console.log(`    Suggestion: ${diag.suggestion}`);
      }
    }
  }

  if (report.missingModelTemplates.length > 0) {
    console.log(`Missing SPICE Model Templates (${report.missingModelTemplates.length}):`);
    for (const tpl of report.missingModelTemplates) {
      console.log(`--- ${tpl.ref} (${tpl.deviceName}) ---`);
      console.log(tpl.template);
    }
  }

  if (report.ok && report.compiledNetlistPreview !== undefined) {
    console.log("  Dry-run SPICE netlist compiled cleanly (solverCalls=0).");
  }
}

async function runValidateCommand(args: string[]): Promise<number> {
  let asJson = false;
  let specPath: string | undefined;
  let projectPath: string | undefined;
  let usageError: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (token === "--json") {
      asJson = true;
    } else if (token === "--spec") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <json> path after --spec.";
      } else {
        specPath = next;
      }
    } else if (token.startsWith("-")) {
      usageError = `Unknown option: ${token}`;
    } else if (!projectPath) {
      projectPath = token;
    } else {
      usageError = `Unexpected argument: ${token}`;
    }
  }

  if (!usageError && !projectPath) {
    usageError = "Missing <eprj3>. Usage: spice-guard validate <eprj3> [--spec <json>] [--json]";
  }

  if (usageError) {
    const diag = createDiagnostic({
      code: "INVALID_MANIFEST",
      severity: "error",
      stage: "manifest",
      message: usageError,
      suggestion: "Usage: spice-guard validate <eprj3> [--spec <json>] [--json]",
    });
    const errorReport: ValidationReport = {
      schemaVersion: 1,
      ok: false,
      exitCode: 2,
      solverCalls: 0,
      projectPath: projectPath ?? "",
      ...(specPath !== undefined ? { specPath } : {}),
      summary: {
        sheetCount: 0,
        componentCount: 0,
        netCount: 0,
        unconnectedPinCount: 0,
        errorCount: 1,
        warningCount: 0,
        infoCount: 0,
        missingModelCount: 0,
        specValidated: false,
        netlistCompiled: false,
      },
      missingModelTemplates: [],
      diagnostics: [diag],
    };
    if (asJson) {
      console.log(JSON.stringify(errorReport, null, 2));
    } else {
      console.error(`[FAIL] ${usageError}`);
    }
    return 2;
  }

  const report = await validateProject(
    projectPath!,
    specPath !== undefined ? { specPath } : undefined
  );

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printValidationReportHuman(report);
  }

  return report.exitCode;
}

function formatNum(value: number | undefined, digits = 6): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "n/a";
  }
  return Number(value.toFixed(digits)).toString();
}

function printParetoSummaryHuman(pareto: ParetoOptimizationResult): void {
  console.log(
    `  Pareto Optimization (${pareto.evaluationMode}, objective=${pareto.preferredObjective}): frontier=${pareto.frontier.length}, feasible=${pareto.feasibleCount}, evaluated=${pareto.evaluatedCandidates}, dominated=${pareto.dominatedCount}, infeasible=${pareto.infeasibleCount}, unknownRejected=${pareto.unknownRejectedCount}${
      pareto.budgetExhausted ? " [budget-exhausted]" : ""
    }`
  );
  console.log(`    Cost Basis (${pareto.costBasis.model}): ${pareto.costBasis.disclaimer}`);
  if (pareto.valueOnlyDiagnosis !== undefined) {
    console.log(`    Value-Only Diagnosis: ${pareto.valueOnlyDiagnosis.summary}`);
  }
  for (const sol of pareto.frontier) {
    const tags = sol.objectiveTags.length > 0 ? sol.objectiveTags.join(",") : "frontier";
    const changes = sol.changeSet.changes
      .map((ch) => `${ch.ref}:${ch.originalRaw}->${ch.candidateFormatted}`)
      .join(", ");
    const alphaStr =
      sol.safetyRadiusAlpha !== undefined
        ? `, alpha=${(sol.safetyRadiusAlpha * 100).toFixed(1)}%`
        : "";
    const selMark = pareto.selectedSolutionId === sol.id ? " *SELECTED*" : "";
    console.log(
      `    ${sol.label} [${tags}]${selMark}: changes=${sol.changeCount} (${changes}) | upgrades=(tol:${sol.precisionUpgradeCount}, diel:${sol.dielectricUpgradeCount}, tc1:${sol.tc1UpgradeCount}) | bomDelta=+$${sol.estimatedBomDeltaUsd.toFixed(
        3
      )} (${sol.relativeCostIndex.toFixed(2)}x) | passRate=${(sol.passRate * 100).toFixed(
        1
      )}% | worstMargin=${formatNum(sol.worstMargin)}${alphaStr}`
    );
  }
  if (pareto.frontier.length === 0 && pareto.closestInfeasible !== undefined) {
    const ci = pareto.closestInfeasible;
    console.log(
      `    Closest Infeasible (${ci.label}): passRate=${(ci.passRate * 100).toFixed(
        1
      )}%, worstMargin=${formatNum(ci.worstMargin)}, bomDelta=+$${ci.estimatedBomDeltaUsd.toFixed(3)}`
    );
  }
}

function printAnalysisResultHuman(result: AnalysisResult): void {
  const badge =
    result.status === "pass"
      ? "[PASS]"
      : result.status === "fail"
        ? "[FAIL]"
        : result.status === "invalid"
          ? "[INVALID]"
          : "[INCOMPLETE]";

  console.log(
    `${badge} Analysis ${result.status} | project=${result.projectPath}${
      result.specPath ? ` | spec=${result.specPath}` : ""
    } | exitCode=${result.exitCode} | solverCalls=${result.solverCalls}`
  );

  console.log(`  Specification: ${result.specStatus} | Completeness: ${result.completeness}`);
  for (const reason of result.incompleteReasons) console.log(`  Incomplete: ${reason}`);

  const v = result.validation;
  console.log(
    `  Validation: sheets=${v.sheetCount}, components=${v.componentCount}, nets=${v.netCount}, errors=${v.errorCount}, warnings=${v.warningCount}, missingModels=${v.missingModelCount}`
  );

  if (result.nominal !== undefined) {
    console.log(
      `  Nominal (${result.nominal.id}): status=${result.nominal.status}, worstMargin=${formatNum(
        result.nominal.worstMargin
      )}`
    );
  }

  if (result.corners !== undefined) {
    const y = result.corners.yield;
    console.log(
      `  Corners: passed=${y.passed}/${y.planned}, failed=${y.failed}, unknown=${y.unknown}, worstCase=${
        result.corners.worstCaseId ?? "n/a"
      }, worstMargin=${formatNum(result.corners.worstMargin)}`
    );
  }

  if (result.monteCarlo !== undefined) {
    const mc = result.monteCarlo;
    const y = mc.yield;
    console.log(
      `  Monte Carlo (seed=${mc.seed}, ${mc.algorithmVersion}): passed=${y.passed}/${y.planned}, failed=${y.failed}, unknown=${y.unknown}, worstMargin=${formatNum(
        mc.worstMargin
      )}`
    );
    for (const metric of mc.metrics) {
      const cpkStr = metric.cpk.available ? formatNum(metric.cpk.value, 4) : "n/a";
      console.log(
        `    Metric ${metric.limitId}: min=${formatNum(metric.min)}, p05=${formatNum(
          metric.p05
        )}, p50=${formatNum(metric.p50)}, p95=${formatNum(metric.p95)}, max=${formatNum(
          metric.max
        )}, Cpk=${cpkStr}`
      );
    }
  }

  if (result.boundarySearches.length > 0) {
    console.log(`  Boundary Searches (${result.boundarySearches.length}):`);
    for (const bs of result.boundarySearches) {
      const intervalSummary =
        bs.intervals.length > 0
          ? bs.intervals
              .map(
                (iv) =>
                  `[${formatNum(iv.lowerBound)}, ${formatNum(iv.upperBound)}]${
                    bs.unit ? ` ${bs.unit}` : ""
                  } (w=${formatNum(iv.width)})`
              )
              .join(", ")
          : "none";
      console.log(
        `    ${bs.id} (${bs.parameterLabel}): status=${bs.status}, evals=${bs.evaluationsUsed}/${bs.budget}, intervals=${intervalSummary}`
      );
    }
  }

  if (result.sensitivity.length > 0) {
    console.log(`  Sensitivity (${result.sensitivity.length}):`);
    for (const s of result.sensitivity) {
      const replay = s.topReplayConfirmation
        ? ` | replay(${s.topReplayConfirmation.ref})=${
            s.topReplayConfirmation.confirmed ? "confirmed" : "unconfirmed"
          }`
        : "";
      console.log(
        `    ${s.limitId}: top=[${s.topCandidates.join(", ") || "none"}]${replay}`
      );
    }
  }

  if (result.jointAnalysis !== undefined) {
    const ja = result.jointAnalysis;
    if (ja.worstCaseSearch !== undefined) {
      const wcs = ja.worstCaseSearch;
      const wc = wcs.worstCase;
      const sr = wcs.safetyRadius;
      console.log(
        `  Joint Worst-Case Search (${wcs.status}): evals=${wcs.evaluationsUsed}/${wcs.budget}, space=${wcs.fullCombinatorialSpace}, speedup=${wcs.speedupRatio}x, cacheHits=${wcs.cacheHits}`
      );
      const compEntries = Object.entries(wc.componentValues)
        .map(([ref, val]) => {
          const valStr =
            val !== 0 && Math.abs(val) < 1e-3
              ? Number(val.toPrecision(4)).toExponential()
              : formatNum(val, 6);
          return `${ref}=${valStr}`;
        })
        .join(", ");
      const measuredStr =
        wc.measuredValue !== undefined
          ? `, measured=${formatNum(wc.measuredValue)}${wc.unit ? ` ${wc.unit}` : ""}`
          : "";
      console.log(
        `    Worst Case (${wc.caseId}): status=${wc.status}, limit=${
          wc.worstLimitId ?? "n/a"
        }${measuredStr}, margin=${formatNum(wc.worstMargin)}, T=${formatNum(
          wc.temperatureC
        )}C, V=${formatNum(wc.supplyScale)}x${compEntries ? `, ${compEntries}` : ""}`
      );
      const alphaStr =
        sr.alpha !== undefined
          ? `, alpha=${formatNum(sr.alpha, 4)}${
              sr.alphaLower !== undefined && sr.alphaUpper !== undefined
                ? ` [${formatNum(sr.alphaLower, 4)}, ${formatNum(sr.alphaUpper, 4)}]`
                : ""
            }`
          : "";
      console.log(
        `    Safety Radius: status=${sr.status}${alphaStr}, evals=${sr.evaluationsUsed}`
      );
    }
    if (ja.heatmaps !== undefined && ja.heatmaps.length > 0) {
      console.log(`  Joint Heatmaps (${ja.heatmaps.length}):`);
      for (const hm of ja.heatmaps) {
        const safePct = (hm.safeRatio * 100).toFixed(1);
        console.log(
          `    ${hm.id} (${hm.xAxis.label} x ${hm.yAxis.label}, bg=${hm.backgroundMode}): pass=${hm.passCount}/${hm.totalCells} (${safePct}%), fail=${hm.failCount}, unknown=${hm.unknownCount}, worstMargin=${formatNum(
            hm.worstCell?.worstMargin
          )}`
        );
      }
    }
    if (ja.conditionalBoundaries !== undefined && ja.conditionalBoundaries.length > 0) {
      console.log(`  Conditional Boundaries (${ja.conditionalBoundaries.length}):`);
      for (const cb of ja.conditionalBoundaries) {
        const sliceSummaries = cb.slices
          .map((s) => {
            const iv =
              s.lowerBound !== undefined && s.upperBound !== undefined
                ? `[${formatNum(s.lowerBound)}, ${formatNum(s.upperBound)}]${
                    cb.searchAxis.unit ? ` ${cb.searchAxis.unit}` : ""
                  }`
                : s.status;
            return `${s.conditionLabel}: ${iv}`;
          })
          .join(" | ");
        console.log(
          `    ${cb.id} (${cb.searchAxis.label} vs ${cb.conditionAxis.label}, bg=${cb.backgroundMode}): ${sliceSummaries}`
        );
        if (cb.safeEnvelope !== undefined) {
          console.log(`      Envelope: ${cb.safeEnvelope.summary}`);
        }
      }
    }
  }

  if (result.fixProposal !== undefined) {
    const fp = result.fixProposal;
    if (fp.feasible && fp.bestCandidate !== undefined) {
      const changes = fp.bestCandidate.changeSet.changes
        .map((ch) => `${ch.ref}: ${ch.originalRaw} -> ${ch.candidateFormatted}`)
        .join(", ");
      console.log(
        `  Fix Proposal (${fp.series}, read-only): FEASIBLE | best=[${changes}] | worstMargin=${formatNum(
          fp.bestCandidate.worstMargin
        )} (${fp.evaluatedCandidates} evaluated)`
      );
    } else {
      console.log(
        `  Fix Proposal (${fp.series}, read-only): INFEASIBLE | ${
          fp.failureReason ?? "No feasible candidate found."
        }`
      );
    }
    if (fp.pareto !== undefined) {
      printParetoSummaryHuman(fp.pareto);
    }
  }

  if (result.outDir !== undefined) {
    const netlistCount = result.manifest?.exportedNetlists.length ?? 0;
    console.log(`  Output Bundle: ${result.outDir} (${netlistCount} exported .cir netlist(s))`);
  }

  if (result.htmlReportPath !== undefined) {
    console.log(`  HTML Report: ${result.htmlReportPath}`);
  }

  if (result.diagnostics.length > 0) {
    console.log("Diagnostics:");
    for (const diag of result.diagnostics) {
      console.log(formatDiagnosticLine(diag));
      if (diag.suggestion !== undefined) {
        console.log(`    Suggestion: ${diag.suggestion}`);
      }
    }
  }

  if (result.missingModelTemplates.length > 0) {
    console.log(`Missing SPICE Model Templates (${result.missingModelTemplates.length}):`);
    for (const tpl of result.missingModelTemplates) {
      console.log(`--- ${tpl.ref} (${tpl.deviceName}) ---`);
      console.log(tpl.template);
    }
  }
}

async function runAnalyzeCommand(args: string[]): Promise<number> {
  const usageHint =
    "Usage: spice-guard analyze <eprj3> --spec <json> [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--joint] [--no-joint] [--joint-budget <n>] [--propose-fixes] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--timeout <ms>] [--explain] [--provider <id|auto|offline>]";

  let asJson = false;
  let specPath: string | undefined;
  let outDir: string | undefined;
  let htmlPath: string | undefined;
  let mcSamples: number | undefined;
  let jointFlag = false;
  let noJointFlag = false;
  let jointBudget: number | undefined;
  let proposeFixesFlag = false;
  let paretoFlag = false;
  let paretoObjective: ParetoObjective | undefined;
  let paretoBudget: number | undefined;
  let explain = false;
  let provider = "offline";
  let concurrency: number | undefined;
  let timeoutMs: number | undefined;
  let projectPath: string | undefined;
  let usageError: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (token === "--json") {
      asJson = true;
    } else if (token === "--joint") {
      jointFlag = true;
    } else if (token === "--no-joint") {
      noJointFlag = true;
    } else if (token === "--joint-budget") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --joint-budget value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        jointBudget = parsed;
      }
    } else if (token === "--propose-fixes") {
      proposeFixesFlag = true;
    } else if (token === "--pareto") {
      paretoFlag = true;
    } else if (token === "--objective") {
      const next = args[++i];
      if (!next || !isParetoObjective(next)) {
        usageError = `Invalid --objective value (expected one of ${PARETO_OBJECTIVES.join("|")}): ${
          next ?? "(missing)"
        }`;
      } else {
        paretoObjective = next;
      }
    } else if (token === "--pareto-budget") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --pareto-budget value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        paretoBudget = parsed;
      }
    } else if (token === "--explain") {
      explain = true;
    } else if (token === "--provider") {
      provider = args[++i] ?? "";
      if (!isLlmProviderName(provider)) usageError = "Invalid --provider.";
    } else if (token === "--spec") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <json> path after --spec.";
      } else {
        specPath = next;
      }
    } else if (token === "--out") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <dir> path after --out.";
      } else {
        outDir = next;
      }
    } else if (token === "--html") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <file> path after --html.";
      } else {
        htmlPath = next;
      }
    } else if (token === "--mc-samples") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --mc-samples value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        mcSamples = parsed;
      }
    } else if (token === "--concurrency") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --concurrency value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        concurrency = parsed;
      }
    } else if (token === "--timeout") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed <= 0) {
        usageError = `Invalid --timeout value (expected finite number > 0): ${
          next ?? "(missing)"
        }`;
      } else {
        timeoutMs = parsed;
      }
    } else if (token.startsWith("-")) {
      usageError = `Unknown option: ${token}`;
    } else if (!projectPath) {
      projectPath = token;
    } else {
      usageError = `Unexpected argument: ${token}`;
    }
  }

  if (!usageError && jointFlag && noJointFlag) {
    usageError = "Cannot combine --joint and --no-joint.";
  }

  if (!usageError && jointBudget !== undefined && noJointFlag) {
    usageError = "Cannot combine --joint-budget with --no-joint.";
  }

  if (!usageError && jointBudget !== undefined && !jointFlag && specPath !== undefined) {
    try {
      const rawSpecText = await readFile(resolve(specPath), "utf8");
      const parsedSpec = JSON.parse(rawSpecText.replace(/^\uFEFF/, "")) as {
        jointAnalysis?: { worstCaseSearch?: { enabled?: unknown } } | null;
      };
      if (
        parsedSpec !== null &&
        typeof parsedSpec === "object" &&
        !Array.isArray(parsedSpec) &&
        (parsedSpec.jointAnalysis === undefined ||
          parsedSpec.jointAnalysis === null ||
          parsedSpec.jointAnalysis.worstCaseSearch?.enabled === false)
      ) {
        usageError =
          "Option --joint-budget requires --joint or an active jointAnalysis block in the SimSpec.";
      }
    } catch {
      // Let analyzeProject report file read or JSON parse errors cleanly
    }
  }

  if (!usageError && !projectPath) {
    usageError = `Missing <eprj3>. ${usageHint}`;
  }

  if (usageError) {
    const diag = createDiagnostic({
      code: "INVALID_SPEC_SCHEMA",
      severity: "error",
      stage: "spec",
      message: usageError,
      suggestion: usageHint,
    });
    const errorResult: AnalysisResult = {
      specStatus: "unknown",
      completeness: "incomplete",
      incompleteReasons: [usageError],
      schemaVersion: 1,
      ok: false,
      status: "invalid",
      exitCode: 2,
      solverCalls: 0,
      projectPath: projectPath || "(missing)",
      ...(specPath !== undefined ? { specPath } : {}),
      validation: {
        sheetCount: 0,
        componentCount: 0,
        netCount: 0,
        unconnectedPinCount: 0,
        errorCount: 1,
        warningCount: 0,
        infoCount: 0,
        missingModelCount: 0,
        specValidated: false,
        netlistCompiled: false,
      },
      missingModelTemplates: [],
      boundarySearches: [],
      sensitivity: [],
      diagnostics: [diag],
    };
    if (asJson) {
      console.log(JSON.stringify(errorResult, null, 2));
    } else {
      console.error(`[INVALID] ${usageError}`);
    }
    return 2;
  }

  const result = await analyzeProject(projectPath!, {
    ...(specPath !== undefined ? { specPath } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    ...(htmlPath !== undefined ? { htmlPath } : {}),
    ...(mcSamples !== undefined ? { mcSamples } : {}),
    ...(jointFlag ? { jointAnalysis: true } : noJointFlag ? { jointAnalysis: false } : {}),
    ...(jointBudget !== undefined ? { jointBudget } : {}),
    ...(proposeFixesFlag ? { proposeFixes: true } : {}),
    ...(paretoFlag ? { pareto: true } : {}),
    ...(paretoObjective !== undefined ? { paretoObjective } : {}),
    ...(paretoBudget !== undefined ? { paretoBudget } : {}),
    concurrency: concurrency ?? getDefaultCliConcurrency(),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });

  const explanation = explain ? await explainAnalysisResult(result, { provider }) : undefined;
  if (asJson) {
    console.log(JSON.stringify(explanation ? { ...result, explanation } : result, null, 2));
  } else {
    printAnalysisResultHuman(result);
    if (explanation) console.log(explanationMarkdown(explanation));
  }

  return result.exitCode;
}

function printFaultReportHuman(report: FaultInjectionReport): void {
  const badge =
    report.status === "pass"
      ? "[PASS]"
      : report.status === "blindspot"
        ? "[BLINDSPOT]"
        : report.status === "invalid"
          ? "[INVALID]"
          : "[INCOMPLETE]";
  const rateStr =
    report.detectionRate !== null ? `${(report.detectionRate * 100).toFixed(1)}%` : "n/a";

  console.log(
    `${badge} Fault Injection (${report.status}) | project=${report.projectPath}${
      report.specPath ? ` | spec=${report.specPath}` : ""
    } | exitCode=${report.exitCode} | solverCalls=${report.solverCalls}`
  );
  console.log(
    `  Summary: total=${report.totalFaults}, detected=${report.detectedCount}, escaped=${report.escapedCount}, blockedPreflight=${report.blockedPreflightCount}, solverError=${report.solverErrorCount}, detectionRate=${rateStr}, readOnly=${String(
      report.readOnlyGuaranteed
    )}`
  );

  if (report.blindspotWarnings.length > 0) {
    console.log(`  Blindspot Warnings (${report.blindspotWarnings.length}):`);
    for (const warning of report.blindspotWarnings) {
      console.log(`    ! ${warning}`);
    }
  }

  for (const c of report.cases) {
    const triggered =
      c.triggeredLimitIds.length > 0 ? ` | triggered=[${c.triggeredLimitIds.join(", ")}]` : "";
    console.log(
      `  [${c.outcome.toUpperCase()}] ${c.faultId} (${c.category}, ${c.targetRef}, ${c.severity}): ${c.description}${triggered}`
    );
  }

  if (report.outDir !== undefined) {
    console.log(`  Output Bundle: ${report.outDir}`);
  }
  if (report.htmlReportPath !== undefined) {
    console.log(`  HTML Report: ${report.htmlReportPath}`);
  }
  if (report.diagnostics.length > 0) {
    console.log("Diagnostics:");
    for (const diag of report.diagnostics) {
      console.log(formatDiagnosticLine(diag));
      if (diag.suggestion !== undefined) {
        console.log(`    Suggestion: ${diag.suggestion}`);
      }
    }
  }
}

async function runFaultCommand(args: string[]): Promise<number> {
  const usageHint =
    "Usage: spice-guard fault <eprj3> --spec <json> [--auto] [--no-auto] [--max-faults <n>] [--out <dir>] [--html <file>] [--concurrency <n>] [--timeout <ms>] [--json]";

  let asJson = false;
  let specPath: string | undefined;
  let autoFlag = false;
  let noAutoFlag = false;
  let maxFaults: number | undefined;
  let outDir: string | undefined;
  let htmlPath: string | undefined;
  let concurrency: number | undefined;
  let timeoutMs: number | undefined;
  let projectPath: string | undefined;
  let usageError: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (token === "--json") {
      asJson = true;
    } else if (token === "--auto") {
      autoFlag = true;
    } else if (token === "--no-auto") {
      noAutoFlag = true;
    } else if (token === "--spec") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <json> path after --spec.";
      } else {
        specPath = next;
      }
    } else if (token === "--max-faults") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --max-faults value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        maxFaults = parsed;
      }
    } else if (token === "--out") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <dir> path after --out.";
      } else {
        outDir = next;
      }
    } else if (token === "--html") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <file> path after --html.";
      } else {
        htmlPath = next;
      }
    } else if (token === "--concurrency") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --concurrency value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        concurrency = parsed;
      }
    } else if (token === "--timeout") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed <= 0) {
        usageError = `Invalid --timeout value (expected finite number > 0): ${
          next ?? "(missing)"
        }`;
      } else {
        timeoutMs = parsed;
      }
    } else if (token.startsWith("-")) {
      usageError = `Unknown option: ${token}`;
    } else if (!projectPath) {
      projectPath = token;
    } else {
      usageError = `Unexpected argument: ${token}`;
    }
  }

  if (!usageError && autoFlag && noAutoFlag) {
    usageError = "Cannot combine --auto and --no-auto.";
  }

  if (!usageError && !projectPath) {
    usageError = `Missing <eprj3>. ${usageHint}`;
  }

  if (usageError) {
    const diag = createDiagnostic({
      code: "INVALID_SPEC_SCHEMA",
      severity: "error",
      stage: "spec",
      message: usageError,
      suggestion: usageHint,
    });
    const errorReport: FaultInjectionReport = {
      schemaVersion: 1,
      ok: false,
      status: "invalid",
      exitCode: 2,
      solverCalls: 0,
      projectPath: projectPath || "(missing)",
      ...(specPath !== undefined ? { specPath } : {}),
      autoGenerated: !noAutoFlag,
      totalFaults: 0,
      detectedCount: 0,
      escapedCount: 0,
      solverErrorCount: 0,
      blockedPreflightCount: 0,
      detectionRate: null,
      blindspotWarnings: [],
      cases: [],
      diagnostics: [diag],
      readOnlyGuaranteed: true,
    };
    if (asJson) {
      console.log(JSON.stringify(errorReport, null, 2));
    } else {
      console.error(`[INVALID] ${usageError}`);
    }
    return 2;
  }

  const report = await runFaultInjection(projectPath!, {
    ...(specPath !== undefined ? { specPath } : {}),
    ...(autoFlag ? { auto: true } : noAutoFlag ? { auto: false } : {}),
    ...(maxFaults !== undefined ? { maxFaults } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    ...(htmlPath !== undefined ? { htmlPath } : {}),
    concurrency: concurrency ?? getDefaultCliConcurrency(),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printFaultReportHuman(report);
  }

  return report.exitCode;
}

function printFixResultHuman(result: FixProjectResult): void {
  const badge =
    result.status === "pass"
      ? "[PASS]"
      : result.status === "fail"
        ? "[FAIL]"
        : result.status === "invalid"
          ? "[INVALID]"
          : "[INCOMPLETE]";

  console.log(
    `${badge} Fix ${result.status} | mode=${result.mode}${
      result.degraded ? " (degraded: read-only preview)" : ""
    } | project=${result.projectPath}${
      result.specPath ? ` | spec=${result.specPath}` : ""
    } | exitCode=${result.exitCode} | solverCalls=${result.solverCalls}`
  );

  const activeChangeSet =
    result.appliedChangeSet ?? result.fixProposal?.bestCandidate?.changeSet;
  if (activeChangeSet !== undefined && activeChangeSet.changes.length > 0) {
    const changes = activeChangeSet.changes
      .map((ch) => `${ch.ref}: ${ch.originalRaw} -> ${ch.candidateFormatted} (${ch.series})`)
      .join(", ");
    console.log(`  ChangeSet (${activeChangeSet.id}): ${changes}`);
  } else if (result.fixProposal !== undefined && !result.fixProposal.feasible) {
    console.log(
      `  Fix Proposal (${result.fixProposal.series}): INFEASIBLE | ${
        result.fixProposal.failureReason ?? "No feasible candidate found."
      }`
    );
  }
  if (result.fixProposal?.pareto !== undefined) {
    printParetoSummaryHuman(result.fixProposal.pareto);
  }

  if (result.writeback !== undefined) {
    const wb = result.writeback;
    const fv = wb.formatValidate;
    const fvSummary =
      fv !== undefined
        ? `formatValidate=${fv.ok && fv.errorCount === 0 ? "PASS" : "FAIL"} (${fv.errorCount} err, ${fv.warningCount} warn)`
        : "formatValidate=n/a";
    console.log(
      `  Writeback: ok=${wb.ok}, originalUnchanged=${wb.originalUnchanged}, persistReady=${wb.persistReady}, docsConsistent=${wb.docsConsistent}, ${fvSummary}, diskReparse=${wb.diskReparseVerified}`
    );
    if (wb.copyProjectPath !== undefined) {
      console.log(`  Isolated Copy: ${wb.copyProjectPath}`);
    }
  }

  if (result.comparison !== undefined) {
    const cmp = result.comparison;
    const cornersStr =
      cmp.beforeCornersPlanned !== undefined && cmp.afterCornersPlanned !== undefined
        ? `${cmp.beforeCornersPassed ?? 0}/${cmp.beforeCornersPlanned} -> ${
            cmp.afterCornersPassed ?? 0
          }/${cmp.afterCornersPlanned}`
        : "n/a";
    const mcStr =
      cmp.beforeMcPlanned !== undefined && cmp.afterMcPlanned !== undefined
        ? `${cmp.beforeMcPassed ?? 0}/${cmp.beforeMcPlanned} -> ${
            cmp.afterMcPassed ?? 0
          }/${cmp.afterMcPlanned}`
        : "n/a";
    console.log(
      `  Verification (Before -> After): status=${cmp.beforeStatus} -> ${cmp.afterStatus} | corners=${cornersStr} | MC=${mcStr} | worstMargin=${formatNum(
        cmp.beforeWorstMargin
      )} -> ${formatNum(cmp.afterWorstMargin)}`
    );
    for (const delta of cmp.metricDeltas) {
      console.log(
        `    Metric ${delta.limitId}: mean=${formatNum(delta.beforeMean)} -> ${formatNum(
          delta.afterMean
        )}, Cpk=${formatNum(delta.beforeCpk, 4)} -> ${formatNum(delta.afterCpk, 4)}`
      );
    }
  }

  if (result.outDir !== undefined) {
    console.log(`  Output Bundle: ${result.outDir}`);
  }

  if (result.htmlReportPath !== undefined) {
    console.log(`  HTML Report: ${result.htmlReportPath}`);
  }

  if (result.diagnostics.length > 0) {
    console.log("Diagnostics:");
    for (const diag of result.diagnostics) {
      console.log(formatDiagnosticLine(diag));
      if (diag.suggestion !== undefined) {
        console.log(`    Suggestion: ${diag.suggestion}`);
      }
    }
  }
}

async function runFixCommand(args: string[]): Promise<number> {
  const usageHint =
    "Usage: spice-guard fix <eprj3> --spec <json> [--out-project <copy>] [--confirm|--yes] [--verify] [--out <dir>] [--html <file>] [--json] [--mc-samples <n>] [--pareto] [--objective <balanced|min-cost|max-margin|min-changes>] [--pareto-budget <n>] [--concurrency <n>] [--strict-part-match] [--skip-reconcile] [--headless] [--timeout <ms>]";

  let asJson = false;
  let specPath: string | undefined;
  let outProjectDir: string | undefined;
  let confirm = false;
  let verify = false;
  let outDir: string | undefined;
  let htmlPath: string | undefined;
  let mcSamples: number | undefined;
  let paretoFlag = false;
  let paretoObjective: ParetoObjective | undefined;
  let paretoBudget: number | undefined;
  let concurrency: number | undefined;
  let timeoutMs: number | undefined;
  let strictPartMatch = false;
  let skipReconcile = false;
  let headless = false;
  let projectPath: string | undefined;
  let usageError: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (token === "--json") {
      asJson = true;
    } else if (token === "--confirm" || token === "--yes") {
      confirm = true;
    } else if (token === "--verify") {
      verify = true;
    } else if (token === "--pareto") {
      paretoFlag = true;
    } else if (token === "--objective") {
      const next = args[++i];
      if (!next || !isParetoObjective(next)) {
        usageError = `Invalid --objective value (expected one of ${PARETO_OBJECTIVES.join("|")}): ${
          next ?? "(missing)"
        }`;
      } else {
        paretoObjective = next;
      }
    } else if (token === "--pareto-budget") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --pareto-budget value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        paretoBudget = parsed;
      }
    } else if (token === "--strict-part-match") {
      strictPartMatch = true;
    } else if (token === "--skip-reconcile") {
      skipReconcile = true;
    } else if (token === "--headless") {
      headless = true;
    } else if (token === "--spec") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <json> path after --spec.";
      } else {
        specPath = next;
      }
    } else if (token === "--out-project") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <copy> directory path after --out-project.";
      } else {
        outProjectDir = next;
      }
    } else if (token === "--out") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <dir> path after --out.";
      } else {
        outDir = next;
      }
    } else if (token === "--html") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <file> path after --html.";
      } else {
        htmlPath = next;
      }
    } else if (token === "--mc-samples") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --mc-samples value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        mcSamples = parsed;
      }
    } else if (token === "--concurrency") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        usageError = `Invalid --concurrency value (expected positive integer >= 1): ${
          next ?? "(missing)"
        }`;
      } else {
        concurrency = parsed;
      }
    } else if (token === "--timeout") {
      const next = args[++i];
      const parsed = next !== undefined ? Number(next) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed <= 0) {
        usageError = `Invalid --timeout value (expected finite number > 0): ${
          next ?? "(missing)"
        }`;
      } else {
        timeoutMs = parsed;
      }
    } else if (token.startsWith("-")) {
      usageError = `Unknown option: ${token}`;
    } else if (!projectPath) {
      projectPath = token;
    } else {
      usageError = `Unexpected argument: ${token}`;
    }
  }

  if (!usageError && !projectPath) {
    usageError = `Missing <eprj3>. ${usageHint}`;
  }

  if (usageError) {
    const diag = createDiagnostic({
      code: "INVALID_SPEC_SCHEMA",
      severity: "error",
      stage: "spec",
      message: usageError,
      suggestion: usageHint,
    });
    const errorResult: FixProjectResult = {
      schemaVersion: 1,
      ok: false,
      status: "invalid",
      exitCode: 2,
      mode: "preview",
      degraded: false,
      solverCalls: 0,
      projectPath: projectPath || "(missing)",
      ...(specPath !== undefined ? { specPath } : {}),
      validation: {
        sheetCount: 0,
        componentCount: 0,
        netCount: 0,
        unconnectedPinCount: 0,
        errorCount: 1,
        warningCount: 0,
        infoCount: 0,
        missingModelCount: 0,
        specValidated: false,
        netlistCompiled: false,
      },
      missingModelTemplates: [],
      diagnostics: [diag],
    };
    if (asJson) {
      console.log(JSON.stringify(errorResult, null, 2));
    } else {
      console.error(`[INVALID] ${usageError}`);
    }
    return 2;
  }

  const result = await fixProject(projectPath!, {
    ...(specPath !== undefined ? { specPath } : {}),
    ...(outProjectDir !== undefined ? { outProjectDir } : {}),
    ...(confirm ? { confirm: true } : {}),
    ...(verify ? { verify: true } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    ...(htmlPath !== undefined ? { htmlPath } : {}),
    ...(mcSamples !== undefined ? { mcSamples } : {}),
    ...(paretoFlag ? { pareto: true } : {}),
    ...(paretoObjective !== undefined ? { paretoObjective } : {}),
    ...(paretoBudget !== undefined ? { paretoBudget } : {}),
    concurrency: concurrency ?? getDefaultCliConcurrency(),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(strictPartMatch ? { blockOnFixedPartConflict: true } : {}),
    ...(skipReconcile ? { skipReconcile: true } : {}),
    ...(headless ? { headless: true } : {}),
  });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printFixResultHuman(result);
  }

  return result.exitCode;
}

async function runDoctor(args: string[]): Promise<number> {
  const asJson = args.includes("--json");
  const solver = new WasmSpiceSolver();

  try {
    await solver.init();
    const result = await solver.run(DOCTOR_SELF_TEST_NETLIST);
    if (result.dataType !== "real") {
      throw new Error(`Expected real transient output, got ${result.dataType}.`);
    }

    const outVar = findVariable(result, "v(out)");
    if (!outVar) {
      throw new Error(
        `Missing v(out) in self-test output (${result.variableNames.join(", ")}).`
      );
    }

    const timeVar = findVariable(result, "time");
    let sampleIndex = outVar.values.length - 1;
    if (timeVar) {
      let bestDelta = Number.POSITIVE_INFINITY;
      for (let i = 0; i < timeVar.values.length; i++) {
        const timeValue = timeVar.values[i];
        if (timeValue === undefined) continue;
        const delta = Math.abs(timeValue - 0.005);
        if (delta < bestDelta) {
          bestDelta = delta;
          sampleIndex = i;
        }
      }
    }

    const finalVoltage = outVar.values[sampleIndex];
    if (finalVoltage === undefined || finalVoltage < 4.85 || finalVoltage > 5.05) {
      throw new Error(
        `Self-test RC voltage at 5ms out of range [4.85, 5.05]: ${String(finalVoltage)}`
      );
    }

    let eda: EdaDoctorStatus;
    try {
      eda = await probeEdaClient();
    } catch (err) {
      eda = {
        available: false,
        warnings: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let nativeNgspice: NativeNgspiceDoctorStatus;
    try {
      nativeNgspice = await probeNativeNgspice();
    } catch (err) {
      nativeNgspice = {
        available: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const payload = {
      ok: true,
      nodeVersion: process.version,
      spiceEngine: "eecircuit-engine (ngspice WASM)",
      selfTest: {
        analysis: result.analysis,
        numPoints: result.numPoints,
        vOutAt5ms: Number(finalVoltage.toFixed(6)),
        durationMs: result.durationMs,
      },
      eda,
      nativeNgspice,
    };

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        `[OK] Node ${payload.nodeVersion} | ${payload.spiceEngine} ready | self-test v(out)@5ms=${payload.selfTest.vOutAt5ms} V (${payload.selfTest.numPoints} pts, ${payload.selfTest.durationMs} ms)`
      );
      if (eda.available) {
        console.log(
          `[OK] EDA CLI (${eda.distribution ?? "lceda-pro"} ${eda.version ?? "unknown"}) | connected=${String(
            eda.connected ?? false
          )} | mode=${eda.mode ?? "unknown"} | supported=${String(eda.versionSupported ?? false)}`
        );
      } else {
        console.log(
          `[INFO] Optional EDA CLI not available (${eda.error ?? "offline mode ready — WASM simulation & HTML reports work without desktop client"})`
        );
      }
      if (nativeNgspice.available) {
        console.log(
          `[OK] Native ngspice (${nativeNgspice.version ?? "unknown"}) | executable=${nativeNgspice.executable ?? "ngspice"} | source=${nativeNgspice.source ?? "path"}`
        );
      } else {
        console.log(
          `[INFO] Optional native ngspice not available (${nativeNgspice.error ?? "WASM ngspice remains the primary offline solver"})`
        );
      }
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (asJson) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            nodeVersion: process.version,
            error: message,
          },
          null,
          2
        )
      );
    } else {
      console.error(`[FAIL] doctor check failed: ${message}`);
    }
    return 1;
  } finally {
    await solver.dispose();
  }
}

async function runSimCommand(args: string[]): Promise<number> {
  let asJson = false;
  let timeoutMs: number | undefined;
  let netlistPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (token === "--json") {
      asJson = true;
    } else if (token === "--timeout") {
      const next = args[++i];
      const parsed = next ? Number(next) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid --timeout value: ${next ?? "(missing)"}`);
        return 1;
      }
      timeoutMs = parsed;
    } else if (token.startsWith("-")) {
      console.error(`Unknown option: ${token}`);
      return 1;
    } else if (!netlistPath) {
      netlistPath = token;
    } else {
      console.error(`Unexpected argument: ${token}`);
      return 1;
    }
  }

  if (!netlistPath) {
    console.error("Missing <netlist-path>. Usage: spice-guard sim <netlist-path> [--json] [--timeout <ms>]");
    return 1;
  }

  const resolvedPath = resolve(netlistPath);
  let netlistContent: string;
  try {
    netlistContent = await readFile(resolvedPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to read netlist "${resolvedPath}": ${message}`);
    return 1;
  }

  const solver = new WasmSpiceSolver();
  try {
    const result = await solver.run(
      netlistContent,
      timeoutMs !== undefined ? { timeoutMs } : undefined
    );
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const summary = summarizeResult(result);
      console.log(JSON.stringify(summary, null, 2));
    }
    return 0;
  } catch (error) {
    if (error instanceof SpiceSimulationError) {
      console.error(`[${error.code}] ${error.message}`);
      return error.code === "INVALID_NETLIST" ? 2 : 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[ERROR] ${message}`);
    return 1;
  } finally {
    await solver.dispose();
  }
}

function isAnalysisResultLike(value: unknown): value is AnalysisResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || typeof obj.projectPath !== "string") {
    return false;
  }
  const hasSimPayload =
    obj.nominal !== undefined ||
    obj.corners !== undefined ||
    obj.monteCarlo !== undefined ||
    Array.isArray(obj.waveforms);
  return hasSimPayload && Array.isArray(obj.sensitivity);
}

function printCompareResultHuman(
  report: MeasurementCompareResult,
  artifacts?: { readonly outDir: string; readonly resultJsonPath: string; readonly summaryMdPath: string }
): void {
  const badge =
    report.overallStatus === "pass"
      ? "[PASS]"
      : report.overallStatus === "pass-with-uncertainty"
        ? "[PASS-UNCERTAINTY]"
        : report.overallStatus === "drift-warning"
          ? "[DRIFT-WARNING]"
          : report.overallStatus === "mismatch"
            ? "[MISMATCH]"
            : "[UNMATCHED]";

  console.log(
    `${badge} Measurement Compare (${report.overallStatus}, mode=${report.mode}) | project=${report.projectPath} | exitCode=${report.exitCode}`
  );
  console.log(
    `  Summary: total=${report.summary.total}, matched=${report.summary.matched}, withinUncertainty=${report.summary.withinUncertainty}, driftWarning=${report.summary.driftWarning}, mismatch=${report.summary.mismatch}, unmatched=${report.summary.unmatched}`
  );

  for (const item of report.metrics) {
    const unitSuffix = item.unit ? ` ${item.unit}` : "";
    const relStr =
      item.relErrorPct === null
        ? "n/a"
        : item.relErrorPct !== undefined
          ? `${item.relErrorPct.toFixed(2)}%`
          : "n/a";
    const bandStr =
      item.simMin !== undefined && item.simMax !== undefined
        ? `[${formatNum(item.simMin)}, ${formatNum(item.simMax)}]${unitSuffix}`
        : "n/a";
    console.log(
      `  [${item.status.toUpperCase()}] ${item.limitId ?? item.itemId}: measured=${formatNum(
        item.measuredValue
      )}${unitSuffix}${item.uncertainty > 0 ? ` +/- ${formatNum(item.uncertainty)}` : ""} | simNom=${formatNum(
        item.simulatedNominal
      )}${unitSuffix} | band=${bandStr} | relErr=${relStr}`
    );
    if (item.reason) {
      console.log(`    Reason: ${item.reason}`);
    }
  }

  if (report.waveform) {
    const wf = report.waveform;
    const yU = wf.yUnit ? ` ${wf.yUnit}` : "";
    const containStr =
      wf.envelopeContainmentPct !== null && wf.envelopeContainmentPct !== undefined
        ? `${wf.envelopeContainmentPct.toFixed(1)}%`
        : "n/a";
    const relRmseStr =
      wf.relRmsePct === null
        ? "n/a"
        : wf.relRmsePct !== undefined
          ? `${wf.relRmsePct.toFixed(2)}%`
          : "n/a";
    console.log(
      `  [${wf.status.toUpperCase()}] waveform ${wf.probe} (${wf.analysis ?? "unknown"}): overlap=${
        wf.overlapPoints
      }/${wf.measuredPointCount} pts | rmse=${formatNum(wf.rmse)}${yU} (${relRmseStr}) | maxAbsErr=${formatNum(
        wf.maxAbsError
      )}${yU} | meanBias=${formatNum(wf.meanBias)}${yU} | containment=${containStr}`
    );
    if (wf.reason) {
      console.log(`    Reason: ${wf.reason}`);
    }
  }

  if (report.calibrationHints.length > 0) {
    console.log(`  Calibration Hints (${report.calibrationHints.length}):`);
    for (const hint of report.calibrationHints) {
      console.log(`    - ${hint}`);
    }
  }

  if (artifacts) {
    console.log(`  Output Bundle: ${artifacts.outDir}`);
    console.log(`    JSON: ${artifacts.resultJsonPath}`);
    console.log(`    Summary: ${artifacts.summaryMdPath}`);
  }
}

async function runCompareCommand(args: string[]): Promise<number> {
  const usageHint =
    "Usage: spice-guard compare <result.json> --measured <json|csv> [--probe <name>] [--out <dir>] [--json]";

  let asJson = false;
  let resultPath: string | undefined;
  let measuredPath: string | undefined;
  let probe: string | undefined;
  let outDir: string | undefined;
  let usageError: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined) continue;
    if (token === "--json") {
      asJson = true;
    } else if (token === "--measured") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <json|csv> path after --measured.";
      } else {
        measuredPath = next;
      }
    } else if (token === "--probe") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <name> after --probe.";
      } else {
        probe = next;
      }
    } else if (token === "--out") {
      const next = args[++i];
      if (!next || next.startsWith("-")) {
        usageError = "Missing <dir> path after --out.";
      } else {
        outDir = next;
      }
    } else if (token.startsWith("-")) {
      usageError = `Unknown option: ${token}`;
    } else if (!resultPath) {
      resultPath = token;
    } else {
      usageError = `Unexpected argument: ${token}`;
    }
  }

  if (!usageError && !resultPath) {
    usageError = `Missing <result.json>. ${usageHint}`;
  }
  if (!usageError && !measuredPath) {
    usageError = `Missing --measured <json|csv>. ${usageHint}`;
  }

  const emitInvalid = (message: string): number => {
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: 1,
            ok: false,
            exitCode: 2,
            error: message,
            usage: usageHint,
          },
          null,
          2
        )
      );
    } else {
      console.error(`[INVALID] ${message}`);
    }
    return 2;
  };

  if (usageError) {
    return emitInvalid(usageError);
  }

  const resolvedResultPath = resolve(resultPath!);
  const resolvedMeasuredPath = resolve(measuredPath!);

  let rawResultText: string;
  try {
    rawResultText = await readFile(resolvedResultPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emitInvalid(`Failed to read analysis result "${resolvedResultPath}": ${message}`);
  }

  let parsedResultJson: unknown;
  try {
    parsedResultJson = JSON.parse(rawResultText.replace(/^\uFEFF/, ""));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emitInvalid(`Invalid JSON in analysis result "${resolvedResultPath}": ${message}`);
  }

  if (!isAnalysisResultLike(parsedResultJson)) {
    return emitInvalid(
      `File "${resolvedResultPath}" is not a valid SpiceGuard AnalysisResult v1 JSON document.`
    );
  }

  let rawMeasuredText: string;
  try {
    rawMeasuredText = await readFile(resolvedMeasuredPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emitInvalid(`Failed to read measured input "${resolvedMeasuredPath}": ${message}`);
  }

  let measuredInput: MeasuredInput;
  try {
    const ext = extname(resolvedMeasuredPath).toLowerCase();
    const trimmed = rawMeasuredText.replace(/^\uFEFF/, "").trimStart();
    if (ext === ".csv" || ext === ".tsv") {
      measuredInput = parseMeasuredWaveformCsv(rawMeasuredText);
    } else if (ext === ".json") {
      measuredInput = parseMeasuredMetricsJson(rawMeasuredText);
    } else if (trimmed.startsWith("{")) {
      measuredInput = parseMeasuredMetricsJson(rawMeasuredText);
    } else {
      measuredInput = parseMeasuredWaveformCsv(rawMeasuredText);
    }
  } catch (error) {
    const message =
      error instanceof MeasurementCompareInputError || error instanceof Error
        ? error.message
        : String(error);
    return emitInvalid(`Invalid measured input "${resolvedMeasuredPath}": ${message}`);
  }

  const compareResult = compareWithMeasurements(
    parsedResultJson,
    measuredInput,
    probe !== undefined ? { probe } : undefined
  );

  let artifacts:
    | { readonly outDir: string; readonly resultJsonPath: string; readonly summaryMdPath: string }
    | undefined;
  if (outDir !== undefined) {
    const resolvedOutDir = resolve(outDir);
    const resultJsonPath = join(resolvedOutDir, "compare-result.json");
    const summaryMdPath = join(resolvedOutDir, "compare-summary.md");
    try {
      await mkdir(resolvedOutDir, { recursive: true });
      await writeFile(resultJsonPath, `${JSON.stringify(compareResult, null, 2)}\n`, "utf8");
      await writeFile(summaryMdPath, formatMeasurementCompareMarkdown(compareResult), "utf8");
      artifacts = {
        outDir: resolvedOutDir,
        resultJsonPath,
        summaryMdPath,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return emitInvalid(`Failed to write comparison output to "${resolvedOutDir}": ${message}`);
    }
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        artifacts !== undefined ? { ...compareResult, ...artifacts } : compareResult,
        null,
        2
      )
    );
  } else {
    printCompareResultHuman(compareResult, artifacts);
  }

  return compareResult.exitCode;
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    process.exitCode = 0;
    return;
  }

  if (command === "--version" || command === "-v") {
    console.log(getPackageVersion());
    process.exitCode = 0;
    return;
  }

  if (command === "doctor") {
    process.exitCode = await runDoctor(rest);
    return;
  }

  if (command === "sim") {
    process.exitCode = await runSimCommand(rest);
    return;
  }

  if (command === "validate") {
    process.exitCode = await runValidateCommand(rest);
    return;
  }

  if (command === "spec" || command === "explain") {
    process.exitCode = await runLlmCommand(command, rest);
    return;
  }

  if (command === "analyze") {
    process.exitCode = await runAnalyzeCommand(rest);
    return;
  }

  if (command === "fault") {
    process.exitCode = await runFaultCommand(rest);
    return;
  }

  if (command === "fix") {
    process.exitCode = await runFixCommand(rest);
    return;
  }

  if (command === "compare") {
    process.exitCode = await runCompareCommand(rest);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printUsage();
  process.exitCode = 1;
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[ERROR] ${message}`);
  process.exitCode = 1;
});
