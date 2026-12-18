import { describe, it, expect, vi } from "vitest";
import { getDailyAdjusted, getIntraday } from "../../../data/alphaVantage.js";
import { Store } from "../../../storage/sqliteStore.js";
import { runLab, monteCarloShuffle, type LabRequest } from "../lab.js";
import { getAllStrategies, getStrategiesForAsset, createEnsembleCombinations, getStrategyById, isVolPremiumStrategy, VOL_PREMIUM_STRATEGY_ID } from "../../strategies/registry.js";

// Cache misses in these tests must never use a developer's provider credentials.
vi.mock("../../../data/alphaVantage.js", () => ({
  getDailyAdjusted: vi.fn(async () => []),
  getIntraday: vi.fn(async () => []),
  getCryptoIntraday: vi.fn(async () => []),
  getHistoricalOptions: vi.fn(async () => []),
}));
vi.mock("../../ai/localLlm.js", () => ({ askMimo: vi.fn() }));

function makeStore(): Store {
  return new Store(":memory:");
}

function insertBars(store: Store, symbol: string, interval: string, count: number, startPrice = 100): void {
  const bars = [];
  let price = startPrice;
  const base = new Date("2024-01-01T09:30:00Z");
  for (let i = 0; i < count; i++) {
    const t = new Date(base.getTime() + i * 15 * 60 * 1000).toISOString();
    const change = (Math.sin(i * 0.05) * 0.005) + 0.001;
    const o = price;
    const c = price * (1 + change);
    const h = Math.max(o, c) * 1.003;
    const l = Math.min(o, c) * 0.997;
    bars.push({ symbol, interval, t, o, h, l, c, v: 10000 + i * 10 });
    price = c;
  }
  store.upsertBars(bars);
}

describe("strategy registry", () => {
  it("getAllStrategies returns all non-ensemble strategies", () => {
    const all = getAllStrategies();
    expect(all.length).toBeGreaterThanOrEqual(8);
    const ids = all.map((s) => s.id);
    expect(ids).toContain("equity_orb");
    expect(ids).toContain("crypto_breakout");
    expect(ids).toContain("momentum");
    expect(ids).toContain("mean_reversion");
    expect(ids).toContain("donchian_breakout");
  });

  it("getStrategiesForAsset('equity') returns equity-compatible strategies", () => {
    const strats = getStrategiesForAsset("equity");
    expect(strats.length).toBeGreaterThanOrEqual(4);
    const ids = strats.map((s) => s.id);
    expect(ids).toContain("equity_orb");
    expect(ids).toContain("momentum");
    expect(ids).toContain("vwap_reclaim");
  });

  it("getStrategiesForAsset('crypto') returns crypto-compatible strategies", () => {
    const strats = getStrategiesForAsset("crypto");
    const ids = strats.map((s) => s.id);
    expect(ids).toContain("crypto_breakout");
    expect(ids).toContain("crypto_mean_reversion");
    expect(ids).toContain("momentum");
    expect(ids).not.toContain("equity_orb"); // equity-only
    expect(ids).not.toContain("vwap_reclaim"); // equity-only
  });

  it("createEnsembleCombinations generates pairs", () => {
    const combos = createEnsembleCombinations("crypto");
    expect(combos.length).toBeGreaterThan(0);
    expect(combos.every((c) => c.isEnsemble)).toBe(true);
  });

  it("getStrategyById returns undefined for unknown id", () => {
    expect(getStrategyById("nonexistent")).toBeUndefined();
  });

  it("getStrategyById returns a known strategy", () => {
    const s = getStrategyById("momentum");
    expect(s).toBeDefined();
    expect(s!.name).toBe("Momentum");
  });

  it("isVolPremiumStrategy correctly identifies vol_premium", () => {
    expect(isVolPremiumStrategy("vol_premium")).toBe(true);
    expect(isVolPremiumStrategy("momentum")).toBe(false);
    expect(VOL_PREMIUM_STRATEGY_ID).toBe("vol_premium");
  });
});

