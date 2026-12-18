import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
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

const ALLOWED_WORKER_FLAGS_WITH_VALUE = new Set([
  "--require",
  "-r",
  "--import",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
]);

type WorkerRequest =
  | { id: number; type: "init" }
  | { id: number; type: "run"; netlist: string; analysis: SpiceAnalysisKind };

type WorkerResponse =
  | { id: number; ok: true; initInfo: string; result?: SpiceSimulationResult }
  | {
      id: number;
      ok: false;
      error: {
        code: "SOLVER_ERROR";
        message: string;
        errors: string[];
        info: string;
      };
    };

export interface WasmSpiceSolverOptions {
  defaultTimeoutMs?: number;
}

function filterWorkerExecArgv(execArgv: readonly string[]): string[] {
  const filtered: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === undefined) {
      continue;
    }

    if (ALLOWED_WORKER_FLAGS_WITH_VALUE.has(arg)) {
      const value = execArgv[i + 1];
      if (value !== undefined) {
        filtered.push(arg, value);
        i++;
      }
      continue;
    }

    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0 && ALLOWED_WORKER_FLAGS_WITH_VALUE.has(arg.slice(0, eqIndex))) {
      filtered.push(arg);
    }
  }
  return filtered;
}

type ResolvedWorkerTarget =
  | { kind: "url"; url: URL; execArgv: string[] }
  | { kind: "eval"; code: string; execArgv: string[] };

function resolveTsxEsmApiUrl(): string | null {
  const meta = import.meta as ImportMeta & {
    resolve?: (specifier: string, parent?: string | URL) => string;
  };
  if (typeof meta.resolve !== "function") {
    return null;
  }

  try {
    // Keep the specifier dynamic so tsup never treats dev-only tsx as a bundled runtime dependency.
    const specifier = ["tsx", "esm", "api"].join("/");
    return meta.resolve(specifier);
  } catch {
    return null;
  }
}

function buildTsxWorkerBootstrap(tsxEsmApiUrl: string, workerUrl: URL): string {
  return [
    "(async () => {",
    `  const { register } = await import(${JSON.stringify(tsxEsmApiUrl)});`,
    "  register();",
    `  await import(${JSON.stringify(workerUrl.href)});`,
    "})().catch((error) => {",
    "  setImmediate(() => {",
    "    throw error;",
    "  });",
    "});",
  ].join("\n");
}

function resolveWorkerEntry(): ResolvedWorkerTarget {
  const currentFile = fileURLToPath(import.meta.url);
  if (currentFile.endsWith(".ts") || currentFile.endsWith(".mts")) {
    const tsWorkerUrl = new URL("./worker.ts", import.meta.url);
    if (existsSync(tsWorkerUrl)) {
      const tsxEsmApiUrl = resolveTsxEsmApiUrl();
      if (tsxEsmApiUrl) {
        return {
          kind: "eval",
          code: buildTsxWorkerBootstrap(tsxEsmApiUrl, tsWorkerUrl),
          execArgv: [],
        };
      }
      return {
        kind: "url",
        url: tsWorkerUrl,
        execArgv: filterWorkerExecArgv(process.execArgv),
      };
    }
  }

  const siblingJsUrl = new URL("./worker.js", import.meta.url);
  if (existsSync(siblingJsUrl)) {
    return {
      kind: "url",
      url: siblingJsUrl,
      execArgv: [],
    };
  }

  return {
    kind: "url",
    url: new URL("./spice/worker.js", import.meta.url),
    execArgv: [],
  };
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
    `WASM SPICE simulation cancelled${detail}`,
    reason !== undefined ? { cause: reason } : undefined
  );
}

/**
 * Serialized, timeout- and abort-guarded `worker_threads` wrapper around
 * `eecircuit-engine`'s WASM ngspice `Simulation`.
 */
export class WasmSpiceSolver implements SpiceSolver {
  private readonly defaultTimeoutMs: number;
  private worker: Worker | null = null;
  private initialized = false;
  private initInfo = "";
  private nextRequestId = 1;
  private queue: Promise<void> = Promise.resolve();
  private terminationPromise: Promise<void> | null = null;

