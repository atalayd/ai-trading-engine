import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { SettingsStore, SETTINGS_KEYS, localEncrypt, localDecrypt, maskKeyValue } from "../settingsStore.js";

// Keep the test key in memory, separate from any saved cockpit credentials.
beforeAll(() => { vi.stubEnv("LOCAL_SECRET_KEY", randomBytes(32).toString("base64")); });
afterAll(() => { vi.unstubAllEnvs(); });

describe("SettingsStore", () => {
  let db: DatabaseSync;
  let store: SettingsStore;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    store = new SettingsStore(db);
  });

  afterEach(() => {
    db.close();
  });

  it("get returns null for missing key", () => {
    expect(store.get("nonexistent")).toBeNull();
  });

  it("set and get round-trips a string value", () => {
    store.set("test.key", "hello");
    expect(store.get("test.key")).toBe("hello");
  });

  it("set overwrites existing value", () => {
    store.set("k", "v1");
    store.set("k", "v2");
    expect(store.get("k")).toBe("v2");
  });

  it("delete removes a key", () => {
    store.set("k", "v");
    store.delete("k");
    expect(store.get("k")).toBeNull();
  });

  it("getJson / setJson round-trips an object", () => {
    const obj = { a: 1, b: "two", c: [3, 4] };
    store.setJson("data", obj);
    expect(store.getJson("data")).toEqual(obj);
  });

  it("getJson returns null for invalid JSON", () => {
    store.set("bad", "not-json{{");
    expect(store.getJson("bad")).toBeNull();
  });

  it("getJson returns null for missing key", () => {
    expect(store.getJson("missing")).toBeNull();
  });

  it("setSecret / getSecret round-trips with encryption", () => {
    store.setSecret("my.secret", "super-secret-key-12345");
    const decrypted = store.getSecret("my.secret");
    expect(decrypted).toBe("super-secret-key-12345");
  });

  it("getSecret returns null for missing key", () => {
    expect(store.getSecret("missing")).toBeNull();
  });

  it("getMasked returns masked version of secret", () => {
    store.setSecret("key", "abcdefghijklmnop");
    const masked = store.getMasked("key");
    expect(masked).toBeTruthy();
    expect(masked).toContain("mnop"); // last 4 chars visible
    expect(masked).not.toContain("abcdefgh"); // first chars masked
  });

  it("getMasked returns null for missing key", () => {
    expect(store.getMasked("missing")).toBeNull();
  });

  it("SETTINGS_KEYS constants are defined", () => {
    expect(SETTINGS_KEYS.ALPACA_PAPER_KEY_ID).toBe("alpaca.paper.keyId");
    expect(SETTINGS_KEYS.MIMO_BASE_URL).toBe("ai.mimo.baseUrl");
  });
});

describe("localEncrypt / localDecrypt", () => {
  it("round-trips a plaintext string", () => {
    const plaintext = "test-secret-value-12345";
    const encrypted = localEncrypt(plaintext);
    expect(encrypted).not.toBe(plaintext);
    const decrypted = localDecrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  it("produces different ciphertext for same plaintext (random IV)", () => {
    const a = localEncrypt("same");
    const b = localEncrypt("same");
    expect(a).not.toBe(b);
  });

  it("decrypt throws on invalid format", () => {
    expect(() => localDecrypt("invalid")).toThrow("Invalid ciphertext format");
  });
});

describe("maskKeyValue", () => {
  it("masks all but last 4 chars", () => {
    const masked = maskKeyValue("abcdefghijklmnop");
    expect(masked).toContain("mnop");
    expect(masked.length).toBe(16);
  });

  it("returns empty for empty string", () => {
    expect(maskKeyValue("")).toBe("");
  });

  it("masks short strings completely", () => {
    const masked = maskKeyValue("ab");
    expect(masked).toBe("••");
  });
});
