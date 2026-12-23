// Local-first persistence for the autonomous engine, on Node's built-in
// `node:sqlite` (zero native deps). Two jobs: (1) CACHE Alpha Vantage data
// (bars, option chains) so backtests/scans don't re-hit the rate-limited API,
// and (2) the engine JOURNAL (trades, equity curve) that becomes the track record.
import { DatabaseSync } from "node:sqlite";

export interface BarRow {
  symbol: string;
  interval: string; // "5min", "1day", etc.
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface OptionRow {
  underlying: string;
  date: string; // chain snapshot date (YYYY-MM-DD)
  contractID: string;
  expiration: string;
  strike: number;
  type: string; // "call" | "put"
  bid: number;
  ask: number;
  mark: number;
  iv: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  oi: number;
}

export interface TradeRow {
  id: string;
  strategy: string;
  symbol: string;
  assetClass: string; // equity | crypto | option | option_mleg
  side: string;
  qty: number;
  entryPrice: number;
  exitPrice: number | null;
  pnlUsd: number | null;
  openedAt: string;
  closedAt: string | null;
  meta: string | null; // JSON
}

export interface EquityRow {
  t: string;
  equity: number;
  cash: number;
}

export interface BotRow {
  id: string;
  name: string;
  assetClass: string; // option | crypto | equity
  strategy: string; // vol_premium | crypto_breakout | equity_orb | ...
  mode: string; // directed | auto
  symbol: string; // directed underlying (e.g. SPY)
  stakeUsd: number; // capital this bot is allowed to size against (its own budget)
  enabled: number; // 0/1
  createdAt: string;
  // ---- auto-mode + risk + health (added by migrate(); present after upgrade) ----
  riskProfile?: string; // "conservative" (default) | "aggressive"
  armedStrategy?: string | null; // strategy the auto-mode backtest selected
  armState?: string; // "unarmed" | "armed" | "no_edge"
  lastBacktestJson?: string | null;
  lastError?: string | null;
  lastRunAt?: string | null;
  consecutiveErrors?: number;
  starred?: number; // 0/1 (core watchlist default bots)
}

export class Store {
  private db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    // busy_timeout: when the cockpit + a runner (or two cockpits) touch engine.db at
    // once, wait up to 5s for the lock instead of throwing SQLITE_BUSY mid-write.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bars (
        symbol TEXT, interval TEXT, t TEXT,
        o REAL, h REAL, l REAL, c REAL, v REAL,
        PRIMARY KEY (symbol, interval, t)
      );
      CREATE TABLE IF NOT EXISTS options (
        underlying TEXT, date TEXT, contractID TEXT,
        expiration TEXT, strike REAL, type TEXT,
        bid REAL, ask REAL, mark REAL, iv REAL,
        delta REAL, gamma REAL, theta REAL, vega REAL, oi REAL,
        PRIMARY KEY (underlying, date, contractID)
      );
      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY, strategy TEXT, symbol TEXT, assetClass TEXT,
        side TEXT, qty REAL, entryPrice REAL, exitPrice REAL, pnlUsd REAL,
        openedAt TEXT, closedAt TEXT, meta TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_trades_strategy ON trades (strategy);
      CREATE TABLE IF NOT EXISTS equity (
        t TEXT PRIMARY KEY, equity REAL, cash REAL
      );
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY, name TEXT, assetClass TEXT, strategy TEXT,
        mode TEXT, symbol TEXT, stakeUsd REAL, enabled INTEGER, createdAt TEXT
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);
    // Idempotent column adds (node:sqlite has no ADD COLUMN IF NOT EXISTS) — these
    // back the auto-mode (arm/risk) and health features.
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(bots)").all() as { name: string }[]).map((c) => c.name),
    );
    const addCol = (name: string, def: string): void => {
      if (!cols.has(name)) this.db.exec(`ALTER TABLE bots ADD COLUMN ${name} ${def}`);
    };
    addCol("riskProfile", "TEXT DEFAULT 'conservative'");
    addCol("armedStrategy", "TEXT");
    addCol("armState", "TEXT DEFAULT 'unarmed'");
    addCol("lastBacktestJson", "TEXT");
    addCol("lastError", "TEXT");
    addCol("lastRunAt", "TEXT");
    addCol("consecutiveErrors", "INTEGER DEFAULT 0");
    addCol("starred", "INTEGER DEFAULT 0");
  }

  close(): void {
    this.db.close();
  }

  // ---------- bar cache ----------

  upsertBars(rows: BarRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO bars (symbol, interval, t, o, h, l, c, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.tx(() => {
      for (const b of rows) stmt.run(b.symbol, b.interval, b.t, b.o, b.h, b.l, b.c, b.v);
    });
  }

  getBars(symbol: string, interval: string, fromT?: string, toT?: string): BarRow[] {
    const where = ["symbol = ?", "interval = ?"];
    const args: string[] = [symbol, interval];
    if (fromT) { where.push("t >= ?"); args.push(fromT); }
    if (toT) { where.push("t <= ?"); args.push(toT); }
    return this.db
      .prepare(`SELECT * FROM bars WHERE ${where.join(" AND ")} ORDER BY t ASC`)
      .all(...args) as unknown as BarRow[];
  }

  countBars(symbol: string, interval: string): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM bars WHERE symbol = ? AND interval = ?")
      .get(symbol, interval) as unknown as { n: number };
    return r?.n ?? 0;
  }

  // ---------- option-chain cache ----------

  upsertOptions(rows: OptionRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO options
       (underlying, date, contractID, expiration, strike, type, bid, ask, mark, iv, delta, gamma, theta, vega, oi)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.tx(() => {
      for (const o of rows) {
        stmt.run(o.underlying, o.date, o.contractID, o.expiration, o.strike, o.type, o.bid, o.ask, o.mark, o.iv, o.delta, o.gamma, o.theta, o.vega, o.oi);
      }
    });
  }

  getOptions(underlying: string, date: string): OptionRow[] {
    return this.db
      .prepare("SELECT * FROM options WHERE underlying = ? AND date = ? ORDER BY expiration, strike")
      .all(underlying, date) as unknown as OptionRow[];
  }

  hasOptions(underlying: string, date: string): boolean {
    const r = this.db
      .prepare("SELECT 1 AS x FROM options WHERE underlying = ? AND date = ? LIMIT 1")
      .get(underlying, date) as unknown as { x: number } | undefined;
    return !!r;
  }

  // ---------- trade journal ----------

  insertTrade(t: TradeRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO trades
         (id, strategy, symbol, assetClass, side, qty, entryPrice, exitPrice, pnlUsd, openedAt, closedAt, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.id, t.strategy, t.symbol, t.assetClass, t.side, t.qty, t.entryPrice, t.exitPrice, t.pnlUsd, t.openedAt, t.closedAt, t.meta);
  }

  closeTrade(id: string, exitPrice: number, pnlUsd: number, closedAt: string): void {
    this.db
      .prepare("UPDATE trades SET exitPrice = ?, pnlUsd = ?, closedAt = ? WHERE id = ?")
      .run(exitPrice, pnlUsd, closedAt, id);
  }

  listTrades(strategy?: string): TradeRow[] {
    return strategy
      ? (this.db.prepare("SELECT * FROM trades WHERE strategy = ? ORDER BY openedAt").all(strategy) as unknown as TradeRow[])
      : (this.db.prepare("SELECT * FROM trades ORDER BY openedAt").all() as unknown as TradeRow[]);
  }

  /** Open (unclosed) trades across all bots — for the account-level Risk Governor. */
  listOpenTrades(): TradeRow[] {
    return this.db.prepare("SELECT * FROM trades WHERE closedAt IS NULL ORDER BY openedAt").all() as unknown as TradeRow[];
  }

  // ---------- bots ----------

  listBots(): BotRow[] {
    return this.db.prepare("SELECT * FROM bots ORDER BY createdAt").all() as unknown as BotRow[];
  }

  listStarredBots(): BotRow[] {
    return this.db.prepare("SELECT * FROM bots WHERE starred = 1 ORDER BY createdAt").all() as unknown as BotRow[];
  }

  getBot(id: string): BotRow | undefined {
    return this.db.prepare("SELECT * FROM bots WHERE id = ?").get(id) as unknown as BotRow | undefined;
  }

  /** Create/update a bot WITHOUT clobbering arm/health state on update (UPSERT, not REPLACE). */
  upsertBot(b: BotRow): void {
    this.db
      .prepare(
        `INSERT INTO bots (id, name, assetClass, strategy, mode, symbol, stakeUsd, enabled, createdAt, riskProfile, starred, armState, armedStrategy, lastBacktestJson)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, assetClass=excluded.assetClass, strategy=excluded.strategy,
           mode=excluded.mode, symbol=excluded.symbol, stakeUsd=excluded.stakeUsd,
           enabled=excluded.enabled, riskProfile=excluded.riskProfile, starred=excluded.starred`,
      )
      .run(b.id, b.name, b.assetClass, b.strategy, b.mode, b.symbol, b.stakeUsd, b.enabled, b.createdAt, b.riskProfile ?? "conservative", b.starred ?? 0, b.armState ?? "unarmed", b.armedStrategy ?? null, b.lastBacktestJson ?? null);
  }

  setBotEnabled(id: string, enabled: boolean): void {
    this.db.prepare("UPDATE bots SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }

  /** Auto-mode: bind the backtest-selected strategy + arm state to a bot. */
  setBotArm(id: string, armState: string, armedStrategy: string | null, lastBacktestJson: string | null): void {
    this.db
      .prepare("UPDATE bots SET armState = ?, armedStrategy = ?, lastBacktestJson = ? WHERE id = ?")
      .run(armState, armedStrategy, lastBacktestJson, id);
  }

  /** Record a cycle outcome for health: clears the error streak on success, increments on failure. */
  recordBotRun(id: string, error: string | null): void {
    this.db
      .prepare(
        `UPDATE bots SET lastRunAt = ?, lastError = ?,
           consecutiveErrors = CASE WHEN ? IS NULL THEN 0 ELSE consecutiveErrors + 1 END
         WHERE id = ?`,
      )
      .run(new Date().toISOString(), error, error, id);
  }

  deleteBot(id: string): void {
    this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM trades WHERE strategy = ? AND closedAt IS NULL").get(id)) {
        throw new Error("Cannot delete a bot with an open position.");
      }
      this.db.prepare("DELETE FROM bots WHERE id = ?").run(id);
    });
  }

  // ---------- small engine state (demo account, flags) ----------

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT v FROM meta WHERE k = ?").get(key) as { v: string } | undefined;
    return row?.v ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(key, value);
  }

  // ---------- equity curve ----------

  appendEquity(e: EquityRow): void {
    this.db.prepare("INSERT OR REPLACE INTO equity (t, equity, cash) VALUES (?, ?, ?)").run(e.t, e.equity, e.cash);
  }

  getEquityCurve(): EquityRow[] {
    return this.db.prepare("SELECT * FROM equity ORDER BY t ASC").all() as unknown as EquityRow[];
  }

  private tx(fn: () => void): void {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
