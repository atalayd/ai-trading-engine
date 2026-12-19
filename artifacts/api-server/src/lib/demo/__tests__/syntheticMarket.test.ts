import { describe, expect, it } from "vitest";
import {
  blackScholesPut,
  isSyntheticSymbol,
  quoteOccSymbol,
  syntheticBars,
  syntheticClose,
  syntheticPutChain,
  syntheticTradingDays,
} from "../syntheticMarket";
import { runBarStrategyBacktest } from "../../engine/backtest/barStrategyBacktest";
import { cryptoBreakout } from "../../engine/strategies/cryptoBreakout";
import { CONSERVATIVE_LIMITS } from "../../engine/riskEngine";

describe("synthetic market", () => {
  it("only knows its two made-up symbols", () => {
    expect(isSyntheticSymbol("DEMO")).toBe(true);
    expect(isSyntheticSymbol("demo/usd")).toBe(true);
    expect(isSyntheticSymbol("SPY")).toBe(false);
    expect(() => syntheticClose("SPY", "2024-01-02")).toThrow("not a synthetic symbol");
  });

  it("gives the same bars every time, whatever was asked first", () => {
    const later = syntheticBars("DEMO", "15min", "2025-03-03", "2025-03-07");
    const earlier = syntheticBars("DEMO", "1day", "2019-01-02", "2019-01-04");
    expect(syntheticBars("DEMO", "15min", "2025-03-03", "2025-03-07")).toEqual(later);
    expect(syntheticBars("DEMO", "1day", "2019-01-02", "2019-01-04")).toEqual(earlier);
  });

  it("uses the data provider's text format and real session hours", () => {
    const day = syntheticBars("DEMO", "15min", "2025-03-03", "2025-03-03");
    expect(day).toHaveLength(26);
    expect(day[0]!.t).toBe("2025-03-03 09:30:00");
    expect(day.at(-1)!.t).toBe("2025-03-03 15:45:00");
    expect(syntheticBars("DEMO", "1day", "2025-03-03", "2025-03-03")[0]!.t).toBe("2025-03-03");
    // The coin trades through the night and the weekend.
    expect(syntheticBars("DEMO/USD", "15min", "2025-03-01", "2025-03-01")).toHaveLength(96);
    expect(syntheticTradingDays("DEMO", "2025-03-01", "2025-03-09")).toEqual(
      ["2025-03-03", "2025-03-04", "2025-03-05", "2025-03-06", "2025-03-07"],
    );
  });

  it("keeps every bar internally consistent", () => {
    for (const b of syntheticBars("DEMO/USD", "5min", "2024-06-01", "2024-06-03")) {
      expect(b.h).toBeGreaterThanOrEqual(Math.max(b.o, b.c));
      expect(b.l).toBeLessThanOrEqual(Math.min(b.o, b.c));
      expect(b.l).toBeGreaterThan(0);
      expect(b.v).toBeGreaterThan(0);
    }
  });

  it("closes each day at the daily bar's close and reuses the last close on weekends", () => {
    const daily = syntheticBars("DEMO", "1day", "2025-03-07", "2025-03-07")[0]!;
    const intraday = syntheticBars("DEMO", "15min", "2025-03-07", "2025-03-07");
    expect(intraday.at(-1)!.c).toBeCloseTo(daily.c, 3);
    expect(syntheticClose("DEMO", "2025-03-08")).toBe(syntheticClose("DEMO", "2025-03-07"));
  });

  it("prices puts sensibly", () => {
    const atm = blackScholesPut(100, 100, 30 / 365, 0.2);
    const otm = blackScholesPut(100, 90, 30 / 365, 0.2);
    expect(atm.price).toBeGreaterThan(otm.price);
    expect(atm.delta).toBeCloseTo(-0.46, 1);
    expect(blackScholesPut(100, 110, 0, 0.2)).toEqual({ price: 10, delta: -1 });
  });

  it("lists a put chain with bids under asks and stable contract symbols", () => {
    const chain = syntheticPutChain("DEMO", "2025-03-03");
    expect(chain.length).toBeGreaterThan(50);
    for (const c of chain) {
      expect(c.symbol).toMatch(/^DEMO\d{6}P\d{8}$/);
      expect(c.bid).toBeGreaterThan(0);
      expect(c.ask).toBeGreaterThan(c.bid);
      expect(c.delta).toBeLessThanOrEqual(0);
      expect(quoteOccSymbol(c.symbol, "2025-03-03").bid).toBe(c.bid);
    }
    expect(syntheticPutChain("DEMO/USD", "2025-03-03")).toEqual([]);
  });
  it("gives the coin enough volume surges for the breakout strategy to trade through a year", () => {
    const bars = syntheticBars("DEMO/USD", "15min", "2025-11-20", "2026-11-20");
    const result = runBarStrategyBacktest({ bars, strategy: cryptoBreakout(), riskLimits: CONSERVATIVE_LIMITS, startingEquity: 10000, assetClass: "crypto" });
    expect(result.tradeCount).toBeGreaterThanOrEqual(10);
  });
});
