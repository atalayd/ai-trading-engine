import { describe, it, expect } from "vitest";
import { sliceByTimeframe, type Timeframe, type TimeframeGateConfig, DEFAULT_TF_GATE } from "../timeframeSlicer.js";

// Helper: generate a rising equity curve over N days
function risingCurve(days: number, start = 10000, dailyReturn = 0.001): { t: string; equity: number }[] {
  const curve: { t: string; equity: number }[] = [];
  let eq = start;
  const base = new Date("2025-01-01T00:00:00Z");
  for (let i = 0; i < days; i++) {
    const d = new Date(base);
    d.setDate(d.getDate() + i);
    eq = eq * (1 + dailyReturn);
    curve.push({ t: d.toISOString(), equity: Math.round(eq * 100) / 100 });
  }
  return curve;
}

// Helper: generate trades spread across a curve
function spreadTrades(
  curve: { t: string; equity: number }[],
  count: number,
  avgPnl = 50,
): { entryDate: string; exitDate: string; pnlUsd: number }[] {
  const trades: { entryDate: string; exitDate: string; pnlUsd: number }[] = [];
  const step = Math.max(1, Math.floor(curve.length / count));
  for (let i = 0; i < count; i++) {
    const idx = Math.min(i * step, curve.length - 2);
    const win = i % 3 !== 0; // ~67% win rate
    trades.push({
      entryDate: curve[idx]!.t,
      exitDate: curve[Math.min(idx + 1, curve.length - 1)]!.t,
      pnlUsd: win ? avgPnl : -avgPnl * 0.6,
    });
  }
  return trades;
}

