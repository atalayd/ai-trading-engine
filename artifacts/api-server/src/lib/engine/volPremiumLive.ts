// Live/paper execution of the validated vol-premium strategy. Pure helpers here
// (chain merge + spread→legs) are unit-tested; the cycle orchestration below reuses
// the already-tested pure cores (buildVerticalSpread, manageCreditSpread,
// sizeDefinedRiskTrade) and places defined-risk multi-leg orders on Alpaca paper.
import {
  getOptionContracts,
  getOptionSnapshots,
  placeMultiLegOrder,
  getAccount,
  waitForFill,
  getOrder,
  cancelOrder,
  type AlpacaKeys,
  type AlpacaOptionContract,
  type AlpacaOrder,
  type OptionSnapshot,
  type OptionLegOrder,
} from "../alpaca.js";
import { fullExitClientOrderId } from "../orderIds.js";
import { buildVerticalSpread, manageCreditSpread, daysToExpiry, type ChainContract, type VerticalSpread } from "./strategies/volPremium.js";
import { sizeDefinedRiskTrade, AGGRESSIVE_LIMITS, type RiskLimits } from "./riskEngine.js";
import { optionVerticalRoundTripCost } from "./costs.js";
import type { Store } from "../storage/sqliteStore.js";
import { logger } from "../logger.js";
import { errorMessage } from "../errors.js";
import { randomUUID } from "node:crypto";

/** Merge Alpaca option contracts + snapshots into the strategy's ChainContract[]. */
export function chainFromAlpaca(contracts: AlpacaOptionContract[], snapshots: Record<string, OptionSnapshot>): ChainContract[] {
  const out: ChainContract[] = [];
  for (const c of contracts) {
    const s = snapshots[c.symbol];
    const delta = s?.greeks?.delta;
    const bid = s?.latestQuote?.bp;
    const ask = s?.latestQuote?.ap;
    if (delta == null || bid == null || ask == null || !(ask >= bid)) continue;
    out.push({ symbol: c.symbol, type: c.type, strike: parseFloat(c.strike_price), expiration: c.expiration_date, delta, bid, ask });
  }
  return out;
}

/** Legs to OPEN a credit spread (sell the short, buy the long). */
export function spreadToOpenLegs(spread: VerticalSpread): OptionLegOrder[] {
  return [
    { symbol: spread.shortSymbol, ratio_qty: 1, side: "sell", position_intent: "sell_to_open" },
    { symbol: spread.longSymbol, ratio_qty: 1, side: "buy", position_intent: "buy_to_open" },
  ];
}

/** Legs to CLOSE a credit spread (buy back the short, sell the long). */
export function spreadToCloseLegs(shortSymbol: string, longSymbol: string): OptionLegOrder[] {
  return [
    { symbol: shortSymbol, ratio_qty: 1, side: "buy", position_intent: "buy_to_close" },
    { symbol: longSymbol, ratio_qty: 1, side: "sell", position_intent: "sell_to_close" },
  ];
}

export interface VolPremiumLiveConfig {
  underlying: string; // e.g. "SPY"
  targetShortDelta: number;
  widthStrikes: number;
  dteMin: number;
  dteMax: number;
  maxSpreadPct: number;
  riskLimits: RiskLimits;
  profitTargetPct: number;
  stopLossMultiple: number;
  rollDte: number;
  // ---- multi-bot isolation (optional; defaults preserve single-bot behavior) ----
  /** Journal key — each bot uses its own id so its open spread & trades are private. */
  journalKey?: string;
  /** Bot id used to namespace broker client_order_ids (so a bot only touches its own). */
  botId?: string;
  /** Size against this budget (the bot's stake) instead of the whole account equity. */
  equityOverrideUsd?: number;
  /** Risk Governor inputs: the whole book's open risk / position count (shared account). */
  openAggregateRiskUsd?: number;
  openPositions?: number;
  /** When the account governor has hit its cap: manage existing positions but open nothing new. */
  suppressOpen?: boolean;
}

