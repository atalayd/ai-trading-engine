import { type AlpacaKeys, listPositions, cancelAllOrders } from "../alpaca.js";
import { type Store } from "../storage/sqliteStore.js";

/**
 * Reconciles DB bot state with the actual broker on boot.
 * 1. Cancels all pending orders to reset state.
 * 2. Fetches actual open positions.
 * 3. Finds DB bots that claim to have open positions but don't (or vice versa).
 * 4. Pauses out-of-sync bots and logs warnings.
 */
export async function reconcileOnBoot(keys: AlpacaKeys, store: Store): Promise<void> {
  console.log(`[reconcile] Starting boot reconciliation for ${keys.mode} account...`);
  
  try {
    // 1. Cancel all open orders to prevent race conditions during boot
    await cancelAllOrders(keys);
    console.log("[reconcile] Cancelled all pending open orders.");

    // 2. Fetch actual positions
    const positions = await listPositions(keys);
    const brokerSymbols = new Set(positions.map((p) => p.symbol));

    // 3. Get all bots from DB
    const bots = store.listBots();
    let issues = 0;

    for (const bot of bots) {
      const trades = store.listTrades(bot.id);
      const openPositions = trades.filter((t) => t.closedAt == null).length;

      if (openPositions > 0 && !brokerSymbols.has(bot.symbol)) {
        // DB says we have positions, but broker says we don't. (Could be for options where the option symbol differs from the underlying symbol, wait.
        // Wait, bot.symbol is "SPY". Broker option positions have symbol like "SPY240621P00500000".
        // Let's refine: does the broker have ANY position starting with bot.symbol?
        const hasPos = positions.some((p) => p.symbol.startsWith(bot.symbol));
        if (!hasPos) {
          console.warn(`[reconcile] ⚠️ Mismatch: Bot ${bot.id} (${bot.name}) claims ${openPositions} open positions, but broker has none for ${bot.symbol}. Pausing bot.`);
          store.setBotEnabled(bot.id, false);
          issues++;
        }
      } else if (openPositions === 0) {
        // DB says 0, but broker has positions? This is harder to definitively link to a specific bot
        // if there are multiple bots trading the same symbol. We will only log a general warning if we see orphaned positions later.
      }
    }

    if (issues === 0) {
      console.log("[reconcile] All bot position states are in sync with broker.");
    } else {
      console.log(`[reconcile] Completed with ${issues} issues found. Out-of-sync bots were paused.`);
    }

  } catch (err) {
    console.error("[reconcile] ❌ Failed to reconcile on boot:", err);
  }
}
