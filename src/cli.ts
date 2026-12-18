#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  SpiceSimulationError,
  WasmSpiceSolver,
  createDiagnostic,
  findVariable,
  validateProject,
  type Diagnostic,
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
    };

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        `[OK] Node ${payload.nodeVersion} | ${payload.spiceEngine} ready | self-test v(out)@5ms=${payload.selfTest.vOutAt5ms} V (${payload.selfTest.numPoints} pts, ${payload.selfTest.durationMs} ms)`
      );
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

  console.error(`Unknown command: ${command}`);
  printUsage();
  process.exitCode = 1;
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[ERROR] ${message}`);
  process.exitCode = 1;
});
