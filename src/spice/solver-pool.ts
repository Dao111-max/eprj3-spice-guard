import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { detectAnalysisKind } from "./netlist.js";
import {
  SpiceSimulationError,
  type SpiceAnalysisKind,
  type SpiceComplexNumber,
  type SpiceRunOptions,
  type SpiceSimulationResult,
  type SpiceSolver,
  type SpiceVariableKind,
} from "./types.js";

/** Default upper bound on cached simulation entries per SolverPool session. */
export const DEFAULT_MAX_CACHE_ENTRIES = 256;
/** Default approximate memory budget (16 MiB) for compact Float64Array cached results per session. */
export const DEFAULT_MAX_CACHE_BYTES = 16 * 1024 * 1024;

export interface SolverPoolOptions {
  readonly concurrency?: number;
  readonly solverFactory: () => SpiceSolver;
  /**
   * Enables the session-scoped read-only netlist cache for this pool instance.
   * Defaults to `true`.
   */
  readonly enableCache?: boolean;
  /**
   * Maximum number of completed simulation results kept in the session LRU cache.
   * Defaults to `256`.
   */
  readonly maxCacheEntries?: number;
  /**
   * Approximate byte budget for the session LRU cache to prevent RSS bloat on large batches.
   * Defaults to `16 MiB`.
   */
  readonly maxCacheBytes?: number;
}

export interface SolverPoolStats {
  /** Number of actual underlying `solver.run()` invocations (never incremented on cache hits). */
  readonly solverCalls: number;
  /** Number of runs served from the completed cache or deduplicated onto an in-flight run. */
  readonly cacheHits: number;
  /** Number of cache-enabled lookups that missed and triggered an underlying `solver.run()`. */
  readonly cacheMisses: number;
  /** Current number of entries retained in the session LRU cache. */
  readonly cacheEntries: number;
  /** Approximate memory usage in bytes currently retained by the session LRU cache. */
  readonly cacheBytes: number;
  /** Number of LRU evictions performed to stay within entry/byte limits. */
  readonly cacheEvictions: number;
}

interface PoolWaiter {
  readonly resolve: (solver: SpiceSolver) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup?: () => void;
}

interface CompactRealVariable {
  readonly name: string;
  readonly type: SpiceVariableKind;
  readonly values: Float64Array;
}

interface CompactComplexVariable {
  readonly name: string;
  readonly type: SpiceVariableKind;
  /** Interleaved [real0, img0, real1, img1, ...]. */
  readonly interleaved: Float64Array;
}

interface CompactResultBase {
  readonly header: string;
  readonly analysis: SpiceAnalysisKind;
  readonly numVariables: number;
  readonly numPoints: number;
  readonly variableNames: readonly string[];
  readonly info: string;
  readonly errors: readonly string[];
  readonly durationMs: number;
}

type CompactSimulationResult =
  | (CompactResultBase & {
      readonly dataType: "real";
      readonly data: readonly CompactRealVariable[];
    })
  | (CompactResultBase & {
      readonly dataType: "complex";
      readonly data: readonly CompactComplexVariable[];
    });

interface CacheEntry {
  readonly compact: CompactSimulationResult;
  readonly approxBytes: number;
}

interface InFlightOutcome {
  readonly raw: SpiceSimulationResult;
  readonly compact?: CompactSimulationResult;
}

interface InFlightEntry {
  readonly key: string;
  readonly controller: AbortController;
  promise: Promise<InFlightOutcome>;
  readonly rejectDisposedWaiters: Set<(error: Error) => void>;
  activeCallers: number;
  aborted: boolean;
}

/**
 * Computes the smart default concurrency for CLI commands (`analyze`, `fault`, `fix`)
 * when `--concurrency` is not explicitly provided: `min(4, max(1, availableParallelism - 1))`.
 */
export function getDefaultCliConcurrency(): number {
  const cpus = typeof availableParallelism === "function" ? availableParallelism() : 1;
  return Math.min(4, Math.max(1, cpus - 1));
}

/**
 * Computes a deterministic session cache key for a SPICE netlist and solver options.
 * Normalizes BOM and CRLF -> LF, trims trailing blank lines, safely strips line 0 ONLY when
 * it is a SPICE title card of a multi-line netlist (never stripping single-line snippets or
 * lines starting with a SPICE `.` directive), detects the analysis kind, and hashes the
 * canonical body together with all simulation-affecting options (`allowControl`,
 * `allowExternalDirectives`).
 */
