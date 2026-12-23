import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Store, type BarRow, type OptionRow } from "../sqliteStore";

let store: Store;
beforeEach(() => {
  store = new Store(":memory:");
});
afterEach(() => {
  store.close();
});

describe("bar cache", () => {
  const bars: BarRow[] = [
    { symbol: "NVDA", interval: "5min", t: "2026-06-04T13:30:00Z", o: 100, h: 101, l: 99, c: 100.5, v: 1000 },
    { symbol: "NVDA", interval: "5min", t: "2026-06-04T13:35:00Z", o: 100.5, h: 102, l: 100, c: 101.8, v: 1500 },
  ];

  it("upserts and reads back ascending, with range filtering", () => {
    store.upsertBars(bars);
    expect(store.countBars("NVDA", "5min")).toBe(2);
    const all = store.getBars("NVDA", "5min");
    expect(all.map((b) => b.t)).toEqual([bars[0]!.t, bars[1]!.t]);
    const ranged = store.getBars("NVDA", "5min", "2026-06-04T13:33:00Z");
    expect(ranged).toHaveLength(1);
    expect(ranged[0]!.c).toBe(101.8);
  });

  it("upsert is idempotent on the (symbol, interval, t) key", () => {
    store.upsertBars(bars);
    store.upsertBars([{ ...bars[0]!, c: 200 }]);
    expect(store.countBars("NVDA", "5min")).toBe(2);
    expect(store.getBars("NVDA", "5min")[0]!.c).toBe(200);
  });
});

describe("option-chain cache", () => {
  const rows: OptionRow[] = [
    { underlying: "AAPL", date: "2026-06-03", contractID: "C1", expiration: "2026-07-17", strike: 150, type: "call", bid: 5, ask: 5.2, mark: 5.1, iv: 0.27, delta: 0.42, gamma: 0.03, theta: -0.05, vega: 0.12, oi: 3400 },
  ];

  it("stores and retrieves a chain by underlying+date", () => {
    expect(store.hasOptions("AAPL", "2026-06-03")).toBe(false);
    store.upsertOptions(rows);
    expect(store.hasOptions("AAPL", "2026-06-03")).toBe(true);
    const got = store.getOptions("AAPL", "2026-06-03");
    expect(got).toHaveLength(1);
    expect(got[0]!.delta).toBe(0.42);
  });
});

describe("trade journal + equity curve", () => {
  it("inserts, closes, and lists trades", () => {
    store.insertTrade({ id: "t1", strategy: "vol_premium", symbol: "AAPL", assetClass: "option_mleg", side: "sell", qty: 1, entryPrice: 1.5, exitPrice: null, pnlUsd: null, openedAt: "2026-06-04T14:00:00Z", closedAt: null, meta: null });
    store.closeTrade("t1", 0.5, 100, "2026-06-05T14:00:00Z");
    const trades = store.listTrades("vol_premium");
    expect(trades).toHaveLength(1);
    expect(trades[0]!.pnlUsd).toBe(100);
    expect(trades[0]!.closedAt).toBe("2026-06-05T14:00:00Z");
  });

  it("appends an equity curve", () => {
    store.appendEquity({ t: "2026-06-04T20:00:00Z", equity: 100_000, cash: 80_000 });
    store.appendEquity({ t: "2026-06-05T20:00:00Z", equity: 101_200, cash: 81_000 });
    const curve = store.getEquityCurve();
    expect(curve).toHaveLength(2);
    expect(curve[1]!.equity).toBe(101_200);
  });
});
