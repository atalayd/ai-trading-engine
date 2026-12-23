import { describe, it, expect } from "vitest";
import {
  kellyRiskFraction,
  drawdownSizeMultiplier,
  sizeDefinedRiskTrade,
  sizeDirectionalTrade,
  AGGRESSIVE_LIMITS,
  type DrawdownState,
  type SizeInput,
} from "../riskEngine";

const noDrawdown: DrawdownState = { dayDrawdownPct: 0, weekDrawdownPct: 0 };

describe("kellyRiskFraction", () => {
  it("is positive for a genuine edge", () => {
    // 60% win, win 1x / lose 1x → f* = 0.6 - 0.4/1 = 0.2
    expect(kellyRiskFraction(0.6, 1)).toBeCloseTo(0.2, 6);
  });

  it("returns 0 for a non-positive edge", () => {
    expect(kellyRiskFraction(0.5, 1)).toBe(0); // coin flip, even money → no edge
    expect(kellyRiskFraction(0.4, 1)).toBe(0); // negative edge
  });

  it("THE TAIL TEST: rejects a high-hit-rate trade with a terrible payoff", () => {
    // 90% win but you risk 90 to make 10 (b = 0.111): f* = 0.9 - 0.1/0.111 = 0.
    // This is the classic short-vol blow-up trade — the engine refuses it.
    expect(kellyRiskFraction(0.9, 10 / 90)).toBeCloseTo(0, 6);
    // Improve the payoff (risk 80 to make 20) and an edge appears.
    expect(kellyRiskFraction(0.9, 20 / 80)).toBeGreaterThan(0);
  });

  it("guards bad inputs", () => {
    expect(kellyRiskFraction(0, 1)).toBe(0);
    expect(kellyRiskFraction(1, 1)).toBe(0);
    expect(kellyRiskFraction(0.6, 0)).toBe(0);
  });
});

describe("drawdownSizeMultiplier", () => {
  it("full size below the de-size threshold", () => {
    expect(drawdownSizeMultiplier({ dayDrawdownPct: 1, weekDrawdownPct: 1 }, AGGRESSIVE_LIMITS).mult).toBe(1);
  });

  it("halts at the daily breaker", () => {
    const v = drawdownSizeMultiplier({ dayDrawdownPct: 5, weekDrawdownPct: 0 }, AGGRESSIVE_LIMITS);
    expect(v.halted).toBe(true);
    expect(v.mult).toBe(0);
  });

  it("halts at the weekly breaker", () => {
    const v = drawdownSizeMultiplier({ dayDrawdownPct: 0, weekDrawdownPct: 12 }, AGGRESSIVE_LIMITS);
    expect(v.halted).toBe(true);
  });

  it("de-sizes linearly between thresholds", () => {
    // start 2%, halt 5% → at 3.5% day dd, ~halfway → mult ≈ 0.5
    const v = drawdownSizeMultiplier({ dayDrawdownPct: 3.5, weekDrawdownPct: 0 }, AGGRESSIVE_LIMITS);
    expect(v.halted).toBe(false);
    expect(v.mult).toBeGreaterThan(0.4);
    expect(v.mult).toBeLessThan(0.6);
  });
});

function baseInput(over: Partial<SizeInput> = {}): SizeInput {
  return {
    equity: 100_000,
    winProb: 0.8, // ~16-20 delta short leg on a defined-risk credit spread
    creditPerUnit: 150, // risk 350 to make 150 on a 5-wide spread
    maxLossPerUnit: 350,
    limits: AGGRESSIVE_LIMITS,
    drawdown: noDrawdown,
    openAggregateRiskUsd: 0,
    openPositions: 0,
    ...over,
  };
}

describe("sizeDefinedRiskTrade", () => {
  it("sizes a positive-edge spread within caps", () => {
    const r = sizeDefinedRiskTrade(baseInput());
    expect(r.units).toBeGreaterThan(0);
    // Per-trade cap is 3% of 100k = $3,000 at risk.
    expect(r.capitalAtRiskUsd).toBeLessThanOrEqual(3000);
    expect(r.capitalAtRiskUsd).toBe(r.units * 350);
  });

  it("refuses a negative-edge trade", () => {
    const r = sizeDefinedRiskTrade(baseInput({ winProb: 0.5, creditPerUnit: 100, maxLossPerUnit: 400 }));
    expect(r.units).toBe(0);
    expect(r.reason).toMatch(/kelly|edge/i);
  });

  it("returns zero when halted by drawdown", () => {
    const r = sizeDefinedRiskTrade(baseInput({ drawdown: { dayDrawdownPct: 6, weekDrawdownPct: 0 } }));
    expect(r.units).toBe(0);
    expect(r.reason).toMatch(/drawdown/i);
  });

  it("respects the aggregate-risk cap", () => {
    // Aggregate cap = 25% of 100k = $25k; already $24.6k committed → $400 room → exactly one $350 unit.
    const r = sizeDefinedRiskTrade(baseInput({ openAggregateRiskUsd: 24_600 }));
    expect(r.units).toBe(1);
    expect(r.capitalAtRiskUsd).toBe(350);
  });

  it("blocks at max concurrent positions", () => {
    const r = sizeDefinedRiskTrade(baseInput({ openPositions: AGGRESSIVE_LIMITS.maxConcurrentPositions }));
    expect(r.units).toBe(0);
    expect(r.reason).toMatch(/concurrent/i);
  });

  it("de-sizes when a vol filter is applied", () => {
    const full = sizeDefinedRiskTrade(baseInput());
    const cut = sizeDefinedRiskTrade(baseInput({ volMultiplier: 0.3 }));
    expect(cut.capitalAtRiskUsd).toBeLessThan(full.capitalAtRiskUsd);
  });
});

describe("sizeDirectionalTrade", () => {
  const base = {
    equity: 100_000,
    limits: AGGRESSIVE_LIMITS,
    drawdown: noDrawdown,
    openAggregateRiskUsd: 0,
    openPositions: 0,
  };

  it("risks ~the per-trade cap with a wide-enough stop", () => {
    // 5% stop, 3% per-trade cap → risk $3,000, notional $60k, qty 600
    const r = sizeDirectionalTrade({ ...base, entryPrice: 100, stopPrice: 95 });
    expect(r.capitalAtRiskUsd).toBeCloseTo(3000, 0);
    expect(r.notionalUsd).toBeCloseTo(60_000, 0);
    expect(r.qty).toBeCloseTo(600, 0);
  });

  it("caps notional at cash equity for a tight stop (actual risk below target)", () => {
    const r = sizeDirectionalTrade({ ...base, entryPrice: 100, stopPrice: 99 }); // 1% stop
    expect(r.notionalUsd).toBeLessThanOrEqual(95_000);
    expect(r.capitalAtRiskUsd).toBeLessThan(3000);
  });

  it("rejects an invalid stop (>= entry)", () => {
    expect(sizeDirectionalTrade({ ...base, entryPrice: 100, stopPrice: 100 }).notionalUsd).toBe(0);
  });

  it("halts under drawdown", () => {
    const r = sizeDirectionalTrade({ ...base, entryPrice: 100, stopPrice: 95, drawdown: { dayDrawdownPct: 6, weekDrawdownPct: 0 } });
    expect(r.notionalUsd).toBe(0);
  });

  it("rejects a negative-edge Kelly when an edge estimate is given", () => {
    const r = sizeDirectionalTrade({ ...base, entryPrice: 100, stopPrice: 95, winProb: 0.4, rr: 1 });
    expect(r.notionalUsd).toBe(0);
  });
});
