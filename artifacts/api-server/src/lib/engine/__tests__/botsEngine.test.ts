import { describe, it, expect } from "vitest";
import { Store, type TradeRow, type BotRow } from "../../storage/sqliteStore";
import { accountOpenRiskUsd, runBotCycle } from "../botsEngine";
import type { AlpacaKeys } from "../../alpaca";

function openSpread(journalKey: string, symbol: string, widthUsd: number, creditUsd: number, units: number): TradeRow {
  return {
    id: `${journalKey}-${symbol}-${Math.random()}`,
    strategy: journalKey, // the bot id — this is what makes journals private
    symbol,
    assetClass: "option_mleg",
    side: "sell",
    qty: units,
    entryPrice: creditUsd,
    exitPrice: null,
    pnlUsd: null,
    openedAt: new Date().toISOString(),
    closedAt: null,
    meta: JSON.stringify({ widthUsd, creditPerUnitUsd: creditUsd, units }),
  };
}

describe("multi-bot isolation + governor", () => {
  it("keeps each bot's journal private (a bot only sees its own trades)", () => {
    const store = new Store(":memory:");
    store.insertTrade(openSpread("bot_spy", "SPY", 500, 120, 2));
    store.insertTrade(openSpread("bot_qqq", "QQQ", 500, 100, 1));

    expect(store.listTrades("bot_spy").map((t) => t.symbol)).toEqual(["SPY"]);
    expect(store.listTrades("bot_qqq").map((t) => t.symbol)).toEqual(["QQQ"]);
    // A bot querying its own key never sees the other's positions.
    expect(store.listTrades("bot_spy").some((t) => t.symbol === "QQQ")).toBe(false);
    store.close();
  });

  it("governor sums defined-risk across ALL bots (shared-account exposure)", () => {
    const store = new Store(":memory:");
    store.insertTrade(openSpread("bot_spy", "SPY", 500, 120, 2)); // (500-120)*2 = 760
    store.insertTrade(openSpread("bot_qqq", "QQQ", 500, 100, 1)); // (500-100)*1 = 400
    expect(accountOpenRiskUsd(store)).toBeCloseTo(760 + 400, 6);
    store.close();
  });

  it("stores and toggles bots", () => {
    const store = new Store(":memory:");
    store.upsertBot({ id: "b1", name: "SPY Vol-Premium", assetClass: "option", strategy: "vol_premium", mode: "directed", symbol: "SPY", stakeUsd: 5000, enabled: 1, createdAt: new Date().toISOString() });
    expect(store.listBots()).toHaveLength(1);
    store.setBotEnabled("b1", false);
    expect(store.getBot("b1")!.enabled).toBe(0);
    store.deleteBot("b1");
    expect(store.listBots()).toHaveLength(0);
    store.close();
  });

  it("blocks a non-live-enabled bot when LIVE keys are active (no broker call)", async () => {
    const store = new Store(":memory:");
    const bot: BotRow = { id: "b1", name: "SPY", assetClass: "option", strategy: "vol_premium", mode: "directed", symbol: "SPY", stakeUsd: 5000, enabled: 1, createdAt: new Date().toISOString() };
    store.upsertBot(bot); // liveEnabled defaults to 0
    const liveKeys: AlpacaKeys = { keyId: "k", secretKey: "s", mode: "live" };
    // The gate returns BEFORE any getAccount/order call, so this needs no network/mock.
    const res = await runBotCycle(liveKeys, store, store.getBot("b1")!);
    expect(res.status).toContain("not live-enabled");
    store.close();
  });
});
