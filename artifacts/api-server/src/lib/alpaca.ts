import { randomUUID } from "node:crypto";
const PAPER_TRADING_BASE = "https://paper-api.alpaca.markets" as const;
const LIVE_TRADING_BASE = "https://api.alpaca.markets" as const;
const DATA_BASE = "https://data.alpaca.markets" as const;

export type AlpacaTradingMode = "paper" | "live";

export interface AlpacaKeys {
  keyId: string;
  secretKey: string;
  mode: AlpacaTradingMode;
}

function tradingBase(mode: AlpacaTradingMode): string {
  return mode === "live" ? LIVE_TRADING_BASE : PAPER_TRADING_BASE;
}

/**
 * Live trading is only permitted when explicitly running in production, or when a
 * developer deliberately opts in via ALLOW_LIVE_LOCAL=true. Everything else —
 * including an unset NODE_ENV — is forced to paper, honoring "paper by default".
 */
function liveTradingAllowedInEnv(): boolean {
  return process.env["NODE_ENV"] === "production" || process.env["ALLOW_LIVE_LOCAL"] === "true";
}

function authHeaders(keys: AlpacaKeys): Record<string, string> {
  return {
    "APCA-API-KEY-ID": keys.keyId,
    "APCA-API-SECRET-KEY": keys.secretKey,
    "Content-Type": "application/json",
  };
}

