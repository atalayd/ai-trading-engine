// Local LLM wiring — thin helpers for cockpit-local AI calls.
// Resolution order: SettingsStore → process.env → default.
// Used by the Backtest Lab judge and cockpit chat agent.
// Never sends raw bars — only computed metrics.
import { callLlmRaw, extractJson, type AiProvider, MODEL_OPTIONS } from "../../llm.js";
import { computeCostUsd } from "../../cost.js";

const MIMO_DEFAULT_BASE_URL = "https://token-plan-sgp.xiaomimimo.com/v1";
const MIMO_DEFAULT_MODEL = "mimo-v2.5-pro";

/** SettingsStore reference — set by initLocalLlm() from the cockpit. */
let _settingsStore: { getSecret(key: string): string | null; get(key: string): string | null } | null = null;

/** Initialize the local LLM helpers with a SettingsStore for key resolution. */
export function initLocalLlm(settingsStore: { getSecret(key: string): string | null; get(key: string): string | null }): void {
  _settingsStore = settingsStore;
}

/** Resolve API key: SettingsStore → env for a given provider. */
export function getLocalAiKey(provider: AiProvider): string | null {
  const settingsKeys: Record<AiProvider, string> = {
    anthropic: "ai.key.anthropic",
    openai: "ai.key.openai",
    gemini: "ai.key.gemini",
    openrouter: "ai.key.openrouter",
    deepseek: "ai.key.deepseek",
    mimo: "ai.key.mimo",
    custom: "ai.key.custom",
  };
  const envMap: Record<AiProvider, string> = {
    anthropic: "ANTHROPIC_API_KEY",
    openai: "OPENAI_API_KEY",
    gemini: "GOOGLE_API_KEY",
    openrouter: "OPENROUTER_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    mimo: "MIMO_API_KEY",
    custom: "CUSTOM_LLM_API_KEY",
  };
  // SettingsStore first, then env
  if (_settingsStore) {
    const stored = _settingsStore.getSecret(settingsKeys[provider]);
    if (stored) return stored;
  }
  return process.env[envMap[provider]] ?? null;
}

/** Get the configured MiMo base URL: SettingsStore → env → default. */
export function getMimoBaseUrl(): string {
  if (_settingsStore) {
    const stored = _settingsStore.get("ai.mimo.baseUrl");
    if (stored) return stored;
  }
  return process.env["MIMO_BASE_URL"] ?? MIMO_DEFAULT_BASE_URL;
}

/** Get the configured MiMo model: SettingsStore → env → default. */
export function getMimoModel(): string {
  if (_settingsStore) {
    const stored = _settingsStore.get("ai.mimo.model");
    if (stored) return stored;
  }
  return process.env["MIMO_MODEL"] ?? MIMO_DEFAULT_MODEL;
}

/** Get the configured custom/LLM Studio base URL: SettingsStore → env → default. */
export function getCustomBaseUrl(): string {
  if (_settingsStore) {
    const stored = _settingsStore.get("ai.custom.baseUrl");
    if (stored) return stored;
  }
  return process.env["CUSTOM_LLM_BASE_URL"] ?? "http://localhost:1234/v1";
}

/** Get the configured custom/LLM Studio model: SettingsStore → env → default. */
export function getCustomModel(): string {
  if (_settingsStore) {
    const stored = _settingsStore.get("ai.custom.model");
    if (stored) return stored;
  }
  return process.env["CUSTOM_LLM_MODEL"] ?? "local-model";
}

/** Get the default model for any provider (recommended first, then first available). */
export function getDefaultModelForProvider(provider: AiProvider): string {
  if (provider === "mimo") return getMimoModel();
  if (provider === "custom") return getCustomModel();
  const recommended = MODEL_OPTIONS.find(m => m.provider === provider && m.recommended);
  return recommended?.model ?? MODEL_OPTIONS.find(m => m.provider === provider)?.model ?? "";
}

