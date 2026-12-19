// A made-up market for demo mode. Prices come from a seeded random walk, so the
// same symbol and date always give the same bar. None of it is real market data.
//
// DEMO acts like a low-priced ETF with listed put options. DEMO/USD acts like a
// coin that trades around the clock. Option prices use Black-Scholes with an
// implied volatility above the walk's own volatility, the way listed index
// options usually trade. Deltas use the walk's realised volatility, so the gap
// between the two (the premium an option seller collects) is visible to the
// engine. That gap is a choice made for the demo, not a claim about markets.
import type { Bar } from "../engine/strategies/types.js";
import type { ChainContract } from "../engine/strategies/volPremium.js";
import { buildOccSymbol, parseOccSymbol } from "../optionsSymbol.js";

export const SYNTHETIC_STOCK = "DEMO";
export const SYNTHETIC_COIN = "DEMO/USD";
export const SYNTHETIC_SYMBOLS = [SYNTHETIC_STOCK, SYNTHETIC_COIN] as const;

export function isSyntheticSymbol(symbol: string): boolean {
  return (SYNTHETIC_SYMBOLS as readonly string[]).includes(symbol.toUpperCase());
}

type Profile = {
  seed: number;
  startPrice: number;
  /** Daily volatility in a calm and a stressed regime. */
  calmVol: number;
  stressVol: number;
  driftPerDay: number;
  roundTheClock: boolean;
  strikeStep: number;
};

const PROFILES: Record<string, Profile> = {
  [SYNTHETIC_STOCK]: { seed: 3, startPrice: 20, calmVol: 0.008, stressVol: 0.021, driftPerDay: 0.0003, roundTheClock: false, strikeStep: 0.25 },
  [SYNTHETIC_COIN]: { seed: 92, startPrice: 20_000, calmVol: 0.02, stressVol: 0.04, driftPerDay: 0.0005, roundTheClock: true, strikeStep: 500 },
};

const ANCHOR = "2018-01-02";
const RISK_FREE = 0.04;

function profileOf(symbol: string): Profile {
  const p = PROFILES[symbol.toUpperCase()];
  if (!p) throw new Error(`${symbol} is not a synthetic symbol.`);
  return p;
}

// mulberry32: small, fast, good enough for a demo walk.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayMs = (date: string): number => Date.parse(`${date}T00:00:00Z`);

function isTradingDay(date: string, p: Profile): boolean {
  if (p.roundTheClock) return true;
  const dow = new Date(dayMs(date)).getUTCDay();
  return dow !== 0 && dow !== 6;
}

type DayPath = { date: string; open: number; close: number; dailyVol: number };
type PathCache = { until: string; days: DayPath[]; index: Map<string, number> };

const pathCache = new Map<string, PathCache>();

/** Daily opens and closes from the anchor date through `until`, extended on demand. */
function dailyPath(symbol: string, until: string): PathCache {
  const p = profileOf(symbol);
  const key = symbol.toUpperCase();
  const cached = pathCache.get(key);
  if (cached && cached.until >= until) return cached;

  // Rebuild from the anchor so the walk never depends on what was asked first.
  // Build a year past the request so a replay does not rebuild every day.
  const target = isoDay(dayMs(until) + 365 * 86_400_000);
  const rand = rng(p.seed);
  const days: DayPath[] = [];
  let close = p.startPrice;
  let stressed = false;
  // Option prices follow an EWMA of the walk's own returns rather than the hidden
  // regime, so implied vol drifts day to day and IV rank is not stuck at 0 or 100.
  let ewmaVar = p.calmVol * p.calmVol;
  for (let ms = dayMs(ANCHOR); isoDay(ms) <= target; ms += 86_400_000) {
    const date = isoDay(ms);
    if (!isTradingDay(date, p)) continue;
    stressed = stressed ? rand() > 0.07 : rand() < 0.02;
    const vol = stressed ? p.stressVol : p.calmVol;
    const gap = p.roundTheClock ? 0 : normal(rand) * vol * 0.3;
    const jump = rand() < 0.003 ? -0.05 - rand() * 0.04 : 0;
    const open = close * Math.exp(gap);
    const prevClose = close;
    close = open * Math.exp(p.driftPerDay - (vol * vol) / 2 + normal(rand) * vol * 0.95 + jump);
    ewmaVar = 0.94 * ewmaVar + 0.06 * Math.log(close / prevClose) ** 2;
    days.push({ date, open, close, dailyVol: Math.sqrt(ewmaVar) });
  }
  const entry = { until: target, days, index: new Map(days.map((d, i) => [d.date, i])) };
  pathCache.set(key, entry);
  return entry;
}