async function call<T>(
  base: string,
  path: string,
  keys: AlpacaKeys,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...authHeaders(keys), ...(init.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Alpaca ${res.status}: ${text}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function trading(keys: AlpacaKeys): string {
  return tradingBase(keys.mode);
}

export interface AlpacaAccount {
  id: string;
  status: string;
  currency: string;
  cash: string;
  equity: string;
  last_equity: string;
  buying_power: string;
  portfolio_value: string;
  trading_blocked?: boolean;
  pattern_day_trader?: boolean;
  initial_margin?: string;
  maintenance_margin?: string;
}

export async function getAccount(keys: AlpacaKeys) {
  return call<AlpacaAccount>(trading(keys), "/v2/account", keys);
}

export interface AlpacaClock {
  is_open: boolean;
  next_open: string;
  next_close: string;
  timestamp: string;
}

export async function getClock(keys: AlpacaKeys) {
  return call<AlpacaClock>(trading(keys), "/v2/clock", keys);
}

export interface AlpacaPosition {
  symbol: string;
  qty: string;
  avg_entry_price: string;
  current_price: string;
  market_value: string;
  unrealized_pl: string;
  unrealized_plpc: string;
  side: string;
  asset_class?: string;
}

export async function listPositions(keys: AlpacaKeys) {
  return call<AlpacaPosition[]>(trading(keys), "/v2/positions", keys);
}

export interface ClosePositionResult {
  symbol: string;
  status: number;
  body: unknown;
}

export async function closePosition(keys: AlpacaKeys, symbol: string) {
  return call<unknown>(
    trading(keys),
    `/v2/positions/${encodeURIComponent(symbol)}`,
    keys,
    { method: "DELETE" },
  );
}

export async function closeAllPositions(keys: AlpacaKeys, cancelOrders = true) {
  return call<ClosePositionResult[]>(
    trading(keys),
    `/v2/positions?cancel_orders=${cancelOrders}`,
    keys,
    { method: "DELETE" },
  );
}

export interface AlpacaOrder {
  id: string;
  symbol: string;
  side: string;
  qty: string;
  type: string;
  status: string;
  filled_qty: string;
  filled_avg_price: string | null;
  submitted_at: string;
  order_class?: string;
  legs?: AlpacaOrder[] | null;
}

export async function listOrders(keys: AlpacaKeys, limit = 50) {
  return call<AlpacaOrder[]>(
    trading(keys),
    `/v2/orders?status=all&limit=${limit}&direction=desc&nested=true`,
    keys,
  );
}

export async function cancelAllOrders(keys: AlpacaKeys) {
  return call<unknown>(trading(keys), `/v2/orders`, keys, { method: "DELETE" });
}

export interface PlaceOrderBody {
  symbol: string;
  qty?: number;
  notional?: number;
  side: "buy" | "sell";
  type: "market" | "limit" | "stop";
  time_in_force: "day" | "gtc" | "ioc";
  limit_price?: number;
  stop_price?: number;
  order_class?: "simple" | "bracket" | "oto" | "oco";
  take_profit?: { limit_price: number };
  stop_loss?: { stop_price: number; limit_price?: number };
  client_order_id?: string;
  // For single-leg option orders (open/close intent on an OCC symbol).
  position_intent?: "buy_to_open" | "sell_to_open" | "buy_to_close" | "sell_to_close";
}

export async function placeOrder(keys: AlpacaKeys, body: PlaceOrderBody) {
  // Belt-and-suspenders: never let a live order leave a non-production environment.
  if (!liveTradingAllowedInEnv() && keys.mode === "live") {
    throw new Error("Refusing to place a live order outside production (set ALLOW_LIVE_LOCAL=true to override)");
  }
  // Idempotency: every order carries a client_order_id. Alpaca rejects a
  // duplicate id, so a network retry (or an accidental double-dispatch) cannot
  // submit the same order twice. Callers may pass a deterministic id to dedupe
  // a specific intent.
  const withId: PlaceOrderBody =
    body.client_order_id != null ? body : { ...body, client_order_id: randomUUID() };
  return call<AlpacaOrder>(trading(keys), "/v2/orders", keys, {
    method: "POST",
    body: JSON.stringify(withId),
  });
}

export async function getOrder(keys: AlpacaKeys, orderId: string) {
  return call<AlpacaOrder>(trading(keys), `/v2/orders/${encodeURIComponent(orderId)}`, keys);
}

export async function cancelOrder(keys: AlpacaKeys, orderId: string): Promise<unknown> {
  return call<unknown>(trading(keys), `/v2/orders/${encodeURIComponent(orderId)}`, keys, { method: "DELETE" });
}

export interface FillResult {
  status: string;
  filledQty: number;
  filledAvgPrice: number | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Poll an order until it reaches a terminal state or the timeout elapses, then
 * return the broker's filled qty/price as the source of truth. Bounds the wait
 * so a trading cycle can never block on a slow fill.
 */
export async function waitForFill(
  keys: AlpacaKeys,
  orderId: string,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<FillResult> {
  const timeoutMs = opts.timeoutMs ?? 6_000;
  const pollMs = opts.pollMs ?? 750;
  const deadline = Date.now() + timeoutMs;
  let last: AlpacaOrder | null = null;
  while (Date.now() < deadline) {
    last = await getOrder(keys, orderId);
    if (
      last.status === "filled" ||
      last.status === "canceled" ||
      last.status === "rejected" ||
      last.status === "expired"
    ) {
      break;
    }
    await sleep(pollMs);
  }
  return {
    status: last?.status ?? "unknown",
    filledQty: last ? parseFloat(last.filled_qty || "0") || 0 : 0,
    filledAvgPrice: last?.filled_avg_price ? parseFloat(last.filled_avg_price) : null,
  };
}


export interface AlpacaAsset {
  id: string;
  symbol: string;
  name: string;
  exchange: string;
  tradable: boolean;
  status: string;
  class: string;
}

export async function listAssets(keys: AlpacaKeys, q: string, assetClass: "us_equity" | "crypto" = "us_equity") {
  const all = await call<AlpacaAsset[]>(
    trading(keys),
    `/v2/assets?status=active&asset_class=${assetClass}`,
    keys,
  );
  const needle = q.toLowerCase();
  return all
    .filter(
      (a) =>
        a.tradable &&
        (a.symbol.toLowerCase().startsWith(needle) ||
          a.name.toLowerCase().includes(needle)),
    )
    .slice(0, 20);
}

export interface AlpacaBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export async function getBars(
  keys: AlpacaKeys,
  symbol: string,
  options: { timeframe?: string; limit?: number; assetClass?: "us_equity" | "crypto"; start?: string; end?: string } = {},
) {
  const tf = options.timeframe ?? "5Min";
  const limit = options.limit ?? 100;
  const isCrypto = options.assetClass === "crypto" || symbol.includes("/");
  if (isCrypto) {
    const params = new URLSearchParams({
      symbols: symbol,
      timeframe: tf,
      limit: String(limit),
    });
    if (options.start) params.set("start", options.start);
    if (options.end) params.set("end", options.end);
    const data = await call<{ bars: Record<string, AlpacaBar[]> }>(
      DATA_BASE,
      `/v1beta3/crypto/us/bars?${params.toString()}`,
      keys,
    );
    return data.bars?.[symbol] ?? [];
  }
  const params = new URLSearchParams({
    timeframe: tf,
    limit: String(limit),
    adjustment: "raw",
    feed: "iex",
  });
  if (options.start) params.set("start", options.start);
  if (options.end) params.set("end", options.end);
  const data = await call<{ bars: AlpacaBar[] }>(
    DATA_BASE,
    `/v2/stocks/${encodeURIComponent(symbol)}/bars?${params.toString()}`,
    keys,
  );
  return data.bars ?? [];
}

/**
 * Paginated crypto bars (loops `next_page_token`) for backfilling intraday history.
 * `symbol` is an Alpaca crypto pair like "BTC/USD". Returns ascending OHLCV bars.
 */
export async function getCryptoBars(
  keys: AlpacaKeys,
  symbol: string,
  opts: { timeframe?: string; start?: string; end?: string; maxBars?: number } = {},
): Promise<AlpacaBar[]> {
  const tf = opts.timeframe ?? "5Min";
  const maxBars = opts.maxBars ?? 100_000;
  const all: AlpacaBar[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({ symbols: symbol, timeframe: tf, limit: "10000", sort: "asc" });
    if (opts.start) params.set("start", opts.start);
    if (opts.end) params.set("end", opts.end);
    if (pageToken) params.set("page_token", pageToken);
    const data = await call<{ bars: Record<string, AlpacaBar[]>; next_page_token: string | null }>(
      DATA_BASE,
      `/v1beta3/crypto/us/bars?${params.toString()}`,
      keys,
    );
    all.push(...(data.bars?.[symbol] ?? []));
    pageToken = data.next_page_token ?? undefined;
  } while (pageToken && all.length < maxBars);
  return all;
}

export async function getLatestTrade(
  keys: AlpacaKeys,
  symbol: string,
  assetClass: "us_equity" | "crypto" = "us_equity",
) {
  if (assetClass === "crypto" || symbol.includes("/")) {
    const data = await call<{ trades: Record<string, { p: number; t: string }> }>(
      DATA_BASE,
      `/v1beta3/crypto/us/latest/trades?symbols=${encodeURIComponent(symbol)}`,
      keys,
    );
    const t = data.trades?.[symbol];
    return t ? { price: t.p, timestamp: t.t } : { price: 0, timestamp: new Date().toISOString() };
  }
  const data = await call<{ trade: { p: number; t: string } }>(
    DATA_BASE,
    `/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=iex`,
    keys,
  );
  return { price: data.trade.p, timestamp: data.trade.t };
}

export async function getSnapshot(
  keys: AlpacaKeys,
  symbol: string,
  assetClass: "us_equity" | "crypto" = "us_equity",
) {
  if (assetClass === "crypto" || symbol.includes("/")) {
    const data = await call<{
      snapshots: Record<
        string,
        {
          latestTrade?: { p: number; t: string };
          latestQuote?: { bp: number; ap: number; t: string };
          dailyBar?: AlpacaBar;
          prevDailyBar?: AlpacaBar;
        }
      >;
    }>(DATA_BASE, `/v1beta3/crypto/us/snapshots?symbols=${encodeURIComponent(symbol)}`, keys);
    return data.snapshots?.[symbol] ?? {};
  }
  return call<{
    latestTrade?: { p: number; t: string };
    latestQuote?: { bp: number; ap: number; t: string };
    dailyBar?: AlpacaBar;
    prevDailyBar?: AlpacaBar;
  }>(DATA_BASE, `/v2/stocks/${encodeURIComponent(symbol)}/snapshot?feed=iex`, keys);
}

export type SnapshotData = {
  latestTrade?: { p: number; t: string };
  latestQuote?: { bp: number; ap: number; t: string };
  dailyBar?: AlpacaBar;
  prevDailyBar?: AlpacaBar;
};

export async function getSnapshotsBatch(
  keys: AlpacaKeys,
  symbols: string[],
  assetClass: "us_equity" | "crypto" = "us_equity",
): Promise<Record<string, SnapshotData>> {
  if (symbols.length === 0) return {};
  try {
    if (assetClass === "crypto") {
      const params = new URLSearchParams({ symbols: symbols.join(",") });
      const data = await call<{ snapshots: Record<string, SnapshotData> }>(
        DATA_BASE,
        `/v1beta3/crypto/us/snapshots?${params.toString()}`,
        keys,
      );
      return data.snapshots ?? {};
    }
    const params = new URLSearchParams({ symbols: symbols.join(","), feed: "iex" });
    return call<Record<string, SnapshotData>>(
      DATA_BASE,
      `/v2/stocks/snapshots?${params.toString()}`,
      keys,
    );
  } catch {
    return {};
  }
}

export interface AlpacaNewsItem {
  id: number;
  headline: string;
  summary: string;
  symbols: string[];
  created_at: string;
  source: string;
}

export async function getNews(
  keys: AlpacaKeys,
  symbols: string[],
  limit = 10,
): Promise<AlpacaNewsItem[]> {
  if (symbols.length === 0) return [];
  const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const params = new URLSearchParams({
    symbols: symbols.map((s) => s.replace("/", "")).join(","),
    start: sinceIso,
    limit: String(limit),
    sort: "desc",
  });
  try {
    const data = await call<{ news: AlpacaNewsItem[] }>(
      DATA_BASE,
      `/v1beta1/news?${params.toString()}`,
      keys,
    );
    return data.news ?? [];
  } catch {
    // News endpoint can be flaky / unsubscribed; degrade gracefully.
    return [];
  }
}

export interface MarginGuardResult {
  ok: boolean;
  warning: string | null;
  marginUsed: number;
  patternDayTrader: boolean;
  tradingBlocked: boolean;
}

export function evaluateMarginGuard(account: AlpacaAccount): MarginGuardResult {
  const used = parseFloat(String(account.initial_margin ?? "0")) || 0;
  const blocked = account.trading_blocked === true;
  const pdt = account.pattern_day_trader === true;
  if (blocked) {
    return {
      ok: false,
      warning: "Alpaca account is trading_blocked. No orders will be placed until cleared.",
      marginUsed: used,
      patternDayTrader: pdt,
      tradingBlocked: blocked,
    };
  }
  if (used > 0.5) {
    return {
      ok: true,
      warning: `Account is using $${used.toFixed(2)} of margin. Helio will only use cash buying power; close margin positions for cleanest behaviour.`,
      marginUsed: used,
      patternDayTrader: pdt,
      tradingBlocked: blocked,
    };
  }
  return { ok: true, warning: null, marginUsed: used, patternDayTrader: pdt, tradingBlocked: blocked };
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface AlpacaOptionContract {
  id: string;
  symbol: string; // OCC symbol
  name: string;
  status: string;
  tradable: boolean;
  expiration_date: string; // YYYY-MM-DD
  root_symbol: string;
  underlying_symbol: string;
  type: "call" | "put";
  style: "american" | "european";
  strike_price: string;
  multiplier?: string;
  size?: string;
  open_interest?: string | null;
  open_interest_date?: string | null;
  close_price?: string | null;
  close_price_date?: string | null;
}

export interface OptionContractsQuery {
  underlyingSymbols: string[];
  expirationDateGte?: string; // YYYY-MM-DD
  expirationDateLte?: string;
  type?: "call" | "put";
  strikePriceGte?: number;
  strikePriceLte?: number;
  limit?: number;
}

/** List tradable option contracts for one or more underlyings (trading host). */
export async function getOptionContracts(
  keys: AlpacaKeys,
  q: OptionContractsQuery,
): Promise<AlpacaOptionContract[]> {
  const params = new URLSearchParams();
  params.set("underlying_symbols", q.underlyingSymbols.join(","));
  params.set("status", "active");
  if (q.expirationDateGte) params.set("expiration_date_gte", q.expirationDateGte);
  if (q.expirationDateLte) params.set("expiration_date_lte", q.expirationDateLte);
  if (q.type) params.set("type", q.type);
  if (q.strikePriceGte != null) params.set("strike_price_gte", String(q.strikePriceGte));
  if (q.strikePriceLte != null) params.set("strike_price_lte", String(q.strikePriceLte));
  params.set("limit", String(q.limit ?? 100));
  const data = await call<{ option_contracts: AlpacaOptionContract[] | null }>(
    trading(keys),
    `/v2/options/contracts?${params.toString()}`,
    keys,
  );
  return data.option_contracts ?? [];
}

export interface OptionGreeks {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
}

export interface OptionSnapshot {
  latestTrade?: { p: number; t: string; s?: number };
  latestQuote?: { bp: number; ap: number; bs?: number; as?: number; t: string };
  greeks?: OptionGreeks;
  impliedVolatility?: number;
}

/**
 * Latest quote/trade + greeks + IV for option contracts (data host).
 * `indicative` is the free, slightly delayed feed; pass `opra` only when the
 * account has the real-time OPRA subscription (recommended for live trading).
 */
export async function getOptionSnapshots(
  keys: AlpacaKeys,
  symbols: string[],
  feed: "indicative" | "opra" = "indicative",
): Promise<Record<string, OptionSnapshot>> {
  if (symbols.length === 0) return {};
  const params = new URLSearchParams({ symbols: symbols.join(","), feed });
  try {
    const data = await call<{ snapshots: Record<string, OptionSnapshot> }>(
      DATA_BASE,
      `/v1beta1/options/snapshots?${params.toString()}`,
      keys,
    );
    return data.snapshots ?? {};
  } catch {
    return {};
  }
}

export interface OptionLegOrder {
  symbol: string; // OCC symbol
  ratio_qty: number;
  side: "buy" | "sell";
  position_intent: "buy_to_open" | "sell_to_open" | "buy_to_close" | "sell_to_close";
}

export interface MultiLegOrderBody {
  qty: number; // number of spread units
  type: "market" | "limit";
  time_in_force: "day" | "gtc";
  limit_price?: number;
  legs: OptionLegOrder[];
  client_order_id?: string;
}

/** Place a multi-leg (mleg) option order. Alpaca fills all legs atomically. */
export async function placeMultiLegOrder(keys: AlpacaKeys, body: MultiLegOrderBody): Promise<AlpacaOrder> {
  if (!liveTradingAllowedInEnv() && keys.mode === "live") {
    throw new Error("Refusing to place a live order outside production (set ALLOW_LIVE_LOCAL=true to override)");
  }
  const payload = {
    order_class: "mleg",
    qty: String(body.qty),
    type: body.type,
    time_in_force: body.time_in_force,
    ...(body.limit_price != null ? { limit_price: String(body.limit_price) } : {}),
    legs: body.legs.map((l) => ({
      symbol: l.symbol,
      ratio_qty: String(l.ratio_qty),
      side: l.side,
      position_intent: l.position_intent,
    })),
    client_order_id: body.client_order_id ?? randomUUID(),
  };
  return call<AlpacaOrder>(trading(keys), "/v2/orders", keys, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
