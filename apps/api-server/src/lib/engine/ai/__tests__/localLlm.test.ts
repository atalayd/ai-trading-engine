import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { getLocalAiKey, getMimoBaseUrl, getMimoModel } from "../localLlm.js";

describe("localLlm key resolution", () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    // Restore env
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it("getLocalAiKey returns null when env var is not set", () => {
    delete process.env["MIMO_API_KEY"];
    expect(getLocalAiKey("mimo")).toBeNull();
  });

  it("getLocalAiKey returns the key when env var is set", () => {
    process.env["MIMO_API_KEY"] = "test-key-12345";
    expect(getLocalAiKey("mimo")).toBe("test-key-12345");
  });

  it("getLocalAiKey resolves all provider env vars", () => {
    process.env["ANTHROPIC_API_KEY"] = "ant-key";
    process.env["OPENAI_API_KEY"] = "oai-key";
    process.env["GOOGLE_API_KEY"] = "gem-key";
    process.env["DEEPSEEK_API_KEY"] = "ds-key";
    process.env["OPENROUTER_API_KEY"] = "or-key";

    expect(getLocalAiKey("anthropic")).toBe("ant-key");
    expect(getLocalAiKey("openai")).toBe("oai-key");
    expect(getLocalAiKey("gemini")).toBe("gem-key");
    expect(getLocalAiKey("deepseek")).toBe("ds-key");
    expect(getLocalAiKey("openrouter")).toBe("or-key");
  });

  it("getMimoBaseUrl returns env override when set", () => {
    process.env["MIMO_BASE_URL"] = "https://custom.example.com/v1";
    expect(getMimoBaseUrl()).toBe("https://custom.example.com/v1");
  });

  it("getMimoBaseUrl returns default when env not set", () => {
    delete process.env["MIMO_BASE_URL"];
    const url = getMimoBaseUrl();
    expect(url).toContain("xiaomimimo.com");
  });

  it("getMimoModel returns env override when set", () => {
    process.env["MIMO_MODEL"] = "custom-model-v3";
    expect(getMimoModel()).toBe("custom-model-v3");
  });

  it("getMimoModel returns default when env not set", () => {
    delete process.env["MIMO_MODEL"];
    const model = getMimoModel();
    expect(model).toBeTruthy();
  });
});