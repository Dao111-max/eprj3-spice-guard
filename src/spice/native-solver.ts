import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  statSync,
} from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { validateNetlist } from "./netlist.js";
import {
  SpiceSimulationError,
  type SpiceAnalysisKind,
  type SpiceComplexNumber,
  type SpiceComplexVariable,
  type SpiceRealVariable,
  type SpiceRunOptions,
  type SpiceSimulationResult,
  type SpiceSolver,
  type SpiceVariable,
  type SpiceVariableKind,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const MAX_PROBE_TIMEOUT_MS = 15_000;
const MIN_PROBE_TIMEOUT_MS = 100;
const KILL_WAIT_TIMEOUT_MS = 2_000;
const MAX_TEMP_CLEANUP_ATTEMPTS = 6;
const TEMP_CLEANUP_RETRY_DELAY_MS = 40;
const DEFAULT_COMPARE_ABS_TOLERANCE = 1e-4;
const DEFAULT_COMPARE_REL_TOLERANCE = 1e-2;
const MAX_CAPTURED_STDIO_CHARS = 512_000;

const FATAL_NGSPICE_ERROR_PATTERNS: ReadonlyArray<RegExp> = [
  /run simulation\(s\) aborted/i,
  /\bfatal\b/i,
  /\berror:/i,
  /couldn't find/i,
  /cannot find/i,
  /\bno such\b/i,
  /syntax error/i,
  /singular matrix/i,
  /timestep too small/i,
  /unknown subckt/i,
  /unrecognized/i,
  /unable to find definition of model/i,
  /no circuit loaded/i,
];

export interface NativeNgspiceDoctorStatus {
  readonly available: boolean;
  readonly executable?: string;
  readonly version?: string;
  readonly source?: "option" | "env" | "path";
  readonly error?: string;
}

export interface ProbeNativeNgspiceOptions {
  readonly binaryPath?: string;
  readonly timeoutMs?: number;
}

export interface NativeNgspiceSolverOptions {
  readonly binaryPath?: string;
  readonly defaultTimeoutMs?: number;
  readonly keepTempFiles?: boolean;
}

export interface ParseNgspiceRawFileMeta {
  readonly info?: string;
  readonly errors?: readonly string[];
  readonly durationMs?: number;
}

export interface CompareSimulationOptions {
  readonly variables?: readonly string[];
  readonly absTolerance?: number;
  readonly relTolerance?: number;
}

export interface SimulationComparisonVariable {
  readonly name: string;
  readonly type: SpiceVariableKind;
  readonly pointCount: number;
  readonly maxAbsError: number;
  readonly maxRelError: number;
  readonly rmsError: number;
  readonly worstAxisValue?: number;
  readonly passed: boolean;
}

export interface SimulationComparisonSummary {
  readonly passed: boolean;
  readonly analysis: SpiceAnalysisKind;
  readonly dataType: "real" | "complex";
  readonly absTolerance: number;
  readonly relTolerance: number;
  readonly axisName?: string;
  readonly overlapRange?: readonly [number, number];
  readonly comparedCount: number;
  readonly failedCount: number;
  readonly maxAbsError: number;
  readonly maxRelError: number;
  readonly variables: readonly SimulationComparisonVariable[];
  readonly missingVariables: readonly string[];
  readonly reason?: string;
}

interface SpawnCommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly spawnError?: string;
}

function createCancelledError(reason?: unknown): SpiceSimulationError {
  const detail =
    reason instanceof Error && reason.message
      ? `: ${reason.message}`
      : typeof reason === "string" && reason.length > 0
        ? `: ${reason}`
        : ".";
  return new SpiceSimulationError(
    "CANCELLED",
    `Native ngspice simulation cancelled${detail}`,
    reason !== undefined ? { cause: reason } : undefined
  );
}

function isWindowsBatchScript(executable: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
}

function quoteCmdToken(token: string): string {
  const sanitized = token.replace(/[\r\n]/g, " ");
  if (sanitized.length === 0) {
    return '""';
  }
  const escaped = sanitized.replace(/"/g, '""');
  return `"${escaped}"`;
}

function buildWindowsCmdLine(executable: string, args: readonly string[]): string {
  const tokens = [quoteCmdToken(executable), ...args.map(quoteCmdToken)];
  // With `cmd.exe /d /s /c`, outer quotes are stripped verbatim, preserving inner quotes.
  return `"${tokens.join(" ")}"`;
}

function spawnCommandProcess(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  }
): ChildProcess {
  if (isWindowsBatchScript(executable)) {
    const comSpec = process.env.ComSpec || "cmd.exe";
    return spawn(comSpec, ["/d", "/s", "/c", buildWindowsCmdLine(executable, args)], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  return spawn(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("close", finish);
      child.off("exit", finish);
      child.off("error", finish);
      resolvePromise();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    child.once("close", finish);
    child.once("exit", finish);
    child.once("error", finish);
  });
}

async function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const pid = child.pid;
  if (process.platform === "win32" && pid !== undefined) {
    await new Promise<void>((resolvePromise) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killerTimer);
        resolvePromise();
      };
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      const killerTimer = setTimeout(() => {
        try {
          killer.kill("SIGKILL");
        } catch {
          // Ignore killer cleanup errors
        }
        finish();
      }, KILL_WAIT_TIMEOUT_MS);
      killerTimer.unref();
      killer.once("error", finish);
      killer.once("close", finish);
    });
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore if already exited
    }
  } else if (pid !== undefined) {
    try {
      // Kill the detached process group on POSIX so grandchild processes cannot outlive timeout/abort.
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already exited
      }
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore if already exited
    }
  }

  await waitForChildClose(child, KILL_WAIT_TIMEOUT_MS);
}

function appendCapped(current: string, chunk: Buffer | string): string {
  if (current.length >= MAX_CAPTURED_STDIO_CHARS) {
    return current;
  }
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const remaining = MAX_CAPTURED_STDIO_CHARS - current.length;
  return remaining >= text.length ? current + text : current + text.slice(0, remaining);
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref();
  });
}

async function removeTempDirSafe(tempDir: string): Promise<void> {
  for (let attempt = 0; attempt < MAX_TEMP_CLEANUP_ATTEMPTS; attempt++) {
    try {
      await rm(tempDir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt + 1 < MAX_TEMP_CLEANUP_ATTEMPTS) {
        await delayMs(TEMP_CLEANUP_RETRY_DELAY_MS * (attempt + 1));
      }
    }
  }
}

