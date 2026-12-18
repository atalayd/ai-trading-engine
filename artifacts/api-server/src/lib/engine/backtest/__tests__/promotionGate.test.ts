import { describe, it, expect } from "vitest";
import { evaluatePromotionGate } from "../promotionGate";

describe("evaluatePromotionGate", () => {
  it.each([
    { tradeCount: NaN },
    { maxDrawdownPct: NaN },
    { totalReturnPct: NaN },
    { expectancyUsd: Infinity },
  ])("rejects an invalid measurement %o", (invalid) => {
    const gate = evaluatePromotionGate({
      tradeCount: 60, profitFactor: 2, expectancyUsd: 20, maxDrawdownPct: 10, totalReturnPct: 12,
      ...invalid,
    });
    expect(gate.pass).toBe(false);
    expect(gate.reasons.length).toBeGreaterThan(0);
  });

  it("FAILS the naive breakout (the real -99% BTC result)", () => {
    const g = evaluatePromotionGate({ tradeCount: 849, profitFactor: 0.19, expectancyUsd: -117.18, maxDrawdownPct: 99.5, totalReturnPct: -99.49 });
    expect(g.pass).toBe(false);
    expect(g.reasons.length).toBeGreaterThan(2);
  });

  it("passes a genuinely strong, validated result", () => {
    const g = evaluatePromotionGate({ tradeCount: 120, profitFactor: 1.8, expectancyUsd: 85, maxDrawdownPct: 14, totalReturnPct: 32 });
    expect(g.pass).toBe(true);
    expect(g.reasons).toEqual([]);
  });

  it("fails on too few trades even if other metrics look good", () => {
    const g = evaluatePromotionGate({ tradeCount: 4, profitFactor: 5, expectancyUsd: 500, maxDrawdownPct: 1, totalReturnPct: 12 });
    expect(g.pass).toBe(false);
    expect(g.reasons[0]).toMatch(/too few trades/);
  });

  it("fails on break-even expectancy", () => {
    const g = evaluatePromotionGate({ tradeCount: 100, profitFactor: 1.0, expectancyUsd: 0, maxDrawdownPct: 10, totalReturnPct: 0 });
    expect(g.pass).toBe(false);
  });
});
