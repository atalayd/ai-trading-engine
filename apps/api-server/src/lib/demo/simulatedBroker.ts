// A paper account that lives entirely on this computer, for demo mode. It prices
// orders from the synthetic market, fills them at the bid or ask, and keeps its
// cash and positions in the local demo database. The clock moves one trading
// day at a time when the user runs a simulated day.
import { parseOccSymbol } from "../optionsSymbol.js";
import type { AlpacaAccount, AlpacaOrder, AlpacaPosition, MultiLegOrderBody, OptionSnapshot } from "../alpaca.js";
import type { Broker } from "../engine/broker.js";
import { quoteOccSymbol, syntheticPutChain } from "./syntheticMarket.js";
import { isUsTradingDay } from "./marketCalendar.js";

export type SimState = {
  date: string; // simulated trading day, YYYY-MM-DD
  cash: number;
  /** OCC symbol -> contracts held (negative = short). */
  positions: Record<string, number>;
  orders: Record<string, AlpacaOrder>;
  nextOrder: number;
};

export type SimulatedBroker = Broker & {
  state(): SimState;
  /** Move to the next trading day and settle anything that expired. */
  advanceDay(): string;
};

export const SIM_STARTING_CASH = 100_000;

export function newSimState(date: string): SimState {
  return { date, cash: SIM_STARTING_CASH, positions: {}, orders: {}, nextOrder: 1 };
}

/** The next day the US market is open: no weekends, no market holidays. */
export function nextTradingDay(date: string): string {
  let ms = Date.parse(`${date}T00:00:00Z`);
  do ms += 86_400_000; while (!isUsTradingDay(new Date(ms).toISOString().slice(0, 10)));
  return new Date(ms).toISOString().slice(0, 10);
}

const mid = (q: { bid: number; ask: number }): number => (q.bid + q.ask) / 2;

export function simulatedBroker(initial: SimState, save: (s: SimState) => void = () => {}): SimulatedBroker {
  let s: SimState = structuredClone(initial);
  const commit = (): void => save(structuredClone(s));

  const markValue = (): number =>
    Object.entries(s.positions).reduce((sum, [sym, qty]) => sum + qty * mid(quoteOccSymbol(sym, s.date)) * 100, 0);

  const settleExpired = (): void => {
    for (const [sym, qty] of Object.entries(s.positions)) {
      if (parseOccSymbol(sym).expiration >= s.date) continue;
      s.cash += qty * quoteOccSymbol(sym, s.date).bid * 100;
      delete s.positions[sym];
    }
  };

  const getOrder = async (id: string): Promise<AlpacaOrder> => {
    const order = s.orders[id];
    if (!order) throw new Error("Simulated order not found.");
    return order;
  };

  return {
    id: "simulated",
    kind: "simulated",
    // Mid-afternoon in New York, so journal times read like a trading session.
    now: () => new Date(`${s.date}T19:30:00Z`),
    state: () => structuredClone(s),

    advanceDay() {
      s.date = nextTradingDay(s.date);
      settleExpired();
      commit();
      return s.date;
    },

    async getAccount(): Promise<AlpacaAccount> {
      const equity = s.cash + markValue();
      return {
        id: "simulated", status: "ACTIVE", currency: "USD",
        cash: s.cash.toFixed(2), equity: equity.toFixed(2), last_equity: equity.toFixed(2),
        buying_power: s.cash.toFixed(2), portfolio_value: equity.toFixed(2), trading_blocked: false,
      };
    },

    async getOptionContracts(q) {
      return q.underlyingSymbols.flatMap((u) => syntheticPutChain(u, s.date))
        .filter((c) => (!q.type || c.type === q.type)
          && (!q.expirationDateGte || c.expiration >= q.expirationDateGte)
          && (!q.expirationDateLte || c.expiration <= q.expirationDateLte))
        .map((c) => ({
          id: c.symbol, symbol: c.symbol, name: c.symbol, status: "active", tradable: true,
          expiration_date: c.expiration, root_symbol: parseOccSymbol(c.symbol).underlying,
          underlying_symbol: parseOccSymbol(c.symbol).underlying, type: c.type, style: "american" as const,
          strike_price: String(c.strike),
        }));
    },

    async getOptionSnapshots(symbols) {
      const out: Record<string, OptionSnapshot> = {};
      const t = `${s.date}T19:30:00Z`;
      for (const sym of symbols) {
        const q = quoteOccSymbol(sym, s.date);
        out[sym] = {
          latestQuote: { bp: q.bid, ap: q.ask, t },
          greeks: { delta: q.delta, gamma: 0, theta: 0, vega: 0, rho: 0 },
          impliedVolatility: q.iv,
        };
      }
      return out;
    },

    async placeMultiLegOrder(body: MultiLegOrderBody): Promise<AlpacaOrder> {
      if (!Number.isInteger(body.qty) || body.qty <= 0) throw new Error("Order size must be a whole number of spreads.");
      const id = `sim-${s.nextOrder++}`;
      const submitted = `${s.date}T19:30:00Z`;
      const legs: AlpacaOrder[] = body.legs.map((leg, i) => {
        const q = quoteOccSymbol(leg.symbol, s.date);
        const price = leg.side === "sell" ? q.bid : q.ask;
        const qty = body.qty * leg.ratio_qty;
        s.cash += (leg.side === "sell" ? 1 : -1) * price * qty * 100;
        const held = (s.positions[leg.symbol] ?? 0) + (leg.side === "sell" ? -qty : qty);
        if (held === 0) delete s.positions[leg.symbol];
        else s.positions[leg.symbol] = held;
        return {
          id: `${id}-${i}`, symbol: leg.symbol, side: leg.side, qty: String(qty), type: "market",
          status: "filled", filled_qty: String(qty), filled_avg_price: price.toFixed(2), submitted_at: submitted,
        };
      });
      const order: AlpacaOrder = {
        id, symbol: "", side: "", qty: String(body.qty), type: body.type, status: "filled",
        filled_qty: String(body.qty), filled_avg_price: null, submitted_at: submitted, order_class: "mleg", legs,
      };
      s.orders[id] = order;
      commit();
      return order;
    },

    async waitForFill(orderId) {
      const o = await getOrder(orderId);
      return { status: o.status, filledQty: Number(o.filled_qty), filledAvgPrice: null };
    },

    getOrder,

    // Simulated orders fill at once, so there is never anything left to cancel.
    async cancelOrder() {
      return undefined;
    },
    async cancelAllOrders() {},

    async listPositions(): Promise<AlpacaPosition[]> {
      return Object.entries(s.positions).map(([symbol, qty]) => {
        const price = mid(quoteOccSymbol(symbol, s.date));
        return {
          symbol, qty: String(qty), avg_entry_price: "0", current_price: price.toFixed(2),
          market_value: (qty * price * 100).toFixed(2), unrealized_pl: "0", unrealized_plpc: "0",
          side: qty < 0 ? "short" : "long", asset_class: "us_option",
        };
      });
    },
  };
}
