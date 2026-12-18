import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../../storage/sqliteStore";
import { DEMO_BOTS, DEMO_REPLAY_DAYS, loadSimulatedBroker, prepareSyntheticData, runSimulatedDay, seedDemoIfEmpty } from "../demoMode";

afterEach(() => vi.unstubAllGlobals());

describe("demo mode", () => {
  it("seeds bots and a trading history without touching the network", async () => {
    vi.stubGlobal("fetch", () => { throw new Error("demo mode must stay offline"); });
    const store = new Store(":memory:");
    const sim = loadSimulatedBroker(store, new Date("2026-03-02T15:00:00Z"));
    expect(await seedDemoIfEmpty(store, sim)).toBe(true);

    expect(store.listBots().map((b) => b.id).sort()).toEqual(DEMO_BOTS.map((b) => b.id).sort());
    expect(store.getEquityCurve().length).toBeGreaterThanOrEqual(DEMO_REPLAY_DAYS);
    expect(store.listTrades().length).toBeGreaterThan(0);
    expect(store.listTrades().every((t) => t.symbol === "DEMO")).toBe(true);
    expect(sim.state().date < "2026-03-02").toBe(true);
  });

  it("seeds only once and keeps the account between restarts", async () => {
    const store = new Store(":memory:");
    const first = loadSimulatedBroker(store, new Date("2026-03-02T15:00:00Z"));
    await seedDemoIfEmpty(store, first);
    const day = first.state().date;
    const again = loadSimulatedBroker(store, new Date("2026-03-02T15:00:00Z"));
    expect(await seedDemoIfEmpty(store, again)).toBe(false);
    expect(again.state().date).toBe(day);
  });

  it("runs one simulated day per call", async () => {
    const store = new Store(":memory:");
    const sim = loadSimulatedBroker(store, new Date("2026-03-02T15:00:00Z"));
    await seedDemoIfEmpty(store, sim);
    const before = sim.state().date;
    const r = await runSimulatedDay(store, sim);
    expect(r.date).toBe(before);
    expect(sim.state().date > before).toBe(true);
  });

  it("only prepares data for the synthetic symbols", () => {
    const store = new Store(":memory:");
    const req = { assetClass: "option" as const, symbols: ["SPY"], strategies: ["vol_premium"], startISO: "2026-01-01T00:00:00Z", endISO: "2026-02-01T00:00:00Z", interval: "1day" as const, riskProfile: "conservative" as const, judgeMode: "gate" as const };
    expect(() => prepareSyntheticData(store, req)).toThrow(/synthetic|market data/i);
    prepareSyntheticData(store, { ...req, symbols: ["DEMO"] });
    expect(store.getBars("DEMO", "1day", "2026-01-01", "2026-02-01T23:59:59Z").length).toBeGreaterThan(15);
  });
});
