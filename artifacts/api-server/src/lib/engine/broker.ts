// The engine talks to a broker through this small interface. Two implementations:
// the Alpaca paper account (when paper keys are set) and a simulated account
// (demo mode, no keys). Both give the engine a clock so a simulated account can
// replay trading days.
import {
  assertPaperKeys,
  cancelAllOrders,
  cancelOrder,
  getAccount,
  getOptionContracts,
  getOptionSnapshots,
  getOrder,
  listPositions,
  placeMultiLegOrder,
  waitForFill,
  type AlpacaAccount,
  type AlpacaKeys,
  type AlpacaOptionContract,
  type AlpacaOrder,
  type AlpacaPosition,
  type FillResult,
  type MultiLegOrderBody,
  type OptionContractsQuery,
  type OptionSnapshot,
} from "../alpaca.js";

export type BrokerKind = "alpaca-paper" | "simulated";

export type Broker = {
  /** Used for cycle locks and logs. Never contains a credential. */
  readonly id: string;
  readonly kind: BrokerKind;
  now(): Date;
  getAccount(): Promise<AlpacaAccount>;
  getOptionContracts(q: OptionContractsQuery): Promise<AlpacaOptionContract[]>;
  getOptionSnapshots(symbols: string[]): Promise<Record<string, OptionSnapshot>>;
  placeMultiLegOrder(body: MultiLegOrderBody): Promise<AlpacaOrder>;
  waitForFill(orderId: string): Promise<FillResult>;
  getOrder(orderId: string): Promise<AlpacaOrder>;
  cancelOrder(orderId: string): Promise<unknown>;
  listPositions(): Promise<AlpacaPosition[]>;
  cancelAllOrders(): Promise<void>;
};

/** The only broker that reaches Alpaca. Every call goes to the paper endpoint. */
export function alpacaPaperBroker(keys: AlpacaKeys): Broker {
  assertPaperKeys(keys);
  return {
    id: "alpaca-paper",
    kind: "alpaca-paper",
    now: () => new Date(),
    getAccount: () => getAccount(keys),
    getOptionContracts: (q) => getOptionContracts(keys, q),
    getOptionSnapshots: (symbols) => getOptionSnapshots(keys, symbols),
    placeMultiLegOrder: (body) => placeMultiLegOrder(keys, body),
    waitForFill: (orderId) => waitForFill(keys, orderId),
    getOrder: (orderId) => getOrder(keys, orderId),
    cancelOrder: (orderId) => cancelOrder(keys, orderId),
    listPositions: () => listPositions(keys),
    cancelAllOrders: () => cancelAllOrders(keys),
  };
}
