import { describe, it, expect } from "vitest";
import { chainFromAlpaca, spreadToOpenLegs, spreadToCloseLegs } from "../volPremiumLive";
import type { AlpacaOptionContract, OptionSnapshot } from "../../alpaca";
import type { VerticalSpread } from "../strategies/volPremium";

function contract(symbol: string, strike: number): AlpacaOptionContract {
  return {
    id: symbol, symbol, name: symbol, status: "active", tradable: true,
    expiration_date: "2026-07-17", root_symbol: "SPY", underlying_symbol: "SPY",
    type: "put", style: "american", strike_price: String(strike),
  };
}

describe("chainFromAlpaca", () => {
  it("merges contracts + snapshots and drops ones missing greeks/quotes", () => {
    const contracts = [contract("P150", 150), contract("P145", 145), contract("P140", 140)];
    const snaps: Record<string, OptionSnapshot> = {
      P150: { greeks: { delta: -0.3, gamma: 0, theta: 0, vega: 0, rho: 0 }, latestQuote: { bp: 2.0, ap: 2.2, t: "" } },
      P145: { greeks: { delta: -0.2, gamma: 0, theta: 0, vega: 0, rho: 0 }, latestQuote: { bp: 1.0, ap: 1.1, t: "" } },
      // P140 missing → dropped
    };
    const chain = chainFromAlpaca(contracts, snaps);
    expect(chain).toHaveLength(2);
    expect(chain[0]!.strike).toBe(150);
    expect(chain[0]!.delta).toBe(-0.3);
    expect(chain.find((c) => c.symbol === "P140")).toBeUndefined();
  });
});

describe("spread → legs", () => {
  const spread = {
    type: "put", expiration: "2026-07-17", shortSymbol: "P150", longSymbol: "P145",
    shortStrike: 150, longStrike: 145, widthUsd: 500, creditUsd: 120, maxLossUsd: 380, winProbEstimate: 0.8, shortDelta: -0.2,
  } as VerticalSpread;

  it("opens by selling the short and buying the long", () => {
    const legs = spreadToOpenLegs(spread);
    expect(legs).toEqual([
      { symbol: "P150", ratio_qty: 1, side: "sell", position_intent: "sell_to_open" },
      { symbol: "P145", ratio_qty: 1, side: "buy", position_intent: "buy_to_open" },
    ]);
  });

  it("closes by buying back the short and selling the long", () => {
    const legs = spreadToCloseLegs("P150", "P145");
    expect(legs).toEqual([
      { symbol: "P150", ratio_qty: 1, side: "buy", position_intent: "buy_to_close" },
      { symbol: "P145", ratio_qty: 1, side: "sell", position_intent: "sell_to_close" },
    ]);
  });
});
