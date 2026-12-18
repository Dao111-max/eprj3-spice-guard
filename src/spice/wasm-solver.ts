import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Simulation, type ResultType } from "eecircuit-engine";
import { validateNetlist } from "./netlist.js";
import {
  SpiceSimulationError,
  type SpiceAnalysisKind,
  type SpiceRunOptions,
  type SpiceSimulationResult,
  type SpiceSolver,
  type SpiceSolverErrorCode,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;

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

let fileFetchPatched = false;

/**
 * Installs a minimal idempotent `fetch` shim in Node.js for `file://` URLs so
 * `eecircuit-engine` can load local WASM assets if its runtime fetches via `file://`,
 * while delegating all non-`file://` requests to the original `globalThis.fetch`.
 */
export function ensureNodeFileFetch(): void {
  if (fileFetchPatched || typeof globalThis.fetch !== "function") {
    return;
  }

  const originalFetch = globalThis.fetch.bind(globalThis);
  type FetchInput = Parameters<typeof fetch>[0];
  type FetchInit = Parameters<typeof fetch>[1];
  type ResponseBodyInit = ConstructorParameters<typeof Response>[0];

  globalThis.fetch = (async (input: FetchInput, init?: FetchInit) => {
    const target =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    if (target.startsWith("file://")) {
      const buffer = await readFile(fileURLToPath(target));
      const body = new Uint8Array(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength
      );
      const headers = new Headers();
      if (target.toLowerCase().endsWith(".wasm")) {
        headers.set("content-type", "application/wasm");
      }
      return new Response(body as unknown as ResponseBodyInit, {
        status: 200,
        headers,
      });
    }

    return originalFetch(input, init);
  }) as typeof fetch;

  fileFetchPatched = true;
}

export interface WasmSpiceSolverOptions {
  defaultTimeoutMs?: number;
}

function isFatalNgspiceError(errors: string[], info: string): boolean {
  const combined = [...errors, info].join("\n");
  return FATAL_NGSPICE_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  code: SpiceSolverErrorCode,
  message: string,
  onTimeout: () => void
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new SpiceSimulationError(code, message));
    }, timeoutMs);
    timer.unref();

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function mapRawResult(
  raw: ResultType,
  analysis: SpiceAnalysisKind,
  info: string,
  errors: string[],
  durationMs: number
): SpiceSimulationResult {
  if (raw.dataType === "complex") {
    return {
      header: raw.header,
      analysis,
      numVariables: raw.numVariables,
      numPoints: raw.numPoints,
      variableNames: raw.variableNames,
      dataType: "complex",
      data: raw.data,
      info,
      errors,
      durationMs,
    };
  }

  return {
    header: raw.header,
    analysis,
    numVariables: raw.numVariables,
    numPoints: raw.numPoints,
    variableNames: raw.variableNames,
    dataType: "real",
    data: raw.data,
    info,
    errors,
    durationMs,
  };
}

/**
 * Serialized, timeout-guarded wrapper around `eecircuit-engine`'s WASM ngspice `Simulation`.
 */
export class WasmSpiceSolver implements SpiceSolver {
  private readonly defaultTimeoutMs: number;
  private sim: Simulation | null = null;
  private queue: Promise<void> = Promise.resolve();

  public constructor(options: WasmSpiceSolverOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  public isReady(): boolean {
    return this.sim?.isInitialized() ?? false;
  }

  public getInitInfo(): string {
    return this.sim?.getInitInfo() ?? "";
  }

  /**
   * Drops the underlying WASM simulation instance so the next call starts cleanly.
   */
  public reset(): void {
    this.sim = null;
  }

  public async init(timeoutMs = this.defaultTimeoutMs): Promise<void> {
    ensureNodeFileFetch();
    if (!this.sim) {
      this.sim = new Simulation();
    }
    if (this.sim.isInitialized()) {
      return;
    }

    const activeSim = this.sim;
    await withTimeout(
      activeSim.start(),
      timeoutMs,
      "INIT_TIMEOUT",
      `WASM SPICE initialization timed out after ${timeoutMs} ms.`,
      () => {
        if (this.sim === activeSim) {
          this.sim = null;
        }
      }
    );
  }

  public run(
    netlist: string,
    options: SpiceRunOptions = {}
  ): Promise<SpiceSimulationResult> {
    const validation = validateNetlist(netlist);
    if (!validation.valid) {
      return Promise.reject(
        new SpiceSimulationError(
          "INVALID_NETLIST",
          `Invalid SPICE netlist: ${validation.issues.join(" ")}`,
          { errors: validation.issues }
        )
      );
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const task = this.queue.then(() =>
      this.runExclusive(validation.normalizedNetlist, validation.analysis, timeoutMs)
    );
    // Keep the shared queue alive even if an individual run rejects.
    this.queue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  private async runExclusive(
    normalizedNetlist: string,
    analysis: SpiceAnalysisKind,
    timeoutMs: number
  ): Promise<SpiceSimulationResult> {
    const startedAt = performance.now();
    await this.init(timeoutMs);

    const activeSim = this.sim;
    if (!activeSim) {
      throw new SpiceSimulationError(
        "SOLVER_ERROR",
        "WASM SPICE instance was not available after initialization."
      );
    }

    activeSim.setNetList(normalizedNetlist);

    const rawResult = await withTimeout(
      activeSim.runSim(),
      timeoutMs,
      "RUN_TIMEOUT",
      `WASM SPICE simulation timed out after ${timeoutMs} ms.`,
      () => {
        if (this.sim === activeSim) {
          this.sim = null;
        }
      }
    );

    const errors = [...activeSim.getError()];
    const info = activeSim.getInfo();
    const hasValidShape =
      Array.isArray(rawResult.data) &&
      rawResult.data.length === rawResult.numVariables &&
      rawResult.numPoints > 0;

    if (!hasValidShape || isFatalNgspiceError(errors, info)) {
      // Resetting clears both Asyncify state and any stale `out.raw` inside MEMFS.
      if (this.sim === activeSim) {
        this.sim = null;
      }
      const detail =
        errors.length > 0
          ? errors.join(" | ")
          : "ngspice did not produce valid simulation points.";
      throw new SpiceSimulationError(
        "SOLVER_ERROR",
        `WASM SPICE simulation failed: ${detail}`,
        { errors, info }
      );
    }

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    return mapRawResult(rawResult, analysis, info, errors, durationMs);
  }
}

export function createWasmSpiceSolver(
  options?: WasmSpiceSolverOptions
): WasmSpiceSolver {
  return new WasmSpiceSolver(options);
}
