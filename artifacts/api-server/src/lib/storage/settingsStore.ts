// Settings store — local key-value persistence for cockpit settings.
// Stores Alpaca keys, AI provider keys, and configuration in a SQLite table.
// Encrypts secrets at rest using AES-256-GCM with a local key.
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const ALGO = "aes-256-gcm" as const;
const KEY_PATH = resolve(process.cwd(), "../../.cockpit-key");

/** Get or generate the local encryption key. */
function getLocalKey(): Buffer {
  const envKey = process.env["LOCAL_SECRET_KEY"];
  if (envKey) return Buffer.from(envKey, "base64");

  if (existsSync(KEY_PATH)) {
    return readFileSync(KEY_PATH);
  }

  // Generate a new 256-bit key and persist it
  const key = randomBytes(32);
  try {
    writeFileSync(KEY_PATH, key, { mode: 0o600 });
  } catch {
    // If we can't write (e.g. in tests), just use the in-memory key
  }
  return key;
}

let _key: Buffer | null = null;
function key(): Buffer {
  if (!_key) _key = getLocalKey();
  return _key;
}

export function localEncrypt(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString("base64"), tag.toString("base64"), ct.toString("base64")].join(":");
}

export function localDecrypt(payload: string): string {
  const [ivB64, tagB64, ctB64] = payload.split(":");
  if (!ivB64 || !tagB64 || !ctB64) throw new Error("Invalid ciphertext format");
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const ct = Buffer.from(ctB64, "base64");
  const decipher = createDecipheriv(ALGO, key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

export function maskKeyValue(value: string, visible = 4): string {
  if (!value) return "";
  if (value.length <= visible) return "•".repeat(value.length);
  return "•".repeat(Math.max(4, value.length - visible)) + value.slice(-visible);
}

export class SettingsStore {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  get(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
  }

  getJson<T>(key: string): T | null {
    const raw = this.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  setJson<T>(key: string, value: T): void {
    this.set(key, JSON.stringify(value));
  }

  delete(key: string): void {
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  }

  /** Get an encrypted secret, returning the decrypted value. */
  getSecret(key: string): string | null {
    const raw = this.get(key);
    if (!raw) return null;
    try {
      return localDecrypt(raw);
    } catch {
      return null;
    }
  }

  /** Set an encrypted secret. */
  setSecret(key: string, value: string): void {
    this.set(key, localEncrypt(value));
  }

  /** Get a masked version of a secret for display. */
  getMasked(key: string): string | null {
    const raw = this.getSecret(key);
    if (!raw) return null;
    return maskKeyValue(raw);
  }
}

// Settings keys
export const SETTINGS_KEYS = {
  ALPACA_PAPER_KEY_ID: "alpaca.paper.keyId",
  ALPACA_PAPER_SECRET: "alpaca.paper.secretKey",
  ALPACA_LIVE_KEY_ID: "alpaca.live.keyId",
  ALPACA_LIVE_SECRET: "alpaca.live.secretKey",
  LIVE_GLOBALLY_ENABLED: "live.globallyEnabled",
  DEFAULT_RISK_PROFILE: "default.riskProfile",
  MIMO_BASE_URL: "ai.mimo.baseUrl",
  MIMO_MODEL: "ai.mimo.model",
  AI_KEY_PREFIX: "ai.key.", // ai.key.anthropic, ai.key.openai, etc.
  MODEL_ROLE_JUDGE: "model.role.judge",
  MODEL_ROLE_CHAT: "model.role.chat",
  MODEL_ROLE_RESEARCH: "model.role.research",
} as const;