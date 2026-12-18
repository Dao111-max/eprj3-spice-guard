import type { CircuitIR, PinConnectionKind } from "./circuit-ir.js";
import type { Diagnostic, SourceLocation } from "./diagnostic.js";

export interface MissingModelPinInfo {
  readonly pinNumber: string;
  readonly pinName: string;
  readonly netName?: string;
  readonly connection: PinConnectionKind;
}

export interface MissingModelTemplate {
  readonly ref: string;
  readonly deviceName: string;
  readonly modelName?: string;
  readonly sheetName?: string;
  readonly location?: SourceLocation;
  readonly pins: readonly MissingModelPinInfo[];
  readonly template: string;
}

export interface ValidationSummary {
  readonly sheetCount: number;
  readonly componentCount: number;
  readonly netCount: number;
  readonly unconnectedPinCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
  readonly missingModelCount: number;
  readonly specValidated: boolean;
  readonly netlistCompiled: boolean;
}

export interface ValidationReport {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly exitCode: 0 | 2;
  readonly solverCalls: 0;
  readonly projectPath: string;
  readonly specPath?: string;
  readonly summary: ValidationSummary;
  readonly circuitIr?: CircuitIR;
  readonly missingModelTemplates: readonly MissingModelTemplate[];
  readonly compiledNetlistPreview?: string;
  readonly diagnostics: readonly Diagnostic[];
}
