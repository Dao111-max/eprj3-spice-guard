import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type {
  EdaDoctorStatus,
  FormatValidateFileResult,
  FormatValidateProblem,
} from "../core/index.js";

/**
 * Minimum EasyEDA Pro / JLCEDA Pro desktop CLI version required for all Source APIs
 * (`SCH_SourcePrimitiveComponent.get`/`update` >= 4.1.83,
 * `SCH_SourceDocument.waitForPersistReady` >= 4.1.106,
 * `SCH_Document.waitForAllDocsConsistent` >= 4.1.118).
 */
export const MIN_SUPPORTED_EDA_VERSION = "4.1.118" as const;

/**
 * Component property keys maintained internally by EasyEDA Pro (`doc api` for
 * `SCH_SourcePrimitiveComponent.update` in v4.1.128 rejects the 9 structural keys
 * with `PARAM_INVALID`; `Designator` is controlled by the top-level `designator` field).
 */
export const RESERVED_COMPONENT_PROPERTY_KEYS = [
  "Symbol",
  "SymbolName",
  "Device",
  "DeviceName",
  "Devices",
  "Footprint",
  "FootprintName",
  "Footprints",
  "Unique ID",
  "Designator",
] as const;

const RESERVED_PROPERTY_KEY_LOWER = new Set<string>(
  RESERVED_COMPONENT_PROPERTY_KEYS.map((key) => key.toLowerCase())
);

export type EdaNormalNetlistType =
  | "Protel2"
  | "JLCEDA"
  | "EasyEDA"
  | "PADS"
  | "Allegro"
  | "DISA";

export interface EdaCliError {
  readonly code: string;
  readonly message: string;
  readonly cause?: Readonly<Record<string, unknown>>;
}

export type EdaCliEnvelope<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly logs?: readonly unknown[];
      readonly durationMs?: number;
    }
  | {
      readonly ok: false;
      readonly error: EdaCliError;
      readonly logs?: readonly unknown[];
      readonly durationMs?: number;
    };

export interface EdaSourceError {
  readonly code: string;
  readonly message: string;
}

export type EdaSourceResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: EdaSourceError };

export interface EdaSourceIdentity {
  readonly projectId: string;
  readonly schematicName: string;
  readonly pageName: string;
}

export interface EdaClientInfo {
  readonly found: boolean;
  readonly executable?: string;
  readonly distribution?: "lceda-pro" | "easyeda-pro";
  readonly edition?: "mainland" | "international";
  readonly product?: string;
  readonly version?: string;
  readonly versionSupported: boolean;
  readonly warnings: readonly string[];
}

export interface EdaSessionInfo {
  readonly sessionId: string;
  readonly origin?: "cli" | "user" | string;
  readonly path?: string;
  readonly title?: string;
  readonly headless?: boolean;
}

export interface EdaOpenedSession {
  readonly sessionId: string;
  readonly renderId?: string | number;
  readonly path?: string;
  readonly headless?: boolean;
}

export interface EdaProjectPageInfo {
  readonly uuid: string;
  readonly name: string;
  readonly parentSchematicUuid?: string;
}

export interface EdaProjectSchematicInfo {
  readonly uuid: string;
  readonly name: string;
  readonly pages: readonly EdaProjectPageInfo[];
}

export interface EdaProjectContext {
  readonly projectId: string;
  readonly projectName?: string;
  readonly friendlyName?: string;
  readonly schematics: readonly EdaProjectSchematicInfo[];
}

export interface EdaActivatedDocument {
  readonly tabId?: string;
  readonly ready: boolean;
}

export interface EdaExportedNetlistFile {
  readonly name?: string;
  readonly size: number;
  readonly text: string;
  readonly format?: string;
}

export interface EdaExportedNetlists {
  readonly normal?: EdaExportedNetlistFile;
  readonly ngspice?: EdaExportedNetlistFile;
  readonly normalError?: string;
  readonly ngspiceError?: string;
}

