// Portfolio (multi-underlying) walk-forward backtest for the vol-premium strategy.
// Runs several underlyings against ONE shared equity pool and ONE shared
// aggregate-risk budget — so any improvement over single-underlying comes from
// smoother opportunity capture, NOT from stacking exposure (which would trivially
// scale both return and drawdown). Reuses the same tested pure cores as the
// single-underlying harness: buildVerticalSpread, manageCreditSpread,
// sizeDefinedRiskTrade, the cost model, and IV-rank gating.
import { sizeDefinedRiskTrade, type RiskLimits, type DrawdownState } from "../riskEngine.js";
import {
  buildVerticalSpread,
  manageCreditSpread,
  daysToExpiry,
  atmIvFromChain,
  ivRankPercentile,
  type ChainContract,
  type SpreadCriteria,
} from "../strategies/volPremium.js";
import { optionVerticalRoundTripCost, type CostModel } from "../costs.js";
import type { BacktestTrade } from "./volPremiumBacktest.js";

interface OpenPosition {
  symbol: string;
  entryDate: string;
  expiration: string;
  type: "call" | "put";
  shortSymbol: string;
  longSymbol: string;
  shortStrike: number;
  longStrike: number;
  units: number;
  creditPerUnitUsd: number;
  maxLossPerUnitUsd: number;
  widthUsd: number;
  costPerUnitUsd: number;
}

export interface PortfolioLeg {
  symbol: string;
  getChain: (date: string) => ChainContract[];
}

export interface PortfolioBacktestConfig {
  allDates: string[]; // ascending trading dates (YYYY-MM-DD), shared calendar
  legs: PortfolioLeg[];
  criteria: SpreadCriteria;
  targetDteMin: number;
  targetDteMax: number;
  riskLimits: RiskLimits;
  startingEquity: number;
  profitTargetPct?: number;
  stopLossMultiple?: number;
  rollDte?: number;
  costModel?: CostModel;
  minIvRank?: number;
  ivRankWindow?: number;
}

export interface PortfolioBacktestResult {
  trades: (BacktestTrade & { symbol: string })[];
  equityCurve: { t: string; equity: number }[];
  startingEquity: number;
  finalEquity: number;
  totalReturnPct: number;
  tradeCount: number;
  winRatePct: number;
  expectancyUsd: number | null;
  maxDrawdownPct: number;
  sharpe: number | null;
  tradesBySymbol: Record<string, number>;
}