function execNgspiceProcess(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly onSpawn?: (child: ChildProcess, cancel: () => void) => void;
    readonly onCleanup?: () => void;
  }
): Promise<SpawnCommandResult> {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcess;

    try {
      child = spawnCommandProcess(executable, args, {
        cwd: options.cwd,
        env: options.env,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolvePromise({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: false,
        spawnError: message,
      });
      return;
    }

    const cleanupListeners = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      options.onCleanup?.();
    };

    const finish = (result: SpawnCommandResult) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolvePromise(result);
    };

    const stopAndFinish = (reason: "timeout" | "cancel") => {
      if (settled) return;
      settled = true;
      if (reason === "timeout") {
        timedOut = true;
      } else {
        cancelled = true;
      }
      cleanupListeners();
      void terminateProcessTree(child).finally(() => {
        resolvePromise({
          exitCode: child.exitCode,
          signal: child.signalCode,
          stdout,
          stderr,
          timedOut,
          cancelled,
        });
      });
    };

    const onAbort = () => {
      stopAndFinish("cancel");
    };

    options.onSpawn?.(child, () => {
      stopAndFinish("cancel");
    });

    if (options.signal) {
      if (options.signal.aborted) {
        stopAndFinish("cancel");
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        stopAndFinish("timeout");
      }, options.timeoutMs);
      timer.unref();
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = appendCapped(stdout, chunk);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = appendCapped(stderr, chunk);
    });

    child.once("error", (err) => {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        cancelled,
        spawnError: err.message,
      });
    });

    child.once("close", (code, sig) => {
      finish({
        exitCode: code,
        signal: sig,
        stdout,
        stderr,
        timedOut,
        cancelled,
      });
    });
  });
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stats = statSync(candidate);
    if (!stats.isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findNgspicePathCandidates(): string[] {
  const pathEnv = process.env.PATH ?? "";
  const isWin = process.platform === "win32";
  // On Windows prefer ngspice_con.exe (console batch build) before GUI ngspice.exe in the same directory.
  const binNames = isWin
    ? ["ngspice_con.exe", "ngspice.exe", "ngspice.cmd", "ngspice.bat", "ngspice"]
    : ["ngspice"];

  const found: string[] = [];
  const seen = new Set<string>();

  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const binName of binNames) {
      const candidate = join(dir, binName);
      const dedupeKey = isWin ? candidate.toLowerCase() : candidate;
      if (seen.has(dedupeKey)) continue;
      if (isExecutableFile(candidate)) {
        seen.add(dedupeKey);
        found.push(candidate);
      }
    }
  }

  return found;
}

function looksLikeExplicitPath(candidate: string): boolean {
  return (
    isAbsolute(candidate) ||
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.startsWith(".")
  );
}

function extractNgspiceVersion(output: string): string | undefined {
  const ngspiceMatch = /ngspice[-\s]+v?(\d+(?:\.\d+)*(?:[+-][A-Za-z0-9._-]+)?)/i.exec(output);
  if (ngspiceMatch?.[1]) {
    return `ngspice-${ngspiceMatch[1]}`;
  }
  const semverMatch = /\bv?(\d+\.\d+(?:\.\d+)?)\b/.exec(output);
  if (semverMatch?.[1]) {
    return semverMatch[1];
  }
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.replace(/^\*+\s*/, "").trim())
    .filter((line) => line.length > 0 && !/^\*+$/.test(line));
  const firstLine = lines[0];
  return firstLine ? firstLine.slice(0, 120) : undefined;
}

async function probeSingleExecutable(
  executable: string,
  source: "option" | "env" | "path",
  timeoutMs: number
): Promise<NativeNgspiceDoctorStatus> {
  const resolvedExecutable = looksLikeExplicitPath(executable)
    ? resolve(executable)
    : executable;

  if (looksLikeExplicitPath(executable) && !existsSync(resolvedExecutable)) {
    return {
      available: false,
      executable: resolvedExecutable,
      source,
      error: `Native ngspice binary does not exist at "${resolvedExecutable}".`,
    };
  }

  const probeArgsList: ReadonlyArray<readonly string[]> = [["-v"], ["--version"]];
  let lastError = `Failed to verify native ngspice executable "${resolvedExecutable}".`;

  for (const args of probeArgsList) {
    const execRes = await execNgspiceProcess(resolvedExecutable, args, {
      timeoutMs,
    });

    if (execRes.spawnError) {
      return {
        available: false,
        executable: resolvedExecutable,
        source,
        error: `Failed to execute "${resolvedExecutable}": ${execRes.spawnError}`,
      };
    }

    if (execRes.timedOut) {
      return {
        available: false,
        executable: resolvedExecutable,
        source,
        error: `Version probe "${resolvedExecutable} ${args.join(" ")}" timed out after ${timeoutMs} ms.`,
      };
    }

    const combined = `${execRes.stdout}\n${execRes.stderr}`.trim();
    const version = extractNgspiceVersion(combined);
    if (execRes.exitCode === 0) {
      return {
        available: true,
        executable: resolvedExecutable,
        ...(version !== undefined ? { version } : {}),
        source,
      };
    }

    lastError =
      combined.slice(0, 240) ||
      `Command "${resolvedExecutable} ${args.join(" ")}" exited with code ${String(execRes.exitCode)}.`;
  }

  return {
    available: false,
    executable: resolvedExecutable,
    source,
    error: lastError,
  };
}

/**
 * Probes for a native `ngspice` binary using resolution order:
 * `options.binaryPath` -> `process.env.NGSPICE_BIN` -> system `PATH`.
 * Never throws; returns `{ available: false, error }` when unavailable.
 */
export async function probeNativeNgspice(
  options: ProbeNativeNgspiceOptions = {}
): Promise<NativeNgspiceDoctorStatus> {
  const rawTimeout = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const timeoutMs = Math.min(
    MAX_PROBE_TIMEOUT_MS,
    Math.max(
      MIN_PROBE_TIMEOUT_MS,
      Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_PROBE_TIMEOUT_MS
    )
  );

  try {
    const optionBin = options.binaryPath?.trim();
    if (optionBin) {
      return await probeSingleExecutable(optionBin, "option", timeoutMs);
    }

    const envBin = process.env.NGSPICE_BIN?.trim();
    if (envBin) {
      return await probeSingleExecutable(envBin, "env", timeoutMs);
    }

    const pathCandidates = findNgspicePathCandidates();
    if (pathCandidates.length === 0) {
      return {
        available: false,
        error: "Native ngspice binary not found in PATH (set NGSPICE_BIN or pass binaryPath).",
      };
    }

    let lastFailure: NativeNgspiceDoctorStatus | undefined;
    for (const candidate of pathCandidates) {
      const status = await probeSingleExecutable(candidate, "path", timeoutMs);
      if (status.available) {
        return status;
      }
      lastFailure = status;
    }

    return (
      lastFailure ?? {
        available: false,
        error: "Native ngspice binary found in PATH but failed version probe.",
      }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      error: `Native ngspice probe failed: ${message}`,
    };
  }
}

interface ParsedRawPlot {
  readonly header: string;
  readonly plotname: string;
  readonly inferredAnalysis: SpiceAnalysisKind;
  readonly dataType: "real" | "complex";
  readonly numVariables: number;
  readonly numPoints: number;
  readonly data: SpiceRealVariable[] | SpiceComplexVariable[];
}

function readRawLine(
  bytes: Uint8Array,
  offset: number
): { readonly line: string; readonly nextOffset: number } | null {
  if (offset >= bytes.length) {
    return null;
  }
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0x0a) {
    end++;
  }
  const lineEnd = end > offset && bytes[end - 1] === 0x0d ? end - 1 : end;
  const line = Buffer.from(bytes.buffer, bytes.byteOffset + offset, lineEnd - offset).toString(
    "utf8"
  );
  const nextOffset = end < bytes.length ? end + 1 : bytes.length;
  return { line, nextOffset };
}

