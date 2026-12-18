// Real-data runner: wires the walk-forward vol-premium harness to Alpha Vantage
// (chains) + SQLite (cache). Run: build to dist, then
//   node --env-file=.env artifacts/api-server/dist/backtest.mjs
// Env knobs: BT_SYMBOL, BT_START, BT_END, BT_DB.
import { Store } from "../lib/storage/sqliteStore.js";
import { getDailyAdjusted, getHistoricalOptions } from "../lib/data/alphaVantage.js";
import { runVolPremiumBacktest } from "../lib/engine/backtest/volPremiumBacktest.js";
import { AGGRESSIVE_LIMITS } from "../lib/engine/riskEngine.js";
import { evaluatePromotionGate } from "../lib/engine/backtest/promotionGate.js";
import type { ChainContract } from "../lib/engine/strategies/volPremium.js";
import { errorMessage } from "../lib/errors.js";

async function main(): Promise<void> {
  const symbol = process.env["BT_SYMBOL"] ?? "SPY";
  const start = process.env["BT_START"] ?? "2026-04-01";
  const end = process.env["BT_END"] ?? "2026-05-30";
  const store = new Store(process.env["BT_DB"] ?? "./backtest-cache.db");

  // 1. Real trading dates from daily bars.
  const daily = await getDailyAdjusted(symbol, "full");
  const dates = daily.map((b) => b.t).filter((t) => t >= start && t <= end).sort();
  console.log(`${symbol}: ${dates.length} trading days ${dates[0]} .. ${dates[dates.length - 1]}`);
  if (dates.length === 0) {
    console.log("No trading days in range — check BT_START/BT_END.");
    store.close();
    return;
  }

  // 2. Ensure each day's chain is cached (respecting AV's rate limiter), build map.
  const map = new Map<string, ChainContract[]>();
  let fetched = 0;
  for (const date of dates) {
    if (!store.hasOptions(symbol, date)) {
      try {
        const chain = await getHistoricalOptions(symbol, date);
        store.upsertOptions(
          chain.map((c) => ({
            underlying: symbol, date, contractID: c.contractID, expiration: c.expiration,
            strike: c.strike, type: c.type, bid: c.bid, ask: c.ask, mark: c.mark, iv: c.impliedVolatility,
            delta: c.delta, gamma: c.gamma, theta: c.theta, vega: c.vega, oi: c.openInterest,
          })),
        );
        fetched++;
      } catch (err) {
        console.warn(`  ${date}: ${errorMessage(err)}`);
      }
    }
    const rows = store.getOptions(symbol, date);
    map.set(
      date,
      rows
        .filter((r) => r.type === "put" && Number.isFinite(r.delta) && r.bid > 0 && r.ask >= r.bid)
        .map((r) => ({ symbol: r.contractID, type: "put" as const, strike: r.strike, expiration: r.expiration, delta: r.delta, bid: r.bid, ask: r.ask, iv: r.iv })),
    );
  }
  console.log(`Fetched ${fetched} new chains (rest from cache).`);

  // Data-completeness guard: refuse to produce official-looking stats on incomplete
  // data (e.g. dates skipped due to AV rate limits). Silent corruption is worse than
  // an abort. >5% missing chains => the result would be a lie.
  const missing = dates.filter((d) => (map.get(d) ?? []).length === 0).length;
  const missingPct = (missing / dates.length) * 100;
  console.log(`Data completeness: ${(100 - missingPct).toFixed(1)}% (${missing}/${dates.length} dates missing chains)`);
  if (missingPct > 5) {
    console.log(`\n⛔ ABORT: ${missingPct.toFixed(1)}% of dates have no chain — results would be UNRELIABLE. Re-run WITHOUT other concurrent AV jobs (the 70/min limit is shared).`);
    store.close();
    return;
  }

  // 3. Run the walk-forward sim (continuously sell bull-put spreads). The entry
  // knobs are env-overridable so the edge's sensitivity can be measured honestly
  // (a parameter sweep), without editing code: BT_DELTA, BT_WIDTH, BT_DTE_MIN/MAX.
  const num = (k: string, d: number): number => (process.env[k] ? Number(process.env[k]) : d);
  const result = runVolPremiumBacktest({
    allDates: dates,
    isEntryDate: () => true,
    getChain: (d) => map.get(d) ?? [],
    criteria: { type: "put", targetShortDelta: num("BT_DELTA", 0.2), widthStrikes: num("BT_WIDTH", 5), maxSpreadPct: num("BT_MAXSPREAD", 60) },
    targetDteMin: num("BT_DTE_MIN", 20),
    targetDteMax: num("BT_DTE_MAX", 50),
    riskLimits: AGGRESSIVE_LIMITS,
    startingEquity: 100_000,
    profitTargetPct: 0.5,
    stopLossMultiple: 2,
    rollDte: 21,
    minIvRank: process.env["BT_MIN_IVRANK"] ? Number(process.env["BT_MIN_IVRANK"]) : undefined,
  });

  console.log("\n=== VOL-PREMIUM BACKTEST (real Alpha Vantage chains) ===");
  console.log(
    JSON.stringify(
      {
        symbol, start, end, tradingDays: dates.length,
        finalEquity: result.finalEquity, totalReturnPct: result.totalReturnPct,
        tradeCount: result.tradeCount, winRatePct: result.winRatePct,
        expectancyUsd: result.expectancyUsd, maxDrawdownPct: result.maxDrawdownPct, sharpe: result.sharpe,
      },
      null,
      2,
    ),
  );
  const gp = result.trades.filter((t) => t.pnlUsd > 0).reduce((s, t) => s + t.pnlUsd, 0);
  const gl = -result.trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0);
  const profitFactor = gl > 0 ? Math.round((gp / gl) * 100) / 100 : gp > 0 ? Infinity : null;
  console.log(`profitFactor: ${profitFactor}`);
  const gate = evaluatePromotionGate({
    tradeCount: result.tradeCount,
    profitFactor,
    expectancyUsd: result.expectancyUsd,
    maxDrawdownPct: result.maxDrawdownPct,
    totalReturnPct: result.totalReturnPct,
  });
  console.log(`PROMOTION GATE: ${gate.pass ? "PASS ✅" : "FAIL ❌"}${gate.pass ? "" : "  — " + gate.reasons.join("; ")}`);
  store.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
