import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../../../storage/sqliteStore.js";
import { runLab, type LabRequest } from "../lab.js";
import { getAllStrategies, getStrategiesForAsset, createEnsembleCombinations, getStrategyById, isVolPremiumStrategy, VOL_PREMIUM_STRATEGY_ID } from "../../strategies/registry.js";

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