export const DEFAULT_LIVE: VolPremiumLiveConfig = {
  underlying: "SPY",
  targetShortDelta: 0.2,
  widthStrikes: 5,
  dteMin: 30,
  dteMax: 45,
  maxSpreadPct: 25,
  riskLimits: AGGRESSIVE_LIMITS,
  profitTargetPct: 0.5,
  stopLossMultiple: 2,
  rollDte: 21,
};

interface OpenSpreadMeta {
  shortSymbol: string;
  longSymbol: string;
  expiration: string;
  units: number;
  creditPerUnitUsd: number;
  widthUsd: number;
}

/**
 * One vol-premium cycle on Alpaca paper: manage an open spread (50%/2×/21-DTE),
 * else open a fresh one when flat. Persists the open spread to SQLite so the next
 * cycle can manage it. Returns a short status string. Never throws.
 */
export async function runVolPremiumPaperCycle(keys: AlpacaKeys, store: Store, cfg: VolPremiumLiveConfig = DEFAULT_LIVE): Promise<string> {
  const jkey = cfg.journalKey ?? "vol_premium_live"; // per-bot private journal
  const idKey = cfg.botId ?? cfg.underlying; // namespaces broker client_order_ids
  try {
    // Record an equity snapshot each cycle (best-effort) for the cockpit's curve.
    try {
      const acct = await getAccount(keys);
      store.appendEquity({ t: new Date().toISOString(), equity: parseFloat(acct.equity), cash: parseFloat(acct.cash) });
    } catch {
      /* non-fatal */
    }

    const open = loadOpenSpread(store, jkey, cfg.underlying);

    // Snapshot the legs we care about (the chosen expiry window, or the open legs).
    const today = new Date();
    const gte = isoDate(addDays(today, cfg.dteMin));
    const lte = isoDate(addDays(today, cfg.dteMax));
    const contracts = await getOptionContracts(keys, { underlyingSymbols: [cfg.underlying], type: "put", expirationDateGte: gte, expirationDateLte: lte, limit: 500 });

    if (open) {
      const snaps = await getOptionSnapshots(keys, [open.shortSymbol, open.longSymbol]);
      const sQ = snaps[open.shortSymbol]?.latestQuote;
      const lQ = snaps[open.longSymbol]?.latestQuote;
      if (!sQ || !lQ) return "manage: missing quotes, holding";
      const valuePerUnit = Math.max(0, Math.min(((sQ.bp + sQ.ap) / 2 - (lQ.bp + lQ.ap) / 2) * 100, open.widthUsd));
      const dte = daysToExpiry(open.expiration);
      const mgmt = manageCreditSpread({ creditReceivedUsd: open.creditPerUnitUsd, currentValueUsd: valuePerUnit, dte, profitTargetPct: cfg.profitTargetPct, stopLossMultiple: cfg.stopLossMultiple, rollDte: cfg.rollDte });
      if (mgmt.action === "hold") return `manage: hold (value ${valuePerUnit.toFixed(0)}/credit ${open.creditPerUnitUsd.toFixed(0)}, ${dte} DTE)`;
      const closeOrder = await placeMultiLegOrder(keys, {
        qty: open.units,
        type: "market",
        time_in_force: "day",
        legs: spreadToCloseLegs(open.shortSymbol, open.longSymbol),
        client_order_id: fullExitClientOrderId(idKey, open.shortSymbol),
      });
      const closeFill = await waitForFill(keys, closeOrder.id);
      if (closeFill.status !== "filled") return `manage: close ${closeFill.status} — still holding, retry next cycle`;
      // Realized exit value from ACTUAL fills (cost to close = short buyback − long sale).
      const exitValue = (await filledNetPerUnitUsd(keys, closeOrder.id, open.shortSymbol, open.longSymbol)) ?? valuePerUnit;
      const pnl = (open.creditPerUnitUsd - exitValue) * open.units;
      journalClose(store, jkey, cfg.underlying, exitValue, pnl, mgmt.action);
      logger.info({ underlying: cfg.underlying, reason: mgmt.action, pnl }, "Vol-premium spread closed (paper)");
      return `closed: ${mgmt.action} pnl≈$${pnl.toFixed(0)}`;
    }

    // Flat → open a new spread (unless the account-level Risk Governor halted new entries).
    if (cfg.suppressOpen) return "hold: account risk-governor cap reached (no new entries)";
    const snaps = await getOptionSnapshots(keys, contracts.map((c) => c.symbol));
    const chain = chainFromAlpaca(contracts, snaps);
    const spread = buildVerticalSpread(chain, { type: "put", targetShortDelta: cfg.targetShortDelta, widthStrikes: cfg.widthStrikes, maxSpreadPct: cfg.maxSpreadPct });
    if (!spread) return "open: no qualifying spread";

    const account = await getAccount(keys);
    // Size against the bot's own stake when set (per-bot budget); else the account.
    const equity = cfg.equityOverrideUsd ?? parseFloat(account.equity);

    // Compute actual drawdown state from the store's equity curve so the risk
    // engine's de-size ramp is applied (not just the hard halt thresholds).
    const equityCurve = store.getEquityCurve();
    const todayIso = new Date().toISOString().slice(0, 10);
    const todayEntries = equityCurve.filter(e => e.t.slice(0, 10) === todayIso);
    const weekEntries = equityCurve.filter(e => {
      const d = new Date(e.t);
      return (Date.now() - d.getTime()) < 7 * 86_400_000;
    });
    const dayOpen = todayEntries.length > 0 ? todayEntries[0].equity : equity;
    const weekHigh = weekEntries.length > 0 ? Math.max(...weekEntries.map(e => e.equity)) : equity;
    const dayDrawdownPct = dayOpen > 0 ? Math.max(0, ((dayOpen - equity) / dayOpen) * 100) : 0;
    const weekDrawdownPct = weekHigh > 0 ? Math.max(0, ((weekHigh - equity) / weekHigh) * 100) : 0;

    const size = sizeDefinedRiskTrade({
      equity,
      winProb: spread.winProbEstimate,
      creditPerUnit: spread.creditUsd,
      maxLossPerUnit: spread.maxLossUsd,
      limits: cfg.riskLimits,
      drawdown: { dayDrawdownPct, weekDrawdownPct },
      openAggregateRiskUsd: cfg.openAggregateRiskUsd ?? 0, // Risk Governor: whole-book exposure
      openPositions: cfg.openPositions ?? 0,
    });
    if (size.units <= 0) return `open: risk engine declined (${size.reason})`;

    // Cost-aware gate: skip if round-trip cost eats most of the credit.
    const sc = chain.find((c) => c.symbol === spread.shortSymbol)!;
    const lc = chain.find((c) => c.symbol === spread.longSymbol)!;
    const rtCost = optionVerticalRoundTripCost({ shortBid: sc.bid, shortAsk: sc.ask, longBid: lc.bid, longAsk: lc.ask });
    if (rtCost > spread.creditUsd * 0.5) return `open: cost $${rtCost} too high vs credit $${spread.creditUsd}`;

    const openOrder = await placeMultiLegOrder(keys, {
      qty: size.units,
      type: "market",
      time_in_force: "day",
      legs: spreadToOpenLegs(spread),
      // bot + contract + 1-min window: dedups a same-cycle race, but lets a legit
      // re-entry of the same strike happen in a later minute (the old id was too sticky).
      client_order_id: `open_${idKey}_${spread.shortSymbol}_${cycleBucket()}`,
    });
    const openFill = await waitForFill(keys, openOrder.id);
    if (openFill.status !== "filled") {
      // If we got a partial fill, journal it so the Risk Governor sees the exposure.
      // Only cancel remaining if there's nothing filled yet.
      if (openFill.filledQty > 0) {
        const filledCredit = (await filledNetPerUnitUsd(keys, openOrder.id, spread.shortSymbol, spread.longSymbol)) ?? spread.creditUsd;
        journalOpen(store, jkey, cfg.underlying, { ...spread, creditUsd: filledCredit }, openFill.filledQty);
        logger.warn({ underlying: cfg.underlying, filledQty: openFill.filledQty, status: openFill.status }, "Partial fill — journaling filled portion");
        await cancelOrder(keys, openOrder.id).catch(() => {});
        return `open: partial fill ${openFill.filledQty}/${size.units} — journaled, remaining cancelled`;
      }
      await cancelOrder(keys, openOrder.id).catch(() => {}); // no working order, no phantom journal row
      return `open: order ${openFill.status} (not filled) — no position recorded`;
    }
    // Journal the ACTUAL filled credit/qty — not the assumed mid — so P&L and the Risk
    // Governor's exposure math are real, and a rejected/partial fill can't leave a phantom.
    const filledCredit = (await filledNetPerUnitUsd(keys, openOrder.id, spread.shortSymbol, spread.longSymbol)) ?? spread.creditUsd;
    const filledUnits = openFill.filledQty > 0 ? openFill.filledQty : size.units;
    journalOpen(store, jkey, cfg.underlying, { ...spread, creditUsd: filledCredit }, filledUnits);
    logger.info({ underlying: cfg.underlying, units: filledUnits, credit: filledCredit, maxLoss: spread.widthUsd - filledCredit }, "Vol-premium spread opened (paper)");
    return `opened: ${filledUnits}× ${spread.shortStrike}/${spread.longStrike} credit $${filledCredit.toFixed(0)}`;
  } catch (err) {
    logger.error({ err: errorMessage(err), underlying: cfg.underlying }, "Vol-premium cycle failed");
    return `error: ${errorMessage(err)}`;
  }
}