describe("runLab", () => {
  const equityRequest: LabRequest = {
    assetClass: "equity",
    symbols: ["SAMPLE"],
    strategies: ["momentum"],
    startISO: "2024-01-31T00:00:00Z",
    endISO: "2024-03-01T23:59:59Z",
    riskProfile: "conservative",
    judgeMode: "gate",
  };

  it("fetches every touched calendar month even after a 31st and includes provider timestamps on day one", async () => {
    const store = makeStore();
    const intraday = vi.mocked(getIntraday);
    intraday.mockResolvedValueOnce([
      { t: "2024-01-30 15:45:00", o: 1, h: 1, l: 1, c: 1, v: 1 },
      { t: "2024-01-31 09:30:00", o: 1, h: 1, l: 1, c: 1, v: 1 },
    ]);
    const result = await runLab(store, equityRequest);
    expect(result.dataCompletenessPct).toBe(0);
    expect(intraday.mock.calls.map((args) => args[2]?.month)).toEqual(["2024-01", "2024-02", "2024-03"]);
    expect(store.getBars("SAMPLE", "15min").map((bar) => bar.t)).toEqual(["2024-01-31 09:30:00"]);
  });

  it("includes the first daily bar on both a cache miss and a cache hit", async () => {
    const store = makeStore();
    const daily = vi.mocked(getDailyAdjusted);
    const bars = Array.from({ length: 51 }, (_, i) => ({
      t: new Date(Date.UTC(2024, 0, 30 + i)).toISOString().slice(0, 10),
      o: 100, h: 101, l: 99, c: 100, v: 20,
    }));
    daily.mockResolvedValueOnce(bars);
    const request = { ...equityRequest, interval: "1day" as const, endISO: "2024-03-20T23:59:59Z" };
    for (let run = 0; run < 2; run++) {
      const result = await runLab(store, request);
      expect(result.results[0]?.equityCurve).toHaveLength(50);
      expect(result.results[0]?.equityCurve[0]?.t).toBe("2024-01-31");
    }
    expect(daily).toHaveBeenCalledTimes(1);
  });

  it("returns empty results when no bars are cached", async () => {
    const store = makeStore();
    const req: LabRequest = {
      assetClass: "crypto",
      symbols: ["BTC/USD"],
      strategies: ["crypto_breakout"],
      startISO: "2024-01-01T00:00:00Z",
      endISO: "2024-12-31T23:59:59Z",
      riskProfile: "conservative",
      judgeMode: "gate",
    };
    const result = await runLab(store, req);
    expect(result.results).toHaveLength(0);
    expect(result.dataCompletenessPct).toBe(0);
  });

  it("runs backtests on cached bars", async () => {
    const store = makeStore();
    insertBars(store, "BTC/USD", "15min", 5000);

    const req: LabRequest = {
      assetClass: "crypto",
      symbols: ["BTC/USD"],
      strategies: ["crypto_breakout"],
      startISO: "2024-01-01T00:00:00Z",
      endISO: "2024-12-31T23:59:59Z",
      riskProfile: "conservative",
      judgeMode: "gate",
    };
    const result = await runLab(store, req);
    expect(result.results.length).toBe(1);
    expect(result.results[0]!.symbol).toBe("BTC/USD");
    expect(result.results[0]!.strategy).toBe("crypto_breakout");
    expect(result.results[0]!.report.windows).toHaveLength(7);
    expect(result.results[0]!.monteCarlo).toBeDefined();
    expect(result.results[0]!.gateVerdict).toBeDefined();
  });

  it("reports progress via onProgress callback", async () => {
    const store = makeStore();
    insertBars(store, "ETH/USD", "15min", 5000);

    const progress: { done: number; total: number; label: string }[] = [];
    const req: LabRequest = {
      assetClass: "crypto",
      symbols: ["ETH/USD"],
      strategies: ["crypto_breakout"],
      startISO: "2024-01-01T00:00:00Z",
      endISO: "2024-12-31T23:59:59Z",
      riskProfile: "conservative",
      judgeMode: "gate",
    };
    await runLab(store, req, (p) => progress.push({ ...p }));
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1]!.done).toBe(progress[progress.length - 1]!.total);
  });

  it("runs 'auto' mode with all compatible strategies + ensembles", async () => {
    const store = makeStore();
    insertBars(store, "BTC/USD", "15min", 5000);

    const req: LabRequest = {
      assetClass: "crypto",
      symbols: ["BTC/USD"],
      strategies: "auto",
      startISO: "2024-01-01T00:00:00Z",
      endISO: "2024-12-31T23:59:59Z",
      riskProfile: "conservative",
      judgeMode: "gate",
    };
    const result = await runLab(store, req);
    // Should have at least the crypto strategies + ensembles
    expect(result.results.length).toBeGreaterThan(3);
  });

  it("Monte-Carlo has correct shape", async () => {
    const store = makeStore();
    insertBars(store, "BTC/USD", "15min", 5000);

    const req: LabRequest = {
      assetClass: "crypto",
      symbols: ["BTC/USD"],
      strategies: ["crypto_breakout"],
      startISO: "2024-01-01T00:00:00Z",
      endISO: "2024-12-31T23:59:59Z",
      riskProfile: "conservative",
      judgeMode: "gate",
    };
    const result = await runLab(store, req);
    const mc = result.results[0]!.monteCarlo;
    expect(typeof mc.p5ReturnPct).toBe("number");
    expect(typeof mc.pctAboveWater).toBe("number");
    expect(mc.shuffleCount).toBe(1000);
  });

  it("timeframe report has all 7 windows", async () => {
    const store = makeStore();
    insertBars(store, "BTC/USD", "15min", 5000);

    const req: LabRequest = {
      assetClass: "crypto",
      symbols: ["BTC/USD"],
      strategies: ["crypto_breakout"],
      startISO: "2024-01-01T00:00:00Z",
      endISO: "2024-12-31T23:59:59Z",
      riskProfile: "conservative",
      judgeMode: "gate",
    };
    const result = await runLab(store, req);
    const report = result.results[0]!.report;
    const timeframes = report.windows.map((w) => w.timeframe);
    expect(timeframes).toEqual(["1W", "1M", "3M", "1Y", "2Y", "3Y", "ALL"]);
    expect(typeof report.verdict).toBe("string");
    expect(typeof report.recencyHealthy).toBe("boolean");
    expect(typeof report.overallPass).toBe("boolean");
  });
});

describe("monteCarloShuffle", () => {
  const trades = [120, -80, 45, 60, -150, 90, 30, -20, 75, 10].map((pnlUsd) => ({ pnlUsd }));

  it("spreads outcomes when trades are resampled", () => {
    const mc = monteCarloShuffle(trades, 10_000);
    expect(mc.p5ReturnPct).toBeLessThan(mc.p50ReturnPct);
    expect(mc.p50ReturnPct).toBeLessThan(mc.p95ReturnPct);
    expect(mc.pctAboveWater).toBeGreaterThan(0);
    expect(mc.pctAboveWater).toBeLessThanOrEqual(100);
  });

  it("gives the same answer for the same seed", () => {
    expect(monteCarloShuffle(trades, 10_000, 500, 7)).toEqual(monteCarloShuffle(trades, 10_000, 500, 7));
  });

  it("skips runs with too few trades to resample", () => {
    expect(monteCarloShuffle(trades.slice(0, 4), 10_000).shuffleCount).toBe(1000);
    expect(monteCarloShuffle(trades.slice(0, 4), 10_000).p50ReturnPct).toBe(0);
  });
});
