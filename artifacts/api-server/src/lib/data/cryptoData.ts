// Cache-backed crypto bar accessor. Backfills intraday history from Alpaca once,
// caches to SQLite, then serves from cache (so backtests don't re-fetch).
import { getCryptoBars, type AlpacaKeys } from "../alpaca.js";
import type { Store, BarRow } from "../storage/sqliteStore.js";

/**
 * Ensure `[startISO, endISO]` crypto bars for `symbol`/`timeframe` are cached, then
 * return them ascending. If the cache already has bars in the range, trust it;
 * otherwise backfill from Alpaca (paginated) and cache.
 */
export async function ensureCryptoBars(
  keys: AlpacaKeys,
  store: Store,
  symbol: string,
  timeframe: string,
  startISO: string,
  endISO: string,
): Promise<BarRow[]> {
  const cached = store.getBars(symbol, timeframe, startISO, endISO);
  if (cached.length > 0) return cached;

  const bars = await getCryptoBars(keys, symbol, { timeframe, start: startISO, end: endISO });
  const rows: BarRow[] = bars.map((b) => ({ symbol, interval: timeframe, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
  store.upsertBars(rows);
  return store.getBars(symbol, timeframe, startISO, endISO);
}
