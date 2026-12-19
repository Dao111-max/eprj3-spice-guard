import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  createLlmProvider,
  isLlmProviderName,
  listLlmProviders,
  LlmProviderError,
  type LlmProviderErrorCode,
} from "../../src/llm/providers/index.js";

const key = randomUUID();
const request = { system: "只返回 JSON", prompt: "请校验", json: true };
const json = (text = "{}") => Response.json({ choices: [{ message: { content: text } }] });
const endpoints = [
  ["deepseek", "DEEPSEEK_API_KEY", "https://api.deepseek.com/v1"],
  ["qwen", "DASHSCOPE_API_KEY", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
  ["glm", "ZHIPU_API_KEY", "https://open.bigmodel.cn/api/paas/v4"],
  ["doubao", "ARK_API_KEY", "https://ark.cn-beijing.volces.com/api/v3"],
  ["kimi", "MOONSHOT_API_KEY", "https://api.moonshot.cn/v1"],
  ["minimax", "MINIMAX_API_KEY", "https://api.minimaxi.com/v1"],
  ["google", "GEMINI_API_KEY", "https://generativelanguage.googleapis.com/v1beta"],
  ["openai", "OPENAI_API_KEY", "https://api.openai.com/v1"],
  ["ollama", "OPENAI_COMPATIBLE_API_KEY", "http://127.0.0.1:11434/v1"],
] as const;

function sanitized(code: LlmProviderErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof LlmProviderError);
    assert.equal(error.code, code);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(key));
    assert.ok(!String(error).includes(key));
    return true;
  };
}

async function checkPayload(captured: Request, base: string, model: string, gemini: boolean) {
  assert.equal(captured.method, "POST");
  assert.equal(captured.redirect, "error");
  assert.ok(!captured.url.includes(key));
  assert.equal(captured.headers.get("content-type"), "application/json");
  const body = await captured.json();
  assert.ok(!JSON.stringify(body).includes(key));
  if (gemini) {
    assert.equal(captured.url, `${base}/models/${model}:generateContent`);
    assert.equal(captured.headers.get("x-goog-api-key"), key);
    assert.equal(captured.headers.get("authorization"), null);
    assert.deepEqual(body, {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: [{ role: "user", parts: [{ text: request.prompt }] }],
      generationConfig: { responseMimeType: "application/json" },
    });
  } else {
    assert.equal(captured.url, `${base}/chat/completions`);
    assert.equal(captured.headers.get("authorization"), `Bearer ${key}`);
    assert.deepEqual(body, {
      model,
      messages: [{ role: "system", content: request.system }, { role: "user", content: request.prompt }],
      response_format: { type: "json_object" },
    });
  }
}

test("L01 provider registry, aliases, auth and both wire formats are checked offline", async () => {
  const meta = listLlmProviders();
  assert.deepEqual(meta.map((item) => item.id), [
    "deepseek", "dashscope", "zhipu", "volcengine", "moonshot",
    "minimax", "gemini", "openai", "openai-compatible",
  ]);
  for (const [index, [name, envKey, base]] of endpoints.entries()) {
    const entry = meta[index]!;
    assert.ok(isLlmProviderName(name) && isLlmProviderName(entry.id));
    assert.equal(entry.apiKeyEnv, envKey);
    assert.equal(entry.baseUrl, base);
    const model = "fixture-1.0";
    let captured: Request | undefined;
    const provider = createLlmProvider({
      provider: name,
      env: { [envKey]: key, [entry.modelEnv]: model },
      fetchImpl: async (input, init) => {
        captured = new Request(input, init);
        return name === "google"
          ? Response.json({ candidates: [{ content: { parts: [{ text: "{" }, { text: "}" }] } }] })
          : json();
      },
    });
    assert.ok(provider.available && provider.hasSecret(key));
    assert.equal(provider.id, entry.id);
    assert.equal(provider.model, model);
    assert.ok(!JSON.stringify(provider).includes(key));
    assert.equal((await provider.complete(request)).text, "{}");
    assert.ok(captured);
    await checkPayload(captured, base, model, name === "google");
  }
});

