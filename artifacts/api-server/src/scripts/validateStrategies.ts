// Honest validation: run each crypto strategy over real Alpaca bars with an
// in-sample / out-of-sample split, apply the promotion gate, print verdicts.
//   node --env-file=.env artifacts/api-server/dist/validateStrategies.mjs
import { Store, type BarRow } from "../lib/storage/sqliteStore.js";
import { ensureCryptoBars } from "../lib/data/cryptoData.js";
import { localAlpacaKeys } from "../lib/engine/localBroker.js";
import { runBarStrategyBacktest } from "../lib/engine/backtest/barStrategyBacktest.js";
import { evaluatePromotionGate } from "../lib/engine/backtest/promotionGate.js";
import { cryptoBreakout } from "../lib/engine/strategies/cryptoBreakout.js";
import { cryptoMeanReversion } from "../lib/engine/strategies/cryptoMeanReversion.js";
import { AGGRESSIVE_LIMITS } from "../lib/engine/riskEngine.js";
import type { Strategy } from "../lib/engine/strategies/types.js";
import { errorMessage } from "../lib/errors.js";

async function main(): Promise<void> {
  const symbol = process.env["BT_SYMBOL"] ?? "BTC/USD";
  const timeframe = process.env["BT_TF"] ?? "15Min";
  const start = process.env["BT_START"] ?? "2024-01-01T00:00:00Z";
  const end = process.env["BT_END"] ?? "2026-06-01T00:00:00Z";
  const store = new Store(process.env["BT_DB"] ?? "./backtest-cache.db");

  const bars = await ensureCryptoBars(localAlpacaKeys(), store, symbol, timeframe, start, end);
  const split = Math.floor(bars.length * 0.6);
  const datasets: Array<[string, BarRow[]]> = [
    ["IN  ", bars.slice(0, split)],
    ["OUT ", bars.slice(split)],
    ["FULL", bars],
  ];
  const strategies: Array<[string, Strategy]> = [
    ["breakout      ", cryptoBreakout()],
    ["mean_reversion", cryptoMeanReversion()],
  ];

  console.log(`${symbol} ${timeframe}: ${bars.length} bars (${bars[0]?.t?.slice(0, 10)}..${bars[bars.length - 1]?.t?.slice(0, 10)})  split@${split}\n`);
  for (const [name, strat] of strategies) {
    for (const [label, data] of datasets) {
      const r = runBarStrategyBacktest({ bars: data, strategy: strat, riskLimits: AGGRESSIVE_LIMITS, startingEquity: 100_000, assetClass: "crypto" });
      const gate = evaluatePromotionGate(r);
      console.log(
        `${name} ${label}: ret ${pad(r.totalReturnPct, 8)}%  trades ${pad(r.tradeCount, 4)}  win ${pad(r.winRatePct, 5)}%  PF ${pad(r.profitFactor ?? 0, 5)}  exp $${pad(r.expectancyUsd ?? 0, 7)}  maxDD ${pad(r.maxDrawdownPct, 5)}%  → ${gate.pass ? "PASS PASS" : "FAIL"}`,
      );
    }
    console.log("");
  }
  store.close();
}

function pad(n: number, w: number): string {
  return String(typeof n === "number" ? Math.round(n * 100) / 100 : n).padStart(w);
}

main().catch((err) => {
  console.error(errorMessage(err));
  process.exit(1);
});
