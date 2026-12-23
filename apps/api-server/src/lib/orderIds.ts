// Pure order-id utilities. Kept free of any broker dependency so they
// can be unit-tested and imported anywhere without side effects.

const EXIT_DEDUP_WINDOW_MS = 60_000;

/**
 * Deterministic client_order_id for a FULL position exit, bucketed by a coarse
 * time window. The trading cycle's position manager and the position-watcher
 * loop run independently; if both decide to flatten the same symbol within the
 * window, the second submission collides on this id and Alpaca rejects it — so
 * the position is exited exactly once. (Detect the rejection via isDuplicateOrderError.)
 */
export function fullExitClientOrderId(userId: string, symbol: string): string {
  const bucket = Math.floor(Date.now() / EXIT_DEDUP_WINDOW_MS);
  return `exit_${userId}_${symbol.replace("/", "")}_${bucket}`;
}

/** True if an error message is Alpaca rejecting a duplicate client_order_id. */
export function isDuplicateOrderError(message: string): boolean {
  return /client_order_id|duplicate/i.test(message);
}