export interface EdaSourceComponentPinItem {
  readonly primitiveId?: string;
  readonly pinNumber?: string;
  readonly pinName?: string;
  readonly net?: string;
}

export interface EdaSourceComponentDetail {
  readonly primitiveId: string;
  readonly designator: string;
  readonly x?: number;
  readonly y?: number;
  readonly rotation?: number;
  readonly mirror?: boolean;
  readonly subPartName?: string;
  readonly properties: Readonly<Record<string, string>>;
  readonly pins?: readonly EdaSourceComponentPinItem[];
}

export interface EdaSourceComponentUpdateResult {
  readonly primitiveId: string;
  readonly designator?: string;
}

export interface EdaPersistState {
  readonly isFolder: boolean;
  readonly pendingDocs: readonly string[];
  readonly pendingManifest: boolean;
  readonly lastPersistAt?: number;
  readonly lastError?: string;
}

export interface EdaWaitPersistResult {
  readonly notApplicable?: boolean;
  readonly pendingDocs?: readonly string[];
  readonly pendingManifest?: boolean;
}

export interface EdaWaitConsistentDocDetail {
  readonly doc: string;
  readonly state: string;
  readonly lastStatus: string | null;
  readonly pendingTasks: number;
}

export interface EdaWaitConsistentResult {
  readonly ok: boolean;
  readonly timeout: boolean;
  readonly startTime: number;
  readonly endTime: number;
  readonly details?: readonly EdaWaitConsistentDocDetail[];
}

export interface EdaFormatValidateValue {
  readonly ok: boolean;
  readonly input?: {
    readonly kind?: string;
    readonly bytes?: number;
    readonly records?: number;
    readonly path?: string;
  };
  readonly summary: {
    readonly error: number;
    readonly warning: number;
    readonly info: number;
    readonly byCode?: Readonly<Record<string, number>>;
  };
  readonly problems?: readonly {
    readonly severity: "error" | "warning" | "info";
    readonly code: string;
    readonly message: string;
    readonly fileLine?: number;
    readonly hint?: string;
  }[];
}

