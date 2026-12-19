// Demo mode: what runs when no Alpaca paper keys are set. A simulated account,
// a made-up market and a few example bots, all in a separate local database.
import type { Store, BotRow } from "../storage/sqliteStore.js";
import type { LabRequest } from "../engine/backtest/lab.js";
import { runAllBots } from "../engine/botsEngine.js";
import { newSimState, nextTradingDay, simulatedBroker, type SimState, type SimulatedBroker } from "./simulatedBroker.js";
import {
  SYNTHETIC_COIN,
  SYNTHETIC_STOCK,
  isSyntheticSymbol,
  syntheticBars,
  syntheticPutChain,
  syntheticTradingDays,
  type SyntheticInterval,
} from "./syntheticMarket.js";
import { isUsTradingDay } from "./marketCalendar.js";

const SIM_KEY = "demo.sim";
const SEEDED_KEY = "demo.seeded";
/** Trading days the example bots have already run when the demo first opens. */
export const DEMO_REPLAY_DAYS = 80;

function tradingDaysBefore(date: string, count: number): string {
  let ms = Date.parse(`${date}T00:00:00Z`);
  for (let n = 0; n < count; ) {
    ms -= 86_400_000;
    if (isUsTradingDay(new Date(ms).toISOString().slice(0, 10))) n++;
  }
  return new Date(ms).toISOString().slice(0, 10);
}

/** Load the simulated account, or open a new one. */
export function loadSimulatedBroker(store: Store, today: Date = new Date()): SimulatedBroker {
  const saved = store.getMeta(SIM_KEY);
  // Start far enough back that the replay ends before today.
  const state: SimState = saved
    ? (JSON.parse(saved) as SimState)
    : newSimState(tradingDaysBefore(today.toISOString().slice(0, 10), DEMO_REPLAY_DAYS + 20));
  if (!saved) store.setMeta(SIM_KEY, JSON.stringify(state));
  return simulatedBroker(state, (s) => store.setMeta(SIM_KEY, JSON.stringify(s)));
}

export const DEMO_BOTS: readonly Omit<BotRow, "createdAt">[] = [
  { id: "bot_demo_steady", name: "Steady put spreads", assetClass: "option", strategy: "vol_premium", mode: "directed", symbol: SYNTHETIC_STOCK, stakeUsd: 20_000, enabled: 1, riskProfile: "conservative" },
  { id: "bot_demo_bold", name: "Bigger put spreads", assetClass: "option", strategy: "vol_premium", mode: "directed", symbol: SYNTHETIC_STOCK, stakeUsd: 15_000, enabled: 1, riskProfile: "aggressive" },
  { id: "bot_demo_auto", name: "Auto pick", assetClass: "option", strategy: "vol_premium", mode: "auto", symbol: SYNTHETIC_STOCK, stakeUsd: 10_000, enabled: 0, riskProfile: "conservative", armState: "unarmed" },
];

/**
 * First start only: add the example bots and let them trade the simulated
 * account for a few months, so every screen has something to show.
 */
export async function seedDemoIfEmpty(store: Store, broker: SimulatedBroker): Promise<boolean> {
  if (store.getMeta(SEEDED_KEY)) return false;
  const createdAt = broker.now().toISOString();
  for (const bot of DEMO_BOTS) store.upsertBot({ ...bot, createdAt });
  for (let day = 0; day < DEMO_REPLAY_DAYS; day++) await runSimulatedDay(store, broker);
  store.setMeta(SEEDED_KEY, new Date().toISOString());
  return true;
}

/**
 * Store the account value after the day's trades. Each bot cycle records equity
 * before it trades, so without this the last bot's trade of the day would only
 * show up in the next day's point.
 */
export async function recordSimEquity(store: Store, broker: SimulatedBroker): Promise<void> {
  const account = await broker.getAccount();
  store.appendEquity({ t: broker.now().toISOString(), equity: Number(account.equity), cash: Number(account.cash) });
}

/**
 * One simulated trading day: the clock moves to the next trading day, every
 * running bot gets a cycle, and the closing account value is stored. The
 * simulated date is always the last day that was played.
 */
export async function runSimulatedDay(store: Store, broker: SimulatedBroker): Promise<{ date: string; results: Awaited<ReturnType<typeof runAllBots>> }> {
  const date = broker.advanceDay();
  const results = await runAllBots(broker, store);
  await recordSimEquity(store, broker);
  return { date, results };
}

export function syntheticOnlyError(): string {
  return `Without market data keys the Lab runs on the synthetic symbols ${SYNTHETIC_STOCK} and ${SYNTHETIC_COIN}. Add an Alpha Vantage key to test real symbols.`;
}

/**
 * Put the synthetic series for a Lab request into the local cache, so the Lab
 * runs exactly as it would on downloaded data. Only fills what is missing.
 */
export function prepareSyntheticData(store: Store, req: LabRequest): void {
  if (!req.symbols.every(isSyntheticSymbol)) throw new Error(syntheticOnlyError());
  const from = req.startISO.slice(0, 10);
  const to = req.endISO.slice(0, 10);
  const interval: SyntheticInterval = req.interval ?? "15min";

  for (const raw of req.symbols) {
    const symbol = raw.toUpperCase();
    const coin = symbol === SYNTHETIC_COIN;
    if (coin && req.assetClass !== "crypto") throw new Error(`${SYNTHETIC_COIN} is the synthetic coin. Choose the crypto market for it.`);
    if (!coin && req.assetClass === "crypto") throw new Error(`${SYNTHETIC_STOCK} is the synthetic stock. Choose stocks or options for it.`);

    const intervals: SyntheticInterval[] = req.assetClass === "option" ? ["1day", interval] : [interval];
    for (const iv of new Set(intervals)) {
      const expected = syntheticBars(symbol, iv, from, to);
      const cached = store.getBars(symbol, iv, from, `${to}T23:59:59Z`).length;
      if (cached < expected.length) {
        store.upsertBars(expected.map((b) => ({ symbol, interval: iv, ...b })));
      }
    }

    if (req.assetClass === "option") {
      for (const date of syntheticTradingDays(symbol, from, to)) {
        if (store.hasOptions(symbol, date)) continue;
        store.upsertOptions(syntheticPutChain(symbol, date).map((c) => ({
          underlying: symbol, date, contractID: c.symbol, expiration: c.expiration, strike: c.strike,
          type: c.type, bid: c.bid, ask: c.ask, mark: (c.bid + c.ask) / 2, iv: c.iv ?? 0,
          delta: c.delta, gamma: 0, theta: 0, vega: 0, oi: 0,
        })));
      }
    }
  }
}

export { nextTradingDay, isSyntheticSymbol };