export function computeNetlistCacheKey(
  netlist: string,
  options?: Pick<SpiceRunOptions, "allowControl" | "allowExternalDirectives">
): string {
  const lines = netlist
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    if (last === undefined || last.trim() !== "") {
      break;
    }
    lines.pop();
  }

  // Safely strip line 0 SPICE title card only for multi-line netlists whose first line
  // is not a SPICE directive (e.g., `.tran`, `.ac`, `.param`, `.subckt`, `.options`).
  const firstLine = lines[0]?.trimStart() ?? "";
  const shouldStripTitle = lines.length > 1 && !firstLine.startsWith(".");
  const bodyLines = shouldStripTitle ? lines.slice(1) : lines;
  const canonicalBody = bodyLines.join("\n");
  const analysisKind = detectAnalysisKind(netlist);
  const payload =
    `${analysisKind}\n${canonicalBody}\n` +
    `${Boolean(options?.allowControl)}:${Boolean(options?.allowExternalDirectives)}`;
  return createHash("sha256").update(payload).digest("hex");
}

function estimateCompactBytes(result: SpiceSimulationResult): number {
  let bytes =
    128 +
    (result.header.length + result.info.length) * 2 +
    result.variableNames.reduce((sum, name) => sum + 32 + name.length * 2, 0) +
    result.errors.reduce((sum, msg) => sum + 32 + msg.length * 2, 0);

  const bytesPerPoint = result.dataType === "complex" ? 16 : 8;
  for (const variable of result.data) {
    bytes += 64 + variable.name.length * 2 + variable.values.length * bytesPerPoint;
  }
  return bytes;
}

/**
 * Validates that a `SpiceSimulationResult` is structurally complete and finite,
 * and packs numeric arrays into unboxed `Float64Array` buffers to eliminate V8
 * HeapNumber boxing overhead and GC pointer-tracing pressure.
 * Returns `undefined` for abnormal/incomplete/non-finite results (which must never be cached).
 */
function packCompactResult(
  result: SpiceSimulationResult
): { readonly compact: CompactSimulationResult; readonly approxBytes: number } | undefined {
  if (
    !Number.isInteger(result.numPoints) ||
    result.numPoints <= 0 ||
    !Number.isInteger(result.numVariables) ||
    result.numVariables <= 0
  ) {
    return undefined;
  }
  if (!Array.isArray(result.data) || result.data.length !== result.numVariables) {
    return undefined;
  }

  const base: CompactResultBase = {
    header: result.header,
    analysis: result.analysis,
    numVariables: result.numVariables,
    numPoints: result.numPoints,
    variableNames: [...result.variableNames],
    info: result.info,
    errors: [...result.errors],
    durationMs: result.durationMs,
  };

  if (result.dataType === "real") {
    const compactVars: CompactRealVariable[] = [];
    for (const variable of result.data) {
      if (!Array.isArray(variable.values) || variable.values.length !== result.numPoints) {
        return undefined;
      }
      const buf = new Float64Array(result.numPoints);
      for (let i = 0; i < result.numPoints; i++) {
        const val = variable.values[i]!;
        if (!Number.isFinite(val)) {
          return undefined;
        }
        buf[i] = val;
      }
      compactVars.push({ name: variable.name, type: variable.type, values: buf });
    }
    return {
      compact: { ...base, dataType: "real", data: compactVars },
      approxBytes: estimateCompactBytes(result),
    };
  }

  if (result.dataType === "complex") {
    const compactVars: CompactComplexVariable[] = [];
    for (const variable of result.data) {
      if (!Array.isArray(variable.values) || variable.values.length !== result.numPoints) {
        return undefined;
      }
      const buf = new Float64Array(result.numPoints * 2);
      for (let i = 0; i < result.numPoints; i++) {
        const entry = variable.values[i];
        if (!entry || !Number.isFinite(entry.real) || !Number.isFinite(entry.img)) {
          return undefined;
        }
        buf[i * 2] = entry.real;
        buf[i * 2 + 1] = entry.img;
      }
      compactVars.push({ name: variable.name, type: variable.type, interleaved: buf });
    }
    return {
      compact: { ...base, dataType: "complex", data: compactVars },
      approxBytes: estimateCompactBytes(result),
    };
  }

  return undefined;
}