export interface AskMimoResult {
  raw: string;
  parsed: unknown;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/**
 * Ask MiMo — structured JSON output (for judge/research roles).
 * Parses the response as JSON.
 */
export async function askMimo(
  systemPrompt: string,
  userPrompt: string,
  opts?: { maxTokens?: number },
): Promise<AskMimoResult> {
  const apiKey = getLocalAiKey("mimo");
  if (!apiKey) throw new Error("MIMO_API_KEY not set in environment");

  const model = getMimoModel();
  const maxTokens = opts?.maxTokens ?? 800;

  const result = await callLlmRaw({
    systemPrompt,
    userPrompt,
    provider: "mimo",
    model,
    apiKey,
    maxTokens,
    baseUrl: getMimoBaseUrl(),
  });

  const parsed = extractJson(result.raw);
  const costUsd = computeCostUsd(model, result.tokensIn, result.tokensOut);

  return {
    raw: result.raw,
    parsed,
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
    costUsd,
  };
}

/**
 * Ask MiMo — plain text chat (no JSON parsing).
 * Used by /api/chat for conversational responses.
 */
export async function askMimoText(
  systemPrompt: string,
  userPrompt: string,
  opts?: { maxTokens?: number },
): Promise<AskMimoResult> {
  const apiKey = getLocalAiKey("mimo");
  if (!apiKey) throw new Error("MIMO_API_KEY not set in environment");

  const model = getMimoModel();
  const maxTokens = opts?.maxTokens ?? 800;

  const result = await callLlmRaw({
    systemPrompt,
    userPrompt,
    provider: "mimo",
    model,
    apiKey,
    maxTokens,
    baseUrl: getMimoBaseUrl(),
  });

  const costUsd = computeCostUsd(model, result.tokensIn, result.tokensOut);

  return {
    raw: result.raw,
    parsed: null, // no JSON parsing — plain text
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
    costUsd,
  };
}

/** One-shot connectivity probe: confirms the MiMo key + endpoint + model actually answer.
 *  Returns a short status string for the boot log (never throws). */
export async function probeMimo(): Promise<string> {
  const apiKey = getLocalAiKey("mimo");
  if (!apiKey) return "MiMo: no key (set MIMO_API_KEY or save in Settings)";
  try {
    const r = await askMimoText("You are a terse health check.", "Reply with the single word OK.", { maxTokens: 16 });
    const ok = /ok/i.test(r.raw);
    return `MiMo: ${ok ? "OK" : "responded"} via ${getMimoBaseUrl()} (${getMimoModel()})`;
  } catch (err) {
    return `MiMo: FAILED via ${getMimoBaseUrl()} (${getMimoModel()}) — ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Ask any configured AI provider with optional model override. */
export async function askAi(
  systemPrompt: string,
  userPrompt: string,
  opts?: { provider?: AiProvider; model?: string; maxTokens?: number; plainText?: boolean },
): Promise<AskMimoResult> {
  const provider = opts?.provider ?? "mimo";
  const apiKey = getLocalAiKey(provider);
  // Custom provider doesn't require an API key (LM Studio uses "lm-studio" default)
  if (!apiKey && provider !== "custom") throw new Error(`API key for ${provider} not set in environment`);

  const model = opts?.model ?? getDefaultModelForProvider(provider);
  const maxTokens = opts?.maxTokens ?? 800;

  // Resolve base URL for providers that support it
  let baseUrl: string | undefined;
  if (provider === "mimo") baseUrl = getMimoBaseUrl();
  else if (provider === "custom") baseUrl = getCustomBaseUrl();

  const result = await callLlmRaw({
    systemPrompt,
    userPrompt,
    provider,
    model,
    apiKey: apiKey ?? "lm-studio",
    maxTokens,
    baseUrl,
  });

  const parsed = opts?.plainText ? null : extractJson(result.raw);
  const costUsd = computeCostUsd(model, result.tokensIn, result.tokensOut);

  return {
    raw: result.raw,
    parsed,
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
    costUsd,
  };
}