  public constructor(options: WasmSpiceSolverOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  public isReady(): boolean {
    return this.worker !== null && this.initialized;
  }

  public getInitInfo(): string {
    return this.initInfo;
  }

  /**
   * Drops the underlying worker thread so the next call starts with a fresh WASM instance.
   */
  public reset(): void {
    void this.terminateWorker();
  }

  /**
   * Terminates the underlying worker thread and resets solver state.
   */
  public async dispose(): Promise<void> {
    await this.terminateWorker();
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

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn);
    // Keep the shared queue alive even if an individual run rejects.
    this.queue = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  private async terminateWorker(): Promise<void> {
    const activeWorker = this.worker;
    this.worker = null;
    this.initialized = false;
    this.initInfo = "";

    if (activeWorker) {
      activeWorker.unref();
      const pending = activeWorker
        .terminate()
        .then(() => undefined)
        .catch(() => undefined);
      this.terminationPromise = pending;
      try {
        await pending;
      } finally {
        if (this.terminationPromise === pending) {
          this.terminationPromise = null;
        }
      }
      return;
    }

    if (this.terminationPromise) {
      await this.terminationPromise;
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker;
    }

    const entry = resolveWorkerEntry();
    const worker =
      entry.kind === "eval"
        ? new Worker(entry.code, {
            eval: true,
            execArgv: entry.execArgv,
          })
        : new Worker(entry.url, {
            execArgv: entry.execArgv,
          });
    worker.unref();

    // Prevent unhandled worker error crashes while idle between requests.
    worker.on("error", () => {
      if (this.worker === worker) {
        this.worker = null;
        this.initialized = false;
        this.initInfo = "";
      }
    });
    worker.on("exit", () => {
      if (this.worker === worker) {
        this.worker = null;
        this.initialized = false;
        this.initInfo = "";
      }
    });

    this.worker = worker;
    return worker;
  }

  private async sendWorkerRequest(
    request: WorkerRequest,
    timeoutMs: number,
    timeoutCode: SpiceSolverErrorCode,
    timeoutMessage: string,
    signal?: AbortSignal
  ): Promise<Extract<WorkerResponse, { ok: true }>> {
    if (signal?.aborted) {
      throw createCancelledError(signal.reason);
    }

    if (this.terminationPromise) {
      await this.terminationPromise;
    }

    const worker = this.ensureWorker();
    const requestId = request.id;

    return new Promise<Extract<WorkerResponse, { ok: true }>>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        worker.unref();
      };

      const failAndTerminate = (error: SpiceSimulationError) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        void this.terminateWorker().finally(() => {
          reject(error);
        });
      };

      const onMessage = (message: unknown) => {
        if (settled || !message || typeof message !== "object") {
          return;
        }
        const candidate = message as Partial<WorkerResponse>;
        if (candidate.id !== requestId) {
          return;
        }

        if (candidate.ok === true) {
          settled = true;
          cleanup();
          resolve(candidate as Extract<WorkerResponse, { ok: true }>);
          return;
        }

        if (candidate.ok === false && candidate.error) {
          failAndTerminate(
            new SpiceSimulationError(candidate.error.code, candidate.error.message, {
              errors: candidate.error.errors,
              info: candidate.error.info,
            })
          );
        }
      };

      const onError = (err: Error) => {
        failAndTerminate(
          new SpiceSimulationError(
            "SOLVER_ERROR",
            `WASM SPICE worker crashed: ${err.message}`,
            { cause: err }
          )
        );
      };

      const onExit = (code: number) => {
        failAndTerminate(
          new SpiceSimulationError(
            "SOLVER_ERROR",
            `WASM SPICE worker exited unexpectedly with code ${code}.`
          )
        );
      };

      const onAbort = () => {
        failAndTerminate(createCancelledError(signal?.reason));
      };

      worker.ref();
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          failAndTerminate(new SpiceSimulationError(timeoutCode, timeoutMessage));
        }, timeoutMs);
        timer.unref();
      }

      try {
        worker.postMessage(request);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failAndTerminate(
          new SpiceSimulationError(
            "SOLVER_ERROR",
            `Failed to post request to WASM SPICE worker: ${message}`,
            { cause: err }
          )
        );
      }
    });
  }

  private async initExclusive(
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      throw createCancelledError(signal.reason);
    }

    if (this.worker && this.initialized) {
      return;
    }

    const requestId = this.nextRequestId++;
    const response = await this.sendWorkerRequest(
      { id: requestId, type: "init" },
      timeoutMs,
      "INIT_TIMEOUT",
      `WASM SPICE initialization timed out after ${timeoutMs} ms.`,
      signal
    );

    this.initialized = true;
    this.initInfo = response.initInfo;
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

    if (!this.worker || !this.initialized) {
      await this.initExclusive(timeoutMs, signal);
    }

    if (signal?.aborted) {
      throw createCancelledError(signal.reason);
    }

    const requestId = this.nextRequestId++;
    const response = await this.sendWorkerRequest(
      {
        id: requestId,
        type: "run",
        netlist: normalizedNetlist,
        analysis,
      },
      timeoutMs,
      "RUN_TIMEOUT",
      `WASM SPICE simulation timed out after ${timeoutMs} ms.`,
      signal
    );

    this.initialized = true;
    this.initInfo = response.initInfo;

    if (!response.result) {
      await this.terminateWorker();
      throw new SpiceSimulationError(
        "SOLVER_ERROR",
        "WASM SPICE worker returned an empty simulation result."
      );
    }

    return response.result;
  }
}

export function createWasmSpiceSolver(
  options?: WasmSpiceSolverOptions
): WasmSpiceSolver {
  return new WasmSpiceSolver(options);
}
