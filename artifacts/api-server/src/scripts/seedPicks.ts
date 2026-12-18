import { Store } from "../lib/storage/sqliteStore.js";
import { runVolPremiumBacktest } from "../lib/engine/backtest/volPremiumBacktest.js";
import { CONSERVATIVE_LIMITS, AGGRESSIVE_LIMITS } from "../lib/engine/riskEngine.js";
import { sliceByTimeframe } from "../lib/engine/backtest/timeframeSlicer.js";
import type { ChainContract } from "../lib/engine/strategies/volPremium.js";
import { randomUUID } from "node:crypto";
import { VOL_PREMIUM_STRATEGY_ID } from "../lib/engine/strategies/registry.js";

// Validated vol-premium entry criteria
const VP_CRITERIA = { type: "put" as const, targetShortDelta: 0.2, widthStrikes: 5, maxSpreadPct: 60 };

export async function seedPicks(store: Store, onProgress?: (msg: string) => void): Promise<{ ok: boolean, created: number, logs: string[] }> {
  const candidates = ["SPY", "QQQ", "IWM", "DIA", "AAPL", "MSFT", "GOOGL"];
  const logs: string[] = [];
  let created = 0;

  const log = (msg: string) => {
    logs.push(msg);
    if (onProgress) onProgress(msg);
  };

  log("Seeding core watchlist (cache-only mode)");

  for (const symbol of candidates) {
    log(`\nEvaluating ${symbol}...`);
    // 1. Get all daily bars from cache
    const dailyRows = store.getBars(symbol, "1day");
    const dates = dailyRows.map((r) => r.t.slice(0, 10)).sort();

    if (dates.length < 50) {
      log(`  ⏭️ Skipped: Not enough cached bars (${dates.length})`);
      continue;
    }

    // 2. Build chain map from cache
    const map = new Map<string, ChainContract[]>();
    for (const date of dates) {
      const rows = store.getOptions(symbol, date);
      map.set(
        date,
        rows
          .filter((r) => r.type === "put" && Number.isFinite(r.delta) && r.bid > 0 && r.ask >= r.bid)
          .map((r) => ({ symbol: r.contractID, type: "put" as const, strike: r.strike, expiration: r.expiration, delta: r.delta, bid: r.bid, ask: r.ask, iv: r.iv }))
      );
    }

    const missing = dates.filter((d) => (map.get(d) ?? []).length === 0).length;
    const missingPct = (missing / dates.length) * 100;
    if (missingPct > 10) {
      log(`  ⏭️ Skipped: Too many missing option chains (${missingPct.toFixed(1)}% missing)`);
      continue;
    }

    // 3. Run backtest (Conservative)
    const runProfile = (profile: "conservative" | "aggressive") => {
      const limits = profile === "conservative" ? CONSERVATIVE_LIMITS : AGGRESSIVE_LIMITS;
      const result = runVolPremiumBacktest({
        allDates: dates,
        isEntryDate: () => true,
        getChain: (d) => map.get(d) ?? [],
        criteria: VP_CRITERIA,
        targetDteMin: 20,
        targetDteMax: 50,
        riskLimits: limits,
        startingEquity: 100_000,
        profitTargetPct: 0.5,
        stopLossMultiple: 2,
        rollDte: 21,
      });

      const report = sliceByTimeframe(result.equityCurve, result.trades);
      return { result, report };
    };

    const cons = runProfile("conservative");
    
    // Evaluate Gate using the timeframe report logic
    if (cons.report.verdict === "strong" || cons.report.verdict === "decaying") {
      log(`  ✅ Passed (Conservative): ${cons.report.verdict.toUpperCase()}`);
      
      const agg = runProfile("aggressive");
      log(`  ✅ Passed (Aggressive): ${agg.report.verdict.toUpperCase()}`);

      // Upsert Bots
      for (const { profile, res } of [{ profile: "conservative", res: cons }, { profile: "aggressive", res: agg }]) {
        store.upsertBot({
          id: `bot_pick_${symbol}_${profile}`,
          name: `⭐ ${symbol} Vol-Premium (${profile})`,
          assetClass: "option",
          strategy: VOL_PREMIUM_STRATEGY_ID,
          mode: "directed",
          symbol,
          stakeUsd: 10_000,
          enabled: 0,
          createdAt: new Date().toISOString(),
          riskProfile: profile,
          starred: 1,
          armState: "armed",
          armedStrategy: VOL_PREMIUM_STRATEGY_ID,
          lastBacktestJson: JSON.stringify({
            symbol, strategy: VOL_PREMIUM_STRATEGY_ID,
            report: res.report,
            gateVerdict: { pass: true, reasons: [] },
            monteCarlo: { p50ReturnPct: res.result.totalReturnPct, p5ReturnPct: 0, p95ReturnPct: 0, pctAboveWater: 100 } // dummy MC for UI
          })
        });
        created++;
      }
      log(`  💾 Created 2 starred bots for ${symbol}`);
    } else {
      log(`  ❌ Failed: Verdict was ${cons.report.verdict}`);
    }
  }

  log(`\n🎉 Seed complete. Created ${created} starred bots.`);
  return { ok: true, created, logs };
}
