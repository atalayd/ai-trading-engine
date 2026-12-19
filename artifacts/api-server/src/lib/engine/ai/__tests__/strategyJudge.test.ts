import { describe, it, expect, vi, beforeEach } from "vitest";
import { deterministicSuggestion, judgeStrategies, type JudgeInput } from "../strategyJudge";
import { askAi } from "../localLlm";

vi.mock("../localLlm", () => ({ askAi: vi.fn() }));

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

describe("judgeStrategies (AI comment)", () => {
  const inputs = [input("vol_premium", "strong", true, 12, 1.1, 1.6), input("momentum", "weak", false, -3, -0.1, 0.8)];
  beforeEach(() => { vi.mocked(askAi).mockReset(); });

  it("asks the provider it is given and keeps only strategies that were tested", async () => {
    vi.mocked(askAi).mockResolvedValue({
      raw: "", tokensIn: 1, tokensOut: 1, costUsd: 0,
      parsed: { recommendation: "Trade the put spreads.", useStrategies: ["vol_premium", "made_up"], confidence: "medium", rationale: "It passed." },
    });
    const s = await judgeStrategies("DEMO", inputs, "anthropic");
    expect(vi.mocked(askAi).mock.calls[0]![2]).toMatchObject({ provider: "anthropic" });
    expect(s.source).toBe("ai");
    expect(s.useStrategies).toEqual(["vol_premium"]);
  });

  it("falls back to the gate summary when the provider fails", async () => {
    vi.mocked(askAi).mockRejectedValue(new Error("network down"));
    const s = await judgeStrategies("DEMO", inputs, "openai");
    expect(s.source).toBe("fallback");
    expect(s.useStrategies).toEqual(["vol_premium"]);
  });
});
