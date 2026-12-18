// Diversification runner: compares each underlying ALONE vs a shared-capital
// SPY+QQQ portfolio over the SAME window, on real Alpha Vantage chains. The point
// is honesty about the diversification lever — does pooling underlyings under one
// equity pool + one risk budget smooth the drawdown / lift risk-adjusted return?
// Run sequentially (never concurrent AV jobs — the 70/min limit is shared).
//   node --env-file=.env artifacts/api-server/dist/backtestPortfolio.mjs
// Env: BT_SYMBOLS (csv, default "SPY,QQQ"), BT_START, BT_END, BT_DB, BT_MIN_IVRANK.
import { Store } from "../lib/storage/sqliteStore.js";
import { getDailyAdjusted, getHistoricalOptions } from "../lib/data/alphaVantage.js";
import { runVolPremiumBacktest } from "../lib/engine/backtest/volPremiumBacktest.js";
import { runPortfolioVolPremiumBacktest, type PortfolioLeg } from "../lib/engine/backtest/portfolioVolPremiumBacktest.js";
import { AGGRESSIVE_LIMITS } from "../lib/engine/riskEngine.js";
import { evaluatePromotionGate } from "../lib/engine/backtest/promotionGate.js";
import type { ChainContract } from "../lib/engine/strategies/volPremium.js";
import { errorMessage } from "../lib/errors.js";

const CRITERIA = { type: "put" as const, targetShortDelta: 0.2, widthStrikes: 5, maxSpreadPct: 60 };
const COMMON = { criteria: CRITERIA, targetDteMin: 20, targetDteMax: 50, riskLimits: AGGRESSIVE_LIMITS, startingEquity: 100_000, profitTargetPct: 0.5, stopLossMultiple: 2, rollDte: 21 } as const;
const minIvRank = process.env["BT_MIN_IVRANK"] ? Number(process.env["BT_MIN_IVRANK"]) : undefined;

/** Cache each day's chain for a symbol (sequential), return date→chain map + completeness. */
async function loadChains(store: Store, symbol: string, start: string, end: string): Promise<{ dates: string[]; map: Map<string, ChainContract[]>; completePct: number }> {
  const daily = await getDailyAdjusted(symbol, "full");
  const dates = daily.map((b) => b.t).filter((t) => t >= start && t <= end).sort();
  const map = new Map<string, ChainContract[]>();
  for (const date of dates) {
    if (!store.hasOptions(symbol, date)) {
      try {
        const chain = await getHistoricalOptions(symbol, date);
        store.upsertOptions(chain.map((c) => ({
          underlying: symbol, date, contractID: c.contractID, expiration: c.expiration,
          strike: c.strike, type: c.type, bid: c.bid, ask: c.ask, mark: c.mark, iv: c.impliedVolatility,
          delta: c.delta, gamma: c.gamma, theta: c.theta, vega: c.vega, oi: c.openInterest,
        })));
      } catch (err) {
        console.warn(`  ${symbol} ${date}: ${errorMessage(err)}`);
      }
    }
    const rows = store.getOptions(symbol, date);
    map.set(date, rows
      .filter((r) => r.type === "put" && Number.isFinite(r.delta) && r.bid > 0 && r.ask >= r.bid)
      .map((r) => ({ symbol: r.contractID, type: "put" as const, strike: r.strike, expiration: r.expiration, delta: r.delta, bid: r.bid, ask: r.ask, iv: r.iv })));
  }
  const missing = dates.filter((d) => (map.get(d) ?? []).length === 0).length;
  return { dates, map, completePct: dates.length ? 100 - (missing / dates.length) * 100 : 0 };
}

function summarize(label: string, r: { finalEquity: number; totalReturnPct: number; tradeCount: number; winRatePct: number; expectancyUsd: number | null; maxDrawdownPct: number; sharpe: number | null; trades: { pnlUsd: number }[] }): void {
  const gp = r.trades.filter((t) => t.pnlUsd > 0).reduce((s, t) => s + t.pnlUsd, 0);
  const gl = -r.trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0);
  const pf = gl > 0 ? Math.round((gp / gl) * 100) / 100 : gp > 0 ? Infinity : null;
  const gate = evaluatePromotionGate({ tradeCount: r.tradeCount, profitFactor: pf, expectancyUsd: r.expectancyUsd, maxDrawdownPct: r.maxDrawdownPct, totalReturnPct: r.totalReturnPct });
  console.log(`\n${label}`);
  console.log(`  return ${r.totalReturnPct}%  trades ${r.tradeCount}  win ${r.winRatePct}%  PF ${pf}  maxDD ${r.maxDrawdownPct}%  Sharpe ${r.sharpe}  → GATE ${gate.pass ? "PASS PASS" : "FAIL FAIL (" + gate.reasons.join("; ") + ")"}`);
}

async function main(): Promise<void> {
  const symbols = (process.env["BT_SYMBOLS"] ?? "SPY,QQQ").split(",").map((s) => s.trim()).filter(Boolean);
  const start = process.env["BT_START"] ?? "2024-06-01";
  const end = process.env["BT_END"] ?? "2026-06-01";
  const store = new Store(process.env["BT_DB"] ?? "./backtest-cache.db");

  const loaded = new Map<string, { dates: string[]; map: Map<string, ChainContract[]> }>();
  for (const symbol of symbols) {
    const { dates, map, completePct } = await loadChains(store, symbol, start, end);
    console.log(`${symbol}: ${dates.length} days, ${completePct.toFixed(1)}% complete`);
    if (completePct < 95) {
      console.log(`\nABORT: ${symbol} only ${completePct.toFixed(1)}% complete. Re-run without concurrent AV jobs.`);
      store.close();
      return;
    }
    loaded.set(symbol, { dates, map });
  }

  console.log(`\n=== DIVERSIFICATION: ${symbols.join("+")} | ${start}..${end}${minIvRank != null ? ` | IV-rank≥${minIvRank}` : ""} ===`);

  // Each underlying alone (same window, comparable).
  for (const symbol of symbols) {
    const { dates, map } = loaded.get(symbol)!;
    const r = runVolPremiumBacktest({ allDates: dates, isEntryDate: () => true, getChain: (d) => map.get(d) ?? [], minIvRank, ...COMMON });
    summarize(`[${symbol} alone]`, r);
  }

  // Shared-capital portfolio (one equity pool, one aggregate-risk budget).
  const masterDates = [...new Set(symbols.flatMap((s) => loaded.get(s)!.dates))].sort();
  const legs: PortfolioLeg[] = symbols.map((s) => ({ symbol: s, getChain: (d: string) => loaded.get(s)!.map.get(d) ?? [] }));
  const port = runPortfolioVolPremiumBacktest({ allDates: masterDates, legs, minIvRank, ...COMMON });
  summarize(`[PORTFOLIO ${symbols.join("+")}, shared capital]`, port);
  console.log(`  trades by symbol: ${JSON.stringify(port.tradesBySymbol)}`);
  store.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