test("L01 implicit offline never inspects env, missing keys never call fetch", async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; return json(); };
  const env = new Proxy({}, { get: () => assert.fail("offline read environment") });
  for (const provider of [undefined, "offline"]) {
    const client = createLlmProvider({ provider, env, fetchImpl });
    assert.equal(client.available, false);
    await assert.rejects(client.complete(request), sanitized("OFFLINE"));
  }
  for (const { id } of listLlmProviders()) {
    const client = createLlmProvider({ provider: id, env: {}, fetchImpl });
    assert.equal(client.available, false);
    await assert.rejects(client.complete(request), sanitized("MISSING_KEY"));
  }
  assert.equal(requests, 0);
  const keys = { OPENAI_API_KEY: key, ARK_API_KEY: key, OPENAI_COMPATIBLE_API_KEY: key };
  assert.equal(createLlmProvider({ provider: "auto", env: keys, fetchImpl }).id, "volcengine");
  assert.equal(createLlmProvider({ provider: "auto", env: {}, fetchImpl }).available, false);
  assert.equal(createLlmProvider({ provider: "ollama", env: { OPENAI_API_KEY: key }, fetchImpl }).available, false);
});

test("L01 custom endpoint and explicit model override, no key in URLs or metadata", async () => {
  const config = { provider: "openai-compatible", apiKey: key, model: "lab/model:1" };
  let url = "";
  const client = createLlmProvider({
    ...config,
    baseUrl: "http://localhost:8000/api/v1/",
    fetchImpl: async (input) => { url = String(input); return json(); },
  });
  assert.equal(client.model, config.model);
  await client.complete(request);
  assert.equal(url, "http://localhost:8000/api/v1/chat/completions");
  for (const baseUrl of ["http://remote.invalid", `https://${key}@host`, "file:///data", `https://host/?key=${key}`]) {
    assert.throws(() => createLlmProvider({ ...config, baseUrl }), sanitized("INVALID_CONFIG"));
  }
  for (const model of [key, "sk-" + randomUUID(), "lab/sk-" + randomUUID(), "C:/Users"]) {
    assert.throws(() => createLlmProvider({ ...config, model }), sanitized("INVALID_CONFIG"));
  }
  assert.throws(() => createLlmProvider({ ...config, provider: "unknown" }), sanitized("INVALID_CONFIG"));
  assert.throws(() => createLlmProvider({
    provider: "openai", env: { OPENAI_API_KEY: key }, baseUrl: "https://other.invalid",
  }), sanitized("INVALID_CONFIG"));
});

test("L01 rejects credential echo, redacts auth, rate limits, malformed responses and fetch errors", async () => {
  const failures: [typeof fetch, LlmProviderErrorCode][] = [
    [async () => new Response(key, { status: 401 }), "AUTH"],
    [async () => new Response(key, { status: 403 }), "AUTH"],
    [async () => new Response(key, { status: 429 }), "RATE_LIMIT"],
    [async () => new Response(key, { status: 500 }), "HTTP"],
    [async () => { throw new Error(key); }, "NETWORK"],
    [async () => new Response(key), "INVALID_RESPONSE"],
    [async () => Response.json({ error: key }), "INVALID_RESPONSE"],
    [async () => json("Bearer " + key), "INVALID_RESPONSE"],
  ];
  for (const [fetchImpl, code] of failures) {
    const client = createLlmProvider({ provider: "openai", apiKey: key, fetchImpl });
    await assert.rejects(client.complete(request), sanitized(code));
  }
  const client = createLlmProvider({ provider: "openai", apiKey: key, fetchImpl: async () => json() });
  await assert.rejects(client.complete({ ...request, prompt: key }), sanitized("INVALID_CONFIG"));
});

test("L01 timeout includes response parsing, cancellation works even if injected fetch ignores signal", async () => {
  let calls = 0;
  const controller = new AbortController();
  const client = createLlmProvider({
    provider: "google", apiKey: key, timeoutMs: 30, signal: controller.signal,
    fetchImpl: () => { calls++; return new Promise(() => {}); },
  });
  await assert.rejects(client.complete(request), sanitized("TIMEOUT"));
  const pending = client.complete(request);
  controller.abort(new Error(key));
  await assert.rejects(pending, sanitized("ABORTED"));
  await assert.rejects(client.complete(request), sanitized("ABORTED"));
  assert.equal(calls, 2);
  const hangingBody = createLlmProvider({
    provider: "google", apiKey: key, timeoutMs: 30,
    fetchImpl: async () => new Response(new ReadableStream()),
  });
  await assert.rejects(hangingBody.complete(request), sanitized("TIMEOUT"));
});
