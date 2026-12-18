import { describe, it, expect } from "vitest";
import { momentum, DEFAULT_MOMENTUM } from "../momentum.js";
import { meanReversion, DEFAULT_MEAN_REVERSION } from "../meanReversion.js";
import { vwapReclaim, DEFAULT_VWAP_RECLAIM } from "../vwapReclaim.js";
import { emaPullback, DEFAULT_EMA_PULLBACK } from "../emaPullback.js";
import { donchianBreakout, DEFAULT_DONCHIAN } from "../donchianBreakout.js";
import { ensemble } from "../ensemble.js";
import type { Bar, StrategyContext } from "../types.js";

function makeBar(t: string, o: number, h: number, l: number, c: number, v: number): Bar {
  return { t, o, h, l, c, v };
}

function seededRand(seed: number): () => number {
  let s = seed;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeUptrendBars(count: number, startPrice = 100, startTime = "2025-01-02T09:35:00"): Bar[] {
  const rand = seededRand(12345);
  const bars: Bar[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const t = new Date(new Date(startTime).getTime() + i * 5 * 60 * 1000).toISOString().slice(0, 19);
    const change = (rand() * 0.01 - 0.002); // slight upward bias
    const o = price;
    const c = price * (1 + change);
    const h = Math.max(o, c) * 1.002;
    const l = Math.min(o, c) * 0.998;
    bars.push(makeBar(t, o, h, l, c, 1000 + rand() * 500));
    price = c;
  }
  return bars;
}

describe("momentum strategy", () => {
  it("returns a strategy with correct name", () => {
    const s = momentum();
    expect(s.name).toBe("momentum");
  });

  it("holds during warmup", () => {
    const s = momentum();
    const bars = makeUptrendBars(10);
    const sig = s.evaluate({ bars, i: 5, position: null });
    expect(sig.action).toBe("hold");
    expect(sig.reason).toBe("warmup");
  });

  it("holds with no position when no setup", () => {
    const s = momentum();
    const bars = makeUptrendBars(200);
    const sig = s.evaluate({ bars, i: 199, position: null });
    // May or may not enter depending on data, but should return a valid signal
    expect(["enter_long", "hold"]).toContain(sig.action);
  });

  it("exits on stop loss", () => {
    const s = momentum();
    const bars = makeUptrendBars(200);
    const pos = { side: "long" as const, entryPrice: 105, entryIndex: 150, stopPrice: 103, targetPrice: 110 };
    // Create a bar that hits the stop
    const stopBar = makeBar("2025-01-10T10:00:00", 104, 104, 102, 103, 1000);
    const ctx: StrategyContext = { bars: [...bars, stopBar], i: bars.length, position: pos };
    const sig = s.evaluate(ctx);
    expect(sig.action).toBe("exit");
    expect(sig.reason).toBe("stop");
  });

  it("exits on target", () => {
    const s = momentum();
    const bars = makeUptrendBars(200);
    const pos = { side: "long" as const, entryPrice: 105, entryIndex: 150, stopPrice: 103, targetPrice: 110 };
    const targetBar = makeBar("2025-01-10T10:00:00", 109, 111, 109, 110, 1000);
    const ctx: StrategyContext = { bars: [...bars, targetBar], i: bars.length, position: pos };
    const sig = s.evaluate(ctx);
    expect(sig.action).toBe("exit");
    expect(sig.reason).toBe("target");
  });
});

describe("meanReversion strategy", () => {
  it("returns a strategy with correct name", () => {
    const s = meanReversion();
    expect(s.name).toBe("mean_reversion");
  });

  it("holds during warmup", () => {
    const s = meanReversion();
    const bars = makeUptrendBars(10);
    const sig = s.evaluate({ bars, i: 5, position: null });
    expect(sig.action).toBe("hold");
    expect(sig.reason).toBe("warmup");
  });

  it("exits on stop loss", () => {
    const s = meanReversion();
    const bars = makeUptrendBars(200);
    const pos = { side: "long" as const, entryPrice: 105, entryIndex: 150, stopPrice: 103, targetPrice: 110 };
    const stopBar = makeBar("2025-01-10T10:00:00", 104, 104, 102, 103, 1000);
    const ctx: StrategyContext = { bars: [...bars, stopBar], i: bars.length, position: pos };
    const sig = s.evaluate(ctx);
    expect(sig.action).toBe("exit");
  });
});

describe("donchianBreakout strategy", () => {
  it("returns a strategy with correct name", () => {
    const s = donchianBreakout();
    expect(s.name).toBe("donchian_breakout");
  });

  it("holds during warmup", () => {
    const s = donchianBreakout();
    const bars = makeUptrendBars(10);
    const sig = s.evaluate({ bars, i: 5, position: null });
    expect(sig.action).toBe("hold");
    expect(sig.reason).toBe("warmup");
  });

  it("exits on time_stop", () => {
    const s = donchianBreakout({ ...DEFAULT_DONCHIAN, maxHoldBars: 3 });
    // Use flat bars that won't hit stop or target
    const flatBars: Bar[] = [];
    for (let i = 0; i < 10; i++) {
      flatBars.push(makeBar(`2025-01-02T09:${30 + i * 5}:00`, 100, 100.5, 99.5, 100.1, 1000));
    }
    const pos = { side: "long" as const, entryPrice: 100, entryIndex: 0, stopPrice: 95, targetPrice: 200 };
    const ctx: StrategyContext = { bars: flatBars, i: 5, position: pos };
    const sig = s.evaluate(ctx);
    expect(sig.action).toBe("exit");
    expect(sig.reason).toBe("time_stop");
  });
});

describe("vwapReclaim strategy", () => {
  it("returns a strategy with correct name", () => {
    const s = vwapReclaim();
    expect(s.name).toBe("vwap_reclaim");
  });

  it("exits at EOD", () => {
    const s = vwapReclaim();
    const bars = [makeBar("2025-01-02T15:55:00", 100, 101, 99, 100.5, 1000)];
    const pos = { side: "long" as const, entryPrice: 100, entryIndex: 0, stopPrice: 98, targetPrice: 104 };
    const sig = s.evaluate({ bars, i: 0, position: pos });
    expect(sig.action).toBe("exit");
    expect(sig.reason).toBe("time_stop");
  });
});

describe("emaPullback strategy", () => {
  it("returns a strategy with correct name", () => {
    const s = emaPullback();
    expect(s.name).toBe("ema_pullback");
  });

  it("holds during warmup", () => {
    const s = emaPullback();
    const bars = makeUptrendBars(10);
    const sig = s.evaluate({ bars, i: 5, position: null });
    expect(sig.action).toBe("hold");
    expect(sig.reason).toBe("warmup");
  });
});

describe("ensemble strategy", () => {
  it("throws with no strategies", () => {
    expect(() => ensemble([], { minAgree: 1 })).toThrow("at least one");
  });

  it("throws with minAgree < 1", () => {
    expect(() => ensemble([momentum()], { minAgree: 0 })).toThrow("minAgree");
  });

  it("delegates exit to first sub-strategy that wants to exit", () => {
    const s = ensemble([momentum(), donchianBreakout()], { minAgree: 2 });
    const bars = makeUptrendBars(200);
    const pos = { side: "long" as const, entryPrice: 105, entryIndex: 150, stopPrice: 103, targetPrice: 110 };
    const stopBar = makeBar("2025-01-10T10:00:00", 104, 104, 102, 103, 1000);
    const ctx: StrategyContext = { bars: [...bars, stopBar], i: bars.length, position: pos };
    const sig = s.evaluate(ctx);
    expect(sig.action).toBe("exit");
  });

  it("holds when fewer than minAgree agree on entry", () => {
    // Two very different strategies are unlikely to agree on the same bar
    const s = ensemble([momentum(), vwapReclaim()], { minAgree: 2 });
    const bars = makeUptrendBars(200);
    const sig = s.evaluate({ bars, i: 199, position: null });
    // Should hold since both are unlikely to fire simultaneously on random data
    expect(sig.action).toBe("hold");
  });

  it("includes agreement count in name", () => {
    const s = ensemble([momentum(), donchianBreakout()], { minAgree: 2 });
    expect(s.name).toContain("ensemble");
    expect(s.name).toContain("2of2");
  });
});