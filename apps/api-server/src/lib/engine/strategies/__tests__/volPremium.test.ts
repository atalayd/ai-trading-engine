import { describe, it, expect } from "vitest";
import {
  ivRank,
  shouldSellPremium,
  buildVerticalSpread,
  manageCreditSpread,
  daysToExpiry,
  type ChainContract,
} from "../volPremium";
import { buildOccSymbol } from "../../../optionsSymbol";

const EXP = "2026-07-17";

// A put chain around a ~$100 underlying. Put deltas are negative; |delta| shrinks
// as strikes move further OTM (lower).
function putChain(): ChainContract[] {
  const rows: Array<[number, number, number, number]> = [
    // strike, delta, bid, ask
    [90, -0.1, 0.6, 0.8],
    [95, -0.2, 1.4, 1.6],
    [100, -0.45, 3.2, 3.5],
    [105, -0.7, 6.0, 6.4],
  ];
  return rows.map(([strike, delta, bid, ask]) => ({
    symbol: buildOccSymbol({ underlying: "SPY", expiration: EXP, type: "put", strike }),
    type: "put" as const,
    strike,
    expiration: EXP,
    delta,
    bid,
    ask,
  }));
}

describe("ivRank / shouldSellPremium", () => {
  it("computes and clamps the rank", () => {
    expect(ivRank(0.3, 0.2, 0.4)).toBeCloseTo(50, 6);
    expect(ivRank(0.5, 0.2, 0.4)).toBe(100); // clamped
    expect(ivRank(0.2, 0.2, 0.2)).toBeNull(); // degenerate range
  });
  it("gates premium selling on high IV rank", () => {
    expect(shouldSellPremium(60, 50)).toBe(true);
    expect(shouldSellPremium(40, 50)).toBe(false);
    expect(shouldSellPremium(null)).toBe(false);
  });
});

describe("buildVerticalSpread (bull put)", () => {
  it("selects the ~20-delta short and a lower long, with defined risk", () => {
    const s = buildVerticalSpread(putChain(), { type: "put", targetShortDelta: 0.2, widthStrikes: 1 });
    expect(s).not.toBeNull();
    expect(s!.shortStrike).toBe(95); // closest to 0.20 delta
    expect(s!.longStrike).toBe(90); // one strike further OTM
    expect(s!.widthUsd).toBe(500);
    // credit = (1.5 − 0.7) × 100 = 80; maxLoss = 500 − 80 = 420
    expect(s!.creditUsd).toBe(80);
    expect(s!.maxLossUsd).toBe(420);
    expect(s!.winProbEstimate).toBeCloseTo(0.8, 6); // 1 − |−0.20|
  });

  it("never pairs legs across expirations, even if another expiration is closer in strike", () => {
    const chain = putChain();
    const other = { ...chain[0]!, expiration: "2026-08-21", strike: 94, symbol: "other" };
    const criteria = { type: "put" as const, targetShortDelta: 0.2 };
    expect(buildVerticalSpread([...chain, other], criteria)?.longStrike).toBe(90);
    expect(buildVerticalSpread([...chain.slice(1), other], criteria)).toBeNull();
  });

  it("returns null when no real credit is available", () => {
    // Invert bids/asks so the further-OTM long costs more than the short collects.
    const weird = putChain().map((c) => (c.strike === 95 ? { ...c, bid: 0.1, ask: 0.2 } : c));
    expect(buildVerticalSpread(weird, { type: "put", targetShortDelta: 0.2 })).toBeNull();
  });

  it("applies the per-leg spread guard", () => {
    const wide = putChain().map((c) => (c.strike === 90 ? { ...c, bid: 0.1, ask: 2.0 } : c));
    // strike-90 leg now has a huge spread → filtered → no long leg below 95 → null
    const s = buildVerticalSpread(wide, { type: "put", targetShortDelta: 0.2, widthStrikes: 1, maxSpreadPct: 20 });
    expect(s).toBeNull();
  });
});

describe("manageCreditSpread", () => {
  const credit = 100;
  it("takes profit at ≥50% captured", () => {
    expect(manageCreditSpread({ creditReceivedUsd: credit, currentValueUsd: 50, dte: 30 }).action).toBe("take_profit");
  });
  it("stops at ≥2× credit loss", () => {
    expect(manageCreditSpread({ creditReceivedUsd: credit, currentValueUsd: 300, dte: 30 }).action).toBe("stop");
  });
  it("rolls at ≤21 DTE", () => {
    expect(manageCreditSpread({ creditReceivedUsd: credit, currentValueUsd: 80, dte: 21 }).action).toBe("roll");
  });
  it("holds otherwise", () => {
    expect(manageCreditSpread({ creditReceivedUsd: credit, currentValueUsd: 80, dte: 30 }).action).toBe("hold");
  });
});

describe("daysToExpiry", () => {
  it("counts whole days to expiry", () => {
    const now = new Date("2026-07-01T12:00:00Z");
    expect(daysToExpiry("2026-07-17", now)).toBe(16);
  });
});
