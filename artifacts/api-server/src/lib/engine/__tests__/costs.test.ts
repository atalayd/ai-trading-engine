import { describe, it, expect } from "vitest";
import { optionVerticalRoundTripCost, cryptoRoundTripCost, equityRoundTripCost } from "../costs";

describe("optionVerticalRoundTripCost", () => {
  it("sums leg fees + slippage from the bid/ask spreads", () => {
    // each leg half-spread 0.10 → halfSpreadUsd 20; slippage 2·0.5·20 = 20; fees 0.05·4 = 0.2 → 20.2
    expect(optionVerticalRoundTripCost({ shortBid: 1.4, shortAsk: 1.6, longBid: 0.6, longAsk: 0.8 })).toBeCloseTo(20.2, 2);
  });
  it("zero spread → fees only", () => {
    expect(optionVerticalRoundTripCost({ shortBid: 1.5, shortAsk: 1.5, longBid: 0.7, longAsk: 0.7 })).toBeCloseTo(0.2, 2);
  });
});

describe("cryptoRoundTripCost", () => {
  it("~0.6% round trip on $10k at default taker+slippage", () => {
    // fee 2·0.25% = 0.5% = $50; slip 2·5bps = 10bps = $10 → $60
    expect(cryptoRoundTripCost(10_000)).toBeCloseTo(60, 2);
  });
});

describe("equityRoundTripCost", () => {
  it("reg-on-sell + slippage both sides", () => {
    // reg 0.3bps = $0.30; slip 2·2bps = 4bps = $4 → $4.30
    expect(equityRoundTripCost(10_000)).toBeCloseTo(4.3, 2);
  });
});
