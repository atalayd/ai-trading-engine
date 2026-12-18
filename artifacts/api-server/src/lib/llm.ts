import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
// Lazy imports to avoid pulling google-auth-library (which uses child_process)
// into ESM bundles (e.g. cockpit script) that only need callLlmRaw.
let _GoogleGenAI: typeof import("@google/genai").GoogleGenAI | null = null;
async function getGoogleGenAI(): Promise<typeof import("@google/genai").GoogleGenAI> {
  if (!_GoogleGenAI) {
    const mod = await import("@google/genai");
    _GoogleGenAI = mod.GoogleGenAI;
  }
  return _GoogleGenAI;
}
export type AiProvider = "anthropic" | "openai" | "gemini" | "openrouter" | "deepseek" | "mimo" | "custom";

export interface ModelOption {
  provider: AiProvider;
  model: string;
  label: string;
  recommended: boolean;
}

export const MODEL_OPTIONS: ModelOption[] = [
  { provider: "anthropic", model: "claude-sonnet-4-5-20250929", label: "Claude Sonnet 4.5", recommended: true },
  { provider: "anthropic", model: "claude-opus-4-1-20250805", label: "Claude Opus 4.1", recommended: false },
  { provider: "anthropic", model: "claude-3-5-haiku-20241022", label: "Claude Haiku 3.5 (cheap analyst)", recommended: false },
  { provider: "openai", model: "gpt-4o", label: "GPT-4o", recommended: true },
  { provider: "openai", model: "gpt-4o-mini", label: "GPT-4o mini (cheap analyst)", recommended: false },
  { provider: "openai", model: "gpt-4.1", label: "GPT-4.1", recommended: false },
  { provider: "gemini", model: "gemini-2.5-pro", label: "Gemini 2.5 Pro", recommended: true },
  { provider: "gemini", model: "gemini-2.5-flash", label: "Gemini 2.5 Flash (cheap analyst)", recommended: false },
  { provider: "openrouter", model: "anthropic/claude-sonnet-4.5", label: "OpenRouter: Claude Sonnet 4.5", recommended: true },
  { provider: "openrouter", model: "openai/gpt-4o", label: "OpenRouter: GPT-4o", recommended: false },
  { provider: "deepseek", model: "deepseek-chat", label: "DeepSeek V3.2 (chat)", recommended: true },
  { provider: "deepseek", model: "deepseek-reasoner", label: "DeepSeek R1 (reasoner)", recommended: false },
  { provider: "mimo", model: "MiMo-VL-Plus", label: "Xiaomi MiMo-VL-Plus (V2.5 Pro)", recommended: true },
];

// DeepSeek exposes an OpenAI-compatible REST API. The base URL is
// `https://api.deepseek.com` (the SDK appends `/v1` automatically when used
// via the OpenAI client). Auth: `Authorization: Bearer <api_key>`.
// Docs: https://api-docs.deepseek.com
const DEEPSEEK_BASE_URL = "https://api.deepseek.com" as const;

// Xiaomi MiMo — OpenAI-compatible API. Env-overridable. The token-plan keys (tp-…)
// are served from the token-plan-sgp host; callers can also pass req.baseUrl to
// override per-call (the local cockpit resolves it via SettingsStore→env→this default).
const MIMO_BASE_URL = process.env["MIMO_BASE_URL"] ?? "https://token-plan-sgp.xiaomimimo.com/v1";
const MIMO_MODEL_OVERRIDE = process.env["MIMO_MODEL"];

// Custom / LM Studio — generic OpenAI-compatible endpoint. Users set the base
// URL, model name, and optional API key via Settings or env vars.
const CUSTOM_BASE_URL = process.env["CUSTOM_LLM_BASE_URL"] ?? "http://localhost:1234/v1";
const CUSTOM_MODEL = process.env["CUSTOM_LLM_MODEL"] ?? "local-model";

export class LlmParseError extends Error {
  rawSnippet: string;
  constructor(message: string, rawSnippet: string) {
    super(message);
    this.name = "LlmParseError";
    this.rawSnippet = rawSnippet;
  }
}

export interface LlmCallRequest {
  systemPrompt: string;
  userPrompt: string;
  provider: AiProvider;
  model: string;
  apiKey: string;
  maxTokens?: number;
  /** Override the provider base URL (e.g. MiMo resolved from SettingsStore→env). */
  baseUrl?: string;
}

