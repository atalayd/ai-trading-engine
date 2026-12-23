import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelAllOrders, cancelOrder, closeAllPositions, closePosition, getAccount,
  getCryptoBars, placeMultiLegOrder, placeOrder, type AlpacaKeys,
} from "../../alpaca";
import { Store } from "../../storage/sqliteStore";
import { localAlpacaKeys, resolveTradingSetup } from "../localBroker";
import { alpacaPaperBroker } from "../broker";
import { reconcileOnBoot } from "../reconcile";

const paper: AlpacaKeys = { mode: "paper", keyId: "PK-fixture", secretKey: "fixture" };
const send = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", send.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("paper account configuration", () => {
  it("needs a complete pair of paper keys, and the scripts need an account", () => {
    vi.stubEnv("APCA_API_KEY_ID", paper.keyId);
    vi.stubEnv("APCA_API_SECRET_KEY", "  ");
    expect(() => resolveTradingSetup()).toThrow("Set both");
    vi.stubEnv("APCA_API_KEY_ID", "");
    expect(resolveTradingSetup()).toEqual({ mode: "demo" });
    expect(() => localAlpacaKeys()).toThrow("both Alpaca paper credentials");
    vi.stubEnv("APCA_API_KEY_ID", paper.keyId);
    vi.stubEnv("APCA_API_SECRET_KEY", paper.secretKey);
    expect(resolveTradingSetup()).toEqual({ mode: "paper", keys: paper });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses invalid modes before data, broker or reconciliation requests", async () => {
    const invalid = { ...paper, mode: "unsupported" } as unknown as AlpacaKeys;
    const store = new Store(":memory:");
    const operations = [
      getAccount(invalid),
      getCryptoBars(invalid, "BTC/USD"),
      closeAllPositions(invalid),
      closePosition(invalid, "SPY"),
      cancelOrder(invalid, "order"),
      cancelAllOrders(invalid),
      placeOrder(invalid, { symbol: "SPY", qty: 1, side: "buy", type: "market", time_in_force: "day" }),
      placeMultiLegOrder(invalid, { qty: 1, type: "market", time_in_force: "day", legs: [] }),
      Promise.resolve().then(() => alpacaPaperBroker(invalid)),
    ];
    await Promise.all(operations.map((task) => expect(task).rejects.toThrow("paper credentials")));
    expect(send).not.toHaveBeenCalled();
    store.close();
  });

  it("blocks redirects and keeps upstream details out of errors", async () => {
    send.mockResolvedValueOnce(new Response("private content", { status: 401 }))
      .mockRejectedValueOnce(new Error("private content"));
    await expect(getAccount(paper)).rejects.toThrow(/^Alpaca request failed \(HTTP 401\)\.$/);
    await expect(getAccount(paper)).rejects.toThrow(/^Alpaca request failed\. Check your connection\.$/);
    expect(send).toHaveBeenCalledWith("https://paper-api.alpaca.markets/v2/account",
      expect.objectContaining({ redirect: "error" }));
  });
});

describe("paper reconciliation", () => {
  it("only reads positions, leaves open orders alone and pauses unmatched bots", async () => {
    const store = new Store(":memory:");
    const now = new Date().toISOString();
    store.upsertBot({ id: "bot", name: "Example", strategy: "vol_premium", mode: "directed",
      assetClass: "option", symbol: "SPY", enabled: 1, createdAt: now, stakeUsd: 5000 });
    store.insertTrade({ id: "spread", strategy: "bot", symbol: "SPY", assetClass: "option_mleg",
      side: "sell", qty: 1, entryPrice: 100, exitPrice: null, pnlUsd: null, openedAt: now, closedAt: null,
      meta: JSON.stringify({ shortSymbol: "SPY-short", longSymbol: "SPY-long" }) });
    send.mockResolvedValueOnce(Response.json([{ symbol: "SPY-short" }, { symbol: "SPY-other" }]));
    await expect(reconcileOnBoot(alpacaPaperBroker(paper), store)).resolves.toEqual({ paused: 1 });
    expect(send.mock.calls.map(([url, options]) => [url, options?.method ?? "GET"])).toEqual([
      ["https://paper-api.alpaca.markets/v2/positions", "GET"],
    ]);
    expect(store.getBot("bot")?.enabled).toBe(0);
    expect(store.listOpenTrades()).toHaveLength(1);
    store.close();
  });

  it("reports an unreachable account without placing or cancelling anything", async () => {
    const store = new Store(":memory:");
    send.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await expect(reconcileOnBoot(alpacaPaperBroker(paper), store)).rejects.toThrow("Could not read positions");
    expect(send).toHaveBeenCalledTimes(1);
    store.close();
  });

  it("explicit cancel-all stops on a single failed cancellation in a batch", async () => {
    send.mockResolvedValueOnce(Response.json([{ status: 200 }, { status: 500 }], { status: 207 }));
    await expect(alpacaPaperBroker(paper).cancelAllOrders()).rejects.toThrow("could not confirm cancellation");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
