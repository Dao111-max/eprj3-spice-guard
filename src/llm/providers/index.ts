const presets = [
  ["deepseek", "DEEPSEEK", "https://api.deepseek.com/v1", "deepseek-chat", []],
  ["dashscope", "DASHSCOPE", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus", ["qwen"]],
  ["zhipu", "ZHIPU", "https://open.bigmodel.cn/api/paas/v4", "glm-4-flash", ["glm"]],
  ["volcengine", "ARK", "https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-1-6-250615", ["doubao"]],
  ["moonshot", "MOONSHOT", "https://api.moonshot.cn/v1", "moonshot-v1-8k", ["kimi"]],
  ["minimax", "MINIMAX", "https://api.minimaxi.com/v1", "MiniMax-M2", []],
  ["gemini", "GEMINI", "https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-flash", ["google"]],
  ["openai", "OPENAI", "https://api.openai.com/v1", "gpt-4o-mini", []],
  ["openai-compatible", "OPENAI_COMPATIBLE", "http://127.0.0.1:11434/v1", "qwen2.5", ["ollama"]],
] as const;

export type LlmProviderId = (typeof presets)[number][0];

export interface LlmProviderMeta {
  readonly id: LlmProviderId;
  readonly aliases: readonly string[];
  readonly apiKeyEnv: string;
  readonly modelEnv: string;
  readonly model: string;
  readonly baseUrl: string;
}

export interface LlmProviderConfig {
  readonly provider?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

export interface LlmCompletionRequest {
  readonly system: string;
  readonly prompt: string;
  readonly json?: boolean;
}

export interface LlmCompletionResponse {
  readonly text: string;
}

export interface LlmProvider {
  readonly id: LlmProviderId | "offline";
  readonly model: string;
  readonly available: boolean;
  hasSecret(text: string): boolean;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export type LlmProviderErrorCode =
  | "OFFLINE" | "MISSING_KEY" | "INVALID_CONFIG"
  | "AUTH" | "RATE_LIMIT" | "HTTP" | "TIMEOUT" | "ABORTED" | "NETWORK" | "INVALID_RESPONSE";

/** Only stable codes cross the adapter boundary. Never expose raw fetch errors or bodies. */
export class LlmProviderError extends Error {
  constructor(public readonly code: LlmProviderErrorCode) {
    super(code);
    this.name = "LlmProviderError";
  }
}

export function listLlmProviders(): readonly LlmProviderMeta[] {
  return presets.map(([id, prefix, baseUrl, model, aliases]) => ({
    id, baseUrl, model, aliases: [...aliases], apiKeyEnv: prefix + "_API_KEY", modelEnv: prefix + "_MODEL",
  }));
}

function lookup(name: string): LlmProviderMeta | undefined {
  return listLlmProviders().find((meta) => meta.id === name || meta.aliases.includes(name));
}

export function isLlmProviderName(name: string): boolean {
  const id = name.trim().toLowerCase();
  return id === "auto" || id === "offline" || lookup(id) !== undefined;
}

function select(config: LlmProviderConfig): LlmProviderMeta | undefined {
  const name = config.provider?.trim().toLowerCase() ?? "offline";
  if (name === "offline") return undefined;
  if (name === "auto") {
    // A bare token cannot safely be associated with any vendor.
    if (config.apiKey !== undefined) throw new LlmProviderError("INVALID_CONFIG");
    const env = config.env ?? process.env;
    return listLlmProviders().find((meta) => meta.id !== "openai-compatible" && env[meta.apiKeyEnv]?.trim());
  }
  const meta = lookup(name);
  if (!meta) throw new LlmProviderError("INVALID_CONFIG");
  return meta;
}

function checkedBaseUrl(meta: LlmProviderMeta, base: string): string {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new LlmProviderError("INVALID_CONFIG");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const secure = url.protocol === "https:" || (url.protocol === "http:" && loopback);
  const trusted = meta.id === "openai-compatible" || url.origin === new URL(meta.baseUrl).origin;
  if (!secure || !trusted || url.username || url.password || /[?#]/.test(base)) {
    throw new LlmProviderError("INVALID_CONFIG");
  }
  return url.href.replace(/\/+$/, "");
}

interface Connection {
  readonly gemini: boolean;
  readonly url: string;
  readonly model: string;
  readonly key: string;
}

function buildPayload(conn: Connection, request: LlmCompletionRequest): object {
  const { system, prompt, json } = request;
  if (conn.gemini) {
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      ...(json ? { generationConfig: { responseMimeType: "application/json" } } : {}),
    };
  }
  return {
    model: conn.model,
    messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
    ...(json ? { response_format: { type: "json_object" } } : {}),
  };
}

interface CompletionEnvelope {
  readonly candidates?: { content?: { parts?: { text?: unknown; thought?: boolean }[] } }[];
  readonly choices?: { message?: { content?: unknown } }[];
}

async function parseResponse(response: Response, conn: Connection): Promise<LlmCompletionResponse> {
  if (response.status === 401 || response.status === 403) throw new LlmProviderError("AUTH");
  if (response.status === 429) throw new LlmProviderError("RATE_LIMIT");
  if (!response.ok) throw new LlmProviderError("HTTP");
  try {
    const data = await response.json() as CompletionEnvelope;
    const text = conn.gemini
      ? data.candidates?.[0]?.content?.parts?.filter((part) => !part.thought && typeof part.text === "string")
          .map((part) => part.text).join("")
      : data.choices?.[0]?.message?.content;
    if (typeof text === "string" && text.trim() && !text.includes(conn.key)) {
      return { text };
    }
  } catch {
    // JSON parser messages can include excerpts from the private response.
    throw new LlmProviderError("INVALID_RESPONSE");
  }
  throw new LlmProviderError("INVALID_RESPONSE");
}

async function send(
  conn: Connection, request: LlmCompletionRequest, fetchImpl: typeof fetch, signal: AbortSignal
): Promise<LlmCompletionResponse> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (conn.gemini) headers["x-goog-api-key"] = conn.key;
  else headers.authorization = "Bearer " + conn.key;
  let response: Response;
  try {
    response = await fetchImpl(conn.url, {
      method: "POST", headers, body: JSON.stringify(buildPayload(conn, request)), signal, redirect: "error",
    });
  } catch {
    throw new LlmProviderError("NETWORK");
  }
  return parseResponse(response, conn);
}

async function withDeadline(
  conn: Connection, request: LlmCompletionRequest, config: LlmProviderConfig
): Promise<LlmCompletionResponse> {
  const { signal, timeoutMs = 30_000, fetchImpl = fetch } = config;
  if (signal?.aborted) throw new LlmProviderError("ABORTED");
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new LlmProviderError("INVALID_CONFIG");
  }
  // Race the entire response, including JSON decoding, even with a non-cooperative fetch mock.
  const controller = new AbortController();
  const cancel = () => controller.abort("ABORTED");
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort("TIMEOUT"), timeoutMs);
  const cancelled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new LlmProviderError(controller.signal.reason)));
  });
  try {
    return await Promise.race([send(conn, request, fetchImpl, controller.signal), cancelled]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function createLlmProvider(config: LlmProviderConfig = {}): LlmProvider {
  const meta = select(config);
  if (!meta) {
    return {
      id: "offline", model: "offline", available: false,
      hasSecret: () => false,
      async complete() { throw new LlmProviderError("OFFLINE"); },
    };
  }
  const env = config.env ?? process.env;
  const key = (config.apiKey ?? env[meta.apiKeyEnv] ?? "").trim();
  const hasSecret = (text: string) => key.length > 0 && text.includes(key);
  const model = config.model ?? (env[meta.modelEnv]?.trim() || meta.model);
  if (model.length > 160 || !/^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)?$/i.test(model)
    || /(?:^|\/)(?:sk-|AIza|Bearer:)|^[a-z]:\//i.test(model) || hasSecret(model)) {
    throw new LlmProviderError("INVALID_CONFIG");
  }
  const base = checkedBaseUrl(meta, config.baseUrl ?? meta.baseUrl);
  const gemini = meta.id === "gemini";
  const path = gemini ? "/models/" + encodeURIComponent(model) + ":generateContent" : "/chat/completions";
  const conn = { gemini, url: base + path, key, model };
  return {
    id: meta.id, model, available: !!key, hasSecret,
    async complete(request) {
      if (!key) throw new LlmProviderError("MISSING_KEY");
      if (hasSecret(conn.url) || hasSecret(request.system) || hasSecret(request.prompt)) {
        throw new LlmProviderError("INVALID_CONFIG");
      }
      return withDeadline(conn, request, config);
    },
  };
}
