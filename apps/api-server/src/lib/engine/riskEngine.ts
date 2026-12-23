// Tail-aware position-sizing and drawdown control for the autonomous engine.
//
// Pure functions, no I/O — fully unit-testable. This is the "survival layer":
// it sizes by FRACTIONAL KELLY computed on the trade's full payoff (so it
// mathematically refuses the classic short-vol "pick up pennies in front of a
// steamroller" trade), de-sizes through drawdowns, and enforces hard caps on
// per-trade loss, aggregate capital-at-risk, and concurrent positions.

export interface RiskLimits {
  /** Kelly fraction multiplier. 0.5 = half-Kelly. Aggressive may use up to ~0.75. */
  kellyMultiplier: number;
  /** Hard cap on the fraction of equity put at risk in a single trade. */
  maxRiskFractionPerTrade: number;
  /** Hard cap on total capital-at-risk across all open positions, as a fraction of equity. */
  maxAggregateRiskFraction: number;
  /** Max number of concurrent positions. */
  maxConcurrentPositions: number;
  /** Halt new entries once the day's drawdown reaches this percent. */
  dailyDrawdownHaltPct: number;
  /** Halt new entries once the week's drawdown reaches this percent. */
  weeklyDrawdownHaltPct: number;
  /** Begin linearly reducing size once drawdown exceeds this percent. */
  drawdownDesizeStartPct: number;
}

/** Aggressive profile (bigger size INSIDE defined caps — never an uncapped tail). */
export const AGGRESSIVE_LIMITS: RiskLimits = {
  kellyMultiplier: 0.5,
  maxRiskFractionPerTrade: 0.03,
  maxAggregateRiskFraction: 0.25,
  maxConcurrentPositions: 12,
  dailyDrawdownHaltPct: 5,
  weeklyDrawdownHaltPct: 12,
  drawdownDesizeStartPct: 2,
};

export const CONSERVATIVE_LIMITS: RiskLimits = {
  kellyMultiplier: 0.25,
  maxRiskFractionPerTrade: 0.01,
  maxAggregateRiskFraction: 0.1,
  maxConcurrentPositions: 6,
  dailyDrawdownHaltPct: 1.5,
  weeklyDrawdownHaltPct: 5,
  drawdownDesizeStartPct: 1,
};

/**
 * Kelly fraction of bankroll to put AT RISK for a two-outcome bet that wins
 * `payoffRatio`× the amount risked with probability `winProb`, else loses the
 * full amount risked. f* = p − (1−p)/b. Returns 0 for non-positive edge — this
 * is what rejects high-hit-rate / terrible-payoff short-vol trades.
 */
export function kellyRiskFraction(winProb: number, payoffRatio: number): number {
  if (!(winProb > 0 && winProb < 1) || !(payoffRatio > 0)) return 0;
  const f = winProb - (1 - winProb) / payoffRatio;
  return f > 0 ? f : 0;
}

export interface DrawdownState {
  dayDrawdownPct: number;
  weekDrawdownPct: number;
}

export interface DrawdownVerdict {
  mult: number; // [0,1] size multiplier
  halted: boolean;
  reason: string | null;
}

/** Size multiplier from current drawdown; 0 (halted) at the breaker thresholds. */
export function drawdownSizeMultiplier(dd: DrawdownState, limits: RiskLimits): DrawdownVerdict {
  if (dd.dayDrawdownPct >= limits.dailyDrawdownHaltPct) {
    return { mult: 0, halted: true, reason: `Daily drawdown ${dd.dayDrawdownPct.toFixed(1)}% ≥ ${limits.dailyDrawdownHaltPct}% halt` };
  }
  if (dd.weekDrawdownPct >= limits.weeklyDrawdownHaltPct) {
    return { mult: 0, halted: true, reason: `Weekly drawdown ${dd.weekDrawdownPct.toFixed(1)}% ≥ ${limits.weeklyDrawdownHaltPct}% halt` };
  }
  // Normalize the weekly drawdown onto the daily scale, then de-size by the worst.
  const weekOnDailyScale = dd.weekDrawdownPct * (limits.dailyDrawdownHaltPct / limits.weeklyDrawdownHaltPct);
  const worst = Math.max(dd.dayDrawdownPct, weekOnDailyScale);
  if (worst <= limits.drawdownDesizeStartPct) return { mult: 1, halted: false, reason: null };
  const span = limits.dailyDrawdownHaltPct - limits.drawdownDesizeStartPct;
  const mult = span > 0 ? Math.max(0, 1 - (worst - limits.drawdownDesizeStartPct) / span) : 0;
  return { mult, halted: false, reason: null };
}

export interface SizeInput {
  equity: number;
  winProb: number;
  /** $ credit received per unit (defined-risk spread). */
  creditPerUnit: number;
  /** $ maximum loss per unit (defined risk — must be > 0). */
  maxLossPerUnit: number;
  limits: RiskLimits;
  drawdown: DrawdownState;
  /** Sum of max-loss already committed across open positions. */
  openAggregateRiskUsd: number;
  openPositions: number;
  /** [0,1] from a volatility filter (e.g. cut size in a VIX spike). Default 1. */
  volMultiplier?: number;
}

export interface SizeResult {
  units: number;
  capitalAtRiskUsd: number;
  kellyFraction: number;
  appliedFraction: number;
  reason: string | null; // non-null when units === 0
}

