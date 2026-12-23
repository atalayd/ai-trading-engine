// Pure options risk checks. No broker dependency so it is fully
// unit-testable and can gate both autonomous and user-directed options trades.
import { parseOccSymbol, type OptionLegSpec } from "./optionsSymbol.js";

export interface OptionLegPriced extends OptionLegSpec {
  price: number; // per-contract premium in dollars (e.g. mid or marketable price)
  bid?: number;
  ask?: number;
  delta?: number;
}

export interface OptionRiskLimits {
  maxSpreadPct: number; // reject a leg whose bid/ask spread exceeds this
  maxLossUsd: number; // reject if the structure's worst-case loss exceeds this
  allowNakedShort: boolean; // if false, undefined-risk structures are rejected
  contractMultiplier?: number; // default 100
}

export interface OptionRiskResult {
  approved: boolean;
  blockedReason: string | null;
  netDebitUsd: number; // positive = net debit (you pay), negative = net credit
  maxLossUsd: number | null; // null = unbounded / undefined risk
  definedRisk: boolean;
}

/** Bid/ask spread as a percentage of the mid; null if the quote is unusable. */
export function evaluateSpreadPct(bid: number, ask: number): number | null {
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask <= 0 || bid < 0 || ask < bid) return null;
  const mid = (bid + ask) / 2;
  if (mid <= 0) return null;
  return ((ask - bid) / mid) * 100;
}

/**
 * Defined risk iff every short leg is covered by a long leg of the same option
 * type and expiration (which caps the loss to the strike difference). This
 * conservatively rejects any naked short.
 */
export function isDefinedRisk(legs: OptionLegSpec[]): boolean {
  const buckets = new Map<string, { longQty: number; shortQty: number }>();
  for (const leg of legs) {
    const p = parseOccSymbol(leg.symbol);
    const key = `${p.type}_${p.expiration}`;
    const b = buckets.get(key) ?? { longQty: 0, shortQty: 0 };
    if (leg.side === "buy") b.longQty += leg.ratioQty;
    else b.shortQty += leg.ratioQty;
    buckets.set(key, b);
  }
  for (const { longQty, shortQty } of buckets.values()) {
    if (shortQty > longQty) return false;
  }
  return true;
}

/** Largest strike width within any same-type/expiry bucket (for credit max-loss). */
function maxBucketWidth(legs: OptionLegSpec[]): number {
  const strikes = new Map<string, number[]>();
  for (const leg of legs) {
    const p = parseOccSymbol(leg.symbol);
    const key = `${p.type}_${p.expiration}`;
    const arr = strikes.get(key) ?? [];
    arr.push(p.strike);
    strikes.set(key, arr);
  }
  let maxWidth = 0;
  for (const arr of strikes.values()) {
    const w = Math.max(...arr) - Math.min(...arr);
    if (w > maxWidth) maxWidth = w;
  }
  return maxWidth;
}

/**
 * Evaluate an options order (single- or multi-leg) against risk limits.
 * `qty` is the number of spread units. Returns the worst-case loss in dollars
 * (conservatively over-estimated for multi-bucket structures) and a verdict.
 */
export function evaluateOptionTrade(input: {
  legs: OptionLegPriced[];
  qty: number;
  limits: OptionRiskLimits;
}): OptionRiskResult {
  const mult = input.limits.contractMultiplier ?? 100;

  if (input.legs.length === 0) {
    return { approved: false, blockedReason: "No legs", netDebitUsd: 0, maxLossUsd: 0, definedRisk: true };
  }
  if (!(input.qty > 0) || !Number.isInteger(input.qty)) {
    return { approved: false, blockedReason: "Quantity must be a positive integer", netDebitUsd: 0, maxLossUsd: null, definedRisk: false };
  }

  for (const leg of input.legs) {
    if (leg.bid != null && leg.ask != null) {
      const sp = evaluateSpreadPct(leg.bid, leg.ask);
      if (sp == null) return { approved: false, blockedReason: `No valid quote for ${leg.symbol}`, netDebitUsd: 0, maxLossUsd: null, definedRisk: false };
      if (sp > input.limits.maxSpreadPct) {
        return { approved: false, blockedReason: `Spread ${sp.toFixed(1)}% exceeds max ${input.limits.maxSpreadPct}% on ${leg.symbol}`, netDebitUsd: 0, maxLossUsd: null, definedRisk: false };
      }
    }
  }

  const defined = isDefinedRisk(input.legs);
  const netPerUnit = input.legs.reduce((s, l) => s + (l.side === "buy" ? l.price : -l.price) * l.ratioQty, 0);
  const netDebitUsd = round2(netPerUnit * mult * input.qty);

  if (!defined && !input.limits.allowNakedShort) {
    return { approved: false, blockedReason: "Undefined-risk (naked short) structure is not allowed", netDebitUsd, maxLossUsd: null, definedRisk: false };
  }

  let maxLossUsd: number | null;
  if (!defined) {
    maxLossUsd = null; // unbounded; only reachable when naked shorts are explicitly allowed
  } else if (netDebitUsd >= 0) {
    maxLossUsd = netDebitUsd; // long/debit: lose at most the premium paid
  } else {
    maxLossUsd = round2(maxBucketWidth(input.legs) * mult * input.qty + netDebitUsd); // credit: width − credit
  }

  if (maxLossUsd != null && maxLossUsd > input.limits.maxLossUsd) {
    return { approved: false, blockedReason: `Max loss $${maxLossUsd.toFixed(2)} exceeds cap $${input.limits.maxLossUsd}`, netDebitUsd, maxLossUsd, definedRisk: defined };
  }

  return { approved: true, blockedReason: null, netDebitUsd, maxLossUsd, definedRisk: defined };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
