// Alpha Vantage data client — the engine's "data brain" (Alpaca handles
// execution). Provides intraday/daily bars, historical + realtime option chains
// with greeks, news sentiment, and the earnings calendar. All calls are
// serialized through a rate limiter (default 70/min, headroom under the 75/min
// plan). Parsers are pure + exported for unit testing.
import { logger } from "../logger.js";

const AV_BASE = "https://www.alphavantage.co/query";
const MAX_PER_MIN = Number(process.env["ALPHA_VANTAGE_MAX_PER_MIN"] ?? 70);
const MIN_GAP_MS = Math.ceil(60_000 / Math.max(1, MAX_PER_MIN));

export class AlphaVantageError extends Error {}
/** Thrown on an AV `Note`/`Information` response — rate limit or premium-gated tier. */
export class AlphaVantagePremiumGate extends Error {}

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function apiKey(): string {
  const k = process.env["ALPHA_VANTAGE_API_KEY"];
  if (!k) throw new AlphaVantageError("ALPHA_VANTAGE_API_KEY is not set");
  return k;
}

// Serialize every AV call with a minimum gap so we never exceed the plan limit.
let lastCallAt = 0;
let queue: Promise<unknown> = Promise.resolve();
function schedule<T>(fn: () => Promise<T>): Promise<T> {
  const result = queue.then(async () => {
    const wait = lastCallAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    return fn();
  });
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function avJson(params: Record<string, string>): Promise<unknown> {
  const usp = new URLSearchParams({ ...params, apikey: apiKey() });
  const json = await schedule(async () => {
    const res = await fetch(`${AV_BASE}?${usp.toString()}`);
    if (!res.ok) throw new AlphaVantageError(`Alpha Vantage HTTP ${res.status}`);
    return (await res.json()) as unknown;
  });
  const obj = asObj(json);
  // AV signals problems in-band rather than via HTTP status.
  if (obj["Note"] || obj["Information"]) {
    throw new AlphaVantagePremiumGate("Market data unavailable. Check the plan and request limits.");
  }
  if (obj["Error Message"]) throw new AlphaVantageError("Market data request rejected. Check the symbol and subscription.");
  return json;
}

async function avText(params: Record<string, string>): Promise<string> {
  const usp = new URLSearchParams({ ...params, apikey: apiKey() });
  return schedule(async () => {
    const res = await fetch(`${AV_BASE}?${usp.toString()}`);
    if (!res.ok) throw new AlphaVantageError(`Alpha Vantage HTTP ${res.status}`);
    return res.text();
  });
}

// ---------- Bars ----------

export interface Bar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Parse an AV time-series object into ascending OHLCV bars (Alpaca-compatible shape). */
export function parseTimeSeries(json: unknown, seriesKey: string, adjusted = false): Bar[] {
  const series = asObj(asObj(json)[seriesKey]);
  const bars: Bar[] = Object.entries(series).map(([t, raw]) => {
    const v = asObj(raw);
    return {
      t,
      o: num(v["1. open"]),
      h: num(v["2. high"]),
      l: num(v["3. low"]),
      c: adjusted ? num(v["5. adjusted close"]) : num(v["4. close"]),
      v: num(v["6. volume"] ?? v["5. volume"]),
    };
  });
  return bars.filter((b) => Number.isFinite(b.c)).sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

export type Interval = "1min" | "5min" | "15min" | "30min" | "60min";

export async function getIntraday(
  symbol: string,
  interval: Interval,
  opts: { month?: string; outputsize?: "compact" | "full"; extendedHours?: boolean } = {},
): Promise<Bar[]> {
  const params: Record<string, string> = {
    function: "TIME_SERIES_INTRADAY",
    symbol: symbol.toUpperCase(),
    interval,
    outputsize: opts.outputsize ?? "full",
    extended_hours: opts.extendedHours === false ? "false" : "true",
  };
  if (opts.month) params["month"] = opts.month; // YYYY-MM for historical replay
  return parseTimeSeries(await avJson(params), `Time Series (${interval})`);
}

export async function getDailyAdjusted(symbol: string, outputsize: "compact" | "full" = "compact"): Promise<Bar[]> {
  const json = await avJson({ function: "TIME_SERIES_DAILY_ADJUSTED", symbol: symbol.toUpperCase(), outputsize });
  return parseTimeSeries(json, "Time Series (Daily)", true);
}

/** Intraday crypto bars (e.g. symbol "BTC", market "USD"). */
export async function getCryptoIntraday(
  symbol: string,
  opts: { market?: string; interval?: Interval; outputsize?: "compact" | "full" } = {},
): Promise<Bar[]> {
  const interval = opts.interval ?? "5min";
  const json = await avJson({
    function: "CRYPTO_INTRADAY",
    symbol: symbol.toUpperCase(),
    market: (opts.market ?? "USD").toUpperCase(),
    interval,
    outputsize: opts.outputsize ?? "full",
  });
  return parseTimeSeries(json, `Time Series Crypto (${interval})`);
}

// ---------- Options (historical + realtime, with greeks/IV) ----------

export interface AvOptionContract {
  contractID: string;
  underlying: string;
  expiration: string; // YYYY-MM-DD
  strike: number;
  type: "call" | "put";
  last: number;
  mark: number;
  bid: number;
  ask: number;
  volume: number;
  openInterest: number;
  impliedVolatility: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
  date: string;
}

export function parseOptions(json: unknown): AvOptionContract[] {
  return asArr(asObj(json)["data"]).map((row) => {
    const d = asObj(row);
    return {
      contractID: str(d["contractID"]),
      underlying: str(d["symbol"]),
      expiration: str(d["expiration"]),
      strike: num(d["strike"]),
      type: str(d["type"]) === "call" ? "call" : "put",
      last: num(d["last"]),
      mark: num(d["mark"]),
      bid: num(d["bid"]),
      ask: num(d["ask"]),
      volume: num(d["volume"]),
      openInterest: num(d["open_interest"]),
      impliedVolatility: num(d["implied_volatility"]),
      delta: num(d["delta"]),
      gamma: num(d["gamma"]),
      theta: num(d["theta"]),
      vega: num(d["vega"]),
      rho: num(d["rho"]),
      date: str(d["date"]),
    };
  });
}

/** Full historical option chain for `symbol` on `date` (default: prior session). */
export async function getHistoricalOptions(symbol: string, date?: string): Promise<AvOptionContract[]> {
  const params: Record<string, string> = { function: "HISTORICAL_OPTIONS", symbol: symbol.toUpperCase() };
  if (date) params["date"] = date;
  return parseOptions(await avJson(params));
}

export async function getRealtimeOptions(symbol: string): Promise<AvOptionContract[]> {
  return parseOptions(
    await avJson({ function: "REALTIME_OPTIONS", symbol: symbol.toUpperCase(), require_greeks: "true" }),
  );
}

// ---------- News sentiment ----------

export interface NewsItem {
  title: string;
  url: string;
  timePublished: string;
  summary: string;
  overallSentimentScore: number;
  overallSentimentLabel: string;
  tickerSentiment: Array<{ ticker: string; relevanceScore: number; sentimentScore: number; sentimentLabel: string }>;
}

export function parseNews(json: unknown): NewsItem[] {
  return asArr(asObj(json)["feed"]).map((row) => {
    const f = asObj(row);
    return {
      title: str(f["title"]),
      url: str(f["url"]),
      timePublished: str(f["time_published"]),
      summary: str(f["summary"]),
      overallSentimentScore: num(f["overall_sentiment_score"]),
      overallSentimentLabel: str(f["overall_sentiment_label"]),
      tickerSentiment: asArr(f["ticker_sentiment"]).map((t) => {
        const ts = asObj(t);
        return {
          ticker: str(ts["ticker"]),
          relevanceScore: num(ts["relevance_score"]),
          sentimentScore: num(ts["ticker_sentiment_score"]),
          sentimentLabel: str(ts["ticker_sentiment_label"]),
        };
      }),
    };
  });
}

export async function getNewsSentiment(
  opts: { tickers?: string[]; topics?: string[]; timeFrom?: string; limit?: number } = {},
): Promise<NewsItem[]> {
  const params: Record<string, string> = { function: "NEWS_SENTIMENT", sort: "LATEST", limit: String(opts.limit ?? 50) };
  if (opts.tickers?.length) params["tickers"] = opts.tickers.join(",");
  if (opts.topics?.length) params["topics"] = opts.topics.join(",");
  if (opts.timeFrom) params["time_from"] = opts.timeFrom; // YYYYMMDDTHHMM
  return parseNews(await avJson(params));
}

/** Relevance-weighted average sentiment for one ticker across a news feed. */
export function aggregateTickerSentiment(news: NewsItem[], ticker: string): { score: number; articles: number } | null {
  let weighted = 0;
  let weight = 0;
  let articles = 0;
  for (const item of news) {
    const ts = item.tickerSentiment.find((t) => t.ticker.toUpperCase() === ticker.toUpperCase());
    if (ts && Number.isFinite(ts.sentimentScore) && Number.isFinite(ts.relevanceScore)) {
      weighted += ts.sentimentScore * ts.relevanceScore;
      weight += ts.relevanceScore;
      articles++;
    }
  }
  if (articles === 0 || weight === 0) return null;
  return { score: weighted / weight, articles };
}

// ---------- Earnings calendar (for the earnings veto) ----------

export interface EarningEvent {
  symbol: string;
  name: string;
  reportDate: string; // YYYY-MM-DD
  fiscalDateEnding: string;
  estimate: number | null;
  currency: string;
}

export function parseEarningsCsv(csv: string): EarningEvent[] {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const out: EarningEvent[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i]!.split(",");
    const symbol = (cols[0] ?? "").trim();
    if (!symbol) continue;
    out.push({
      symbol,
      name: (cols[1] ?? "").trim(),
      reportDate: (cols[2] ?? "").trim(),
      fiscalDateEnding: (cols[3] ?? "").trim(),
      estimate: cols[4] && cols[4].trim() ? parseFloat(cols[4]) : null,
      currency: (cols[5] ?? "").trim(),
    });
  }
  return out;
}

export async function getEarningsCalendar(
  opts: { symbol?: string; horizon?: "3month" | "6month" | "12month" } = {},
): Promise<EarningEvent[]> {
  const params: Record<string, string> = { function: "EARNINGS_CALENDAR", horizon: opts.horizon ?? "3month" };
  if (opts.symbol) params["symbol"] = opts.symbol.toUpperCase();
  return parseEarningsCsv(await avText(params));
}

/** True if `symbol` reports earnings within `days` — the gate to NOT sell premium into an event. */
export function hasEarningsWithin(events: EarningEvent[], symbol: string, days: number, now: Date = new Date()): boolean {
  const horizon = now.getTime() + days * 86_400_000;
  return events.some((e) => {
    if (e.symbol.toUpperCase() !== symbol.toUpperCase() || !e.reportDate) return false;
    const t = new Date(`${e.reportDate}T00:00:00Z`).getTime();
    return Number.isFinite(t) && t >= now.getTime() && t <= horizon;
  });
}

/** One-shot probe: does this API key/tier return REAL historical options (vs demo)? */
export async function probeOptionsEntitlement(symbol = "AAPL"): Promise<{ ok: boolean; detail: string }> {
  try {
    const chain = await getHistoricalOptions(symbol);
    if (chain.length === 0) return { ok: false, detail: "Empty option chain. The key tier may only return demo data." };
    const withGreeks = chain.filter((c) => Number.isFinite(c.delta) && c.delta !== 0).length;
    return { ok: withGreeks > 0, detail: `Received ${chain.length} contracts, ${withGreeks} with greeks` };
  } catch (err) {
    if (err instanceof AlphaVantagePremiumGate) {
      logger.warn({ msg: err.message }, "Alpha Vantage options endpoint is premium-gated for this tier");
      return { ok: false, detail: `Premium-gated: ${err.message}` };
    }
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
