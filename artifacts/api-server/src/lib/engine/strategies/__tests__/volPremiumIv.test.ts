import { describe, it, expect } from "vitest";
import { atmIvFromChain, ivRankPercentile, type ChainContract } from "../volPremium";

function c(strike: number, delta: number, iv: number): ChainContract {
  return { symbol: `P${strike}`, type: "put", strike, expiration: "2026-07-17", delta, bid: 1, ask: 1.1, iv };
}

describe("atmIvFromChain", () => {
  it("returns the IV of the contract nearest 0.5 delta", () => {
    const chain = [c(150, -0.2, 0.25), c(155, -0.48, 0.22), c(160, -0.8, 0.3)];
    expect(atmIvFromChain(chain)).toBe(0.22); // -0.48 is closest to 0.5
  });
  it("ignores contracts missing/zero IV", () => {
    const chain = [c(155, -0.5, 0), c(150, -0.45, 0.27)];
    expect(atmIvFromChain(chain)).toBe(0.27);
  });
  it("returns null when no usable IV", () => {
    expect(atmIvFromChain([{ symbol: "x", type: "put", strike: 1, expiration: "2026-07-17", delta: -0.5, bid: 1, ask: 1 }])).toBeNull();
  });
});

describe("ivRankPercentile", () => {
  it("computes the trailing percentile", () => {
    const history = Array.from({ length: 100 }, (_, i) => i / 100); // 0.00..0.99
    expect(ivRankPercentile(0.5, history)).toBeCloseTo(51, 0); // ~51% at or below 0.5
    expect(ivRankPercentile(0.95, history)).toBeCloseTo(96, 0);
  });
  it("returns null with too little history (warmup)", () => {
    expect(ivRankPercentile(0.3, [0.2, 0.4])).toBeNull();
  });
});
