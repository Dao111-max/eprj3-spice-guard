import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  countDiagnosticsBySeverity,
  createDiagnostic,
  hasErrorDiagnostics,
  validateSimSpec,
  type CircuitIR,
  type Diagnostic,
  type MissingModelTemplate,
  type SimSpec,
  type ValidationReport,
  type ValidationSummary,
} from "../core/index.js";
import { parseEprj3Project } from "../parser/index.js";
import { compileToNetlist } from "../spice/compile.js";
import { preflightValidate } from "../spice/validate.js";

export interface ValidateProjectOptions {
  readonly specPath?: string;
  readonly spec?: SimSpec;
  readonly temperatureC?: number;
}

function attachSpecLocation(
  diagnostics: readonly Diagnostic[],
  specFile: string
): Diagnostic[] {
  return diagnostics.map((diag) =>
    diag.location !== undefined
      ? diag
      : createDiagnostic({
          code: diag.code,
          severity: diag.severity,
          stage: diag.stage,
          message: diag.message,
          location: { file: specFile },
          ...(diag.suggestion !== undefined ? { suggestion: diag.suggestion } : {}),
          ...(diag.ref !== undefined ? { ref: diag.ref } : {}),
          ...(diag.net !== undefined ? { net: diag.net } : {}),
          ...(diag.caseId !== undefined ? { caseId: diag.caseId } : {}),
          ...(diag.details !== undefined ? { details: diag.details } : {}),
        })
  );
}

/**
 * Validates an EasyEDA Pro `.eprj3` project (and optional `SimSpec`) end-to-end
 * without ever instantiating or invoking any SPICE solver (`solverCalls: 0` guaranteed).
 *
 * Pipeline:
 * 1. `parseEprj3Project` (manifest + `.ecfg` + `.esch2` streams + topology -> `CircuitIR`)
 * 2. Optional `SimSpec` read & `validateSimSpec`
 * 3. `preflightValidate` (ground, models, pin orders, power, floating nodes, spec cross-refs)
 * 4. Optional dry-run `compileToNetlist` when a valid spec is provided and preflight passes
 */
export async function validateProject(
  projectPath: string,
  options: ValidateProjectOptions = {}
): Promise<ValidationReport> {
  const diagnostics: Diagnostic[] = [];
  let circuitIr: CircuitIR | undefined;
  let missingModelTemplates: readonly MissingModelTemplate[] = [];
  let validatedSpec: SimSpec | undefined;
  let specValidated = false;
  let compiledNetlistPreview: string | undefined;

  // 1. Parse .eprj3 project manifest, schematic streams, and topology
  const parseResult = await parseEprj3Project(projectPath);
  diagnostics.push(...parseResult.diagnostics);
  if (parseResult.circuitIr !== undefined) {
    circuitIr = parseResult.circuitIr;
  }

  // 2. Load and validate optional SimSpec (inline object takes precedence over specPath)
  if (options.spec !== undefined) {
    const specResult = validateSimSpec(options.spec);
    diagnostics.push(...specResult.diagnostics);
    if (specResult.ok && specResult.spec !== undefined) {
      validatedSpec = specResult.spec;
      specValidated = true;
    }
  } else if (options.specPath !== undefined) {
    const resolvedSpecPath = resolve(options.specPath);
    let rawText: string | undefined;
    try {
      rawText = await readFile(resolvedSpecPath, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostics.push(
        createDiagnostic({
          code: "INVALID_SPEC_SCHEMA",
          severity: "error",
          stage: "spec",
          location: { file: options.specPath },
          message: `Failed to read SimSpec file "${options.specPath}": ${message}`,
          suggestion: "Check that the --spec file path exists and is readable.",
        })
      );
    }

    if (rawText !== undefined) {
      let parsedJson: unknown;
      let jsonOk = false;
      try {
        parsedJson = JSON.parse(rawText.replace(/^\uFEFF/, ""));
        jsonOk = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        diagnostics.push(
          createDiagnostic({
            code: "INVALID_SPEC_SCHEMA",
            severity: "error",
            stage: "spec",
            location: { file: options.specPath },
            message: `Invalid JSON in SimSpec file "${options.specPath}": ${message}`,
            suggestion: "Fix JSON syntax errors in the SimSpec file and re-run validate.",
          })
        );
      }

      if (jsonOk) {
        const specResult = validateSimSpec(parsedJson);
        diagnostics.push(...attachSpecLocation(specResult.diagnostics, options.specPath));
        if (specResult.ok && specResult.spec !== undefined) {
          validatedSpec = specResult.spec;
          specValidated = true;
        }
      }
    }
  }

  // 3. Preflight validation on CircuitIR (pure, zero solver calls)
  if (circuitIr !== undefined) {
    const preflight = preflightValidate(circuitIr, validatedSpec);
    diagnostics.push(...preflight.diagnostics);
    missingModelTemplates = preflight.missingModelTemplates;

    // 4. Dry-run SPICE netlist compilation when spec is valid and no errors exist
    if (validatedSpec !== undefined && !hasErrorDiagnostics(diagnostics)) {
      const compileResult = compileToNetlist(circuitIr, validatedSpec, {
        preflightResult: preflight,
        ...(options.temperatureC !== undefined ? { temperatureC: options.temperatureC } : {}),
      });
      // compileToNetlist prepends preflight.diagnostics; only append new compile-stage diagnostics
      const newCompileDiagnostics = compileResult.diagnostics.slice(preflight.diagnostics.length);
      diagnostics.push(...newCompileDiagnostics);
      if (compileResult.ok && compileResult.netlist !== undefined) {
        compiledNetlistPreview = compileResult.netlist;
      }
    }
  }

  const counts = countDiagnosticsBySeverity(diagnostics);
  const ok = !hasErrorDiagnostics(diagnostics);
  const summary: ValidationSummary = {
    sheetCount: circuitIr?.project.sheets.length ?? 0,
    componentCount: circuitIr?.components.length ?? 0,
    netCount: circuitIr?.nets.length ?? 0,
    unconnectedPinCount: circuitIr?.unconnectedPins.length ?? 0,
    errorCount: counts.error,
    warningCount: counts.warning,
    infoCount: counts.info,
    missingModelCount: missingModelTemplates.length,
    specValidated,
    netlistCompiled: compiledNetlistPreview !== undefined,
  };

  return {
    schemaVersion: 1,
    ok,
    exitCode: ok ? 0 : 2,
    solverCalls: 0,
    projectPath,
    ...(options.specPath !== undefined ? { specPath: options.specPath } : {}),
    summary,
    ...(circuitIr !== undefined ? { circuitIr } : {}),
    missingModelTemplates,
    ...(compiledNetlistPreview !== undefined ? { compiledNetlistPreview } : {}),
    diagnostics,
  };
}
