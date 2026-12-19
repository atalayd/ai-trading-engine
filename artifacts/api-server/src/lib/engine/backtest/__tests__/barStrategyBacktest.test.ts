import { describe, it, expect } from "vitest";
import { runBarStrategyBacktest } from "../barStrategyBacktest";
import { cryptoBreakout } from "../../strategies/cryptoBreakout";
import { AGGRESSIVE_LIMITS } from "../../riskEngine";
import type { Bar } from "../../strategies/types";

function flatBars(n: number, price = 100, vol = 1000): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: new Date(Date.UTC(2026, 0, 1, 0, i * 15)).toISOString(),
    o: price,
    h: price + 0.2,
    l: price - 0.2,
    c: price,
    v: vol,
  }));
}

describe("runBarStrategyBacktest", () => {
  it("keeps later bars out of every strategy decision", () => {
    const historyLengths: number[] = [];
    runBarStrategyBacktest({
      bars: flatBars(3),
      strategy: {
        name: "history_probe",
        evaluate({ bars }) {
          historyLengths.push(bars.length);
          return { action: "hold", reason: "inspect" };
        },
      },
      riskLimits: AGGRESSIVE_LIMITS,
      startingEquity: 100_000,
      assetClass: "crypto",
    });
    expect(historyLengths).toEqual([1, 2, 3]);
  });

  it("takes one cost-adjusted profitable breakout trade that hits target", () => {
    const bars = flatBars(60, 100, 1000);
    bars.push({ t: "2026-01-01T15:00:00Z", o: 100, h: 106, l: 100, c: 105, v: 12000 }); // breakout (enter @105)
    bars.push({ t: "2026-01-01T15:15:00Z", o: 105, h: 108, l: 105, c: 107, v: 2000 }); // hits target

    const r = runBarStrategyBacktest({
      bars,
      strategy: cryptoBreakout(),
      riskLimits: AGGRESSIVE_LIMITS,
      startingEquity: 100_000,
      assetClass: "crypto",
    });

    expect(r.tradeCount).toBe(1);
    expect(r.trades[0]!.reason).toBe("target");
    expect(r.trades[0]!.costUsd).toBeGreaterThan(0); // crypto fees+slippage applied
    expect(r.trades[0]!.pnlUsd).toBeGreaterThan(0);
    expect(r.finalEquity).toBeGreaterThan(100_000);
  });

  it("takes no trade when there is no setup", () => {
    const r = runBarStrategyBacktest({
      bars: flatBars(80, 100, 1000),
      strategy: cryptoBreakout(),
      riskLimits: AGGRESSIVE_LIMITS,
      startingEquity: 100_000,
      assetClass: "crypto",
    });
    expect(r.tradeCount).toBe(0);
    expect(r.finalEquity).toBe(100_000);
  });
});
