import { describe, it, expect } from "vitest";
import { sliceByTimeframe, type TimeframeGateConfig, DEFAULT_TF_GATE } from "../timeframeSlicer.js";

// Helper: generate a rising equity curve over N days
function risingCurve(days: number, start = 10000, dailyReturn = 0.001): { t: string; equity: number }[] {
  const curve: { t: string; equity: number }[] = [];
  let eq = start;
  const base = new Date("2025-01-01T00:00:00Z");
  for (let i = 0; i < days; i++) {
    const d = new Date(base);
    d.setUTCDate(d.getUTCDate() + i);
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
    expect(allW.expectancyUsd).toBeGreaterThan(0);
    expect(allW.pass).toBe(true);
    expect(report.overallPass).toBe(true);
    expect(report.verdict).toBe("strong");
  });

  it("applies the configured expectancy threshold to each full window", () => {
    const curve = risingCurve(200);
    const trades = spreadTrades(curve, 60, 100);
    const strict = { ...DEFAULT_TF_GATE, full: { ...DEFAULT_TF_GATE.full, minExpectancyUsd: 50 } };
    const report = sliceByTimeframe(curve, trades, { gate: strict });
    for (const window of report.windows.slice(3)) {
      expect(window.expectancyUsd).toBe(46.67);
      expect(window.pass).toBe(false);
      expect(window.reasons).toEqual([expect.stringContaining("expectancy 46.67")]);
    }
  });

  it("keeps a failed full-run gate binding even if the closing marks look healthy", () => {
    const curve = risingCurve(200);
    const trades = spreadTrades(curve, 60);
    expect(sliceByTimeframe(curve, trades).verdict).toBe("strong");
    const fullRunGate = { pass: false, reasons: ["realized return below threshold"] };
    const report = sliceByTimeframe(curve, trades, { fullRunGate });
    expect(report.windows.at(-1)).toMatchObject(fullRunGate);
    expect(report.overallPass).toBe(false);
    expect(report.verdict).not.toBe("strong");
  });

  it.each(["2025-03-04", "2025-03-04 09:30:00", "2025-03-04T09:30:00Z"])(
    "includes the exact seven-day boundary for provider timestamp %s",
    (start) => {
      const end = start.replace("03-04", "03-11");
      const curve = [
        { t: start.replace("03-04", "03-03"), equity: 110 },
        { t: start, equity: 100 },
        { t: end, equity: 90 },
      ];
      const report = sliceByTimeframe(curve, [{ exitDate: start, pnlUsd: -10 }]);
      expect(report.windows[0]).toMatchObject({ tradeCount: 1, returnPct: -10, pass: false });
    },
  );

  it("does not treat missing recent data as a healthy flat period", () => {
    const curve = risingCurve(200);
    const report = sliceByTimeframe(curve, spreadTrades(curve, 60), { asOf: "2026-01-01" });
    expect(report.recencyHealthy).toBe(false);
    expect(report.windows[1]).toMatchObject({ pass: false, reasons: ["insufficient data"] });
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

  it("verdict is stale when the full run fails but a recent window with trades passes", () => {
    const curve = risingCurve(400);
    const trades = spreadTrades(curve, 20, 50);
    const report = sliceByTimeframe(curve, trades);
    expect(report.overallPass).toBe(false); // 20 trades is below the gate's 30
    expect(report.verdict).toBe("stale");
  });

  it("verdict stays weak when the recent windows passed only because nothing traded", () => {
    const curve = risingCurve(400, 10000, 0);
    const early = curve.slice(0, 100);
    const trades = spreadTrades(early, 10, -50);
    const report = sliceByTimeframe(curve, trades);
    const m1 = report.windows.find((w) => w.timeframe === "1M")!;
    expect(m1).toMatchObject({ tradeCount: 0, pass: true });
    expect(report.overallPass).toBe(false);
    expect(report.verdict).toBe("weak");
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
    expect(m1.returnPct).toBeLessThan(0);
    expect(report.overallPass).toBe(true);
    expect(report.verdict).toBe("decaying");
  });

  it("verdict is decaying when ALL passes and the last 3 months gain but fail their own profit factor check", () => {
    const curve = risingCurve(400);
    const early = spreadTrades(curve.slice(0, 250), 40, 100);
    const lastDays = curve.slice(-80);
    const late = lastDays.slice(0, 6).map((p, i) => ({ entryDate: p.t, exitDate: p.t, pnlUsd: i < 2 ? 20 : -30 }));
    const report = sliceByTimeframe(curve, [...early, ...late]);
    const m3 = report.windows.find((w) => w.timeframe === "3M")!;
    expect(m3.returnPct).toBeGreaterThan(0);
    expect(m3.pass).toBe(false);
    expect(report.overallPass).toBe(true);
    expect(report.verdict).toBe("decaying");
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
    expect(w1.tradeCount).toBe(0);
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
    const curve = risingCurve(2);
    const report = sliceByTimeframe(curve, []);
    const w = report.windows.find((w) => w.timeframe === "ALL")!;
    expect(w.sharpe).toBeNull();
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
    expect(m1.pass).toBe(true);
    expect(m3.pass).toBe(true);
    expect(report.recencyHealthy).toBe(true);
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
