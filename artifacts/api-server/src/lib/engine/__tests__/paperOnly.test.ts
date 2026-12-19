// Live trading must not be reachable: no endpoint, flag, variable or key shape
// turns it on. These tests fail if any of that comes back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertPaperKeys, getAccount, placeMultiLegOrder, placeOrder, type AlpacaKeys } from "../../alpaca";
import { resolveTradingSetup } from "../localBroker";
import { alpacaPaperBroker } from "../broker";

const SRC = resolve(__dirname, "../../..");
const REPO = resolve(SRC, "../../..");
const paper: AlpacaKeys = { mode: "paper", keyId: "PKFIXTURE", secretKey: "fixture" };
const send = vi.fn<typeof fetch>();

beforeEach(() => vi.stubGlobal("fetch", send.mockReset()));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
    return /\.(ts|js|html)$/.test(name) ? [path] : [];
  });
}

describe("paper only", () => {
  it("has no live endpoint or live switch anywhere in the shipped code", () => {
    const files = [...sourceFiles(SRC), ...sourceFiles(resolve(SRC, "../public"))];
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      // The live trading host is api.alpaca.markets. Only paper-api and data are allowed.
      expect(text, file).not.toMatch(/(?<![\w-])api\.alpaca\.markets/);
      expect(text, file).not.toMatch(/ALLOW_LIVE|LIVE_TRADING|liveEnabled|liveGloballyEnabled|enableLive/i);
    }
  });

  it("keeps live settings out of the example environment file", () => {
    const example = readFileSync(join(REPO, ".env.example"), "utf8");
    expect(example).not.toMatch(/^[#\s]*[A-Z_]*LIVE[A-Z_]*=/m);
    expect(example).not.toMatch(/cancels open/i);
  });

  it("refuses a live endpoint, a non-paper key and half a key pair at startup", () => {
    const keys = { APCA_API_KEY_ID: "PKFIXTURE", APCA_API_SECRET_KEY: "fixture" };
    expect(() => resolveTradingSetup({ ...keys, APCA_API_BASE_URL: "https://api.alpaca.markets" })).toThrow("Only the Alpaca paper endpoint");
    expect(() => resolveTradingSetup({ ALPACA_BASE_URL: "https://api.alpaca.markets/v2" })).toThrow("Only the Alpaca paper endpoint");
    expect(() => resolveTradingSetup({ APCA_API_KEY_ID: "AKLIVEKEY", APCA_API_SECRET_KEY: "fixture" })).toThrow("not an Alpaca paper key");
    expect(() => resolveTradingSetup({ APCA_API_KEY_ID: "PKFIXTURE" })).toThrow("Set both");
    expect(resolveTradingSetup({ ...keys, APCA_API_BASE_URL: "https://paper-api.alpaca.markets/v2" }).mode).toBe("paper");
  });

  it("opens demo mode when the keys are blank", () => {
    expect(resolveTradingSetup({})).toEqual({ mode: "demo" });
    expect(resolveTradingSetup({ APCA_API_KEY_ID: "  ", APCA_API_SECRET_KEY: "" })).toEqual({ mode: "demo" });
  });

  it("rejects any key object that is not marked paper", () => {
    for (const mode of ["live", "LIVE", "", undefined]) {
      const keys = { ...paper, mode } as unknown as AlpacaKeys;
      expect(() => assertPaperKeys(keys)).toThrow();
      expect(() => alpacaPaperBroker(keys)).toThrow();
    }
  });

  it("sends every trading request to the paper host", async () => {
    send.mockImplementation(async () => Response.json({ id: "x", status: "accepted", equity: "1", cash: "1" }));
    await getAccount(paper);
    await placeOrder(paper, { symbol: "SPY", qty: 1, side: "buy", type: "market", time_in_force: "day" });
    await placeMultiLegOrder(paper, { qty: 1, type: "market", time_in_force: "day", legs: [] });
    const hosts = send.mock.calls.map(([url]) => new URL(String(url)).host);
    expect(new Set(hosts)).toEqual(new Set(["paper-api.alpaca.markets"]));
  });
});