/**
 * Size a defined-risk trade (e.g. a credit spread). Returns the integer number
 * of units to trade after Kelly, drawdown de-sizing, the per-trade cap, and the
 * aggregate-risk cap. Never returns size that could exceed the defined max loss.
 */
export function sizeDefinedRiskTrade(input: SizeInput): SizeResult {
  const { equity, winProb, creditPerUnit, maxLossPerUnit, limits, drawdown } = input;
  if (!(equity > 0) || !(maxLossPerUnit > 0)) return zero("Invalid equity or max-loss");
  if (input.openPositions >= limits.maxConcurrentPositions) return zero("Max concurrent positions reached");

  const dd = drawdownSizeMultiplier(drawdown, limits);
  if (dd.halted) return zero(dd.reason);

  const payoffRatio = creditPerUnit / maxLossPerUnit;
  const kelly = kellyRiskFraction(winProb, payoffRatio);
  if (kelly <= 0) return zero("No positive Kelly edge (payoff too poor for the win rate)");

  const vol = clamp01(input.volMultiplier ?? 1);
  // Kelly target → hard per-trade ceiling → THEN de-size for drawdown/vol, so
  // those multipliers always pull below the cap rather than being masked by it.
  let frac = Math.min(kelly * limits.kellyMultiplier, limits.maxRiskFractionPerTrade);
  frac = frac * dd.mult * vol;

  const aggregateRoomUsd = Math.max(0, limits.maxAggregateRiskFraction * equity - input.openAggregateRiskUsd);
  let capitalAtRisk = Math.min(frac * equity, aggregateRoomUsd);
  if (capitalAtRisk < maxLossPerUnit) return zero("Insufficient risk budget for one unit");

  const units = Math.floor(capitalAtRisk / maxLossPerUnit);
  if (units < 1) return zero("Insufficient risk budget for one unit");
  capitalAtRisk = units * maxLossPerUnit;
  return {
    units,
    capitalAtRiskUsd: round2(capitalAtRisk),
    kellyFraction: round4(kelly),
    appliedFraction: round4(frac),
    reason: null,
  };
}

export interface DirectionalSizeInput {
  equity: number;
  entryPrice: number;
  stopPrice: number; // must be < entry for a long
  limits: RiskLimits;
  drawdown: DrawdownState;
  openAggregateRiskUsd: number;
  openPositions: number;
  volMultiplier?: number;
  /** If winProb + rr are given, size by Kelly; else by the per-trade cap. */
  winProb?: number;
  rr?: number;
}

export interface DirectionalSizeResult {
  notionalUsd: number;
  qty: number;
  capitalAtRiskUsd: number;
  reason: string | null;
}

/**
 * Size a long directional trade by fixed-fractional risk: risk a bounded fraction
 * of equity, where the stop distance defines the dollar risk. Optional Kelly when
 * an edge estimate (winProb + reward:risk) is supplied. Notional is capped at cash
 * equity (spot, no leverage) — so a tight stop uses more capital but the same risk.
 */
export function sizeDirectionalTrade(input: DirectionalSizeInput): DirectionalSizeResult {
  const { equity, entryPrice, stopPrice, limits, drawdown } = input;
  if (!(equity > 0) || !(entryPrice > 0) || !(stopPrice > 0) || stopPrice >= entryPrice) {
    return zeroDir("Invalid entry/stop");
  }
  if (input.openPositions >= limits.maxConcurrentPositions) return zeroDir("Max concurrent positions reached");

  const dd = drawdownSizeMultiplier(drawdown, limits);
  if (dd.halted) return zeroDir(dd.reason);

  let frac: number;
  if (input.winProb != null && input.rr != null) {
    const kelly = kellyRiskFraction(input.winProb, input.rr);
    if (kelly <= 0) return zeroDir("No positive Kelly edge");
    frac = kelly * limits.kellyMultiplier;
  } else {
    frac = limits.maxRiskFractionPerTrade;
  }
  frac = Math.min(frac, limits.maxRiskFractionPerTrade);
  const vol = clamp01(input.volMultiplier ?? 1);
  frac = frac * dd.mult * vol;

  let riskUsd = frac * equity;
  const aggRoom = Math.max(0, limits.maxAggregateRiskFraction * equity - input.openAggregateRiskUsd);
  riskUsd = Math.min(riskUsd, aggRoom);
  if (!(riskUsd > 0)) return zeroDir("No risk budget");

  const stopDistFrac = (entryPrice - stopPrice) / entryPrice;
  let notionalUsd = Math.min(riskUsd / stopDistFrac, equity * 0.95);
  if (notionalUsd < 1) return zeroDir("Notional below minimum");
  const capitalAtRiskUsd = notionalUsd * stopDistFrac;
  return { notionalUsd: round2(notionalUsd), qty: round6(notionalUsd / entryPrice), capitalAtRiskUsd: round2(capitalAtRiskUsd), reason: null };
}

function zeroDir(reason: string | null): DirectionalSizeResult {
  return { notionalUsd: 0, qty: 0, capitalAtRiskUsd: 0, reason };
}

function zero(reason: string | null): SizeResult {
  return { units: 0, capitalAtRiskUsd: 0, kellyFraction: 0, appliedFraction: 0, reason };
}
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