function materializeCompactResult(compact: CompactSimulationResult): SpiceSimulationResult {
  const base = {
    header: compact.header,
    analysis: compact.analysis,
    numVariables: compact.numVariables,
    numPoints: compact.numPoints,
    variableNames: [...compact.variableNames],
    info: compact.info,
    errors: [...compact.errors],
    durationMs: compact.durationMs,
  };
  if (compact.dataType === "real") {
    return {
      ...base,
      dataType: "real",
      data: compact.data.map((variable) => ({
        name: variable.name,
        type: variable.type,
        values: Array.from(variable.values),
      })),
    };
  }
  return {
    ...base,
    dataType: "complex",
    data: compact.data.map((variable) => {
      const count = variable.interleaved.length / 2;
      const values = new Array<SpiceComplexNumber>(count);
      for (let i = 0; i < count; i++) {
        values[i] = {
          real: variable.interleaved[i * 2]!,
          img: variable.interleaved[i * 2 + 1]!,
        };
      }
      return { name: variable.name, type: variable.type, values };
    }),
  };
}

function cloneSimulationResult(result: SpiceSimulationResult): SpiceSimulationResult {
  const base = {
    header: result.header,
    analysis: result.analysis,
    numVariables: result.numVariables,
    numPoints: result.numPoints,
    variableNames: [...result.variableNames],
    info: result.info,
    errors: [...result.errors],
    durationMs: result.durationMs,
  };
  if (result.dataType === "real") {
    return {
      ...base,
      dataType: "real",
      data: result.data.map((variable) => ({
        name: variable.name,
        type: variable.type,
        values: variable.values.slice(),
      })),
    };
  }
  return {
    ...base,
    dataType: "complex",
    data: result.data.map((variable) => ({
      name: variable.name,
      type: variable.type,
      values: variable.values.map((entry) => ({ real: entry.real, img: entry.img })),
    })),
  };
}

/**
 * Shared SPICE solver worker pool with clean waiter cancellation on `dispose()`
 * and a bounded LRU session-scoped read-only deterministic netlist cache
 * backed by compact `Float64Array` storage (per-instance, never process-global).
 */
export class SolverPool {
  private readonly concurrency: number;
  private readonly solverFactory: () => SpiceSolver;
  private readonly enableCache: boolean;
  private readonly maxCacheEntries: number;
  private readonly maxCacheBytes: number;
  private readonly solvers: SpiceSolver[] = [];
  private readonly idle: SpiceSolver[] = [];
  private readonly waiters: PoolWaiter[] = [];
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private disposed = false;
  private solverCalls = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private cacheBytes = 0;
  private cacheEvictions = 0;

  public constructor(options: SolverPoolOptions) {
    const rawConcurrency = options.concurrency ?? 1;
    this.concurrency =
      Number.isFinite(rawConcurrency) && rawConcurrency >= 1 ? Math.floor(rawConcurrency) : 1;
    this.solverFactory = options.solverFactory;
    this.enableCache = options.enableCache ?? true;
    this.maxCacheEntries =
      options.maxCacheEntries !== undefined && Number.isFinite(options.maxCacheEntries)
        ? Math.max(0, Math.floor(options.maxCacheEntries))
        : DEFAULT_MAX_CACHE_ENTRIES;
    this.maxCacheBytes =
      options.maxCacheBytes !== undefined && Number.isFinite(options.maxCacheBytes)
        ? Math.max(0, Math.floor(options.maxCacheBytes))
        : DEFAULT_MAX_CACHE_BYTES;
  }

  public getStats(): SolverPoolStats {
    return {
      solverCalls: this.solverCalls,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      cacheEntries: this.cache.size,
      cacheBytes: this.cacheBytes,
      cacheEvictions: this.cacheEvictions,
    };
  }

