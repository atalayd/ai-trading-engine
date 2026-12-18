// Real-data runner for the crypto breakout strategy over Alpaca crypto bars
// (years deep, cached in SQLite). Build to dist, then:
//   node --env-file=.env artifacts/api-server/dist/backtestCrypto.mjs
// Env: BT_SYMBOL (BTC/USD), BT_TF (15Min), BT_START, BT_END, BT_DB.
import { Store } from "../lib/storage/sqliteStore.js";
import { ensureCryptoBars } from "../lib/data/cryptoData.js";
import { localAlpacaKeys } from "../lib/engine/localBroker.js";
import { runBarStrategyBacktest } from "../lib/engine/backtest/barStrategyBacktest.js";
import { cryptoBreakout } from "../lib/engine/strategies/cryptoBreakout.js";
import { AGGRESSIVE_LIMITS } from "../lib/engine/riskEngine.js";
import { errorMessage } from "../lib/errors.js";

async function main(): Promise<void> {
  const symbol = process.env["BT_SYMBOL"] ?? "BTC/USD";
  const timeframe = process.env["BT_TF"] ?? "15Min";
  const start = process.env["BT_START"] ?? "2024-01-01T00:00:00Z";
  const end = process.env["BT_END"] ?? "2026-06-01T00:00:00Z";
  const store = new Store(process.env["BT_DB"] ?? "./backtest-cache.db");
  const keys = localAlpacaKeys();

  console.log(`Loading ${symbol} ${timeframe} ${start.slice(0, 10)}..${end.slice(0, 10)} (Alpaca, cached)…`);
  const bars = await ensureCryptoBars(keys, store, symbol, timeframe, start, end);
  console.log(`${bars.length} bars ${bars[0]?.t} .. ${bars[bars.length - 1]?.t}`);
  if (bars.length < 500) {
    console.log("Not enough bars to backtest.");
    store.close();
    return;
  }

  const r = runBarStrategyBacktest({
    bars,
    strategy: cryptoBreakout(),
    riskLimits: AGGRESSIVE_LIMITS,
    startingEquity: 100_000,
    assetClass: "crypto",
  });

  console.log("\n=== CRYPTO BREAKOUT BACKTEST (real Alpaca bars, costs applied) ===");
  console.log(
    JSON.stringify(
      {
        symbol, timeframe, bars: bars.length, from: bars[0]?.t?.slice(0, 10), to: bars[bars.length - 1]?.t?.slice(0, 10),
        finalEquity: r.finalEquity, totalReturnPct: r.totalReturnPct,
        tradeCount: r.tradeCount, winRatePct: r.winRatePct, expectancyUsd: r.expectancyUsd,
        profitFactor: r.profitFactor, maxDrawdownPct: r.maxDrawdownPct, sharpe: r.sharpe, avgHoldBars: r.avgHoldBars,
      },
      null,
      2,
    ),
  );
  store.close();
}

main().catch((err) => {
  console.error(errorMessage(err));
  process.exit(1);
});
