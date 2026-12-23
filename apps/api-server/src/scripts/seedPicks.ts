import type { Store } from "../lib/storage/sqliteStore.js";
import { evaluateVolPremiumResult } from "../lib/engine/backtest/lab.js";
import { runVolPremiumBacktest } from "../lib/engine/backtest/volPremiumBacktest.js";
import { CONSERVATIVE_LIMITS, AGGRESSIVE_LIMITS } from "../lib/engine/riskEngine.js";
import type { ChainContract } from "../lib/engine/strategies/volPremium.js";
import { VOL_PREMIUM_STRATEGY_ID } from "../lib/engine/strategies/registry.js";

const VP_CRITERIA = { type: "put" as const, targetShortDelta: 0.2, widthStrikes: 5, maxSpreadPct: 60 };

export async function seedPicks(
  store: Store,
  onProgress?: (msg: string) => void,
): Promise<{ ok: boolean; created: number; logs: string[] }> {
  const candidates = ["SPY", "QQQ", "IWM", "DIA", "AAPL", "MSFT", "GOOGL"];
  const logs: string[] = [];
  let created = 0;

  const log = (msg: string) => {
    logs.push(msg);
    onProgress?.(msg);
  };

  log("Checking the core watchlist against cached data.");

  for (const symbol of candidates) {
    const dates = [...new Set(store.getBars(symbol, "1day").map((r) => r.t.slice(0, 10)))].sort();
    if (dates.length < 50) {
      log(`${symbol}: skipped, too few cached trading days (${dates.length}).`);
      continue;
    }

    // The Lab's data loader can fetch missing chains. Seeding must stay offline.
    const chains = new Map<string, ChainContract[]>();
    for (const date of dates) {
      const puts = store.getOptions(symbol, date)
        .filter((r) => r.type === "put" && Number.isFinite(r.delta) && r.bid > 0 && r.ask >= r.bid)
        .map((r) => ({
          symbol: r.contractID, type: "put" as const, strike: r.strike,
          expiration: r.expiration, delta: r.delta, bid: r.bid, ask: r.ask, iv: r.iv,
        }));
      if (puts.length) chains.set(date, puts);
    }

    const missingPct = ((dates.length - chains.size) / dates.length) * 100;
    if (missingPct > 10) {
      log(`${symbol}: skipped, missing usable options for ${missingPct.toFixed(1)}% of dates.`);
      continue;
    }

    for (const profile of ["conservative", "aggressive"] as const) {
      const label = `${symbol} (${profile})`;
      const id = `bot_pick_${symbol}_${profile}`;
      // A previous pick may have been customized. A user-created equivalent can
      // also have a different id. Neither should be overwritten or duplicated.
      const exists = store.listBots().some((bot) =>
        bot.id === id || (
          bot.symbol.toUpperCase() === symbol &&
          bot.assetClass === "option" &&
          (bot.strategy === VOL_PREMIUM_STRATEGY_ID || bot.armedStrategy === VOL_PREMIUM_STRATEGY_ID) &&
          (bot.riskProfile ?? "conservative") === profile
        ),
      );
      if (exists) {
        log(`${label}: kept existing bot.`);
        continue;
      }

      const backtest = runVolPremiumBacktest({
        allDates: dates,
        isEntryDate: () => true,
        getChain: (d) => chains.get(d) ?? [],
        criteria: VP_CRITERIA,
        targetDteMin: 20,
        targetDteMax: 50,
        riskLimits: profile === "conservative" ? CONSERVATIVE_LIMITS : AGGRESSIVE_LIMITS,
        startingEquity: 100_000,
        profitTargetPct: 0.5,
        stopLossMultiple: 2,
        rollDte: 21,
      });
      const result = evaluateVolPremiumResult(symbol, backtest);
      const { strategy, report, gateVerdict, monteCarlo } = result;
      if (!gateVerdict.pass || report.verdict !== "strong") {
        log(`${label}: skipped, ${gateVerdict.pass ? report.verdict : "promotion gate failed"}.`);
        continue;
      }
      if (!(monteCarlo.pctAboveWater >= 80 && monteCarlo.p5ReturnPct > 0)) {
        log(`${label}: skipped, robustness checks failed.`);
        continue;
      }

      store.upsertBot({
        id,
        name: `${symbol} Vol-Premium (${profile})`,
        assetClass: "option",
        strategy,
        mode: "directed",
        symbol,
        stakeUsd: 10_000,
        enabled: 0,
        createdAt: new Date().toISOString(),
        riskProfile: profile,
        starred: 1,
        armState: "armed",
        armedStrategy: strategy,
        lastBacktestJson: JSON.stringify({ symbol, strategy, report, gateVerdict, monteCarlo }),
      });
      created++;
      log(`${label}: created a paused bot.`);
    }
  }

  log(`Created ${created} starred bots.`);
  return { ok: true, created, logs };
}
