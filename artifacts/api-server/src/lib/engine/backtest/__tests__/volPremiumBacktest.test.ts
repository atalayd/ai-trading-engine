import { describe, it, expect } from "vitest";
import { runVolPremiumBacktest } from "../volPremiumBacktest";
import { AGGRESSIVE_LIMITS } from "../../riskEngine";
import { buildOccSymbol } from "../../../optionsSymbol";
import type { ChainContract } from "../../strategies/volPremium";

const EXP = "2026-07-06";
function put(strike: number, delta: number, bid: number, ask: number): ChainContract {
  return {
    symbol: buildOccSymbol({ underlying: "SPY", expiration: EXP, type: "put", strike }),
    type: "put",
    strike,
    expiration: EXP,
    delta,
    bid,
    ask,
  };
}

describe("runVolPremiumBacktest", () => {
  it("opens a +EV spread, takes profit on theta decay, ends up", () => {
    // 95/90 bull-put, ~20-delta short. Credit 125 on a 500-wide spread at 80% win
    // → +EV. By 06-08 the spread decays to 50% → take profit.
    const chains: Record<string, ChainContract[]> = {
      "2026-06-01": [put(90, -0.1, 0.75, 0.95), put(95, -0.2, 2.0, 2.2), put(100, -0.45, 4, 4.4)],
      "2026-06-08": [put(90, -0.05, 0.2, 0.4), put(95, -0.1, 0.7, 0.9), put(100, -0.3, 2.5, 2.9)],
    };
    const result = runVolPremiumBacktest({
      allDates: ["2026-06-01", "2026-06-08"],
      isEntryDate: (d) => d === "2026-06-01",
      getChain: (d) => chains[d] ?? [],
      criteria: { type: "put", targetShortDelta: 0.2, widthStrikes: 1 },
      targetDteMin: 25,
      targetDteMax: 45,
      riskLimits: AGGRESSIVE_LIMITS,
      startingEquity: 100_000,
      profitTargetPct: 0.5,
      stopLossMultiple: 2,
      rollDte: 21,
    });

    expect(result.tradeCount).toBe(1);
    expect(result.trades[0]!.exitReason).toBe("take_profit");
    expect(result.trades[0]!.pnlUsd).toBeGreaterThan(0);
    expect(result.finalEquity).toBeGreaterThan(100_000);
    expect(result.totalReturnPct).toBeGreaterThan(0);
  });

  it("refuses to open a negative-EV spread (Kelly gate, end-to-end)", () => {
    // Credit 80 on a 500-wide spread at 80% win → EV = 0.8·80 − 0.2·420 < 0 → no trade.
    const chains: Record<string, ChainContract[]> = {
      "2026-06-01": [put(90, -0.1, 0.6, 0.8), put(95, -0.2, 1.4, 1.6), put(100, -0.45, 3.2, 3.5)],
    };
    const result = runVolPremiumBacktest({
      allDates: ["2026-06-01"],
      isEntryDate: () => true,
      getChain: (d) => chains[d] ?? [],
      criteria: { type: "put", targetShortDelta: 0.2, widthStrikes: 1 },
      targetDteMin: 25,
      targetDteMax: 45,
      riskLimits: AGGRESSIVE_LIMITS,
      startingEquity: 100_000,
    });

    expect(result.tradeCount).toBe(0);
    expect(result.finalEquity).toBe(100_000);
  });
});