  public async acquire(signal?: AbortSignal): Promise<SpiceSolver> {
    if (this.disposed) {
      throw new SpiceSimulationError("CANCELLED", "SolverPool has already been disposed.");
    }
    if (signal?.aborted) {
      throw new SpiceSimulationError(
        "CANCELLED",
        "SolverPool acquire cancelled via AbortSignal."
      );
    }

    const available = this.idle.pop();
    if (available !== undefined) {
      return available;
    }

    if (this.solvers.length < this.concurrency) {
      const created = this.solverFactory();
      this.solvers.push(created);
      return created;
    }

    return new Promise<SpiceSolver>((resolveWaiter, rejectWaiter) => {
      const waiter: PoolWaiter = {
        resolve: resolveWaiter,
        reject: rejectWaiter,
        ...(signal !== undefined
          ? {
              cleanup: () => {
                signal.removeEventListener("abort", onAbort);
              },
            }
          : {}),
      };

      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        waiter.cleanup?.();
        rejectWaiter(
          new SpiceSimulationError(
            "CANCELLED",
            "SolverPool acquire cancelled via AbortSignal."
          )
        );
      };

      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  public release(solver: SpiceSolver): void {
    if (this.disposed) {
      return;
    }
    const nextWaiter = this.waiters.shift();
    if (nextWaiter !== undefined) {
      nextWaiter.cleanup?.();
      nextWaiter.resolve(solver);
    } else {
      this.idle.push(solver);
    }
  }

  public async run(
    netlist: string,
    options?: SpiceRunOptions
  ): Promise<SpiceSimulationResult> {
    if (this.disposed) {
      throw new SpiceSimulationError("CANCELLED", "SolverPool has already been disposed.");
    }
    if (options?.signal?.aborted) {
      throw new SpiceSimulationError("CANCELLED", "Simulation cancelled via AbortSignal.");
    }

    if (!this.enableCache) {
      return this.runUncached(netlist, options);
    }

    const key = computeNetlistCacheKey(netlist, options);
    const cached = this.getFromCache(key);
    if (cached !== undefined) {
      this.cacheHits += 1;
      return materializeCompactResult(cached);
    }

    const existing = this.inFlight.get(key);
    if (existing !== undefined && !existing.aborted) {
      existing.activeCallers += 1;
      return this.awaitInFlight(existing, true, options?.signal);
    }

    const controller = new AbortController();
    const entry: InFlightEntry = {
      key,
      controller,
      promise: undefined as unknown as Promise<InFlightOutcome>,
      rejectDisposedWaiters: new Set(),
      activeCallers: 1,
      aborted: false,
    };
    this.inFlight.set(key, entry);
    entry.promise = this.executeAndCache(entry, netlist, options);
    entry.promise.catch(() => {
      // Absorb detached rejections when callers abort early or the pool is disposed.
    });
    return this.awaitInFlight(entry, false, options?.signal);
  }

  public async dispose(): Promise<void> {
    this.disposed = true;

    const pendingWaiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of pendingWaiters) {
      waiter.cleanup?.();
      waiter.reject(
        new SpiceSimulationError(
          "CANCELLED",
          "SolverPool was disposed while waiting for an available solver."
        )
      );
    }

    const activeEntries = [...this.inFlight.values()];
    this.inFlight.clear();
    this.cache.clear();
    this.cacheBytes = 0;
    for (const entry of activeEntries) {
      entry.aborted = true;
      entry.controller.abort();
      const disposeError = new SpiceSimulationError(
        "CANCELLED",
        "SolverPool was disposed while simulation was in progress."
      );
      for (const rejectWaiter of [...entry.rejectDisposedWaiters]) {
        rejectWaiter(disposeError);
      }
      entry.rejectDisposedWaiters.clear();
    }

    const toDispose = [...this.solvers];
    this.solvers.length = 0;
    this.idle.length = 0;
    await Promise.allSettled(toDispose.map((solver) => solver.dispose()));
  }

  private getFromCache(key: string): CompactSimulationResult | undefined {
    const entry = this.cache.get(key);
    if (entry === undefined) {
      return undefined;
    }
    // Refresh recency for LRU ordering
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.compact;
  }

  private putInCache(key: string, entry: CacheEntry): void {
    if (this.maxCacheEntries <= 0 || this.maxCacheBytes <= 0) {
      return;
    }
    if (entry.approxBytes > this.maxCacheBytes) {
      return;
    }
    const existing = this.cache.get(key);
    if (existing !== undefined) {
      this.cacheBytes -= existing.approxBytes;
      this.cache.delete(key);
    }
    while (
      this.cache.size > 0 &&
      (this.cache.size >= this.maxCacheEntries ||
        this.cacheBytes + entry.approxBytes > this.maxCacheBytes)
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest !== undefined) {
        this.cacheBytes -= oldest.approxBytes;
      }
      this.cacheEvictions += 1;
    }
    this.cache.set(key, entry);
    this.cacheBytes += entry.approxBytes;
  }