function inferAnalysisFromPlotname(plotname: string): SpiceAnalysisKind {
  const lower = plotname.toLowerCase();
  if (lower.includes("transient")) return "tran";
  if (/\bac\b/.test(lower)) return "ac";
  if (/\bdc\b/.test(lower)) return "dc";
  if (lower.includes("operating point")) return "op";
  if (lower.includes("noise")) return "noise";
  return "unknown";
}

function mapRawVariableKind(rawType: string, rawName: string): SpiceVariableKind {
  const normalizedType = rawType.trim().toLowerCase();
  if (normalizedType === "time") return "time";
  if (normalizedType === "frequency" || normalizedType === "freq") return "frequency";
  if (normalizedType === "voltage" || normalizedType === "v") return "voltage";
  if (normalizedType === "current" || normalizedType === "i") return "current";

  const normalizedName = rawName.trim().toLowerCase();
  if (normalizedName === "time") return "time";
  if (normalizedName === "frequency" || normalizedName === "freq") return "frequency";
  return "notype";
}

function normalizeRawVariableName(rawName: string, kind: SpiceVariableKind): string {
  const trimmed = rawName.trim();
  const lower = trimmed.toLowerCase();
  if (kind === "time") {
    return "time";
  }
  if (kind === "frequency") {
    return "frequency";
  }
  if (kind === "voltage") {
    if (/^v\(.+\)$/i.test(trimmed)) {
      return lower;
    }
    return `v(${lower})`;
  }
  if (kind === "current") {
    if (/^i\(.+\)$/i.test(trimmed)) {
      return lower;
    }
    const branchMatch = /^(.+)#branch$/i.exec(trimmed);
    if (branchMatch?.[1]) {
      return `i(${branchMatch[1].toLowerCase()})`;
    }
    return `i(${lower})`;
  }
  return lower;
}

function parseAsciiRealToken(token: string, pointIndex: number, varName: string): number {
  const value = Number(token.trim());
  if (!Number.isFinite(value)) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      `Invalid real numeric value "${token.trim()}" at point ${pointIndex} for variable "${varName}".`
    );
  }
  return value;
}

function parseAsciiComplexToken(
  token: string,
  pointIndex: number,
  varName: string
): SpiceComplexNumber {
  const parts = token.split(",");
  if (parts.length !== 2) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      `Invalid complex value "${token.trim()}" at point ${pointIndex} for variable "${varName}" (expected "real,imag").`
    );
  }
  const real = Number((parts[0] ?? "").trim());
  const img = Number((parts[1] ?? "").trim());
  if (!Number.isFinite(real) || !Number.isFinite(img)) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      `Non-finite complex value "${token.trim()}" at point ${pointIndex} for variable "${varName}".`
    );
  }
  return { real, img };
}

