import { describe, it, expect, vi, afterEach } from "vitest";
import { Store, type TradeRow, type BotRow } from "../../storage/sqliteStore";
import { accountOpenRiskUsd, runBotCycle } from "../botsEngine";
import type { AlpacaKeys } from "../../alpaca";
import { alpacaPaperBroker } from "../broker";

const paper: AlpacaKeys = { mode: "paper", keyId: "PK-fixture", secretKey: "fixture" };

const bot: BotRow = {
  id: "b1", name: "Example", assetClass: "option", strategy: "vol_premium", mode: "directed",
  symbol: "SPY", stakeUsd: 5000, enabled: 1, createdAt: new Date().toISOString(),
};

afterEach(() => vi.unstubAllGlobals());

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

  it("refuses to delete a bot with open risk and preserves its journal", () => {
    const store = new Store(":memory:");
    store.upsertBot(bot);
    const trade = openSpread(bot.id, bot.symbol, 500, 120, 2);
    store.insertTrade(trade);
    expect(() => store.deleteBot(bot.id)).toThrow("open position");
    expect(store.getBot(bot.id)).toBeDefined();
    expect(store.listOpenTrades()).toEqual([trade]);
    store.close();
  });

  it("blocks unsupported assets, unarmed bots and invalid broker modes without a request", async () => {
    const store = new Store(":memory:");
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    expect(() => alpacaPaperBroker({ ...paper, mode: "invalid" } as unknown as AlpacaKeys)).toThrow("paper credentials");
    const broker = alpacaPaperBroker(paper);
    const wrongMarket = await runBotCycle(broker, store, { ...bot, assetClass: "crypto" });
    expect(wrongMarket.status).toContain("options strategy");
    const unarmed = await runBotCycle(broker, store, { ...bot, mode: "auto", armState: "armed" });
    expect(unarmed.status).toContain("matching");
    expect(send).not.toHaveBeenCalled();
    store.close();
  });
});
