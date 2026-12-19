import type { Store } from "../storage/sqliteStore.js";
import type { Broker } from "./broker.js";

/**
 * Compare the journal with the account's positions before any cycle runs.
 * Read-only on the broker side: open orders are left alone. Cancelling them is
 * an explicit action in Settings. A bot whose open spread is missing a leg at the
 * broker is paused so it cannot act on a position that is not there.
 */
export async function reconcileOnBoot(broker: Broker, store: Store): Promise<{ paused: number }> {
  let positions;
  try {
    positions = await broker.listPositions();
  } catch {
    throw new Error("Could not read positions from the paper account. Check the keys and your connection.");
  }
  const symbols = new Set(positions.map((p) => p.symbol));
  let paused = 0;
  for (const bot of store.listBots()) {
    const open = store.listTrades(bot.id).filter((trade) => trade.closedAt == null);
    const missingLegs = open.some((trade) => {
      try {
        const { shortSymbol, longSymbol } = JSON.parse(trade.meta ?? "null") ?? {};
        return !symbols.has(shortSymbol) || !symbols.has(longSymbol);
      } catch {
        return true;
      }
    });
    if (missingLegs && bot.enabled === 1) {
      store.setBotEnabled(bot.id, false);
      paused++;
    }
  }
  return { paused };
}