function parseSingleRawPlot(
  bytes: Uint8Array,
  startOffset: number
): { readonly plot: ParsedRawPlot; readonly nextOffset: number } | null {
  let cursor = startOffset;
  const headerLines: string[] = [];
  let plotname = "";
  let flags = "";
  let numVariables: number | undefined;
  let numPoints: number | undefined;
  let inVariables = false;
  const variables: Array<{ name: string; type: SpiceVariableKind }> = [];
  let sectionMode: "ascii" | "binary" | null = null;

  while (cursor < bytes.length) {
    const entry = readRawLine(bytes, cursor);
    if (!entry) break;
    cursor = entry.nextOffset;

    const line = headerLines.length === 0 ? entry.line.replace(/^\uFEFF/, "") : entry.line;
    const trimmed = line.trim();

    if (headerLines.length === 0 && trimmed.length === 0) {
      continue;
    }

    if (/^values:\s*$/i.test(trimmed)) {
      sectionMode = "ascii";
      break;
    }
    if (/^binary:\s*$/i.test(trimmed)) {
      sectionMode = "binary";
      break;
    }

    headerLines.push(line);

    if (inVariables) {
      if (trimmed.length === 0) {
        continue;
      }
      if (/^[A-Za-z][A-Za-z0-9.\s]*:/.test(trimmed) && !/^\d+\s+/.test(trimmed)) {
        inVariables = false;
      } else {
        const tokens = trimmed.split(/\s+/).filter((tok) => tok.length > 0);
        if (tokens.length < 3) {
          throw new SpiceSimulationError(
            "SOLVER_ERROR",
            `Malformed ngspice rawfile variable entry: "${trimmed}".`
          );
        }
        const rawName = tokens[1] ?? "";
        const rawType = tokens[2] ?? "notype";
        const kind = mapRawVariableKind(rawType, rawName);
        const name = normalizeRawVariableName(rawName, kind);
        variables.push({ name, type: kind });
        continue;
      }
    }

    if (/^plotname:/i.test(trimmed)) {
      plotname = trimmed.slice(trimmed.indexOf(":") + 1).trim();
    } else if (/^flags:/i.test(trimmed)) {
      flags = trimmed.slice(trimmed.indexOf(":") + 1).trim();
    } else if (/^no\.\s*variables:/i.test(trimmed)) {
      const parsed = Number.parseInt(trimmed.slice(trimmed.indexOf(":") + 1).trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        numVariables = parsed;
      }
    } else if (/^no\.\s*points:/i.test(trimmed)) {
      const parsed = Number.parseInt(trimmed.slice(trimmed.indexOf(":") + 1).trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        numPoints = parsed;
      }
    } else if (/^variables:\s*$/i.test(trimmed)) {
      inVariables = true;
    }
  }

  if (headerLines.length === 0 && sectionMode === null) {
    return null;
  }

  if (sectionMode === null) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      "Malformed ngspice rawfile: missing 'Values:' or 'Binary:' data section."
    );
  }

  if (numVariables === undefined || numVariables <= 0) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      "Malformed ngspice rawfile: missing or invalid 'No. Variables' header."
    );
  }

  if (numPoints === undefined || numPoints <= 0) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      `ngspice rawfile contains no simulation data points (No. Points: ${String(numPoints ?? 0)}).`
    );
  }

  if (variables.length !== numVariables) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      `ngspice rawfile variable count mismatch: header declared ${numVariables}, found ${variables.length}.`
    );
  }

  const dataType: "real" | "complex" = /\bcomplex\b/i.test(flags) ? "complex" : "real";
  const header = `${headerLines.join("\n")}\n`;
  const inferredAnalysis = inferAnalysisFromPlotname(plotname);

  if (sectionMode === "binary") {
    const doublesPerSample = dataType === "complex" ? 2 : 1;
    const expectedBytes = numPoints * numVariables * doublesPerSample * 8;
    const availableBytes = bytes.byteLength - cursor;
    if (availableBytes < expectedBytes) {
      throw new SpiceSimulationError(
        "SOLVER_ERROR",
        `Truncated binary ngspice rawfile: expected ${expectedBytes} payload bytes, found ${availableBytes}.`
      );
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset + cursor, expectedBytes);
    cursor += expectedBytes;

    if (dataType === "complex") {
      const data: SpiceComplexVariable[] = variables.map((v) => ({
        name: v.name,
        type: v.type,
        values: new Array<SpiceComplexNumber>(numPoints),
      }));
      for (let p = 0; p < numPoints; p++) {
        for (let v = 0; v < numVariables; v++) {
          const bytePos = (p * numVariables + v) * 16;
          const real = view.getFloat64(bytePos, true);
          const img = view.getFloat64(bytePos + 8, true);
          if (!Number.isFinite(real) || !Number.isFinite(img)) {
            throw new SpiceSimulationError(
              "SOLVER_ERROR",
              `Non-finite binary complex value at point ${p} for variable "${variables[v]?.name ?? v}".`
            );
          }
          data[v]!.values[p] = { real, img };
        }
      }
      return {
        plot: {
          header,
          plotname,
          inferredAnalysis,
          dataType: "complex",
          numVariables,
          numPoints,
          data,
        },
        nextOffset: cursor,
      };
    }

    const data: SpiceRealVariable[] = variables.map((v) => ({
      name: v.name,
      type: v.type,
      values: new Array<number>(numPoints),
    }));
    for (let p = 0; p < numPoints; p++) {
      for (let v = 0; v < numVariables; v++) {
        const bytePos = (p * numVariables + v) * 8;
        const val = view.getFloat64(bytePos, true);
        if (!Number.isFinite(val)) {
          throw new SpiceSimulationError(
            "SOLVER_ERROR",
            `Non-finite binary real value at point ${p} for variable "${variables[v]?.name ?? v}".`
          );
        }
        data[v]!.values[p] = val;
      }
    }
    return {
      plot: {
        header,
        plotname,
        inferredAnalysis,
        dataType: "real",
        numVariables,
        numPoints,
        data,
      },
      nextOffset: cursor,
    };
  }

  // ASCII Values: section
  const readNextNonEmptyLine = (): string | null => {
    while (cursor < bytes.length) {
      const entry = readRawLine(bytes, cursor);
      if (!entry) return null;
      cursor = entry.nextOffset;
      const trimmed = entry.line.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
    return null;
  };

  if (dataType === "complex") {
    const data: SpiceComplexVariable[] = variables.map((v) => ({
      name: v.name,
      type: v.type,
      values: new Array<SpiceComplexNumber>(numPoints),
    }));
    for (let p = 0; p < numPoints; p++) {
      for (let v = 0; v < numVariables; v++) {
        let token = readNextNonEmptyLine();
        if (token === null) {
          throw new SpiceSimulationError(
            "SOLVER_ERROR",
            `Truncated ASCII complex ngspice rawfile at point ${p}, variable ${v}.`
          );
        }
        if (v === 0) {
          const indexed = /^\d+\s+(.+)$/.exec(token);
          if (indexed?.[1]) {
            token = indexed[1];
          } else if (/^\d+$/.test(token)) {
            const nextToken = readNextNonEmptyLine();
            if (nextToken === null) {
              throw new SpiceSimulationError(
                "SOLVER_ERROR",
                `Truncated ASCII complex ngspice rawfile after point index ${p}.`
              );
            }
            token = nextToken;
          }
        }
        data[v]!.values[p] = parseAsciiComplexToken(token, p, variables[v]!.name);
      }
    }
    return {
      plot: {
        header,
        plotname,
        inferredAnalysis,
        dataType: "complex",
        numVariables,
        numPoints,
        data,
      },
      nextOffset: cursor,
    };
  }

  const data: SpiceRealVariable[] = variables.map((v) => ({
    name: v.name,
    type: v.type,
    values: new Array<number>(numPoints),
  }));
  for (let p = 0; p < numPoints; p++) {
    for (let v = 0; v < numVariables; v++) {
      let token = readNextNonEmptyLine();
      if (token === null) {
        throw new SpiceSimulationError(
          "SOLVER_ERROR",
          `Truncated ASCII real ngspice rawfile at point ${p}, variable ${v}.`
        );
      }
      if (v === 0) {
        const indexed = /^\d+\s+(.+)$/.exec(token);
        if (indexed?.[1]) {
          token = indexed[1];
        } else if (/^\d+$/.test(token)) {
          const nextToken = readNextNonEmptyLine();
          if (nextToken === null) {
            throw new SpiceSimulationError(
              "SOLVER_ERROR",
              `Truncated ASCII real ngspice rawfile after point index ${p}.`
            );
          }
          token = nextToken;
        }
      }
      data[v]!.values[p] = parseAsciiRealToken(token, p, variables[v]!.name);
    }
  }

  return {
    plot: {
      header,
      plotname,
      inferredAnalysis,
      dataType: "real",
      numVariables,
      numPoints,
      data,
    },
    nextOffset: cursor,
  };
}

/**
 * Parses a standard ngspice rawfile (ASCII `Values:` or little-endian IEEE-754 float64 `Binary:`)
 * into a `SpiceSimulationResult` matching `WasmSpiceSolver`'s variable naming conventions.
 */
export function parseNgspiceRawFile(
  buffer: Buffer | Uint8Array | string,
  analysis?: SpiceAnalysisKind,
  meta: ParseNgspiceRawFileMeta = {}
): SpiceSimulationResult {
  const bytes =
    typeof buffer === "string"
      ? Buffer.from(buffer, "utf8")
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  if (bytes.byteLength === 0) {
    throw new SpiceSimulationError("SOLVER_ERROR", "ngspice rawfile is empty.");
  }

  const plots: ParsedRawPlot[] = [];
  let cursor = 0;
  while (cursor < bytes.byteLength) {
    const parsed = parseSingleRawPlot(bytes, cursor);
    if (!parsed) {
      break;
    }
    plots.push(parsed.plot);
    if (parsed.nextOffset <= cursor) {
      break;
    }
    cursor = parsed.nextOffset;
  }

  if (plots.length === 0) {
    throw new SpiceSimulationError(
      "SOLVER_ERROR",
      "No valid plot found in ngspice rawfile."
    );
  }

  let selected = plots[plots.length - 1]!;
  if (plots.length > 1 && analysis && analysis !== "unknown") {
    for (let i = plots.length - 1; i >= 0; i--) {
      if (plots[i]!.inferredAnalysis === analysis) {
        selected = plots[i]!;
        break;
      }
    }
  }

  const resolvedAnalysis: SpiceAnalysisKind =
    analysis && analysis !== "unknown" ? analysis : selected.inferredAnalysis;
  const info = meta.info ?? "";
  const errors = meta.errors ? [...meta.errors] : [];
  const durationMs = meta.durationMs ?? 0;

  if (selected.dataType === "complex") {
    const data = selected.data as SpiceComplexVariable[];
    return {
      header: selected.header,
      analysis: resolvedAnalysis,
      numVariables: data.length,
      numPoints: selected.numPoints,
      variableNames: data.map((v) => v.name),
      dataType: "complex",
      data,
      info,
      errors,
      durationMs,
    };
  }

  const data = selected.data as SpiceRealVariable[];
  return {
    header: selected.header,
    analysis: resolvedAnalysis,
    numVariables: data.length,
    numPoints: selected.numPoints,
    variableNames: data.map((v) => v.name),
    dataType: "real",
    data,
    info,
    errors,
    durationMs,
  };
}

