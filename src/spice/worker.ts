import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parentPort } from "node:worker_threads";
import { Simulation, type ResultType } from "eecircuit-engine";
import type { SpiceAnalysisKind, SpiceSimulationResult } from "./types.js";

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
 * Installs a minimal idempotent `fetch` shim inside the worker thread for `file://` URLs
 * so `eecircuit-engine` can load local WASM assets without mutating the main thread.
 */
function ensureNodeFileFetch(): void {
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

function isFatalNgspiceError(errors: string[], info: string): boolean {
  const combined = [...errors, info].join("\n");
  return FATAL_NGSPICE_ERROR_PATTERNS.some((pattern) => pattern.test(combined));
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

let sim: Simulation | null = null;
let queue: Promise<void> = Promise.resolve();

function safeGetErrors(instance: Simulation | null): string[] {
  if (!instance) {
    return [];
  }
  try {
    return [...instance.getError()];
  } catch {
    return [];
  }
}

function safeGetInfo(instance: Simulation | null): string {
  if (!instance) {
    return "";
  }
  try {
    return instance.getInfo();
  } catch {
    return "";
  }
}

async function ensureInitialized(): Promise<string> {
  ensureNodeFileFetch();
  if (!sim) {
    sim = new Simulation();
  }
  if (!sim.isInitialized()) {
    await sim.start();
  }
  return sim.getInitInfo();
}

async function handleRequest(request: WorkerRequest): Promise<WorkerResponse> {
  try {
    if (request.type === "init") {
      const initInfo = await ensureInitialized();
      return {
        id: request.id,
        ok: true,
        initInfo,
      };
    }

    const startedAt = performance.now();
    const initInfo = await ensureInitialized();
    const activeSim = sim;
    if (!activeSim) {
      return {
        id: request.id,
        ok: false,
        error: {
          code: "SOLVER_ERROR",
          message: "WASM SPICE instance was not available after initialization.",
          errors: [],
          info: "",
        },
      };
    }

    activeSim.setNetList(request.netlist);
    const raw = await activeSim.runSim();
    const errors = safeGetErrors(activeSim);
    const info = safeGetInfo(activeSim);
    const hasValidShape =
      Array.isArray(raw.data) &&
      raw.data.length === raw.numVariables &&
      raw.numPoints > 0;

    if (!hasValidShape || isFatalNgspiceError(errors, info)) {
      // Resetting clears both Asyncify state and any stale `out.raw` inside MEMFS.
      sim = null;
      const detail =
        errors.length > 0
          ? errors.join(" | ")
          : "ngspice did not produce valid simulation points.";
      return {
        id: request.id,
        ok: false,
        error: {
          code: "SOLVER_ERROR",
          message: `WASM SPICE simulation failed: ${detail}`,
          errors,
          info,
        },
      };
    }

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    const result = mapRawResult(raw, request.analysis, info, errors, durationMs);
    return {
      id: request.id,
      ok: true,
      initInfo,
      result,
    };
  } catch (error) {
    const errors = safeGetErrors(sim);
    const info = safeGetInfo(sim);
    sim = null;
    const message = error instanceof Error ? error.message : String(error);
    return {
      id: request.id,
      ok: false,
      error: {
        code: "SOLVER_ERROR",
        message: `WASM SPICE worker error: ${message}`,
        errors,
        info,
      },
    };
  }
}

if (!parentPort) {
  throw new Error("spice/worker.ts must be executed inside a Node worker_threads Worker.");
}

const port = parentPort;

port.on("message", (message: WorkerRequest) => {
  queue = queue
    .then(async () => {
      const response = await handleRequest(message);
      port.postMessage(response);
    })
    .catch((error) => {
      sim = null;
      const msg = error instanceof Error ? error.message : String(error);
      const fallback: WorkerResponse = {
        id: message.id,
        ok: false,
        error: {
          code: "SOLVER_ERROR",
          message: `WASM SPICE worker error: ${msg}`,
          errors: [],
          info: "",
        },
      };
      port.postMessage(fallback);
    });
});
