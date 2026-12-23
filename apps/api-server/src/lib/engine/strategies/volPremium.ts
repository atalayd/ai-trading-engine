// Options vol-premium strategy: harvest the volatility risk premium by selling
// DEFINED-RISK credit spreads when implied vol is rich. Pure logic — given a
// chain it constructs the spread and gives entry/management decisions; sizing is
// delegated to the tail-aware risk engine. Never naked.
import { evaluateSpreadPct } from "../../optionsRisk.js";
import type { OptionType } from "../../optionsSymbol.js";

/** IV rank: where current IV sits in its trailing range, 0–100. Null if unusable. */
export function ivRank(iv: number, low52w: number, high52w: number): number | null {
  if (![iv, low52w, high52w].every((n) => Number.isFinite(n))) return null;
  if (high52w <= low52w) return null;
  const r = ((iv - low52w) / (high52w - low52w)) * 100;
  return Math.max(0, Math.min(100, r));
}

/** Only sell premium when IV is rich enough (default IV-rank ≥ 50). */
export function shouldSellPremium(rank: number | null, minRank = 50): boolean {
  return rank != null && rank >= minRank;
}

export interface ChainContract {
  symbol: string; // OCC
  type: OptionType;
  strike: number;
  expiration: string; // YYYY-MM-DD
  delta: number; // from snapshot greeks (negative for puts)
  bid: number;
  ask: number;
  iv?: number; // implied volatility (for IV-regime gating)
}

/** ATM implied volatility ≈ the IV of the contract whose |delta| is nearest 0.5. */
export function atmIvFromChain(chain: ChainContract[]): number | null {
  let best: number | null = null;
  let bestDiff = Infinity;
  for (const c of chain) {
    if (c.iv == null || !Number.isFinite(c.iv) || c.iv <= 0) continue;
    const diff = Math.abs(Math.abs(c.delta) - 0.5);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = c.iv;
    }
  }
  return best;
}

/** IV rank as a trailing percentile: % of `history` values at or below `value` (0–100). */
export function ivRankPercentile(value: number, history: number[]): number | null {
  if (!Number.isFinite(value) || history.length < 20) return null;
  const below = history.filter((h) => h <= value).length;
  return (below / history.length) * 100;
}

export interface SpreadCriteria {
  /** "put" → bull-put credit spread; "call" → bear-call credit spread. */
  type: OptionType;
  targetShortDelta: number; // e.g. 0.20 (≈16–20 delta short is typical)
  widthStrikes?: number; // strikes between short and long leg (default 1 = nearest)
  maxSpreadPct?: number; // per-leg bid/ask spread guard
}

export interface VerticalSpread {
  type: OptionType;
  expiration: string; // YYYY-MM-DD (both legs share an expiry)
  shortSymbol: string;
  longSymbol: string;
  shortStrike: number;
  longStrike: number;
  widthUsd: number; // |strike diff| × 100
  creditUsd: number; // net credit per spread (mid)
  maxLossUsd: number; // width − credit (defined risk)
  winProbEstimate: number; // conservative POP proxy = 1 − |short delta|
  shortDelta: number;
}

/**
 * Build a defined-risk vertical credit spread from a chain: pick the short leg
 * nearest the target delta, the long leg `widthStrikes` further OTM. Returns null
 * unless it yields a real net credit with a capped (defined) loss.
 */
export function buildVerticalSpread(chain: ChainContract[], c: SpreadCriteria): VerticalSpread | null {
  const legs = chain
    .filter((x) => x.type === c.type && Number.isFinite(x.delta) && Number.isFinite(x.strike))
    .filter((x) => {
      if (c.maxSpreadPct == null) return true;
      const sp = evaluateSpreadPct(x.bid, x.ask);
      return sp != null && sp <= c.maxSpreadPct;
    })
    .sort((a, b) => a.strike - b.strike);
  if (legs.length < 2) return null;

  // Short leg: |delta| closest to target.
  let short = legs[0]!;
  let best = Infinity;
  for (const x of legs) {
    const d = Math.abs(Math.abs(x.delta) - c.targetShortDelta);
    if (d < best) {
      best = d;
      short = x;
    }
  }

  // Long leg: further OTM (lower strike for puts, higher for calls).
  const otmDir = c.type === "put" ? -1 : 1;
  const candidates = legs
    .filter((x) => x.expiration === short.expiration && Math.sign(x.strike - short.strike) === otmDir)
    .sort((a, b) => Math.abs(a.strike - short.strike) - Math.abs(b.strike - short.strike));
  if (candidates.length === 0) return null;
  const widthIdx = Math.min(Math.max(0, (c.widthStrikes ?? 1) - 1), candidates.length - 1);
  const long = candidates[widthIdx]!;

  const widthUsd = Math.abs(short.strike - long.strike) * 100;
  const shortMid = (short.bid + short.ask) / 2;
  const longMid = (long.bid + long.ask) / 2;
  const creditUsd = (shortMid - longMid) * 100;
  if (!(creditUsd > 0) || !(widthUsd > creditUsd)) return null; // real credit + defined risk

  return {
    type: c.type,
    expiration: short.expiration,
    shortSymbol: short.symbol,
    longSymbol: long.symbol,
    shortStrike: short.strike,
    longStrike: long.strike,
    widthUsd: round2(widthUsd),
    creditUsd: round2(creditUsd),
    maxLossUsd: round2(widthUsd - creditUsd),
    winProbEstimate: round4(Math.max(0, Math.min(1, 1 - Math.abs(short.delta)))),
    shortDelta: short.delta,
  };
}

export type ManageAction = "hold" | "take_profit" | "stop" | "roll";

/**
 * Management rule for an open credit spread. `currentValueUsd` is the cost to
 * close now (P/L = creditReceived − currentValue). Defaults follow well-documented
 * premium-selling mechanics: take ~50% of credit, stop at ~2× credit loss, and
 * close/roll by ~21 DTE to avoid gamma risk into expiry.
 */
export function manageCreditSpread(input: {
  creditReceivedUsd: number;
  currentValueUsd: number;
  dte: number;
  profitTargetPct?: number;
  stopLossMultiple?: number;
  rollDte?: number;
}): { action: ManageAction; reason: string } {
  const profitTarget = input.profitTargetPct ?? 0.5;
  const stopMult = input.stopLossMultiple ?? 2;
  const rollDte = input.rollDte ?? 21;
  const credit = input.creditReceivedUsd;

  if (input.currentValueUsd <= credit * (1 - profitTarget)) {
    return { action: "take_profit", reason: `Captured ≥${Math.round(profitTarget * 100)}% of credit` };
  }
  if (input.currentValueUsd >= credit * (1 + stopMult)) {
    return { action: "stop", reason: `Loss ≥ ${stopMult}× credit received` };
  }
  if (input.dte <= rollDte) {
    return { action: "roll", reason: `≤${rollDte} DTE, close or roll to avoid expiry gamma risk` };
  }
  return { action: "hold", reason: "Within profit/stop/time targets" };
}

/** Whole calendar days until an expiration date (YYYY-MM-DD), from `now` (date-only). */
export function daysToExpiry(expiration: string, now: Date = new Date()): number {
  const exp = new Date(`${expiration}T00:00:00Z`).getTime();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((exp - today) / 86_400_000);
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
