// Per-key async serialization. The cockpit triggers cycles from HTTP routes AND a
// scheduler; without this, two overlapping triggers can both read "flat" across an
// await boundary and BOTH open a position (a TOCTOU double-order). Serializing all
// cycles for one account makes "read state → decide → place order" atomic per account.
const tails = new Map<string, Promise<void>>();

/** Run `fn` only after any in-flight work for `key` finishes; never two at once. */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();
  const result = prev.then(fn, fn); // run regardless of how the previous link settled
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key); // GC the entry once we're the tail
  });
  return result;
}
