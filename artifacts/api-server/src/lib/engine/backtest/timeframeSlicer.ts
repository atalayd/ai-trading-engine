// Multi-timeframe slicer — the core new primitive for the Backtest Lab.
// Given a finished backtest's equityCurve and trades, produce per-window stats
// anchored at the END of the run (trailing from the last date). Pure, no I/O.

import { evaluatePromotionGate, DEFAULT_GATE, type GateThresholds, type GateInput, type GateResult } from "./promotionGate.js";

export type Timeframe = "1W" | "1M" | "3M" | "1Y" | "2Y" | "3Y" | "ALL";

export interface WindowStats {
  timeframe: Timeframe;
  fromDate: string;
  toDate: string;
  returnPct: number;
  tradeCount: number;
  winRatePct: number;
  profitFactor: number | null;
  expectancyUsd: number | null;
  maxDrawdownPct: number;
  sharpe: number | null;
  pass: boolean;
  reasons: string[];
}

export interface TimeframeReport {
  windows: WindowStats[];
  recencyHealthy: boolean;
  overallPass: boolean;
  verdict: "strong" | "decaying" | "stale" | "weak";
}

/** Timeframe-aware gate thresholds. Short windows can't meet minTrades. */
export interface TimeframeGateConfig {
  /** Full gate applied to 1Y/2Y/3Y/ALL windows. */
  full: GateThresholds;
  /** For 3M: if tradeCount >= this, also require profitFactor >= 1.0. */
  mediumMinTrades: number;
  /** Max drawdown cap for short windows (1W/1M). */
  shortMaxDrawdownPct: number;
}

export const DEFAULT_TF_GATE: TimeframeGateConfig = {
  full: DEFAULT_GATE,
  mediumMinTrades: 5,
  shortMaxDrawdownPct: DEFAULT_GATE.maxDrawdownPct,
};

const WINDOW_DAYS: Record<Timeframe, number> = {
  "1W": 7,
  "1M": 30,
  "3M": 91,
  "1Y": 365,
  "2Y": 730,
  "3Y": 1095,
  "ALL": Infinity,
};

const TIMEFRAMES: Timeframe[] = ["1W", "1M", "3M", "1Y", "2Y", "3Y", "ALL"];

function addDays(iso: string, days: number): string {
  // Preserve the provider's timestamp format (daily, intraday or ISO) so
  // inclusive string comparisons still match the first bar across DST.
  const d = new Date(iso.slice(0, 10));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10) + iso.slice(10);
}

/** Filter equity points within [fromDate, toDate]. */
function sliceEquity(
  curve: { t: string; equity: number }[],
  fromDate: string,
  toDate: string,
): { t: string; equity: number }[] {
  return curve.filter((p) => p.t >= fromDate && p.t <= toDate);
}

/** Filter trades whose exitDate is within [fromDate, toDate]. */
function sliceTrades(
  trades: { entryDate?: string; exitDate?: string; pnlUsd: number }[],
  fromDate: string,
  toDate: string,
): { entryDate?: string; exitDate?: string; pnlUsd: number }[] {
  return trades.filter((t) => {
    const exit = t.exitDate ?? t.entryDate;
    if (!exit) return false;
    return exit >= fromDate && exit <= toDate;
  });
}

