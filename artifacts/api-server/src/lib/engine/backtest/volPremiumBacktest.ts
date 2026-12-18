// Walk-forward backtest for the options vol-premium strategy. Data-source-agnostic:
// inject `getChain(date)` (AlphaVantage+SQLite cache for real runs, synthetic for
// tests). Simulates entry (IV gate handled by the caller's date filter / chain),
// defined-risk spread construction, tail-aware Kelly sizing, and 50%/2×/21-DTE
// management — then reports the stats that decide whether the edge is real.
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

interface OpenPosition {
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
  costPerUnitUsd: number; // round-trip fees + slippage per spread unit
}

export interface BacktestTrade {
  entryDate: string;
  exitDate: string;
  type: string;
  shortStrike: number;
  longStrike: number;
  units: number;
  creditUsd: number;
  maxLossUsd: number;
  exitValueUsd: number;
  costUsd: number;
  pnlUsd: number; // net of cost
  exitReason: string;
}

export interface VolPremiumBacktestConfig {
  allDates: string[]; // ascending trading dates (YYYY-MM-DD)
  isEntryDate: (date: string, chain: ChainContract[]) => boolean;
  getChain: (date: string) => ChainContract[];
  criteria: SpreadCriteria;
  targetDteMin: number;
  targetDteMax: number;
  riskLimits: RiskLimits;
  startingEquity: number;
  profitTargetPct?: number;
  stopLossMultiple?: number;
  rollDte?: number;
  costModel?: CostModel;
  /** Only open a spread when trailing IV-rank ≥ this (rich premium). Omit to disable. */
  minIvRank?: number;
  ivRankWindow?: number; // trailing window for IV-rank (default 252 sessions)
}

export interface VolPremiumBacktestResult {
  trades: BacktestTrade[];
  equityCurve: { t: string; equity: number }[];
  startingEquity: number;
  finalEquity: number;
  totalReturnPct: number;
  tradeCount: number;
  winRatePct: number;
  expectancyUsd: number | null;
  maxDrawdownPct: number;
  sharpe: number | null;
}

export function runVolPremiumBacktest(cfg: VolPremiumBacktestConfig): VolPremiumBacktestResult {
  let realized = cfg.startingEquity;
  let position: OpenPosition | null = null;
  const trades: BacktestTrade[] = [];
  const equityCurve: { t: string; equity: number }[] = [];
  let peak = cfg.startingEquity;
  let maxDd = 0;
  const dailyReturns: number[] = [];
  let prevEquity = cfg.startingEquity;
  const atmIvHistory: number[] = [];
  const ivWindow = cfg.ivRankWindow ?? 252;

  for (const date of cfg.allDates) {
    const chain = cfg.getChain(date);
    const asOf = new Date(`${date}T00:00:00Z`);
    const atmIv = atmIvFromChain(chain);

    // ---- manage an open position ----
    if (position) {
      const value = spreadValuePerUnit(chain, position);
      if (value != null) {
        const dte = daysToExpiry(position.expiration, asOf);
        const mgmt = manageCreditSpread({
          creditReceivedUsd: position.creditPerUnitUsd,
          currentValueUsd: value,
          dte,
          profitTargetPct: cfg.profitTargetPct,
          stopLossMultiple: cfg.stopLossMultiple,
          rollDte: cfg.rollDte,
        });
        if (mgmt.action !== "hold" || dte <= 0) {
          const cost = position.costPerUnitUsd * position.units;
          const pnl = (position.creditPerUnitUsd - value) * position.units - cost;
          realized += pnl;
          trades.push({
            entryDate: position.entryDate,
            exitDate: date,
            type: position.type,
            shortStrike: position.shortStrike,
            longStrike: position.longStrike,
            units: position.units,
            creditUsd: round2(position.creditPerUnitUsd * position.units),
            maxLossUsd: round2(position.maxLossPerUnitUsd * position.units),
            exitValueUsd: round2(value * position.units),
            costUsd: round2(cost),
            pnlUsd: round2(pnl),
            exitReason: dte <= 0 ? "expiry" : mgmt.action,
          });
          position = null;
        }
      }
    }

    // ---- open a new position when flat (gated on rich enough IV) ----
    if (!position && cfg.isEntryDate(date, chain) && ivGateOk(cfg, atmIv, atmIvHistory, ivWindow)) {
      const inWindow = chain.filter((c) => {
        const d = daysToExpiry(c.expiration, asOf);
        return d >= cfg.targetDteMin && d <= cfg.targetDteMax;
      });
      const spread = buildVerticalSpread(inWindow, cfg.criteria);
      if (spread) {
        const drawdown = rollingDrawdown(equityCurve, realized);
        const size = sizeDefinedRiskTrade({
          equity: realized,
          winProb: spread.winProbEstimate,
          creditPerUnit: spread.creditUsd,
          maxLossPerUnit: spread.maxLossUsd,
          limits: cfg.riskLimits,
          drawdown,
          openAggregateRiskUsd: 0,
          openPositions: 0,
        });
        if (size.units > 0) {
          const sc = chain.find((c) => c.symbol === spread.shortSymbol);
          const lc = chain.find((c) => c.symbol === spread.longSymbol);
          const costPerUnitUsd = sc && lc
            ? optionVerticalRoundTripCost({ shortBid: sc.bid, shortAsk: sc.ask, longBid: lc.bid, longAsk: lc.ask, model: cfg.costModel })
            : 0;
          position = {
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
          };
        }
      }
    }

    if (atmIv != null) atmIvHistory.push(atmIv); // trailing IV series for the next entry's IV-rank

    // ---- mark equity (realized + unrealized) ----
    const unrealized = position ? unrealizedPnl(chain, position) : 0;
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
  };
}

/** True if IV is rich enough to sell (or gating is disabled / still in warmup). */
function ivGateOk(cfg: VolPremiumBacktestConfig, atmIv: number | null, history: number[], window: number): boolean {
  if (cfg.minIvRank == null) return true;
  if (atmIv == null) return true; // no IV data → don't block
  const rank = ivRankPercentile(atmIv, history.slice(-window));
  return rank == null || rank >= cfg.minIvRank; // null = warmup → allow
}

/** Cost-to-close per unit (USD): buy back the short, sell the long. null if a leg is missing. */
function spreadValuePerUnit(chain: ChainContract[], p: OpenPosition): number | null {
  const short = chain.find((c) => c.symbol === p.shortSymbol);
  const long = chain.find((c) => c.symbol === p.longSymbol);
  if (!short || !long) return null;
  const shortMid = (short.bid + short.ask) / 2;
  const longMid = (long.bid + long.ask) / 2;
  const value = (shortMid - longMid) * 100;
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
  return round2((mean / sd) * Math.sqrt(252)); // daily equity points
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
