// Generic walk-forward backtest for a bar-based directional Strategy. No look-ahead:
// the strategy only sees bars[0..i]; entries fill at the decision bar's close, exits
// fill intrabar at the stop/target (or close for a time-stop) on a LATER bar. Applies
// the transaction-cost model and the directional risk-sizer. Reports the honest stats.
import type { Bar, Strategy, StrategyPosition } from "../strategies/types.js";
import { sizeDirectionalTrade, type RiskLimits, type DrawdownState } from "../riskEngine.js";
import { cryptoRoundTripCost, equityRoundTripCost, DEFAULT_COSTS, type CostModel } from "../costs.js";

export interface BarBacktestConfig {
  bars: Bar[];
  strategy: Strategy;
  riskLimits: RiskLimits;
  startingEquity: number;
  assetClass: "crypto" | "us_equity";
  costModel?: CostModel;
  /** Last-resort circuit breaker: once drawdown-from-peak hits this %, stop opening
   *  new positions for the rest of the run (catches slow negative-EV bleed that the
   *  rolling-window breaker misses). Default 35%. */
  maxTotalDrawdownPct?: number;
}

export interface BarBacktestTrade {
  entryIndex: number;
  exitIndex: number;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  notionalUsd: number;
  costUsd: number;
  pnlUsd: number;
  reason: string;
}

export interface BarBacktestResult {
  trades: BarBacktestTrade[];
  equityCurve: { t: string; equity: number }[];
  startingEquity: number;
  finalEquity: number;
  totalReturnPct: number;
  tradeCount: number;
  winRatePct: number;
  expectancyUsd: number | null;
  profitFactor: number | null;
  maxDrawdownPct: number;
  sharpe: number | null;
  avgHoldBars: number;
  haltedByDrawdown: boolean;
}

type LivePosition = StrategyPosition & { qty: number; notionalUsd: number; costUsd: number };

export function runBarStrategyBacktest(cfg: BarBacktestConfig): BarBacktestResult {
  const cost = cfg.costModel ?? DEFAULT_COSTS;
  const maxTotalDd = cfg.maxTotalDrawdownPct ?? 35;
  let halted = false;
  let realized = cfg.startingEquity;
  let pos: LivePosition | null = null;
  const trades: BarBacktestTrade[] = [];
  const equityCurve: { t: string; equity: number }[] = [];
  let peak = cfg.startingEquity;
  let maxDd = 0;
  const rets: number[] = [];
  let prevEquity = cfg.startingEquity;

  const closeOut = (i: number, exitPrice: number, reason: string): void => {
    if (!pos) return;
    const pnl = (exitPrice - pos.entryPrice) * pos.qty - pos.costUsd;
    realized += pnl;
    trades.push({
      entryIndex: pos.entryIndex,
      exitIndex: i,
      entryPrice: round2(pos.entryPrice),
      exitPrice: round2(exitPrice),
      qty: pos.qty,
      notionalUsd: pos.notionalUsd,
      costUsd: pos.costUsd,
      pnlUsd: round2(pnl),
      reason,
    });
    pos = null;
  };

  const history: Bar[] = [];
  for (let i = 0; i < cfg.bars.length; i++) {
    const bar = cfg.bars[i]!;
    // Append the current bar without exposing future observations or copying the whole prefix.
    history.push(bar);
    const sig = cfg.strategy.evaluate({ bars: history, i, position: pos });

    if (pos) {
      if (sig.action === "exit") {
        const exitPrice = sig.reason === "stop" ? pos.stopPrice : sig.reason === "target" ? pos.targetPrice : bar.c;
        closeOut(i, exitPrice, sig.reason);
      }
    } else if (!halted && sig.action === "enter_long" && sig.stopPrice != null && sig.targetPrice != null) {
      const entry = bar.c;
      const drawdown = rollingDrawdown(equityCurve, realized);
      const size = sizeDirectionalTrade({
        equity: realized,
        entryPrice: entry,
        stopPrice: sig.stopPrice,
        limits: cfg.riskLimits,
        drawdown,
        openAggregateRiskUsd: 0,
        openPositions: 0,
        winProb: sig.winProb,
        rr: sig.rr,
      });
      if (size.notionalUsd > 0) {
        const costUsd = cfg.assetClass === "crypto" ? cryptoRoundTripCost(size.notionalUsd, cost) : equityRoundTripCost(size.notionalUsd, cost);
        pos = { side: "long", entryPrice: entry, entryIndex: i, stopPrice: sig.stopPrice, targetPrice: sig.targetPrice, qty: size.qty, notionalUsd: size.notionalUsd, costUsd };
      }
    }

    const unrealized = pos ? (bar.c - pos.entryPrice) * pos.qty - pos.costUsd : 0;
    const equity = realized + unrealized;
    equityCurve.push({ t: bar.t, equity: round2(equity) });
    peak = Math.max(peak, equity);
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    if (dd >= maxTotalDd) halted = true; // latching last-resort breaker
    if (prevEquity > 0) rets.push((equity - prevEquity) / prevEquity);
    prevEquity = equity;
  }

  // Close any still-open position at the last close.
  if (pos && cfg.bars.length > 0) closeOut(cfg.bars.length - 1, cfg.bars[cfg.bars.length - 1]!.c, "end");

  const wins = trades.filter((t) => t.pnlUsd > 0);
  const grossProfit = wins.reduce((s, t) => s + t.pnlUsd, 0);
  const grossLoss = -trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0);
  const totalPnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
  const avgHold = trades.length ? trades.reduce((s, t) => s + (t.exitIndex - t.entryIndex), 0) / trades.length : 0;

  return {
    trades,
    equityCurve,
    startingEquity: cfg.startingEquity,
    finalEquity: round2(realized),
    totalReturnPct: round2(((realized - cfg.startingEquity) / cfg.startingEquity) * 100),
    tradeCount: trades.length,
    winRatePct: trades.length ? round2((wins.length / trades.length) * 100) : 0,
    expectancyUsd: trades.length >= 5 ? round2(totalPnl / trades.length) : null,
    profitFactor: grossLoss > 0 ? round2(grossProfit / grossLoss) : grossProfit > 0 ? Infinity : null,
    maxDrawdownPct: round2(maxDd),
    sharpe: annualizedSharpe(rets),
    avgHoldBars: round2(avgHold),
    haltedByDrawdown: halted,
  };
}

function rollingDrawdown(curve: { equity: number }[], equity: number): DrawdownState {
  const week = curve.slice(-100).map((p) => p.equity);
  const day = curve.slice(-20).map((p) => p.equity);
  const weekPeak = Math.max(equity, ...week);
  const dayPeak = Math.max(equity, ...day);
  return {
    dayDrawdownPct: dayPeak > 0 ? Math.max(0, ((dayPeak - equity) / dayPeak) * 100) : 0,
    weekDrawdownPct: weekPeak > 0 ? Math.max(0, ((weekPeak - equity) / weekPeak) * 100) : 0,
  };
}

function annualizedSharpe(returns: number[]): number | null {
  if (returns.length < 2) return null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  const sd = Math.sqrt(variance);
  if (sd === 0) return null;
  // Intraday bars: annualize per-bar returns (~35k 15-min bars/yr for 24/7 crypto). Use a
  // conservative bar-count proxy; treat as a relative score, not an absolute promise.
  return round2((mean / sd) * Math.sqrt(35_000));
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