export function runPortfolioVolPremiumBacktest(cfg: PortfolioBacktestConfig): PortfolioBacktestResult {
  let realized = cfg.startingEquity;
  const positions = new Map<string, OpenPosition>(); // one open spread per underlying
  let openRiskUsd = 0; // running Σ(maxLossPerUnit × units) across all open positions
  const trades: (BacktestTrade & { symbol: string })[] = [];
  const equityCurve: { t: string; equity: number }[] = [];
  let peak = cfg.startingEquity;
  let maxDd = 0;
  const dailyReturns: number[] = [];
  let prevEquity = cfg.startingEquity;
  const ivHistory = new Map<string, number[]>(cfg.legs.map((l) => [l.symbol, []]));
  const ivWindow = cfg.ivRankWindow ?? 252;

  for (const date of cfg.allDates) {
    const asOf = new Date(`${date}T00:00:00Z`);
    const chains = new Map<string, ChainContract[]>(cfg.legs.map((l) => [l.symbol, l.getChain(date)]));

    // ---- 1) manage every open position (closes free up shared risk budget) ----
    for (const leg of cfg.legs) {
      const pos = positions.get(leg.symbol);
      if (!pos) continue;
      const chain = chains.get(leg.symbol)!;
      const value = spreadValuePerUnit(chain, pos);
      if (value == null) continue;
      const dte = daysToExpiry(pos.expiration, asOf);
      const mgmt = manageCreditSpread({
        creditReceivedUsd: pos.creditPerUnitUsd,
        currentValueUsd: value,
        dte,
        profitTargetPct: cfg.profitTargetPct,
        stopLossMultiple: cfg.stopLossMultiple,
        rollDte: cfg.rollDte,
      });
      if (mgmt.action !== "hold" || dte <= 0) {
        const cost = pos.costPerUnitUsd * pos.units;
        const pnl = (pos.creditPerUnitUsd - value) * pos.units - cost;
        realized += pnl;
        openRiskUsd -= pos.maxLossPerUnitUsd * pos.units;
        trades.push({
          symbol: pos.symbol,
          entryDate: pos.entryDate,
          exitDate: date,
          type: pos.type,
          shortStrike: pos.shortStrike,
          longStrike: pos.longStrike,
          units: pos.units,
          creditUsd: round2(pos.creditPerUnitUsd * pos.units),
          maxLossUsd: round2(pos.maxLossPerUnitUsd * pos.units),
          exitValueUsd: round2(value * pos.units),
          costUsd: round2(cost),
          pnlUsd: round2(pnl),
          exitReason: dte <= 0 ? "expiry" : mgmt.action,
        });
        positions.delete(leg.symbol);
      }
    }

    // ---- 2) open new positions for flat legs (shared equity + shared risk cap) ----
    const drawdown = rollingDrawdown(equityCurve, realized);
    for (const leg of cfg.legs) {
      if (positions.has(leg.symbol)) continue;
      const chain = chains.get(leg.symbol)!;
      const atmIv = atmIvFromChain(chain);
      if (!ivGateOk(cfg, atmIv, ivHistory.get(leg.symbol)!, ivWindow)) continue;
      const inWindow = chain.filter((c) => {
        const d = daysToExpiry(c.expiration, asOf);
        return d >= cfg.targetDteMin && d <= cfg.targetDteMax;
      });
      const spread = buildVerticalSpread(inWindow, cfg.criteria);
      if (!spread) continue;
      const size = sizeDefinedRiskTrade({
        equity: realized,
        winProb: spread.winProbEstimate,
        creditPerUnit: spread.creditUsd,
        maxLossPerUnit: spread.maxLossUsd,
        limits: cfg.riskLimits,
        drawdown,
        openAggregateRiskUsd: openRiskUsd, // the whole book's risk so far
        openPositions: positions.size,
      });
      if (size.units <= 0) continue;
      const sc = chain.find((c) => c.symbol === spread.shortSymbol);
      const lc = chain.find((c) => c.symbol === spread.longSymbol);
      const costPerUnitUsd = sc && lc
        ? optionVerticalRoundTripCost({ shortBid: sc.bid, shortAsk: sc.ask, longBid: lc.bid, longAsk: lc.ask, model: cfg.costModel })
        : 0;
      positions.set(leg.symbol, {
        symbol: leg.symbol,
        entryDate: date,
        expiration: spread.expiration,
        type: spread.type,
        shortSymbol: spread.shortSymbol,
        longSymbol: spread.longSymbol,
        shortStrike: spread.shortStrike,
        longStrike: spread.longStrike,
        units: size.units,
        creditPerUnitUsd: spread.creditUsd,
        maxLossPerUnitUsd: spread.maxLossUsd,
        widthUsd: spread.widthUsd,
        costPerUnitUsd,
      });
      openRiskUsd += spread.maxLossUsd * size.units;
    }

    // record trailing IV for each leg (for the next entry's IV-rank)
    for (const leg of cfg.legs) {
      const iv = atmIvFromChain(chains.get(leg.symbol)!);
      if (iv != null) ivHistory.get(leg.symbol)!.push(iv);
    }

    // ---- 3) mark combined equity (realized + Σ unrealized across the book) ----
    let unrealized = 0;
    for (const pos of positions.values()) unrealized += unrealizedPnl(chains.get(pos.symbol)!, pos);
    const equity = realized + unrealized;
    equityCurve.push({ t: date, equity: round2(equity) });
    peak = Math.max(peak, equity);
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    if (prevEquity > 0) dailyReturns.push((equity - prevEquity) / prevEquity);
    prevEquity = equity;
  }

  const wins = trades.filter((t) => t.pnlUsd > 0);
  const totalPnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
  const tradesBySymbol: Record<string, number> = {};
  for (const t of trades) tradesBySymbol[t.symbol] = (tradesBySymbol[t.symbol] ?? 0) + 1;
  return {
    trades,
    equityCurve,
    startingEquity: cfg.startingEquity,
    finalEquity: round2(realized),
    totalReturnPct: round2(((realized - cfg.startingEquity) / cfg.startingEquity) * 100),
    tradeCount: trades.length,
    winRatePct: trades.length ? round2((wins.length / trades.length) * 100) : 0,
    expectancyUsd: trades.length >= 5 ? round2(totalPnl / trades.length) : null,
    maxDrawdownPct: round2(maxDd),
    sharpe: annualizedSharpe(dailyReturns),
    tradesBySymbol,
  };
}

function ivGateOk(cfg: PortfolioBacktestConfig, atmIv: number | null, history: number[], window: number): boolean {
  if (cfg.minIvRank == null) return true;
  if (atmIv == null) return true;
  const rank = ivRankPercentile(atmIv, history.slice(-window));
  return rank == null || rank >= cfg.minIvRank;
}

function spreadValuePerUnit(chain: ChainContract[], p: OpenPosition): number | null {
  const short = chain.find((c) => c.symbol === p.shortSymbol);
  const long = chain.find((c) => c.symbol === p.longSymbol);
  if (!short || !long) return null;
  const value = ((short.bid + short.ask) / 2 - (long.bid + long.ask) / 2) * 100;
  return Math.max(0, Math.min(value, p.widthUsd));
}

function unrealizedPnl(chain: ChainContract[], p: OpenPosition): number {
  const value = spreadValuePerUnit(chain, p);
  if (value == null) return 0;
  return (p.creditPerUnitUsd - value) * p.units - p.costPerUnitUsd * p.units;
}

function rollingDrawdown(curve: { equity: number }[], equity: number): DrawdownState {
  const week = curve.slice(-5).map((p) => p.equity);
  const day = curve.slice(-1).map((p) => p.equity);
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
  return round2((mean / sd) * Math.sqrt(252));
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
