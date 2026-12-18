import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "../../lib/storage/sqliteStore.js";
import { AGGRESSIVE_LIMITS, CONSERVATIVE_LIMITS } from "../../lib/engine/riskEngine.js";
import { VOL_PREMIUM_STRATEGY_ID } from "../../lib/engine/strategies/registry.js";
import { evaluateVolPremiumResult } from "../../lib/engine/backtest/lab.js";
import {
  runVolPremiumBacktest, type VolPremiumBacktestResult,
} from "../../lib/engine/backtest/volPremiumBacktest.js";
import { seedPicks } from "../seedPicks.js";

vi.mock("../../lib/data/alphaVantage.js", () => ({
  getDailyAdjusted: vi.fn(), getIntraday: vi.fn(), getCryptoIntraday: vi.fn(), getHistoricalOptions: vi.fn(),
}));
vi.mock("../../lib/engine/ai/localLlm.js", () => ({ askMimo: vi.fn() }));
vi.mock("../../lib/engine/backtest/volPremiumBacktest.js", () => ({ runVolPremiumBacktest: vi.fn() }));

const dates = Array.from({ length: 60 }, (_, i) =>
  new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10),
);

function fillCache(store: Store, days = dates.length) {
  store.upsertBars(dates.map((t) => ({
    symbol: "SPY", interval: "1day", t, o: 100, h: 101, l: 99, c: 100, v: 100,
  })));
  store.upsertOptions(dates.slice(0, days).map((date) => ({
    underlying: "SPY", date, contractID: "test-put", expiration: "2025-04-01",
    strike: 90, type: "put", bid: 1, ask: 1.1, mark: 1.05, iv: 0.2,
    delta: -0.2, gamma: 0, theta: 0, vega: 0, oi: 1,
  })));
}

// Mock the trade simulator, then use the actual Lab gates and SQLite schema.
function simulation(pnl: (i: number) => number): VolPremiumBacktestResult {
  const startingEquity = 100_000;
  let equity = startingEquity;
  const trades = dates.map((t, i) => ({
    entryDate: t, exitDate: t, pnlUsd: pnl(i), type: "put", shortStrike: 90, longStrike: 85,
    units: 1, creditUsd: 100, maxLossUsd: 400, exitValueUsd: 100 - pnl(i), costUsd: 0, exitReason: "test",
  }));
  const equityCurve = trades.map((trade) => ({ t: trade.exitDate, equity: (equity += trade.pnlUsd) }));
  return {
    startingEquity, equityCurve, trades, finalEquity: equity,
    totalReturnPct: (equity - startingEquity) / startingEquity * 100,
    tradeCount: trades.length, winRatePct: trades.filter((t) => t.pnlUsd > 0).length / trades.length * 100,
    expectancyUsd: (equity - startingEquity) / trades.length, maxDrawdownPct: 1, sharpe: null,
  };
}

describe("cache-only core watchlist", () => {
  let store: Store;
  const backtest = vi.mocked(runVolPremiumBacktest);

  beforeEach(() => {
    store = new Store(":memory:");
    backtest.mockReset();
  });
  afterEach(() => { store.close(); });

  it("never backtests an empty cache or a symbol missing too many chains", async () => {
    expect((await seedPicks(store)).created).toBe(0);
    fillCache(store, 53);
    expect((await seedPicks(store)).created).toBe(0);
    expect(backtest).not.toHaveBeenCalled();
    expect(store.listBots()).toEqual([]);
  });

  it.each(["conservative", "aggressive"])("saves only the passing %s profile and its own Lab evidence", async (profile) => {
    fillCache(store);
    const passing = simulation((i) => i % 5 === 0 ? -10 : 30);
    const failing = simulation(() => -10);
    const limits = profile === "conservative" ? CONSERVATIVE_LIMITS : AGGRESSIVE_LIMITS;
    backtest.mockImplementation((cfg) => cfg.riskLimits === limits ? passing : failing);
    const result = await seedPicks(store);
    expect(result.created).toBe(1);
    expect(backtest).toHaveBeenCalledTimes(2);
    expect(backtest.mock.calls[0]![0].getChain(dates[0]!)).toMatchObject([{ symbol: "test-put" }]);
    const bots = store.listBots();
    expect(bots).toHaveLength(1);
    expect(bots[0]).toMatchObject({
      riskProfile: profile, enabled: 0, starred: 1, armState: "armed", armedStrategy: VOL_PREMIUM_STRATEGY_ID,
    });
    const { report, gateVerdict, monteCarlo } = evaluateVolPremiumResult("SPY", passing);
    expect(JSON.parse(bots[0]!.lastBacktestJson!)).toMatchObject({ report, gateVerdict, monteCarlo });
    expect((await seedPicks(store)).created).toBe(0);
    expect(store.listBots()).toEqual(bots);
  });

  it("requires both a healthy recent window and a passing full promotion gate", async () => {
    fillCache(store);
    const decaying = simulation((i) => i < 25 ? 80 : -10);
    const rejected = { ...simulation(() => 30), maxDrawdownPct: 40 };
    expect(evaluateVolPremiumResult("SPY", decaying).report.verdict).toBe("decaying");
    // A failing full-run gate also fails the ALL window, so the verdict cannot read "strong".
    expect(evaluateVolPremiumResult("SPY", rejected).report.verdict).toBe("stale");
    backtest.mockReturnValueOnce(decaying).mockReturnValueOnce(rejected);
    expect((await seedPicks(store)).created).toBe(0);
    expect(store.listBots()).toEqual([]);
  });

  it("preserves customized picks and existing user-created equivalents", async () => {
    fillCache(store);
    const bot = {
      name: "Custom", assetClass: "option", strategy: VOL_PREMIUM_STRATEGY_ID, mode: "directed",
      stakeUsd: 1212, enabled: 0, createdAt: "2025-01-01", lastBacktestJson: "{}",
    };
    store.upsertBot({ ...bot, id: "bot_pick_SPY_conservative", symbol: "DIA" });
    store.upsertBot({ ...bot, id: "user-id", symbol: "SPY", riskProfile: "aggressive" });
    const before = store.listBots();
    expect((await seedPicks(store)).created).toBe(0);
    expect(store.listBots()).toEqual(before);
    expect(backtest).not.toHaveBeenCalled();
  });
});