// ---- SQLite open-spread persistence. Keyed by the bot's journal key, so each bot's
// open spread & trades are PRIVATE — a bot never sees or manages another bot's position. ----

function loadOpenSpread(store: Store, journalKey: string, underlying: string): OpenSpreadMeta | null {
  const open = store.listTrades(journalKey).find((t) => t.symbol === underlying && t.closedAt == null);
  if (!open || !open.meta) return null;
  try {
    return JSON.parse(open.meta) as OpenSpreadMeta;
  } catch {
    return null;
  }
}

function journalOpen(store: Store, journalKey: string, underlying: string, spread: VerticalSpread, units: number): void {
  const meta: OpenSpreadMeta = { shortSymbol: spread.shortSymbol, longSymbol: spread.longSymbol, expiration: spread.expiration, units, creditPerUnitUsd: spread.creditUsd, widthUsd: spread.widthUsd };
  store.insertTrade({
    id: randomUUID(),
    strategy: journalKey,
    symbol: underlying,
    assetClass: "option_mleg",
    side: "sell",
    qty: units,
    entryPrice: spread.creditUsd,
    exitPrice: null,
    pnlUsd: null,
    openedAt: new Date().toISOString(),
    closedAt: null,
    meta: JSON.stringify(meta),
  });
}

function journalClose(store: Store, journalKey: string, underlying: string, valuePerUnit: number, pnl: number, reason: string): void {
  const row = store.listTrades(journalKey).find((t) => t.symbol === underlying && t.closedAt == null);
  if (row) store.closeTrade(row.id, valuePerUnit, pnl, new Date().toISOString());
  logger.info({ journalKey, underlying, reason }, "Journaled spread close");
}

const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * 86_400_000);
const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

/** 1-minute bucket so a same-cycle duplicate open collides on client_order_id (broker rejects
 *  the dupe), while a legitimate later re-entry of the same strike gets a fresh id. */
const cycleBucket = (): number => Math.floor(Date.now() / 60_000);

/**
 * Net filled price per spread (USD) from a multi-leg order's leg fills: (short − long) × 100.
 * On an OPEN this is the credit actually received; on a CLOSE it's the cost actually paid.
 * Returns null if the broker hasn't populated leg fills, so callers fall back to the mid estimate.
 */
async function filledNetPerUnitUsd(keys: AlpacaKeys, orderId: string, shortSymbol: string, longSymbol: string): Promise<number | null> {
  let order: AlpacaOrder;
  try {
    order = await getOrder(keys, orderId);
  } catch {
    return null;
  }
  const legs = order.legs ?? [];
  const priceOf = (sym: string): number | null => {
    const p = legs.find((l) => l.symbol === sym)?.filled_avg_price;
    return p != null ? parseFloat(p) : null;
  };
  const short = priceOf(shortSymbol);
  const long = priceOf(longSymbol);
  if (short == null || long == null) return null;
  return (short - long) * 100;
}
