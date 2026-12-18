import { describe, it, expect } from "vitest";
import { runPortfolioVolPremiumBacktest, type PortfolioLeg } from "../portfolioVolPremiumBacktest";
import { AGGRESSIVE_LIMITS } from "../../riskEngine";
import { buildOccSymbol } from "../../../optionsSymbol";
import type { ChainContract } from "../../strategies/volPremium";

const EXP = "2026-07-06";
function put(underlying: string, strike: number, delta: number, bid: number, ask: number): ChainContract {
  return { symbol: buildOccSymbol({ underlying, expiration: EXP, type: "put", strike }), type: "put", strike, expiration: EXP, delta, bid, ask };
}

// Same decay profile as the single-underlying test, replicated per underlying.
function chainsFor(underlying: string): Record<string, ChainContract[]> {
  return {
    "2026-06-01": [put(underlying, 90, -0.1, 0.75, 0.95), put(underlying, 95, -0.2, 2.0, 2.2), put(underlying, 100, -0.45, 4, 4.4)],
    "2026-06-08": [put(underlying, 90, -0.05, 0.2, 0.4), put(underlying, 95, -0.1, 0.7, 0.9), put(underlying, 100, -0.3, 2.5, 2.9)],
  };
}

describe("runPortfolioVolPremiumBacktest", () => {
  const dates = ["2026-06-01", "2026-06-08"];
  const common = {
    allDates: dates,
    criteria: { type: "put" as const, targetShortDelta: 0.2, widthStrikes: 1 },
    targetDteMin: 25,
    targetDteMax: 45,
    riskLimits: AGGRESSIVE_LIMITS,
    startingEquity: 100_000,
    profitTargetPct: 0.5,
    stopLossMultiple: 2,
    rollDte: 21,
  };

  it("trades both underlyings and reconciles combined equity to the sum of trade P&L", () => {
    const spy = chainsFor("SPY");
    const qqq = chainsFor("QQQ");
    const legs: PortfolioLeg[] = [
      { symbol: "SPY", getChain: (d) => spy[d] ?? [] },
      { symbol: "QQQ", getChain: (d) => qqq[d] ?? [] },
    ];
    const r = runPortfolioVolPremiumBacktest({ ...common, legs });

    expect(r.tradeCount).toBe(2);
    expect(r.tradesBySymbol).toEqual({ SPY: 1, QQQ: 1 });
    expect(r.trades.every((t) => t.exitReason === "take_profit")).toBe(true);
    // Combined equity must equal starting + Σ realized P&L exactly (no double-count).
    const sumPnl = r.trades.reduce((s, t) => s + t.pnlUsd, 0);
    expect(r.finalEquity).toBeCloseTo(100_000 + sumPnl, 2);
    expect(r.finalEquity).toBeGreaterThan(100_000);
  });

  it("a shared concurrent-position cap limits exposure across underlyings", () => {
    // The portfolio shares one position-count budget. Cap it at 1 → the two
    // underlyings cannot both be open in the same step → fewer than 2 trades.
    const spy = chainsFor("SPY");
    const qqq = chainsFor("QQQ");
    const legs: PortfolioLeg[] = [
      { symbol: "SPY", getChain: (d) => spy[d] ?? [] },
      { symbol: "QQQ", getChain: (d) => qqq[d] ?? [] },
    ];
    const cappedLimits = { ...AGGRESSIVE_LIMITS, maxConcurrentPositions: 1 };
    const r = runPortfolioVolPremiumBacktest({ ...common, legs, riskLimits: cappedLimits });
    expect(r.tradeCount).toBeLessThan(2);
  });
});
