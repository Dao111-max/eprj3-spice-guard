import {
  createLlmProvider, LlmProviderError, type LlmProvider, type LlmProviderConfig,
} from "./providers/index.js";
import type { LlmRunInfo } from "./fallback.js";

export function failureCode(error: unknown): string {
  return error instanceof LlmProviderError ? error.code : "INVALID_RESPONSE";
}

export function selectProvider(config: LlmProviderConfig): LlmProvider | undefined {
  try {
    return createLlmProvider(config);
  } catch (error) {
    if (error instanceof LlmProviderError) return undefined;
    throw error;
  }
}

export function runInfo(provider: LlmProvider | undefined, attempts = 0, reason?: string): LlmRunInfo {
  const fallbackReason = reason ?? (!provider ? "INVALID_CONFIG"
    : provider.id === "offline" ? "OFFLINE" : !provider.available ? "MISSING_KEY" : undefined);
  return {
    provider: provider?.id ?? "offline", model: provider?.model ?? "offline", attempts,
    mode: fallbackReason ? "offline-fallback" : "llm",
    fallbackReason,
  };
}

export function decodeJson(text: string): unknown {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text.trim());
  try {
    return JSON.parse(fenced?.[1] ?? text.trim());
  } catch {
    return undefined;
  }
}

export function isPrivate(text: string): boolean {
  if (/(?:[a-z]:[\\/]|[\\/]{2}|\/(?:home|users|root|var|tmp|mnt)\/|[^\s]+@[^\s]+|(?:sk-|AIza)[\w-]{12,})/i.test(text)) return true;
  const words = text.toLowerCase().split(/[^\p{L}\d]+/u);
  return [process.env.USERNAME, process.env.USER].some((name) =>
    name && name.length > 1 && (words.includes(name.toLowerCase()) || text === name));
}
