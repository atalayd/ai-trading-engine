import { describe, it, expect } from "vitest";
import { cryptoBreakout, DEFAULT_BREAKOUT } from "../cryptoBreakout";
import type { Bar } from "../types";

function flatBars(n: number, price = 100, vol = 1000): Bar[] {
  return Array.from({ length: n }, (_, i) => ({
    t: new Date(Date.UTC(2026, 0, 1, 0, i * 5)).toISOString(),
    o: price,
    h: price + 0.2,
    l: price - 0.2,
    c: price,
    v: vol,
  }));
}

describe("cryptoBreakout", () => {
  it("enters long on a volume breakout above the prior high in an uptrend", () => {
    const bars = flatBars(60, 100, 1000);
    bars.push({ t: "2026-01-01T05:00:00Z", o: 100, h: 106, l: 100, c: 105, v: 12000 });
    const sig = cryptoBreakout().evaluate({ bars, i: bars.length - 1, position: null });
    expect(sig.action).toBe("enter_long");
    expect(sig.stopPrice!).toBeLessThan(105);
    expect(sig.targetPrice!).toBeGreaterThan(105);
    expect(sig.rr).toBe(DEFAULT_BREAKOUT.targetR);
  });

  it("holds when there is no breakout", () => {
    const bars = flatBars(70, 100, 1000);
    expect(cryptoBreakout().evaluate({ bars, i: bars.length - 1, position: null }).action).toBe("hold");
  });

  it("holds during warmup", () => {
    const bars = flatBars(10, 100, 1000);
    expect(cryptoBreakout().evaluate({ bars, i: 9, position: null }).reason).toBe("warmup");
  });

  const position = { side: "long" as const, entryPrice: 100, entryIndex: 0, stopPrice: 98, targetPrice: 104 };

  it("exits on stop", () => {
    const bars = flatBars(5, 100, 1000);
    bars[2] = { ...bars[2]!, l: 97 };
    expect(cryptoBreakout().evaluate({ bars, i: 2, position }).reason).toBe("stop");
  });

  it("exits on target", () => {
    const bars = flatBars(5, 100, 1000);
    bars[2] = { ...bars[2]!, h: 105 };
    expect(cryptoBreakout().evaluate({ bars, i: 2, position }).reason).toBe("target");
  });

  it("exits on time-stop", () => {
    const bars = flatBars(40, 100, 1000);
    expect(cryptoBreakout().evaluate({ bars, i: 30, position }).reason).toBe("time_stop");
  });
});