function isFatalNativeNgspiceOutput(stderrLines: readonly string[], stdout: string): boolean {
  const nonNoteLines = [
    ...stderrLines,
    ...stdout.split(/\r?\n/),
  ].filter((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !/^note:/i.test(trimmed);
  });
  const combined = nonNoteLines.join("\n");
  return FATAL_NGSPICE_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
}

/**
 * Serialized, timeout- and abort-guarded independent `SpiceSolver` backed by a native
 * `ngspice` binary executed in batch mode (`-b -r output.raw circuit.cir`) inside an
 * isolated temporary directory.
 */
export class NativeNgspiceSolver implements SpiceSolver {
  private readonly binaryPath?: string;
  private readonly defaultTimeoutMs: number;
  private readonly keepTempFiles: boolean;

  private resolvedExecutable: string | null = null;
  private ready = false;
  private initInfo = "";
  private queue: Promise<void> = Promise.resolve();
  private activeChild: ChildProcess | null = null;
  private activeCancel: (() => void) | null = null;

  public constructor(options: NativeNgspiceSolverOptions = {}) {
    this.binaryPath = options.binaryPath;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.keepTempFiles = options.keepTempFiles ?? false;
  }

  public isReady(): boolean {
    return this.ready && this.resolvedExecutable !== null;
  }

  public getInitInfo(): string {
    return this.initInfo;
  }

  public init(timeoutMs = this.defaultTimeoutMs): Promise<void> {
    return this.enqueue(() => this.initExclusive(timeoutMs));
  }

  public run(
    netlist: string,
    options: SpiceRunOptions = {}
  ): Promise<SpiceSimulationResult> {
    const validation = validateNetlist(netlist, {
      allowControl: options.allowControl,
      allowExternalDirectives: options.allowExternalDirectives,
    });
    if (!validation.valid) {
      return Promise.reject(
        new SpiceSimulationError(
          "INVALID_NETLIST",
          `Invalid SPICE netlist: ${validation.issues.join(" ")}`,
          { errors: validation.issues }
        )
      );
    }

    if (options.signal?.aborted) {
      return Promise.reject(createCancelledError(options.signal.reason));
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    return this.enqueue(() =>
      this.runExclusive(
        validation.normalizedNetlist,
        validation.analysis,
        timeoutMs,
        options.signal
      )
    );
  }

  public async dispose(): Promise<void> {
    this.ready = false;
    this.resolvedExecutable = null;
    this.initInfo = "";

    const cancel = this.activeCancel;
    const child = this.activeChild;
    this.activeCancel = null;
    this.activeChild = null;

    if (cancel) {
      cancel();
    }
    if (child) {
      await terminateProcessTree(child);
    }
    await this.queue;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn);
    this.queue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  private async initExclusive(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createCancelledError(signal.reason);
    }
    if (this.ready && this.resolvedExecutable) {
      return;
    }

    const probeTimeoutMs = Math.min(
      MAX_PROBE_TIMEOUT_MS,
      Math.max(
        MIN_PROBE_TIMEOUT_MS,
        Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
      )
    );
    const status = await probeNativeNgspice({
      ...(this.binaryPath !== undefined ? { binaryPath: this.binaryPath } : {}),
      timeoutMs: probeTimeoutMs,
    });

    if (signal?.aborted) {
      throw createCancelledError(signal.reason);
    }

    if (!status.available || !status.executable) {
      const detail = status.error ?? "Native ngspice binary is unavailable.";
      throw new SpiceSimulationError(
        "SOLVER_ERROR",
        `Native ngspice binary not found: ${detail}`,
        { errors: [detail] }
      );
    }

    this.resolvedExecutable = status.executable;
    this.initInfo = status.version
      ? `${status.version} (${status.executable})`
      : status.executable;
    this.ready = true;
  }

  private async runExclusive(
    normalizedNetlist: string,
    analysis: SpiceAnalysisKind,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<SpiceSimulationResult> {
    if (signal?.aborted) {
      throw createCancelledError(signal.reason);
    }

    if (!this.ready || !this.resolvedExecutable) {
      await this.initExclusive(timeoutMs, signal);
    }

    if (signal?.aborted) {
      throw createCancelledError(signal.reason);
    }

    const executable = this.resolvedExecutable;
    if (!executable) {
      throw new SpiceSimulationError(
        "SOLVER_ERROR",
        "Native ngspice binary not found after initialization.",
        { errors: ["Native ngspice executable was not resolved."] }
      );
    }

    const startedAt = performance.now();
    const tempDir = await mkdtemp(join(tmpdir(), "spice-guard-ngspice-"));
    const circuitPath = join(tempDir, "circuit.cir");
    const rawPath = join(tempDir, "output.raw");

    try {
      await writeFile(circuitPath, normalizedNetlist, "utf8");

      if (signal?.aborted) {
        throw createCancelledError(signal.reason);
      }

      const execRes = await execNgspiceProcess(
        executable,
        ["-b", "-r", "output.raw", "circuit.cir"],
        {
          cwd: tempDir,
          env: {
            ...process.env,
            SPICE_ASCIIRAWFILE: "1",
          },
          timeoutMs,
          signal,
          onSpawn: (child, cancel) => {
            this.activeChild = child;
            this.activeCancel = cancel;
          },
          onCleanup: () => {
            this.activeChild = null;
            this.activeCancel = null;
          },
        }
      );

      if (execRes.timedOut) {
        throw new SpiceSimulationError(
          "RUN_TIMEOUT",
          `Native ngspice simulation timed out after ${timeoutMs} ms.`,
          {
            info: execRes.stdout,
            errors: execRes.stderr
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0),
          }
        );
      }

      if (execRes.cancelled || signal?.aborted) {
        throw createCancelledError(signal?.reason);
      }

      const stderrLines = execRes.stderr
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const info = execRes.stdout.trim();

      if (execRes.spawnError) {
        throw new SpiceSimulationError(
          "SOLVER_ERROR",
          `Failed to spawn native ngspice "${executable}": ${execRes.spawnError}`,
          { errors: [execRes.spawnError], info }
        );
      }

      if (execRes.exitCode !== 0) {
        const detail =
          stderrLines.join(" | ") ||
          `Native ngspice exited with code ${String(execRes.exitCode)}.`;
        throw new SpiceSimulationError(
          "SOLVER_ERROR",
          `Native ngspice simulation failed: ${detail}`,
          { errors: stderrLines.length > 0 ? stderrLines : [detail], info }
        );
      }

      if (isFatalNativeNgspiceOutput(stderrLines, info)) {
        const detail =
          stderrLines.join(" | ") || "Native ngspice reported a fatal simulation error.";
        throw new SpiceSimulationError(
          "SOLVER_ERROR",
          `Native ngspice simulation failed: ${detail}`,
          { errors: stderrLines.length > 0 ? stderrLines : [detail], info }
        );
      }

      if (!existsSync(rawPath)) {
        const detail =
          stderrLines.join(" | ") ||
          "Native ngspice completed without generating output.raw.";
        throw new SpiceSimulationError(
          "SOLVER_ERROR",
          `Native ngspice simulation failed: ${detail}`,
          { errors: stderrLines.length > 0 ? stderrLines : [detail], info }
        );
      }

      const rawBuffer = await readFile(rawPath);
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
      return parseNgspiceRawFile(rawBuffer, analysis, {
        info,
        errors: stderrLines,
        durationMs,
      });
    } finally {
      if (!this.keepTempFiles) {
        await removeTempDirSafe(tempDir);
      }
    }
  }
}