export interface LlmCallResult {
  raw: string;
  tokensIn: number;
  tokensOut: number;
}

// Strip code fences and extract JSON object from a possibly noisy LLM text.
export function extractJson(raw: string): unknown {
  if (!raw || !raw.trim()) throw new LlmParseError("LLM returned an empty response", raw);
  let cleaned = raw.trim();

  // 1. If wrapped in code blocks, extract just the content of the first block
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1]!.trim();
  }

  // 2. Find outermost { } or [ ]
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  const firstBracket = cleaned.indexOf("[");
  const lastBracket = cleaned.lastIndexOf("]");
  
  let start = -1;
  let end = -1;
  
  // Decide whether it's an object or an array based on which comes first
  if (firstBrace >= 0 && (firstBracket === -1 || firstBrace < firstBracket)) {
    start = firstBrace;
    end = lastBrace;
  } else if (firstBracket >= 0) {
    start = firstBracket;
    end = lastBracket;
  }
  
  if (start >= 0 && end >= 0 && end > start) {
    cleaned = cleaned.slice(start, end + 1);
  }

  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new LlmParseError(
      `LLM output was not valid JSON: ${err instanceof Error ? err.message : "parse failed"}`,
      raw.slice(0, 600),
    );
  }
}

const LLM_TIMEOUT_MS = Number(process.env["LLM_TIMEOUT_MS"] ?? 45_000);
const LLM_MAX_RETRIES = 2;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

export async function callLlmRaw(req: LlmCallRequest): Promise<LlmCallResult> {
  // Absolute ceiling so a hung provider can never block a trading cycle. SDK
  // clients additionally get a per-request timeout + retry/backoff (below); the
  // ceiling allows for those retries.
  return withTimeout(
    dispatchLlm(req),
    LLM_TIMEOUT_MS * (LLM_MAX_RETRIES + 1),
    `LLM ${req.provider}`,
  );
}

async function dispatchLlm(req: LlmCallRequest): Promise<LlmCallResult> {
  const max = req.maxTokens ?? 2048;

  if (req.provider === "anthropic") {
    const client = new Anthropic({ apiKey: req.apiKey, maxRetries: LLM_MAX_RETRIES, timeout: LLM_TIMEOUT_MS });
    const msg = await client.messages.create({
      model: req.model,
      max_tokens: max,
      system: req.systemPrompt,
      messages: [{ role: "user", content: req.userPrompt }],
    });
    const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
    return {
      raw: text,
      tokensIn: msg.usage?.input_tokens ?? 0,
      tokensOut: msg.usage?.output_tokens ?? 0,
    };
  }

  if (req.provider === "openai") {
    const client = new OpenAI({ apiKey: req.apiKey, maxRetries: LLM_MAX_RETRIES, timeout: LLM_TIMEOUT_MS });
    const completion = await client.chat.completions.create({
      model: req.model,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt },
      ],
      response_format: { type: "json_object" },
      max_completion_tokens: max,
    });
    const text = completion.choices[0]?.message?.content ?? "";
    return {
      raw: text,
      tokensIn: completion.usage?.prompt_tokens ?? 0,
      tokensOut: completion.usage?.completion_tokens ?? 0,
    };
  }

  if (req.provider === "openrouter") {
    const client = new OpenAI({ apiKey: req.apiKey, baseURL: "https://openrouter.ai/api/v1", maxRetries: LLM_MAX_RETRIES, timeout: LLM_TIMEOUT_MS });
    const completion = await client.chat.completions.create({
      model: req.model,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt },
      ],
      max_tokens: max,
    });
    const text = completion.choices[0]?.message?.content ?? "";
    return {
      raw: text,
      tokensIn: completion.usage?.prompt_tokens ?? 0,
      tokensOut: completion.usage?.completion_tokens ?? 0,
    };
  }

  if (req.provider === "gemini") {
    const GoogleGenAI = await getGoogleGenAI();
    const client = new GoogleGenAI({ apiKey: req.apiKey });
    const result = await client.models.generateContent({
      model: req.model,
      contents: [{ role: "user", parts: [{ text: `${req.systemPrompt}\n\n${req.userPrompt}` }] }],
      config: { responseMimeType: "application/json", maxOutputTokens: max },
    });
    const text = result.text ?? "";
    const usage = (result as unknown as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } })
      .usageMetadata;
    return {
      raw: text,
      tokensIn: usage?.promptTokenCount ?? 0,
      tokensOut: usage?.candidatesTokenCount ?? 0,
    };
  }

  if (req.provider === "deepseek") {
    // DeepSeek is OpenAI-compatible. Note: deepseek-chat supports
    // response_format=json_object; deepseek-reasoner does not, so we omit it
    // there and rely on the JSON_SCHEMA_HINT + parser to extract the JSON.
    const client = new OpenAI({ apiKey: req.apiKey, baseURL: DEEPSEEK_BASE_URL, maxRetries: LLM_MAX_RETRIES, timeout: LLM_TIMEOUT_MS });
    const isReasoner = req.model.includes("reasoner");
    const completion = await client.chat.completions.create({
      model: req.model,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt },
      ],
      ...(isReasoner ? {} : { response_format: { type: "json_object" as const } }),
      max_tokens: max,
    });
    const text = completion.choices[0]?.message?.content ?? "";
    return {
      raw: text,
      tokensIn: completion.usage?.prompt_tokens ?? 0,
      tokensOut: completion.usage?.completion_tokens ?? 0,
    };
  }

  if (req.provider === "mimo") {
    const client = new OpenAI({ apiKey: req.apiKey, baseURL: req.baseUrl ?? MIMO_BASE_URL, maxRetries: LLM_MAX_RETRIES, timeout: LLM_TIMEOUT_MS });
    const completion = await client.chat.completions.create({
      model: req.model,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt },
      ],
      max_tokens: max,
    });
    const text = completion.choices[0]?.message?.content ?? "";
    return {
      raw: text,
      tokensIn: completion.usage?.prompt_tokens ?? 0,
      tokensOut: completion.usage?.completion_tokens ?? 0,
    };
  }

  if (req.provider === "custom") {
    const baseUrl = req.baseUrl ?? CUSTOM_BASE_URL;
    const client = new OpenAI({ apiKey: req.apiKey ?? "lm-studio", baseURL: baseUrl, maxRetries: LLM_MAX_RETRIES, timeout: LLM_TIMEOUT_MS });
    const completion = await client.chat.completions.create({
      model: req.model || CUSTOM_MODEL,
      messages: [
        { role: "system", content: req.systemPrompt },
        { role: "user", content: req.userPrompt },
      ],
      max_tokens: max,
    });
    const text = completion.choices[0]?.message?.content ?? "";
    return {
      raw: text,
      tokensIn: completion.usage?.prompt_tokens ?? 0,
      tokensOut: completion.usage?.completion_tokens ?? 0,
    };
  }

  throw new Error(`Unknown provider: ${req.provider}`);
}

