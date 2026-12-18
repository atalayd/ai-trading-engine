import { describe, it, expect } from "vitest";
import { deterministicSuggestion, type JudgeInput } from "../strategyJudge";

function input(strategy: string, verdict: string, gatePass: boolean, allReturn: number, sharpe: number, pf: number): JudgeInput {
  return {
    strategy,
    verdict,
    gatePass,
    windows: [{ timeframe: "ALL", returnPct: allReturn, profitFactor: pf, maxDrawdownPct: 10, sharpe, tradeCount: 40, pass: gatePass }],
    monteCarloAboveWaterPct: 90,
  };
}

describe("deterministicSuggestion (gate-derived recommendation)", () => {
  it("recommends the best gate-passing 'strong' strategy by Sharpe×PF", () => {
    const s = deterministicSuggestion("SPY", [
      input("vol_premium", "strong", true, 120, 1.8, 3.8),
      input("momentum", "strong", true, 40, 0.9, 1.5),
      input("ema_pullback", "weak", false, -5, -0.2, 0.4),
    ]);
    expect(s.source).toBe("fallback");
    expect(s.useStrategies).toEqual(["vol_premium"]); // highest Sharpe×PF among strong+passing
    expect(s.recommendation).toContain("vol_premium");
  });

  it("recommends NOT trading when nothing passes the gate", () => {
    const s = deterministicSuggestion("NVDA", [
      input("momentum", "stale", false, 0.1, 0.1, 1.03),
      input("ema_pullback", "weak", false, -4.6, -0.5, 0.34),
    ]);
    expect(s.useStrategies).toEqual([]);
    expect(s.recommendation.toLowerCase()).toContain("should not trade");
    expect(s.confidence).toBe("high");
  });
});