export function createNativeNgspiceSolver(
  options?: NativeNgspiceSolverOptions
): NativeNgspiceSolver {
  return new NativeNgspiceSolver(options);
}

interface ExtractedAxisSeries {
  readonly axisName: string;
  readonly values: readonly number[];
  readonly useLogInterpolation: boolean;
}

function extractNumericSeries(variable: SpiceVariable, dataType: "real" | "complex"): number[] {
  if (dataType === "real") {
    return [...(variable as SpiceRealVariable).values];
  }
  return (variable as SpiceComplexVariable).values.map((c) => c.real);
}

function findAxisVariable(
  result: SpiceSimulationResult,
  analysis: SpiceAnalysisKind
): { readonly variable: SpiceVariable; readonly useLog: boolean } | undefined {
  if (analysis === "tran") {
    const timeVar =
      result.data.find((v) => v.name.toLowerCase() === "time") ??
      result.data.find((v) => v.type === "time");
    return timeVar ? { variable: timeVar, useLog: false } : undefined;
  }

  if (analysis === "ac" || result.dataType === "complex") {
    const freqVar =
      result.data.find((v) => {
        const lower = v.name.toLowerCase();
        return lower === "frequency" || lower === "freq";
      }) ?? result.data.find((v) => v.type === "frequency");
    return freqVar ? { variable: freqVar, useLog: true } : undefined;
  }

  if (analysis === "dc" && result.numPoints > 1) {
    const sweepVar =
      result.data.find((v) => {
        const lower = v.name.toLowerCase();
        return (
          lower === "v(v-sweep)" ||
          lower === "v-sweep" ||
          lower === "i(i-sweep)" ||
          lower === "i-sweep"
        );
      }) ?? result.data[0];
    return sweepVar ? { variable: sweepVar, useLog: false } : undefined;
  }

  return undefined;
}

function extractAxisForComparison(
  result: SpiceSimulationResult,
  analysis: SpiceAnalysisKind
): ExtractedAxisSeries | undefined {
  const found = findAxisVariable(result, analysis);
  if (!found) {
    return undefined;
  }
  const values = extractNumericSeries(found.variable, result.dataType);
  if (values.length === 0) {
    return undefined;
  }
  const useLogInterpolation =
    found.useLog && values.every((v) => Number.isFinite(v) && v > 0);
  return {
    axisName: found.variable.name,
    values,
    useLogInterpolation,
  };
}

interface NormalizedAxisMapping {
  readonly axis: number[];
  readonly sourceIndices: number[];
}

function buildAscendingAxisMapping(rawAxis: readonly number[]): NormalizedAxisMapping | null {
  if (rawAxis.length === 0) {
    return null;
  }
  for (const val of rawAxis) {
    if (!Number.isFinite(val)) {
      return null;
    }
  }

  const indices: number[] = rawAxis.map((_, idx) => idx);
  const first = rawAxis[0]!;
  const last = rawAxis[rawAxis.length - 1]!;
  if (last < first) {
    indices.reverse();
  }

  const axis: number[] = [];
  const sourceIndices: number[] = [];
  for (const srcIdx of indices) {
    const val = rawAxis[srcIdx]!;
    if (axis.length > 0) {
      const prev = axis[axis.length - 1]!;
      if (val < prev) {
        return null;
      }
      if (val === prev) {
        // Collapse duplicate breakpoint timestamps by retaining the latest post-step sample.
        sourceIndices[sourceIndices.length - 1] = srcIdx;
        continue;
      }
    }
    axis.push(val);
    sourceIndices.push(srcIdx);
  }

  return { axis, sourceIndices };
}

function interpolateAlpha(
  x: number,
  x0: number,
  x1: number,
  useLog: boolean
): number {
  if (x1 === x0) {
    return 0;
  }
  if (useLog && x > 0 && x0 > 0 && x1 > 0) {
    const lx0 = Math.log10(x0);
    const lx1 = Math.log10(x1);
    if (lx1 !== lx0) {
      return (Math.log10(x) - lx0) / (lx1 - lx0);
    }
  }
  return (x - x0) / (x1 - x0);
}

function lookupVariableFlexible(
  map: ReadonlyMap<string, SpiceVariable>,
  rawName: string
): SpiceVariable | undefined {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return undefined;
  const direct = map.get(lower);
  if (direct) return direct;

  const vMatch = /^v\((.+)\)$/.exec(lower);
  if (vMatch?.[1]) {
    const bare = map.get(vMatch[1]);
    if (bare) return bare;
  } else {
    const wrappedV = map.get(`v(${lower})`);
    if (wrappedV) return wrappedV;
  }

  const iMatch = /^i\((.+)\)$/.exec(lower);
  if (iMatch?.[1]) {
    const branch = map.get(`${iMatch[1]}#branch`) ?? map.get(iMatch[1]);
    if (branch) return branch;
  } else if (lower.endsWith("#branch")) {
    const wrappedI = map.get(`i(${lower.slice(0, -"#branch".length)})`);
    if (wrappedI) return wrappedI;
  } else {
    const wrappedI = map.get(`i(${lower})`);
    if (wrappedI) return wrappedI;
  }

  return undefined;
}

function comparePointwiseReal(
  name: string,
  type: SpiceVariableKind,
  refValues: readonly number[],
  candValues: readonly number[],
  axisValues: readonly number[] | undefined,
  absTolerance: number,
  relTolerance: number
): SimulationComparisonVariable {
  const count = Math.min(refValues.length, candValues.length);
  let maxAbsError = 0;
  let maxRelError = 0;
  let sumSqError = 0;
  let worstAxisValue: number | undefined;
  let passed = count > 0;

  for (let i = 0; i < count; i++) {
    const r = refValues[i]!;
    const c = candValues[i]!;
    const absErr = Math.abs(c - r);
    const refMag = Math.abs(r);
    const relDenom = Math.max(refMag, absTolerance);
    const relErr =
      absErr === 0 ? 0 : relDenom > 0 ? absErr / relDenom : Number.POSITIVE_INFINITY;

    if (absErr > absTolerance + relTolerance * refMag) {
      passed = false;
    }
    if (absErr > maxAbsError || worstAxisValue === undefined) {
      if (absErr >= maxAbsError) {
        maxAbsError = absErr;
        if (axisValues && axisValues[i] !== undefined) {
          worstAxisValue = axisValues[i];
        }
      }
    }
    if (relErr > maxRelError) {
      maxRelError = relErr;
    }
    sumSqError += absErr * absErr;
  }

  return {
    name,
    type,
    pointCount: count,
    maxAbsError,
    maxRelError,
    rmsError: count > 0 ? Math.sqrt(sumSqError / count) : 0,
    ...(worstAxisValue !== undefined ? { worstAxisValue } : {}),
    passed,
  };
}