export async function testKey(provider: AiProvider, apiKey: string): Promise<{ ok: boolean; detail: string }> {
  try {
    if (provider === "anthropic") {
      const client = new Anthropic({ apiKey });
      await client.messages.create({
        model: "claude-3-5-haiku-20241022",
        max_tokens: 16,
        messages: [{ role: "user", content: "ping" }],
      });
      return { ok: true, detail: "Connected to Anthropic" };
    }
    if (provider === "openai") {
      const client = new OpenAI({ apiKey });
      await client.models.list();
      return { ok: true, detail: "Connected to OpenAI" };
    }
    if (provider === "openrouter") {
      const client = new OpenAI({ apiKey, baseURL: "https://openrouter.ai/api/v1" });
      await client.chat.completions.create({
        model: "openai/gpt-4o-mini", // fast, cheap fallback for probe
        max_tokens: 5,
        messages: [{ role: "user", content: "ping" }],
      });
      return { ok: true, detail: "Connected to OpenRouter" };
    }
    if (provider === "gemini") {
      const GoogleGenAI = await getGoogleGenAI();
      const client = new GoogleGenAI({ apiKey });
      await client.models.generateContent({ model: "gemini-2.5-flash", contents: "ping" });
      return { ok: true, detail: "Connected to Gemini" };
    }
    if (provider === "deepseek") {
      const client = new OpenAI({ apiKey, baseURL: DEEPSEEK_BASE_URL });
      await client.chat.completions.create({
        model: "deepseek-chat",
        max_tokens: 5,
        messages: [{ role: "user", content: "ping" }],
      });
      return { ok: true, detail: "Connected to DeepSeek" };
    }
    if (provider === "mimo") {
      const res = await fetch(`${MIMO_BASE_URL}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { ok: true, detail: "Connected to Xiaomi MiMo" };
    }
    return { ok: false, detail: "Provider not yet supported" };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
