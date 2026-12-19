import { describe, expect, it, vi } from "vitest";
import { newSimState, nextTradingDay, simulatedBroker, SIM_STARTING_CASH } from "../simulatedBroker";
import { quoteOccSymbol, syntheticPutChain } from "../syntheticMarket";

const DAY = "2025-03-03";

function spreadOnDay(date: string): { short: string; long: string } {
  const chain = syntheticPutChain("DEMO", date).filter((c) => c.expiration === "2025-04-04");
  const short = chain.reduce((a, b) => (Math.abs(b.delta + 0.2) < Math.abs(a.delta + 0.2) ? b : a));
  const long = chain.find((c) => c.strike === short.strike - 1.25)!;
  return { short: short.symbol, long: long.symbol };
}

describe("simulated broker", () => {
  it("skips weekends and market holidays when the clock moves", () => {
    expect(nextTradingDay("2025-03-07")).toBe("2025-03-10");
    expect(nextTradingDay("2025-03-03")).toBe("2025-03-04");
    expect(nextTradingDay("2026-11-25")).toBe("2026-11-27"); // Thanksgiving
    expect(nextTradingDay("2026-12-24")).toBe("2026-12-28"); // Christmas, then the weekend
  });

  it("fills a credit spread at the bid and ask and books the cash", async () => {
    const save = vi.fn();
    const broker = simulatedBroker(newSimState(DAY), save);
    const { short, long } = spreadOnDay(DAY);
    const order = await broker.placeMultiLegOrder({
      qty: 2, type: "market", time_in_force: "day",
      legs: [
        { symbol: short, ratio_qty: 1, side: "sell", position_intent: "sell_to_open" },
        { symbol: long, ratio_qty: 1, side: "buy", position_intent: "buy_to_open" },
      ],
    });
    const credit = (quoteOccSymbol(short, DAY).bid - quoteOccSymbol(long, DAY).ask) * 2 * 100;
    expect(order.status).toBe("filled");
    expect(await broker.waitForFill(order.id)).toMatchObject({ status: "filled", filledQty: 2 });
    expect(broker.state().cash).toBeCloseTo(SIM_STARTING_CASH + credit, 6);
    expect(broker.state().positions).toEqual({ [short]: -2, [long]: 2 });
    expect(save).toHaveBeenCalledTimes(1);
    const positions = await broker.listPositions();
    expect(positions.map((p) => p.side).sort()).toEqual(["long", "short"]);
  });

  it("closes a spread back to flat and settles expired contracts at intrinsic value", async () => {
    const broker = simulatedBroker(newSimState(DAY));
    const { short, long } = spreadOnDay(DAY);
    await broker.placeMultiLegOrder({ qty: 1, type: "market", time_in_force: "day", legs: [
      { symbol: short, ratio_qty: 1, side: "sell", position_intent: "sell_to_open" },
      { symbol: long, ratio_qty: 1, side: "buy", position_intent: "buy_to_open" },
    ] });
    await broker.placeMultiLegOrder({ qty: 1, type: "market", time_in_force: "day", legs: [
      { symbol: short, ratio_qty: 1, side: "buy", position_intent: "buy_to_close" },
      { symbol: long, ratio_qty: 1, side: "sell", position_intent: "sell_to_close" },
    ] });
    expect(broker.state().positions).toEqual({});
    // Paying the spread twice means a round trip costs a little.
    expect(broker.state().cash).toBeLessThan(SIM_STARTING_CASH);

    await broker.placeMultiLegOrder({ qty: 1, type: "market", time_in_force: "day", legs: [
      { symbol: short, ratio_qty: 1, side: "sell", position_intent: "sell_to_open" },
    ] });
    while (broker.state().date <= "2025-04-04") broker.advanceDay();
    expect(broker.state().positions).toEqual({});
  });

  it("reports account equity as cash plus the marked value of positions", async () => {
    const broker = simulatedBroker(newSimState(DAY));
    const before = await broker.getAccount();
    expect(Number(before.equity)).toBe(SIM_STARTING_CASH);
    expect(broker.now().toISOString()).toBe(`${DAY}T19:30:00.000Z`);
    await expect(broker.getOrder("missing")).rejects.toThrow("not found");
    await expect(broker.placeMultiLegOrder({ qty: 0.5, type: "market", time_in_force: "day", legs: [] })).rejects.toThrow("whole number");
  });

  it("lists contracts in the requested expiration window", async () => {
    const broker = simulatedBroker(newSimState(DAY));
    const contracts = await broker.getOptionContracts({ underlyingSymbols: ["DEMO"], type: "put", expirationDateGte: "2025-04-01", expirationDateLte: "2025-04-20" });
    expect(contracts.length).toBeGreaterThan(0);
    expect(new Set(contracts.map((c) => c.expiration_date))).toEqual(new Set(["2025-04-04", "2025-04-11", "2025-04-18"]));
    const snaps = await broker.getOptionSnapshots([contracts[0]!.symbol]);
    expect(snaps[contracts[0]!.symbol]!.latestQuote!.ap).toBeGreaterThan(snaps[contracts[0]!.symbol]!.latestQuote!.bp);
  });
});