function comparePointwiseComplex(
  name: string,
  type: SpiceVariableKind,
  refValues: readonly SpiceComplexNumber[],
  candValues: readonly SpiceComplexNumber[],
  axisValues: readonly number[] | undefined,
  absTolerance: number,
  relTolerance: number
): SimulationComparisonVariable {
  const count = Math.min(refValues.length, candValues.length);
  let maxAbsError = 0;
  let maxRelError = 0;
  let sumSqError = 0;
  let worstAxisValue: number | undefined;
  let passed = count > 0;

  for (let i = 0; i < count; i++) {
    const r = refValues[i]!;
    const c = candValues[i]!;
    const absErr = Math.hypot(c.real - r.real, c.img - r.img);
    const refMag = Math.hypot(r.real, r.img);
    const relDenom = Math.max(refMag, absTolerance);
    const relErr =
      absErr === 0 ? 0 : relDenom > 0 ? absErr / relDenom : Number.POSITIVE_INFINITY;

    if (absErr > absTolerance + relTolerance * refMag) {
      passed = false;
    }
    if (absErr > maxAbsError || worstAxisValue === undefined) {
      if (absErr >= maxAbsError) {
        maxAbsError = absErr;
        if (axisValues && axisValues[i] !== undefined) {
          worstAxisValue = axisValues[i];
        }
      }
    }
    if (relErr > maxRelError) {
      maxRelError = relErr;
    }
    sumSqError += absErr * absErr;
  }

  return {
    name,
    type,
    pointCount: count,
    maxAbsError,
    maxRelError,
    rmsError: count > 0 ? Math.sqrt(sumSqError / count) : 0,
    ...(worstAxisValue !== undefined ? { worstAxisValue } : {}),
    passed,
  };
}

/**
 * Compares overlapping simulation variables between two `SpiceSimulationResult` objects
 * (e.g., WASM ngspice reference vs native ngspice candidate).
 *
 * When time/frequency/sweep grids differ, linearly interpolates the candidate series onto the
 * reference axis over the overlapping axis range (using log10-frequency interpolation for `.ac`).
 */