/** Compute max drawdown % from an equity series. */
function maxDrawdownFromCurve(equityPoints: { equity: number }[]): number {
  if (equityPoints.length < 2) return 0;
  let peak = equityPoints[0]!.equity;
  let maxDd = 0;
  for (const p of equityPoints) {
    if (p.equity > peak) peak = p.equity;
    const dd = peak > 0 ? ((peak - p.equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd;
}

/** Compute annualized Sharpe from daily return series. */
function sharpeFromReturns(returns: number[]): number | null {
  if (returns.length < 2) return null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  const sd = Math.sqrt(variance);
  if (sd === 0) return null;
  // Annualize: ~252 trading days for equities, ~365 for crypto. Use 252 as conservative default.
  return round2((mean / sd) * Math.sqrt(252));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Compute profit factor from trades. */
function profitFactor(trades: { pnlUsd: number }[]): number | null {
  const wins = trades.filter((t) => t.pnlUsd > 0);
  const losses = trades.filter((t) => t.pnlUsd < 0);
  const grossProfit = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.pnlUsd, 0);
  if (grossLoss <= 0) return grossProfit > 0 ? Infinity : null;
  return round2(grossProfit / grossLoss);
}

/** Compute expectancy per trade. */
function expectancy(trades: { pnlUsd: number }[]): number | null {
  if (trades.length < 5) return null;
  const total = trades.reduce((s, t) => s + t.pnlUsd, 0);
  return round2(total / trades.length);
}

/** Compute win rate % */
function winRate(trades: { pnlUsd: number }[]): number {
  if (trades.length === 0) return 0;
  const wins = trades.filter((t) => t.pnlUsd > 0).length;
  return round2((wins / trades.length) * 100);
}

/** Timeframe-aware gate evaluation for a single window. */
function evaluateWindowGate(
  tf: Timeframe,
  stats: Pick<WindowStats, "tradeCount" | "returnPct" | "maxDrawdownPct" | "profitFactor" | "expectancyUsd">,
  gate: TimeframeGateConfig,
): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];

  if (tf === "1W" || tf === "1M") {
    // Short windows: judge on return >= 0 and drawdown within limit
    if (stats.returnPct < 0) reasons.push(`return ${stats.returnPct}% < 0`);
    if (stats.maxDrawdownPct > gate.shortMaxDrawdownPct) {
      reasons.push(`max drawdown ${stats.maxDrawdownPct}% > ${gate.shortMaxDrawdownPct}%`);
    }
  } else if (tf === "3M") {
    // Medium window: positive return, bounded drawdown, PF if enough trades
    if (stats.returnPct < 0) reasons.push(`return ${stats.returnPct}% < 0`);
    if (stats.maxDrawdownPct > gate.full.maxDrawdownPct) {
      reasons.push(`max drawdown ${stats.maxDrawdownPct}% > ${gate.full.maxDrawdownPct}%`);
    }
    if (stats.tradeCount >= gate.mediumMinTrades) {
      if (!(stats.profitFactor != null && stats.profitFactor >= 1.0)) {
        reasons.push(`profit factor ${stats.profitFactor ?? "n/a"} < 1.0`);
      }
    }
  } else {
    // Full gate for 1Y/2Y/3Y/ALL
    const input: GateInput = {
      tradeCount: stats.tradeCount,
      profitFactor: stats.profitFactor,
      expectancyUsd: stats.expectancyUsd,
      maxDrawdownPct: stats.maxDrawdownPct,
      totalReturnPct: stats.returnPct,
    };
    const result = evaluatePromotionGate(input, gate.full);
    return result;
  }

  return { pass: reasons.length === 0, reasons };
}

export function sliceByTimeframe(
  equityCurve: { t: string; equity: number }[],
  trades: { entryDate?: string; exitDate?: string; pnlUsd: number }[],
  opts?: { gate?: TimeframeGateConfig; asOf?: string; fullRunGate?: GateResult },
): TimeframeReport {
  const gate = opts?.gate ?? DEFAULT_TF_GATE;

  if (equityCurve.length < 2) {
    return {
      windows: TIMEFRAMES.map((tf) => ({
        timeframe: tf,
        fromDate: "",
        toDate: "",
        returnPct: 0,
        tradeCount: 0,
        winRatePct: 0,
        profitFactor: null,
        expectancyUsd: null,
        maxDrawdownPct: 0,
        sharpe: null,
        pass: false,
        reasons: ["insufficient data"],
      })),
      recencyHealthy: false,
      overallPass: false,
      verdict: "weak",
    };
  }

  const toDate = opts?.asOf ?? equityCurve[equityCurve.length - 1]!.t;
  const fullFromDate = equityCurve[0]!.t;

  const windows: WindowStats[] = TIMEFRAMES.map((tf) => {
    const days = WINDOW_DAYS[tf];
    const fromDate = days === Infinity ? fullFromDate : addDays(toDate, -days);
    const effectiveFrom = fromDate < fullFromDate ? fullFromDate : fromDate;

    const eqSlice = sliceEquity(equityCurve, effectiveFrom, toDate);
    const tradeSlice = sliceTrades(trades, effectiveFrom, toDate);

    const returnPct =
      eqSlice.length >= 2
        ? round2(((eqSlice[eqSlice.length - 1]!.equity - eqSlice[0]!.equity) / Math.abs(eqSlice[0]!.equity || 1)) * 100)
        : 0;

    const maxDrawdownPct = maxDrawdownFromCurve(eqSlice);
    const dailyReturns: number[] = [];
    for (let i = 1; i < eqSlice.length; i++) {
      const prev = eqSlice[i - 1]!.equity;
      if (prev > 0) dailyReturns.push((eqSlice[i]!.equity - prev) / prev);
    }
    const sharpe = sharpeFromReturns(dailyReturns);
    const pf = profitFactor(tradeSlice);
    const exp = expectancy(tradeSlice);
    const wr = winRate(tradeSlice);

    const gateResult = eqSlice.length < 2
      ? { pass: false, reasons: ["insufficient data"] }
      : evaluateWindowGate(tf, {
          tradeCount: tradeSlice.length,
          returnPct,
          maxDrawdownPct,
          profitFactor: pf,
          expectancyUsd: exp,
        }, gate);

    // The full run also checks realized P&L, which may differ from the last
    // marked position. A passing curve cannot override a failed full run.
    if (tf === "ALL" && opts?.fullRunGate?.pass === false) {
      gateResult.pass = false;
      gateResult.reasons = [...new Set([...gateResult.reasons, ...opts.fullRunGate.reasons])];
    }

    return {
      timeframe: tf,
      fromDate: effectiveFrom,
      toDate,
      returnPct,
      tradeCount: tradeSlice.length,
      winRatePct: wr,
      profitFactor: pf,
      expectancyUsd: exp,
      maxDrawdownPct: round2(maxDrawdownPct),
      sharpe,
      pass: gateResult.pass,
      reasons: gateResult.reasons,
    };
  });

  // Derive verdict
  const allWindow = windows.find((w) => w.timeframe === "ALL")!;
  const m1Window = windows.find((w) => w.timeframe === "1M")!;
  const m3Window = windows.find((w) => w.timeframe === "3M")!;

  const recencyHealthy =
    m1Window.returnPct >= 0 &&
    m1Window.pass &&
    m3Window.returnPct >= 0 &&
    m3Window.pass;

  const overallPass = allWindow.pass;

  let verdict: TimeframeReport["verdict"];
  if (overallPass && recencyHealthy) {
    verdict = "strong";
  } else if (overallPass) {
    // The full run passes but the last 1 or 3 months lost money or failed their own checks.
    verdict = "decaying";
  } else if (!overallPass && windows.some((w) => ["1M", "3M", "1Y"].includes(w.timeframe) && w.pass && w.tradeCount > 0)) {
    // A recent window with no trades has nothing to judge, so it cannot lift a failed run.
    verdict = "stale";
  } else {
    verdict = "weak";
  }

  return { windows, recencyHealthy, overallPass, verdict };
}