  private async runUncached(
    netlist: string,
    options?: SpiceRunOptions
  ): Promise<SpiceSimulationResult> {
    const solver = await this.acquire(options?.signal);
    try {
      if (this.disposed || options?.signal?.aborted) {
        throw new SpiceSimulationError(
          "CANCELLED",
          "Simulation cancelled before solver execution."
        );
      }
      this.solverCalls += 1;
      return await solver.run(netlist, options);
    } finally {
      this.release(solver);
    }
  }

  private async executeAndCache(
    entry: InFlightEntry,
    netlist: string,
    options?: SpiceRunOptions
  ): Promise<InFlightOutcome> {
    let solver: SpiceSolver | undefined;
    try {
      solver = await this.acquire(entry.controller.signal);
      if (this.disposed || entry.aborted || entry.controller.signal.aborted) {
        throw new SpiceSimulationError(
          "CANCELLED",
          "Simulation cancelled before solver execution."
        );
      }
      this.solverCalls += 1;
      this.cacheMisses += 1;
      const runOptions: SpiceRunOptions = {
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.allowControl !== undefined ? { allowControl: options.allowControl } : {}),
        ...(options?.allowExternalDirectives !== undefined
          ? { allowExternalDirectives: options.allowExternalDirectives }
          : {}),
        signal: entry.controller.signal,
      };
      const rawResult = await solver.run(netlist, runOptions);
      if (this.disposed || entry.aborted || entry.controller.signal.aborted) {
        throw new SpiceSimulationError(
          "CANCELLED",
          "Simulation cancelled after solver execution."
        );
      }
      const packed = packCompactResult(rawResult);
      if (packed !== undefined) {
        this.putInCache(entry.key, packed);
        return { raw: rawResult, compact: packed.compact };
      }
      return { raw: rawResult };
    } finally {
      if (this.inFlight.get(entry.key) === entry) {
        this.inFlight.delete(entry.key);
      }
      if (solver !== undefined) {
        this.release(solver);
      }
    }
  }

  private awaitInFlight(
    entry: InFlightEntry,
    isCoalesced: boolean,
    signal?: AbortSignal
  ): Promise<SpiceSimulationResult> {
    return new Promise<SpiceSimulationResult>((resolveResult, rejectResult) => {
      let settled = false;

      const detach = (): void => {
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
        entry.rejectDisposedWaiters.delete(onDisposeReject);
      };

      const finishError = (error: unknown, callerAborted: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        detach();
        if (callerAborted) {
          entry.activeCallers = Math.max(0, entry.activeCallers - 1);
          if (entry.activeCallers === 0) {
            entry.aborted = true;
            if (this.inFlight.get(entry.key) === entry) {
              this.inFlight.delete(entry.key);
            }
            entry.controller.abort();
          }
        }
        rejectResult(error);
      };

      const onAbort = (): void => {
        finishError(
          new SpiceSimulationError("CANCELLED", "Simulation cancelled via AbortSignal."),
          true
        );
      };

      const onDisposeReject = (error: Error): void => {
        finishError(error, false);
      };

      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      entry.rejectDisposedWaiters.add(onDisposeReject);

      entry.promise.then(
        (outcome) => {
          if (settled) {
            return;
          }
          settled = true;
          detach();
          if (isCoalesced) {
            this.cacheHits += 1;
            resolveResult(
              outcome.compact !== undefined
                ? materializeCompactResult(outcome.compact)
                : cloneSimulationResult(outcome.raw)
            );
          } else {
            // The compact cache entry already copied all buffers away from `outcome.raw`,
            // so returning `outcome.raw` directly to the initiating caller avoids redundant
            // re-materialization on cache misses while preserving strict cache isolation.
            resolveResult(outcome.raw);
          }
        },
        (error: unknown) => {
          finishError(error, false);
        }
      );
    });
  }
}