export function compareSimulationResults(
  reference: SpiceSimulationResult,
  candidate: SpiceSimulationResult,
  options: CompareSimulationOptions = {}
): SimulationComparisonSummary {
  const absTolerance =
    options.absTolerance !== undefined &&
    Number.isFinite(options.absTolerance) &&
    options.absTolerance >= 0
      ? options.absTolerance
      : DEFAULT_COMPARE_ABS_TOLERANCE;
  const relTolerance =
    options.relTolerance !== undefined &&
    Number.isFinite(options.relTolerance) &&
    options.relTolerance >= 0
      ? options.relTolerance
      : DEFAULT_COMPARE_REL_TOLERANCE;

  const analysis: SpiceAnalysisKind =
    reference.analysis !== "unknown" ? reference.analysis : candidate.analysis;

  if (reference.dataType !== candidate.dataType) {
    return {
      passed: false,
      analysis,
      dataType: reference.dataType,
      absTolerance,
      relTolerance,
      comparedCount: 0,
      failedCount: 0,
      maxAbsError: Number.POSITIVE_INFINITY,
      maxRelError: Number.POSITIVE_INFINITY,
      variables: [],
      missingVariables: [],
      reason: `Data type mismatch: reference is "${reference.dataType}" while candidate is "${candidate.dataType}".`,
    };
  }

  const refMap = new Map<string, SpiceVariable>();
  for (const variable of reference.data) {
    refMap.set(variable.name.toLowerCase(), variable);
  }
  const candMap = new Map<string, SpiceVariable>();
  for (const variable of candidate.data) {
    candMap.set(variable.name.toLowerCase(), variable);
  }

  const refAxisRaw = extractAxisForComparison(reference, analysis);
  const candAxisRaw = extractAxisForComparison(candidate, analysis);
  const axisLower = new Set<string>();
  if (refAxisRaw) axisLower.add(refAxisRaw.axisName.toLowerCase());
  if (candAxisRaw) axisLower.add(candAxisRaw.axisName.toLowerCase());

  const pairs: Array<{ readonly name: string; readonly ref: SpiceVariable; readonly cand: SpiceVariable }> = [];
  const missingVariables: string[] = [];

  if (options.variables && options.variables.length > 0) {
    for (const requested of options.variables) {
      const refVar = lookupVariableFlexible(refMap, requested);
      const candVar = lookupVariableFlexible(candMap, requested);
      if (!refVar || !candVar) {
        missingVariables.push(requested);
        continue;
      }
      pairs.push({ name: refVar.name, ref: refVar, cand: candVar });
    }
  } else {
    for (const refVar of reference.data) {
      const lower = refVar.name.toLowerCase();
      if (axisLower.has(lower)) {
        continue;
      }
      const candVar = candMap.get(lower);
      if (candVar) {
        pairs.push({ name: refVar.name, ref: refVar, cand: candVar });
      }
    }
  }

  if (pairs.length === 0) {
    return {
      passed: false,
      analysis,
      dataType: reference.dataType,
      absTolerance,
      relTolerance,
      ...(refAxisRaw ? { axisName: refAxisRaw.axisName } : {}),
      comparedCount: 0,
      failedCount: 0,
      maxAbsError: 0,
      maxRelError: 0,
      variables: [],
      missingVariables,
      reason:
        missingVariables.length > 0
          ? `Requested comparison variables not found in both results: ${missingVariables.join(", ")}.`
          : "No overlapping simulation variables found between reference and candidate.",
    };
  }

  const useAxisInterpolation =
    refAxisRaw !== undefined &&
    candAxisRaw !== undefined &&
    (reference.numPoints > 1 || candidate.numPoints > 1);

  if (useAxisInterpolation) {
    const refMapped = buildAscendingAxisMapping(refAxisRaw.values);
    const candMapped = buildAscendingAxisMapping(candAxisRaw.values);
    if (!refMapped || !candMapped) {
      return {
        passed: false,
        analysis,
        dataType: reference.dataType,
        absTolerance,
        relTolerance,
        axisName: refAxisRaw.axisName,
        comparedCount: 0,
        failedCount: 0,
        maxAbsError: Number.POSITIVE_INFINITY,
        maxRelError: Number.POSITIVE_INFINITY,
        variables: [],
        missingVariables,
        reason: `Non-monotonic or non-finite "${refAxisRaw.axisName}" axis prevented interpolation.`,
      };
    }

    const refStart = refMapped.axis[0]!;
    const refEnd = refMapped.axis[refMapped.axis.length - 1]!;
    const candStart = candMapped.axis[0]!;
    const candEnd = candMapped.axis[candMapped.axis.length - 1]!;
    const overlapStart = Math.max(refStart, candStart);
    const overlapEnd = Math.min(refEnd, candEnd);
    const boundaryEps =
      1e-12 * Math.max(1, Math.abs(overlapStart), Math.abs(overlapEnd));

    if (overlapEnd < overlapStart - boundaryEps) {
      return {
        passed: false,
        analysis,
        dataType: reference.dataType,
        absTolerance,
        relTolerance,
        axisName: refAxisRaw.axisName,
        comparedCount: 0,
        failedCount: 0,
        maxAbsError: Number.POSITIVE_INFINITY,
        maxRelError: Number.POSITIVE_INFINITY,
        variables: [],
        missingVariables,
        reason: `Axis "${refAxisRaw.axisName}" ranges do not overlap: reference [${refStart}, ${refEnd}] vs candidate [${candStart}, ${candEnd}].`,
      };
    }

    const useLog = refAxisRaw.useLogInterpolation && candAxisRaw.useLogInterpolation;
    const sampleAxis: number[] = [];
    const sampleRefIndices: number[] = [];
    const sampleCandLeft: number[] = [];
    const sampleCandRight: number[] = [];
    const sampleAlpha: number[] = [];

    let j = 0;
    const candLast = candMapped.axis.length - 1;
    for (let i = 0; i < refMapped.axis.length; i++) {
      const x = refMapped.axis[i]!;
      if (x < overlapStart - boundaryEps || x > overlapEnd + boundaryEps) {
        continue;
      }
      const xClamped = Math.min(candEnd, Math.max(candStart, x));
      while (j + 1 < candMapped.axis.length && candMapped.axis[j + 1]! < xClamped) {
        j++;
      }

      const leftIdx = j;
      const rightIdx = Math.min(candLast, j + 1);
      const x0 = candMapped.axis[leftIdx]!;
      const x1 = candMapped.axis[rightIdx]!;
      let alpha = 0;
      if (rightIdx !== leftIdx && xClamped !== x0) {
        alpha = xClamped === x1 ? 1 : interpolateAlpha(xClamped, x0, x1, useLog);
      }

      sampleAxis.push(x);
      sampleRefIndices.push(refMapped.sourceIndices[i]!);
      sampleCandLeft.push(candMapped.sourceIndices[leftIdx]!);
      sampleCandRight.push(candMapped.sourceIndices[rightIdx]!);
      sampleAlpha.push(alpha);
    }

    if (sampleAxis.length === 0) {
      return {
        passed: false,
        analysis,
        dataType: reference.dataType,
        absTolerance,
        relTolerance,
        axisName: refAxisRaw.axisName,
        overlapRange: [overlapStart, overlapEnd],
        comparedCount: 0,
        failedCount: 0,
        maxAbsError: Number.POSITIVE_INFINITY,
        maxRelError: Number.POSITIVE_INFINITY,
        variables: [],
        missingVariables,
        reason: `No reference samples fell inside overlapping "${refAxisRaw.axisName}" range [${overlapStart}, ${overlapEnd}].`,
      };
    }

    const results: SimulationComparisonVariable[] = [];
    for (const pair of pairs) {
      if (reference.dataType === "real") {
        const refAll = (pair.ref as SpiceRealVariable).values;
        const candAll = (pair.cand as SpiceRealVariable).values;
        const refSampled = new Array<number>(sampleAxis.length);
        const candSampled = new Array<number>(sampleAxis.length);
        for (let k = 0; k < sampleAxis.length; k++) {
          refSampled[k] = refAll[sampleRefIndices[k]!]!;
          const c0 = candAll[sampleCandLeft[k]!]!;
          const c1 = candAll[sampleCandRight[k]!]!;
          const a = sampleAlpha[k]!;
          candSampled[k] = a === 0 ? c0 : a === 1 ? c1 : c0 + a * (c1 - c0);
        }
        results.push(
          comparePointwiseReal(
            pair.name,
            pair.ref.type,
            refSampled,
            candSampled,
            sampleAxis,
            absTolerance,
            relTolerance
          )
        );
      } else {
        const refAll = (pair.ref as SpiceComplexVariable).values;
        const candAll = (pair.cand as SpiceComplexVariable).values;
        const refSampled = new Array<SpiceComplexNumber>(sampleAxis.length);
        const candSampled = new Array<SpiceComplexNumber>(sampleAxis.length);
        for (let k = 0; k < sampleAxis.length; k++) {
          refSampled[k] = refAll[sampleRefIndices[k]!]!;
          const c0 = candAll[sampleCandLeft[k]!]!;
          const c1 = candAll[sampleCandRight[k]!]!;
          const a = sampleAlpha[k]!;
          candSampled[k] =
            a === 0
              ? c0
              : a === 1
                ? c1
                : {
                    real: c0.real + a * (c1.real - c0.real),
                    img: c0.img + a * (c1.img - c0.img),
                  };
        }
        results.push(
          comparePointwiseComplex(
            pair.name,
            pair.ref.type,
            refSampled,
            candSampled,
            sampleAxis,
            absTolerance,
            relTolerance
          )
        );
      }
    }

    let failedCount = 0;
    let maxAbsError = 0;
    let maxRelError = 0;
    for (const entry of results) {
      if (!entry.passed) failedCount++;
      if (entry.maxAbsError > maxAbsError) maxAbsError = entry.maxAbsError;
      if (entry.maxRelError > maxRelError) maxRelError = entry.maxRelError;
    }

    return {
      passed: failedCount === 0 && missingVariables.length === 0,
      analysis,
      dataType: reference.dataType,
      absTolerance,
      relTolerance,
      axisName: refAxisRaw.axisName,
      overlapRange: [overlapStart, overlapEnd],
      comparedCount: results.length,
      failedCount,
      maxAbsError,
      maxRelError,
      variables: results,
      missingVariables,
    };
  }

  // Direct point-by-point comparison (e.g., .op, single-point .dc, or axis-less data)
  const results: SimulationComparisonVariable[] = [];
  for (const pair of pairs) {
    if (reference.dataType === "real") {
      results.push(
        comparePointwiseReal(
          pair.name,
          pair.ref.type,
          (pair.ref as SpiceRealVariable).values,
          (pair.cand as SpiceRealVariable).values,
          undefined,
          absTolerance,
          relTolerance
        )
      );
    } else {
      results.push(
        comparePointwiseComplex(
          pair.name,
          pair.ref.type,
          (pair.ref as SpiceComplexVariable).values,
          (pair.cand as SpiceComplexVariable).values,
          undefined,
          absTolerance,
          relTolerance
        )
      );
    }
  }

  let failedCount = 0;
  let maxAbsError = 0;
  let maxRelError = 0;
  for (const entry of results) {
    if (!entry.passed) failedCount++;
    if (entry.maxAbsError > maxAbsError) maxAbsError = entry.maxAbsError;
    if (entry.maxRelError > maxRelError) maxRelError = entry.maxRelError;
  }

  return {
    passed: failedCount === 0 && missingVariables.length === 0,
    analysis,
    dataType: reference.dataType,
    absTolerance,
    relTolerance,
    comparedCount: results.length,
    failedCount,
    maxAbsError,
    maxRelError,
    variables: results,
    missingVariables,
  };
}