export interface EdaBridge {
  getClientInfo(): Promise<EdaClientInfo>;
  probeDoctor(): Promise<EdaDoctorStatus>;
  queryMode(): Promise<EdaCliEnvelope<{ readonly mode: string }>>;
  listSessions(): Promise<EdaCliEnvelope<readonly EdaSessionInfo[]>>;
  openProject(
    eprj3ManifestPath: string,
    options?: { readonly headless?: boolean; readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaOpenedSession>>;
  closeSession(
    sessionId: string,
    options?: { readonly destroy?: boolean; readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<unknown>>;
  getProjectContext(
    sessionId: string,
    options?: { readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaProjectContext>>;
  activateSchematicPage(
    sessionId: string,
    pageUuid: string,
    options?: { readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaActivatedDocument>>;
  exportNetlists(
    sessionId: string,
    options?: {
      readonly normalType?: EdaNormalNetlistType;
      readonly timeoutMs?: number;
    }
  ): Promise<EdaCliEnvelope<EdaExportedNetlists>>;
  getComponent(
    sessionId: string,
    identity: EdaSourceIdentity,
    selector: { readonly primitiveId: string } | { readonly designator: string },
    options?: { readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaSourceComponentDetail>>>;
  updateComponentProperties(
    sessionId: string,
    identity: EdaSourceIdentity,
    primitiveId: string,
    properties: Readonly<Record<string, string>>,
    options?: { readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaSourceComponentUpdateResult>>>;
  getPersistState(
    sessionId: string,
    projectId: string,
    options?: { readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaPersistState>>>;
  waitForPersistReady(
    sessionId: string,
    projectId: string,
    options?: { readonly docIds?: readonly string[]; readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaWaitPersistResult>>>;
  waitForAllDocsConsistent(
    sessionId: string,
    options?: { readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<EdaWaitConsistentResult>>;
  validateFormatFile(
    filePath: string,
    options?: {
      readonly lenient?: boolean;
      readonly noSchema?: boolean;
      readonly maxProblems?: number;
      readonly timeoutMs?: number;
    }
  ): Promise<EdaCliEnvelope<EdaFormatValidateValue>>;
  getAllowedProjectsPaths?(
    sessionId: string,
    options?: { readonly timeoutMs?: number }
  ): Promise<EdaCliEnvelope<readonly string[]>>;
}

export function toForwardSlashes(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

export function isReservedComponentPropertyKey(key: string): boolean {
  return RESERVED_PROPERTY_KEY_LOWER.has(key.trim().toLowerCase());
}

/**
 * Returns a clean copy of component business properties with all internal structural
 * reserved keys removed (preventing `PARAM_INVALID` from `SCH_SourcePrimitiveComponent.update`).
 */
export function stripReservedComponentProperties(
  properties: Readonly<Record<string, string>>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (isReservedComponentPropertyKey(key)) {
      continue;
    }
    if (typeof value === "string") {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export function parseSemverTriple(rawVersion: string): readonly [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(rawVersion);
  if (!match) return undefined;
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = Number.parseInt(match[3] ?? "", 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return undefined;
  }
  return [major, minor, patch];
}

export function isEdaVersionSupported(
  rawVersion: string | undefined,
  minVersion: string = MIN_SUPPORTED_EDA_VERSION
): boolean {
  if (!rawVersion) return false;
  const actual = parseSemverTriple(rawVersion);
  const required = parseSemverTriple(minVersion);
  if (!actual || !required) return false;
  for (let i = 0; i < 3; i++) {
    const a = actual[i]!;
    const r = required[i]!;
    if (a > r) return true;
    if (a < r) return false;
  }
  return true;
}

export function formatValidateValueToFileResult(
  filePath: string,
  value: EdaFormatValidateValue
): FormatValidateFileResult {
  const problems: FormatValidateProblem[] = (value.problems ?? []).map((p) => ({
    severity: p.severity,
    code: p.code,
    message: p.message,
    file: filePath,
    ...(p.fileLine !== undefined ? { fileLine: p.fileLine } : {}),
    ...(p.hint !== undefined ? { hint: p.hint } : {}),
  }));
  const errorCount = value.summary?.error ?? 0;
  const warningCount = value.summary?.warning ?? 0;
  const infoCount = value.summary?.info ?? 0;
  return {
    file: filePath,
    ok: value.ok === true && errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    ...(problems.length > 0 ? { problems } : {}),
  };
}

export interface LcedaCliBridgeOptions {
  readonly executable?: string;
  readonly defaultTimeoutMs?: number;
}

const DEFAULT_CLI_TIMEOUT_MS = 60_000;

interface RawExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError?: string;
}

function execProcess(
  executable: string,
  args: readonly string[],
  timeoutMs: number
): Promise<RawExecResult> {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const child = spawn(executable, [...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error on already exited child
      }
    }, Math.max(500, timeoutMs));

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        spawnError: err.message,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

function parseJsonEnvelope<T>(raw: RawExecResult): EdaCliEnvelope<T> {
  if (raw.spawnError) {
    return {
      ok: false,
      error: {
        code: "SPAWN_FAILED",
        message: raw.spawnError,
      },
    };
  }
  if (raw.timedOut) {
    return {
      ok: false,
      error: {
        code: "CLI_TIMEOUT",
        message: "EDA CLI command timed out before completing.",
      },
    };
  }

  const trimmed = raw.stdout.trim();
  const tryParse = (candidate: string): EdaCliEnvelope<T> | undefined => {
    if (!candidate.startsWith("{")) return undefined;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof parsed.ok === "boolean") {
        return parsed as unknown as EdaCliEnvelope<T>;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  // Fallback: scan lines from the bottom for a JSON envelope (handles leading banners/CRLF)
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").trim();
    const parsed = tryParse(line);
    if (parsed) return parsed;
  }

  return {
    ok: false,
    error: {
      code: "INVALID_CLI_RESPONSE",
      message:
        raw.stderr.trim() ||
        trimmed.slice(0, 300) ||
        `EDA CLI exited with code ${String(raw.exitCode)} without a valid JSON envelope.`,
    },
  };
}

function inferDistributionFromPath(exePath: string): {
  readonly distribution: "lceda-pro" | "easyeda-pro";
  readonly edition: "mainland" | "international";
  readonly product: string;
} {
  const lower = exePath.toLowerCase();
  if (lower.includes("easyeda-pro")) {
    return {
      distribution: "easyeda-pro",
      edition: "international",
      product: "EasyEDA Pro",
    };
  }
  return {
    distribution: "lceda-pro",
    edition: "mainland",
    product: "JLCEDA Pro",
  };
}

function findExecutableCandidates(explicitExecutable?: string): string[] {
  const candidates: string[] = [];
  const pushUnique = (candidate: string | undefined): void => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const normalized = toForwardSlashes(resolve(trimmed));
    if (!candidates.some((c) => c.toLowerCase() === normalized.toLowerCase())) {
      candidates.push(normalized);
    }
  };

  if (explicitExecutable) {
    pushUnique(explicitExecutable);
  }
  pushUnique(process.env.LCEDA_PRO_PATH);
  pushUnique(process.env.EASYEDA_PRO_PATH);

  const isWin = process.platform === "win32";
  const binNames = isWin
    ? ["lceda-pro.exe", "easyeda-pro.exe"]
    : ["lceda-pro", "easyeda-pro"];

  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir.trim()) continue;
    for (const bin of binNames) {
      const candidate = join(dir.trim(), bin);
      if (existsSync(candidate)) {
        pushUnique(candidate);
      }
    }
  }

  if (isWin) {
    const winRoots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA,
      "C:/Program Files",
      "D:/Program Files",
      "E:/Program Files",
    ].filter((r): r is string => Boolean(r && r.trim().length > 0));

    for (const root of winRoots) {
      for (const folder of ["lceda-pro", "easyeda-pro"]) {
        const exeName = `${folder}.exe`;
        const candidate = join(root, folder, exeName);
        if (existsSync(candidate)) {
          pushUnique(candidate);
        }
      }
    }
  } else if (process.platform === "darwin") {
    for (const app of [
      "/Applications/JLCEDA Pro.app/Contents/MacOS/lceda-pro",
      "/Applications/EasyEDA Pro.app/Contents/MacOS/easyeda-pro",
    ]) {
      if (existsSync(app)) pushUnique(app);
    }
  }

  return candidates.filter((c) => existsSync(c));
}

function parseHelpHeader(helpText: string): {
  readonly product?: string;
  readonly version?: string;
} {
  const firstNonEmpty = helpText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstNonEmpty) return {};
  const match = /^(JLCEDA Pro|EasyEDA Pro)\s+([0-9]+\.[0-9]+\.[0-9]+(?:\.[A-Za-z0-9_-]+)?)/i.exec(
    firstNonEmpty
  );
  if (!match) return {};
  return {
    ...(match[1] ? { product: match[1] } : {}),
    ...(match[2] ? { version: match[2] } : {}),
  };
}

export class LcedaCliBridge implements EdaBridge {
  private readonly explicitExecutable?: string;
  private readonly defaultTimeoutMs: number;
  private cachedClientInfo?: EdaClientInfo;
  private readonly ownedSessions = new Set<string>();

  public constructor(options: LcedaCliBridgeOptions = {}) {
    if (options.executable !== undefined) {
      this.explicitExecutable = options.executable;
    }
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  }

  public async getClientInfo(): Promise<EdaClientInfo> {
    if (this.cachedClientInfo !== undefined) {
      return this.cachedClientInfo;
    }

    const candidates = findExecutableCandidates(this.explicitExecutable);
    const warnings: string[] = [];

    if (candidates.length === 0) {
      const missing: EdaClientInfo = {
        found: false,
        versionSupported: false,
        warnings: [
          "No lceda-pro / easyeda-pro desktop CLI executable found on PATH or standard install directories.",
        ],
      };
      this.cachedClientInfo = missing;
      return missing;
    }

    if (candidates.length > 1) {
      const hasMainland = candidates.some((c) => c.toLowerCase().includes("lceda-pro"));
      const hasIntl = candidates.some((c) => c.toLowerCase().includes("easyeda-pro"));
      if (hasMainland && hasIntl) {
        warnings.push(
          `Both mainland (lceda-pro) and international (easyeda-pro) editions detected; selected "${candidates[0]}".`
        );
      }
    }

    const executable = candidates[0]!;
    const distInfo = inferDistributionFromPath(executable);
    const helpRaw = await execProcess(executable, ["--help"], 15_000);
    const header = parseHelpHeader(helpRaw.stdout);
    const version = header.version;
    const versionSupported = isEdaVersionSupported(version);

    if (!version) {
      warnings.push("Unable to parse EasyEDA Pro / JLCEDA Pro version from --help output.");
    } else if (!versionSupported) {
      warnings.push(
        `Detected version ${version} is below minimum required ${MIN_SUPPORTED_EDA_VERSION} for Source APIs and consistency barriers.`
      );
    }

    const info: EdaClientInfo = {
      found: true,
      executable,
      distribution: distInfo.distribution,
      edition: distInfo.edition,
      product: header.product ?? distInfo.product,
      ...(version !== undefined ? { version } : {}),
      versionSupported,
      warnings,
    };
    this.cachedClientInfo = info;
    return info;
  }

  private async runJsonCommand<T>(
    args: readonly string[],
    timeoutMs: number = this.defaultTimeoutMs
  ): Promise<EdaCliEnvelope<T>> {
    const info = await this.getClientInfo();
    if (!info.found || !info.executable) {
      return {
        ok: false,
        error: {
          code: "EDA_CLIENT_UNAVAILABLE",
          message: "JLCEDA Pro / EasyEDA Pro desktop CLI executable was not found.",
        },
      };
    }
    const raw = await execProcess(info.executable, args, timeoutMs);
    return parseJsonEnvelope<T>(raw);
  }

  private async invokeScript<T>(
    sessionId: string,
    code: string,
    args?: Readonly<Record<string, unknown>>,
    timeoutMs: number = this.defaultTimeoutMs
  ): Promise<EdaCliEnvelope<T>> {
    const tmpFile = join(tmpdir(), `spice-guard-invoke-${randomUUID()}.js`);
    try {
      await writeFile(tmpFile, code, "utf8");
      const cliArgs = [
        "invoke",
        "--session",
        sessionId,
        "--code-file",
        toForwardSlashes(tmpFile),
        "--timeout",
        String(Math.min(86_400_000, Math.max(1000, Math.round(timeoutMs)))),
      ];
      if (args !== undefined) {
        cliArgs.push("--args", JSON.stringify(args));
      }
      return await this.runJsonCommand<T>(cliArgs, timeoutMs + 10_000);
    } finally {
      await rm(tmpFile, { force: true }).catch(() => undefined);
    }
  }

  public async probeDoctor(): Promise<EdaDoctorStatus> {
    const info = await this.getClientInfo();
    if (!info.found || !info.executable) {
      return {
        available: false,
        warnings: info.warnings,
        error: "JLCEDA Pro / EasyEDA Pro desktop CLI executable not found.",
      };
    }

    const warnings = [...info.warnings];
    const doctorEnv = await this.runJsonCommand<{
      readonly endpoint?: string;
      readonly connected?: boolean;
      readonly bridgeVersion?: string | null;
      readonly versionMatch?: boolean | null;
    }>(["doctor"], 15_000);

    const modeEnv = await this.queryMode();
    const mode = modeEnv.ok ? modeEnv.value?.mode : undefined;

    if (!doctorEnv.ok) {
      return {
        available: true,
        executable: info.executable,
        ...(info.distribution !== undefined ? { distribution: info.distribution } : {}),
        ...(info.edition !== undefined ? { edition: info.edition } : {}),
        ...(info.version !== undefined ? { version: info.version } : {}),
        versionSupported: info.versionSupported,
        connected: false,
        ...(mode !== undefined ? { mode } : {}),
        warnings,
        error: `${doctorEnv.error.code}: ${doctorEnv.error.message}`,
      };
    }

    const val = doctorEnv.value;
    if (val.versionMatch === false) {
      warnings.push("CLI version does not match running editor bridge version; restart the editor.");
    }

    return {
      available: true,
      executable: info.executable,
      ...(info.distribution !== undefined ? { distribution: info.distribution } : {}),
      ...(info.edition !== undefined ? { edition: info.edition } : {}),
      ...(info.version !== undefined ? { version: info.version } : {}),
      versionSupported: info.versionSupported,
      connected: Boolean(val.connected),
      ...(typeof val.bridgeVersion === "string" && val.bridgeVersion.length > 0
        ? { bridgeVersion: val.bridgeVersion }
        : {}),
      ...(typeof val.versionMatch === "boolean" ? { versionMatch: val.versionMatch } : {}),
      ...(typeof val.endpoint === "string" && val.endpoint.length > 0
        ? { endpoint: val.endpoint }
        : {}),
      ...(mode !== undefined ? { mode } : {}),
      warnings,
    };
  }

  public async queryMode(): Promise<EdaCliEnvelope<{ readonly mode: string }>> {
    return this.runJsonCommand<{ readonly mode: string }>(["mode", "query"], 15_000);
  }

  public async listSessions(): Promise<EdaCliEnvelope<readonly EdaSessionInfo[]>> {
    return this.runJsonCommand<readonly EdaSessionInfo[]>(["session", "list"], 15_000);
  }

  public async openProject(
    eprj3ManifestPath: string,
    options: { readonly headless?: boolean; readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaOpenedSession>> {
    const cliArgs = ["open", "--path", toForwardSlashes(resolve(eprj3ManifestPath))];
    if (options.headless === true) {
      cliArgs.push("--headless", "true");
    }
    const env = await this.runJsonCommand<EdaOpenedSession>(
      cliArgs,
      options.timeoutMs ?? this.defaultTimeoutMs
    );
    if (env.ok && env.value?.sessionId !== undefined) {
      this.ownedSessions.add(String(env.value.sessionId));
    }
    return env;
  }

  public async closeSession(
    sessionId: string,
    options: { readonly destroy?: boolean; readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<unknown>> {
    const cliArgs = ["session", "close", "--session", String(sessionId)];
    if (options.destroy !== false) {
      cliArgs.push("--destroy", "true");
    }
    const env = await this.runJsonCommand<unknown>(
      cliArgs,
      options.timeoutMs ?? 20_000
    );
    this.ownedSessions.delete(String(sessionId));
    return env;
  }

  public async getProjectContext(
    sessionId: string,
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaProjectContext>> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const code = `
const bootDeadline = Date.now() + Math.min(__CLI__.args.timeoutMs, 25000);
let project = null;
let readyState = null;
while (Date.now() < bootDeadline) {
  project = await eda.dmt_Project.getCurrentProjectInfo().catch(() => null);
  readyState = await eda.dmt_Project.getReadyState().catch(() => null);
  if (project && project.uuid && readyState === 'ready') break;
  await new Promise((res) => setTimeout(res, 250));
}
const ready = project && project.uuid
  ? await eda.dmt_Project.waitForReady(project.uuid, __CLI__.args.timeoutMs)
  : await eda.dmt_Project.waitForReady(undefined, __CLI__.args.timeoutMs);
if (!ready) throw new Error('PROJECT_NOT_READY: DMT_Project.waitForReady returned false (readyState=' + String(readyState) + ').');
if (!project || !project.uuid) {
  project = await eda.dmt_Project.getCurrentProjectInfo();
}
if (!project || !project.uuid) throw new Error('PROJECT_NOT_FOUND: getCurrentProjectInfo returned empty.');
const rawSchematics = (await eda.dmt_Schematic.getAllSchematicsInfo()) || [];
const schematics = rawSchematics.map((s) => ({
  uuid: String(s.uuid || ''),
  name: String(s.name || ''),
  pages: Array.isArray(s.page) ? s.page.map((p) => ({
    uuid: String(p.uuid || ''),
    name: String(p.name || ''),
    parentSchematicUuid: p.parentSchematicUuid ? String(p.parentSchematicUuid) : String(s.uuid || ''),
  })) : [],
}));
return {
  projectId: String(project.uuid),
  projectName: project.name ? String(project.name) : undefined,
  friendlyName: project.friendlyName ? String(project.friendlyName) : undefined,
  schematics,
};
`;
    return this.invokeScript<EdaProjectContext>(sessionId, code, { timeoutMs }, timeoutMs);
  }

  public async activateSchematicPage(
    sessionId: string,
    pageUuid: string,
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaActivatedDocument>> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const code = `
const tabId = await eda.dmt_EditorControl.openDocument(__CLI__.args.pageUuid);
if (!tabId) {
  return { ready: false };
}
const ready = await eda.dmt_EditorControl.waitForDocumentReady(tabId, __CLI__.args.timeoutMs);
return { tabId: String(tabId), ready: Boolean(ready) };
`;
    return this.invokeScript<EdaActivatedDocument>(
      sessionId,
      code,
      { pageUuid, timeoutMs },
      timeoutMs
    );
  }

  public async exportNetlists(
    sessionId: string,
    options: {
      readonly normalType?: EdaNormalNetlistType;
      readonly timeoutMs?: number;
    } = {}
  ): Promise<EdaCliEnvelope<EdaExportedNetlists>> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const normalType = options.normalType ?? "Protel2";
    const code = `
async function readFileText(file) {
  if (!file) return null;
  if (typeof file.text === 'function') {
    const text = await file.text();
    return { name: file.name ? String(file.name) : undefined, size: Number(file.size ?? text.length), text: String(text) };
  }
  const text = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
    reader.readAsText(file);
  });
  return { name: file.name ? String(file.name) : undefined, size: Number(file.size ?? text.length), text: String(text) };
}

let normal = undefined;
let normalError = undefined;
try {
  const normalFile = await eda.sch_ManufactureData.getNetlistFile(undefined, __CLI__.args.normalType);
  const parsed = await readFileText(normalFile);
  if (parsed) normal = { ...parsed, format: __CLI__.args.normalType };
} catch (err) {
  normalError = err && err.message ? String(err.message) : String(err);
}

let ngspice = undefined;
let ngspiceError = undefined;
try {
  const simFile = await eda.sch_ManufactureData.getSimulationNetlistFile(undefined, 'Ngspice');
  const parsed = await readFileText(simFile);
  if (parsed) ngspice = { ...parsed, format: 'Ngspice' };
} catch (err) {
  ngspiceError = err && err.message ? String(err.message) : String(err);
}

return { normal, ngspice, normalError, ngspiceError };
`;
    return this.invokeScript<EdaExportedNetlists>(sessionId, code, { normalType }, timeoutMs);
  }

  public async getComponent(
    sessionId: string,
    identity: EdaSourceIdentity,
    selector: { readonly primitiveId: string } | { readonly designator: string },
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaSourceComponentDetail>>> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const code = `
return await eda.sch_SourcePrimitiveComponent.get(__CLI__.args.query);
`;
    const query =
      "primitiveId" in selector
        ? { ...identity, primitiveId: selector.primitiveId }
        : { ...identity, designator: selector.designator };
    return this.invokeScript<EdaSourceResult<EdaSourceComponentDetail>>(
      sessionId,
      code,
      { query },
      timeoutMs
    );
  }

  public async updateComponentProperties(
    sessionId: string,
    identity: EdaSourceIdentity,
    primitiveId: string,
    properties: Readonly<Record<string, string>>,
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaSourceComponentUpdateResult>>> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const sanitized = stripReservedComponentProperties(properties);
    const code = `
return await eda.sch_SourcePrimitiveComponent.update(__CLI__.args.payload);
`;
    return this.invokeScript<EdaSourceResult<EdaSourceComponentUpdateResult>>(
      sessionId,
      code,
      {
        payload: {
          ...identity,
          primitiveId,
          properties: sanitized,
        },
      },
      timeoutMs
    );
  }

  public async getPersistState(
    sessionId: string,
    projectId: string,
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaPersistState>>> {
    const timeoutMs = options.timeoutMs ?? 20_000;
    const code = `
return await eda.sch_SourceDocument.getPersistState({ projectId: __CLI__.args.projectId });
`;
    return this.invokeScript<EdaSourceResult<EdaPersistState>>(
      sessionId,
      code,
      { projectId },
      timeoutMs
    );
  }

  public async waitForPersistReady(
    sessionId: string,
    projectId: string,
    options: { readonly docIds?: readonly string[]; readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaSourceResult<EdaWaitPersistResult>>> {
    const waitBudget = Math.min(120_000, Math.max(1_000, options.timeoutMs ?? 30_000));
    const code = `
return await eda.sch_SourceDocument.waitForPersistReady(__CLI__.args.opts);
`;
    return this.invokeScript<EdaSourceResult<EdaWaitPersistResult>>(
      sessionId,
      code,
      {
        opts: {
          projectId,
          ...(options.docIds !== undefined ? { docIds: [...options.docIds] } : {}),
          timeoutMs: waitBudget,
        },
      },
      waitBudget + 10_000
    );
  }

  public async waitForAllDocsConsistent(
    sessionId: string,
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<EdaWaitConsistentResult>> {
    const waitBudget = Math.max(1_000, options.timeoutMs ?? 60_000);
    const code = `
return await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: __CLI__.args.timeoutMs });
`;
    return this.invokeScript<EdaWaitConsistentResult>(
      sessionId,
      code,
      { timeoutMs: waitBudget },
      waitBudget + 10_000
    );
  }

  public async validateFormatFile(
    filePath: string,
    options: {
      readonly lenient?: boolean;
      readonly noSchema?: boolean;
      readonly maxProblems?: number;
      readonly timeoutMs?: number;
    } = {}
  ): Promise<EdaCliEnvelope<EdaFormatValidateValue>> {
    const cliArgs = ["format", "validate", "--file", toForwardSlashes(resolve(filePath))];
    if (options.lenient === true) cliArgs.push("--lenient", "true");
    if (options.noSchema === true) cliArgs.push("--no-schema", "true");
    if (options.maxProblems !== undefined) {
      cliArgs.push("--max-problems", String(options.maxProblems));
    }
    return this.runJsonCommand<EdaFormatValidateValue>(
      cliArgs,
      options.timeoutMs ?? this.defaultTimeoutMs
    );
  }

  public async getAllowedProjectsPaths(
    sessionId: string,
    options: { readonly timeoutMs?: number } = {}
  ): Promise<EdaCliEnvelope<readonly string[]>> {
    const timeoutMs = options.timeoutMs ?? 20_000;
    const code = `
return await eda.sys_FileSystem.getProjectsPaths();
`;
    return this.invokeScript<readonly string[]>(sessionId, code, {}, timeoutMs);
  }

  public getOwnedSessionIds(): readonly string[] {
    return [...this.ownedSessions];
  }
}

export async function probeEdaClient(
  options: LcedaCliBridgeOptions = {}
): Promise<EdaDoctorStatus> {
  const bridge = new LcedaCliBridge(options);
  return bridge.probeDoctor();
}