/** The trading day on `date`, or the last one before it. */
function dayOnOrBefore(symbol: string, date: string): DayPath {
  const { days, index } = dailyPath(symbol, date);
  const exact = index.get(date);
  if (exact != null) return days[exact]!;
  let lo = 0;
  let hi = days.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (days[mid]!.date <= date) lo = mid;
    else hi = mid - 1;
  }
  return days[lo]!;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** Five-minute bars for one day, a bridge from that day's open to its close. */
function fiveMinuteBars(symbol: string, day: DayPath): Bar[] {
  const p = profileOf(symbol);
  const steps = p.roundTheClock ? 288 : 78;
  const firstMinute = p.roundTheClock ? 0 : 9 * 60 + 30;
  const rand = rng(hash(`${symbol}|${day.date}`));
  const stepVol = day.dailyVol / Math.sqrt(steps);

  const walk = [0];
  for (let k = 1; k <= steps; k++) walk.push(walk[k - 1]! + normal(rand) * stepVol);
  const lo = Math.log(day.open);
  const drift = Math.log(day.close) - lo;
  const level = walk.map((w, k) => Math.exp(lo + (drift * k) / steps + w - (walk[steps]! * k) / steps));

  const bars: Bar[] = [];
  for (let k = 0; k < steps; k++) {
    const o = level[k]!;
    const c = level[k + 1]!;
    const wick = Math.abs(normal(rand)) * stepVol * 0.4;
    const minute = firstMinute + k * 5;
    // A U-shaped volume profile for the stock, flatter for the coin.
    const edge = p.roundTheClock ? 1 : 1 + 2.5 * Math.abs(k / steps - 0.5) ** 2 * 4;
    // Coin volume rises with the size of the move, so breakouts come with a volume surge as they do in real markets.
    const surge = p.roundTheClock ? 1 + 0.6 * Math.max(0, Math.abs(Math.log(c / o)) / stepVol - 1) : 1;
    bars.push({
      t: `${day.date} ${pad(Math.floor(minute / 60))}:${pad(minute % 60)}:00`,
      o: round4(o),
      h: round4(Math.max(o, c) * (1 + wick)),
      l: round4(Math.min(o, c) * (1 - wick)),
      c: round4(c),
      v: Math.round((p.roundTheClock ? 40 : 9_000) * edge * surge * (0.6 + rand())),
    });
  }
  return bars;
}

function aggregate(bars: Bar[], t: string): Bar {
  return {
    t,
    o: bars[0]!.o,
    h: Math.max(...bars.map((b) => b.h)),
    l: Math.min(...bars.map((b) => b.l)),
    c: bars[bars.length - 1]!.c,
    v: bars.reduce((s, b) => s + b.v, 0),
  };
}

export type SyntheticInterval = "5min" | "15min" | "1day";

/** Bars between two dates (inclusive), in the same text format the data provider uses. */
export function syntheticBars(symbol: string, interval: SyntheticInterval, fromDate: string, toDate: string): Bar[] {
  const out: Bar[] = [];
  for (const day of dailyPath(symbol, toDate).days) {
    if (day.date < fromDate || day.date > toDate) continue;
    const five = fiveMinuteBars(symbol, day);
    if (interval === "1day") out.push(aggregate(five, day.date));
    else if (interval === "5min") out.push(...five);
    else for (let k = 0; k < five.length; k += 3) out.push(aggregate(five.slice(k, k + 3), five[k]!.t));
  }
  return out;
}

