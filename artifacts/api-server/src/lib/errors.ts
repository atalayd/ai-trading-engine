// Patterns for provider/broker secrets that can be echoed back in upstream error
// bodies. These messages are persisted to Firestore (bots.lastError) and logs, so
// scrub them before they leave the boundary.
const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g, // Anthropic
  /sk-[A-Za-z0-9_-]{16,}/g, // OpenAI / DeepSeek / OpenRouter
  /AIza[A-Za-z0-9_-]{20,}/g, // Google
  /(APCA-API-(?:KEY-ID|SECRET-KEY)["':=\s]+)[A-Za-z0-9/+_-]{8,}/gi, // Alpaca header echoes
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_m, prefix) => (prefix ? `${prefix}[redacted]` : "[redacted]"));
  }
  return out;
}

export function errorMessage(err: unknown, fallback = "Unexpected error"): string {
  let msg: string;
  if (err instanceof Error) msg = err.message || fallback;
  else if (typeof err === "string") msg = err;
  else if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    msg = (err as { message: string }).message;
  } else msg = fallback;
  return redactSecrets(msg);
}