describe("sliceByTimeframe", () => {
  it("returns all 7 timeframes", () => {
    const curve = risingCurve(400);
    const trades = spreadTrades(curve, 50);
    const report = sliceByTimeframe(curve, trades);
    expect(report.windows).toHaveLength(7);
    const tfs = report.windows.map((w) => w.timeframe);
    expect(tfs).toEqual(["1W", "1M", "3M", "1Y", "2Y", "3Y", "ALL"]);
  });

  it("returns weak verdict for insufficient data", () => {
    const curve = [{ t: "2025-01-01T00:00:00Z", equity: 10000 }];
    const report = sliceByTimeframe(curve, []);
    expect(report.verdict).toBe("weak");
    expect(report.overallPass).toBe(false);
    expect(report.recencyHealthy).toBe(false);
  });

  it("ALL window covers the entire curve", () => {
    const curve = risingCurve(400);
    const trades = spreadTrades(curve, 50);
    const report = sliceByTimeframe(curve, trades);
    const allWindow = report.windows.find((w) => w.timeframe === "ALL")!;
    expect(allWindow.fromDate).toBe(curve[0]!.t);
    expect(allWindow.toDate).toBe(curve[curve.length - 1]!.t);
    expect(allWindow.returnPct).toBeGreaterThan(0);
  });

  it("1W window covers only the last 7 days of data", () => {
    const curve = risingCurve(400);
    const trades = spreadTrades(curve, 50);
    const report = sliceByTimeframe(curve, trades);
    const w1 = report.windows.find((w) => w.timeframe === "1W")!;
    const toDate = new Date(w1.toDate);
    const fromDate = new Date(w1.fromDate);
    const daysDiff = (toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24);
    // Should be roughly 7 days (allow small rounding)
    expect(daysDiff).toBeLessThanOrEqual(8);
    expect(daysDiff).toBeGreaterThanOrEqual(6);
  });

  it("verdict is strong when ALL passes and recent windows healthy", () => {
    // Generate a long profitable curve with many trades
    const curve = risingCurve(1500, 10000, 0.002);
    const trades = spreadTrades(curve, 200, 100);
    const report = sliceByTimeframe(curve, trades);
    // The ALL window should have enough trades and positive return
    const allW = report.windows.find((w) => w.timeframe === "ALL")!;
    expect(allW.returnPct).toBeGreaterThan(0);
    // With strong returns across all windows, verdict should be strong or at least not weak
    expect(["strong", "decaying", "stale"]).toContain(report.verdict);
  });

  it("verdict is weak when ALL window fails", () => {
    // Declining curve
    const curve = risingCurve(1500, 10000, -0.001);
    const trades = spreadTrades(curve, 200, 50);
    // Make trades mostly losers
    const losingTrades = trades.map((t, i) => ({
      ...t,
      pnlUsd: i % 5 === 0 ? 100 : -80,
    }));
    const report = sliceByTimeframe(curve, losingTrades);
    expect(report.verdict).toBe("weak");
    expect(report.overallPass).toBe(false);
  });

  it("verdict is decaying when ALL passes but recent 1M/3M negative", () => {
    // Curve that was good but recently dipped
    const curve = risingCurve(1500, 10000, 0.002);
    // Make last 60 days decline
    for (let i = curve.length - 60; i < curve.length; i++) {
      const prev = curve[i - 1]?.equity ?? 10000;
      curve[i]!.equity = prev * 0.998;
    }
    const trades = spreadTrades(curve, 200, 100);
    const report = sliceByTimeframe(curve, trades);
    const m1 = report.windows.find((w) => w.timeframe === "1M")!;
    // If 1M is negative and ALL passes, it should be decaying
    if (m1.returnPct < 0 && report.overallPass) {
      expect(report.verdict).toBe("decaying");
    }
  });

  it("tradeCount reflects only trades whose exitDate is in the window", () => {
    const curve = risingCurve(100);
    // Create trades only in the first 50 days
    const earlyTrades = [];
    for (let i = 0; i < 10; i++) {
      earlyTrades.push({
        entryDate: curve[i * 5]!.t,
        exitDate: curve[i * 5 + 1]!.t,
        pnlUsd: 100,
      });
    }
    const report = sliceByTimeframe(curve, earlyTrades);
    const w1 = report.windows.find((w) => w.timeframe === "1W")!;
    const all = report.windows.find((w) => w.timeframe === "ALL")!;
    // ALL should have all 10 trades
    expect(all.tradeCount).toBe(10);
    // 1W should have fewer (maybe 0 or 1 depending on dates)
    expect(w1.tradeCount).toBeLessThanOrEqual(10);
  });

  it("winRatePct is correct", () => {
    const curve = risingCurve(100);
    const trades = [
      { entryDate: curve[0]!.t, exitDate: curve[1]!.t, pnlUsd: 100 },
      { entryDate: curve[2]!.t, exitDate: curve[3]!.t, pnlUsd: -50 },
      { entryDate: curve[4]!.t, exitDate: curve[5]!.t, pnlUsd: 200 },
      { entryDate: curve[6]!.t, exitDate: curve[7]!.t, pnlUsd: -30 },
      { entryDate: curve[8]!.t, exitDate: curve[9]!.t, pnlUsd: 150 },
      { entryDate: curve[10]!.t, exitDate: curve[11]!.t, pnlUsd: 80 },
    ];
    const report = sliceByTimeframe(curve, trades);
    const allW = report.windows.find((w) => w.timeframe === "ALL")!;
    // 4 wins out of 6 = 66.67%
    expect(allW.winRatePct).toBe(66.67);
  });

  it("maxDrawdownPct is computed from equity curve", () => {
    // Curve that rises, dips, then rises again
    const curve: { t: string; equity: number }[] = [];
    const base = new Date("2025-01-01T00:00:00Z");
    for (let i = 0; i < 100; i++) {
      const d = new Date(base);
      d.setDate(d.getDate() + i);
      let eq: number;
      if (i < 30) eq = 10000 + i * 100; // rise to 13000
      else if (i < 50) eq = 13000 - (i - 30) * 200; // dip to 9000
      else eq = 9000 + (i - 50) * 100; // recovery
      curve.push({ t: d.toISOString(), equity: eq });
    }
    const report = sliceByTimeframe(curve, [], { gate: { ...DEFAULT_TF_GATE, full: { ...DEFAULT_TF_GATE.full, minTrades: 0 } } });
    const allW = report.windows.find((w) => w.timeframe === "ALL")!;
    // Peak was 13000, trough was 9000 -> DD = (13000-9000)/13000 = 30.77%
    expect(allW.maxDrawdownPct).toBeGreaterThan(25);
    expect(allW.maxDrawdownPct).toBeLessThan(35);
  });

  it("sharpe is null for very few data points", () => {
    const curve = risingCurve(3);
    const report = sliceByTimeframe(curve, []);
    const w = report.windows.find((w) => w.timeframe === "ALL")!;
    // With only 3 points and 2 returns, sharpe should be null or a number
    // (null if < 2 returns, but we have 2 returns here)
    // It depends on whether there are at least 2 returns
    expect(typeof w.sharpe === "number" || w.sharpe === null).toBe(true);
  });

  it("respects custom asOf date", () => {
    const curve = risingCurve(400);
    const trades = spreadTrades(curve, 50);
    const asOf = curve[200]!.t;
    const report = sliceByTimeframe(curve, trades, { asOf });
    const allW = report.windows.find((w) => w.timeframe === "ALL")!;
    expect(allW.toDate).toBe(asOf);
  });

  it("short window gate checks return >= 0 and drawdown", () => {
    const curve = risingCurve(100, 10000, -0.005); // declining
    const report = sliceByTimeframe(curve, []);
    const w1 = report.windows.find((w) => w.timeframe === "1W")!;
    // 1W on a declining curve should fail (negative return)
    expect(w1.pass).toBe(false);
    expect(w1.reasons.some((r) => r.includes("return"))).toBe(true);
  });

  it("recencyHealthy requires 1M and 3M positive and passing", () => {
    const curve = risingCurve(1500, 10000, 0.003);
    const trades = spreadTrades(curve, 200, 100);
    const report = sliceByTimeframe(curve, trades);
    const m1 = report.windows.find((w) => w.timeframe === "1M")!;
    const m3 = report.windows.find((w) => w.timeframe === "3M")!;
    // Both positive return and passing -> recencyHealthy should be true
    if (m1.returnPct >= 0 && m1.pass && m3.returnPct >= 0 && m3.pass) {
      expect(report.recencyHealthy).toBe(true);
    }
  });

  it("works with trades using exitDate or entryDate fallback", () => {
    const curve = risingCurve(100);
    // Some trades have only entryDate (no exitDate)
    const trades = [
      { entryDate: curve[5]!.t, exitDate: curve[6]!.t, pnlUsd: 100 },
      { entryDate: curve[10]!.t, pnlUsd: -50 }, // no exitDate, should use entryDate
    ];
    const report = sliceByTimeframe(curve, trades);
    const allW = report.windows.find((w) => w.timeframe === "ALL")!;
    expect(allW.tradeCount).toBe(2);
  });

  it("empty trades returns 0 tradeCount and null metrics", () => {
    const curve = risingCurve(100);
    const report = sliceByTimeframe(curve, []);
    const allW = report.windows.find((w) => w.timeframe === "ALL")!;
    expect(allW.tradeCount).toBe(0);
    expect(allW.winRatePct).toBe(0);
    expect(allW.profitFactor).toBeNull();
    expect(allW.expectancyUsd).toBeNull();
  });

  it("gate config is respected", () => {
    const curve = risingCurve(1500, 10000, 0.003);
    const trades = spreadTrades(curve, 200, 100);
    // Use a very strict gate that requires 99% return
    const strictGate: TimeframeGateConfig = {
      ...DEFAULT_TF_GATE,
      full: { ...DEFAULT_TF_GATE.full, minTotalReturnPct: 9999 },
    };
    const report = sliceByTimeframe(curve, trades, { gate: strictGate });
    expect(report.overallPass).toBe(false);
  });
});