/** Closing price of a synthetic symbol on a trading day (or the last one before it). */
export function syntheticClose(symbol: string, date: string): number {
  return dayOnOrBefore(symbol, date).close;
}

export function syntheticTradingDays(symbol: string, fromDate: string, toDate: string): string[] {
  return dailyPath(symbol, toDate).days.filter((d) => d.date >= fromDate && d.date <= toDate).map((d) => d.date);
}

// ---- Options -------------------------------------------------------------

function normCdf(x: number): number {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Put price and delta under Black-Scholes. */
export function blackScholesPut(spot: number, strike: number, years: number, vol: number): { price: number; delta: number } {
  if (years <= 0) return { price: Math.max(0, strike - spot), delta: spot < strike ? -1 : 0 };
  const sd = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (RISK_FREE + (vol * vol) / 2) * years) / sd;
  const d2 = d1 - sd;
  const price = strike * Math.exp(-RISK_FREE * years) * normCdf(-d2) - spot * normCdf(-d1);
  return { price: Math.max(0, price), delta: normCdf(d1) - 1 };
}

const realisedVol = (symbol: string, date: string): number => dayOnOrBefore(symbol, date).dailyVol * Math.sqrt(252);

function impliedVol(realised: number, spot: number, strike: number): number {
  const skew = 1 + 0.9 * Math.max(0, Math.log(spot / strike));
  return (realised * 1.5 + 0.03) * skew;
}

export type SyntheticQuote = { bid: number; ask: number; delta: number; iv: number };

/** Quote one put. Expired contracts are worth their intrinsic value. */
export function syntheticPutQuote(symbol: string, date: string, expiration: string, strike: number): SyntheticQuote {
  const spot = syntheticClose(symbol, date);
  const years = Math.max(0, (dayMs(expiration) - dayMs(date)) / (365 * 86_400_000));
  const realised = realisedVol(symbol, date);
  const iv = impliedVol(realised, spot, strike);
  const { price } = blackScholesPut(spot, strike, years, iv);
  const { delta } = blackScholesPut(spot, strike, years, realised);
  const half = Math.max(0.01, price * 0.03);
  return { bid: round2(Math.max(0, price - half)), ask: round2(price + half), delta: round4(delta), iv: round4(iv) };
}

/** Fridays between 14 and 60 days out. */
function expirations(date: string): string[] {
  const out: string[] = [];
  for (let d = 14; d <= 60; d++) {
    const ms = dayMs(date) + d * 86_400_000;
    if (new Date(ms).getUTCDay() === 5) out.push(isoDay(ms));
  }
  return out;
}

/**
 * The put chain for one day: strikes from 80% to 125% of spot on a fixed grid.
 * In-the-money strikes stay listed so a spread opened before a sharp drop can
 * still be priced and closed.
 */
export function syntheticPutChain(symbol: string, date: string): ChainContract[] {
  const p = profileOf(symbol);
  if (p.roundTheClock) return [];
  const spot = syntheticClose(symbol, date);
  const lo = Math.ceil((spot * 0.8) / p.strikeStep) * p.strikeStep;
  const hi = Math.floor((spot * 1.25) / p.strikeStep) * p.strikeStep;
  const chain: ChainContract[] = [];
  for (const expiration of expirations(date)) {
    for (let strike = lo; strike <= hi + 1e-9; strike += p.strikeStep) {
      const k = round2(strike);
      const q = syntheticPutQuote(symbol, date, expiration, k);
      if (q.bid <= 0) continue;
      chain.push({
        symbol: buildOccSymbol({ underlying: symbol, expiration, type: "put", strike: k }),
        type: "put", strike: k, expiration, delta: q.delta, bid: q.bid, ask: q.ask, iv: q.iv,
      });
    }
  }
  return chain;
}

/** Quote any synthetic option symbol on a date. */
export function quoteOccSymbol(occ: string, date: string): SyntheticQuote {
  const o = parseOccSymbol(occ);
  if (o.type !== "put") throw new Error("The demo market only lists puts.");
  return syntheticPutQuote(o.underlying, date, o.expiration, o.strike);
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
