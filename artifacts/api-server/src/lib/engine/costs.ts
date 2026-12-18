// Transaction-cost model — fees + bid/ask slippage per asset class. Used by every
// backtest (so results are honest) AND by live entry gating (skip a setup whose
// expected edge is smaller than its round-trip cost). Defaults are deliberately
// conservative (overestimate cost) so a strategy that passes is robust to fee drift.
//
// Sources (2026): Alpaca stocks commission-free (tiny SEC/TAF/CAT on sells);
// options ~per-contract reg/exchange fees; crypto ~0.15% maker / 0.25% taker per side.

export interface CostModel {
  /** Per-contract reg/exchange fee for options (applied to each contract fill). */
  optionPerContractUsd: number;
  /** Tiny SEC/TAF/CAT fees on equity SELLS, in bps of notional. */
  equityRegBpsOnSell: number;
  /** Crypto taker fee as a fraction, per side (e.g. 0.0025 = 0.25%). */
  cryptoFeePctPerSide: number;
  /** Fraction of the bid/ask spread crossed per side on an option fill. */
  optionSlippageFracOfSpread: number;
  /** Crypto slippage in bps of notional, per side. */
  cryptoSlippageBpsPerSide: number;
  /** Equity slippage in bps of notional, per side. */
  equitySlippageBpsPerSide: number;
}

export const DEFAULT_COSTS: CostModel = {
  optionPerContractUsd: 0.05,
  equityRegBpsOnSell: 0.3,
  cryptoFeePctPerSide: 0.0025, // 0.25% taker (entry tier)
  optionSlippageFracOfSpread: 0.5,
  cryptoSlippageBpsPerSide: 5,
  equitySlippageBpsPerSide: 2,
};

/**
 * Round-trip cost (USD) for one defined-risk option vertical (per spread unit):
 * fees on all 4 contract fills (open 2 legs + close 2 legs) plus slippage from
 * crossing a fraction of each leg's bid/ask spread on both entry and exit.
 */
export function optionVerticalRoundTripCost(args: {
  shortBid: number;
  shortAsk: number;
  longBid: number;
  longAsk: number;
  model?: CostModel;
}): number {
  const m = args.model ?? DEFAULT_COSTS;
  const shortHalf = Math.max(0, (args.shortAsk - args.shortBid) / 2);
  const longHalf = Math.max(0, (args.longAsk - args.longBid) / 2);
  const halfSpreadUsd = (shortHalf + longHalf) * 100; // ×100 multiplier
  const slippage = 2 * m.optionSlippageFracOfSpread * halfSpreadUsd; // entry + exit
  const fees = m.optionPerContractUsd * 4; // 2 legs open + 2 legs close
  return round2(slippage + fees);
}

/** Round-trip cost (USD) for a crypto position of the given USD notional (fee + slippage, both sides). */
export function cryptoRoundTripCost(notionalUsd: number, model: CostModel = DEFAULT_COSTS): number {
  const fee = 2 * notionalUsd * model.cryptoFeePctPerSide;
  const slip = 2 * notionalUsd * (model.cryptoSlippageBpsPerSide / 10_000);
  return round2(fee + slip);
}

/** Round-trip cost (USD) for an equity position of the given USD notional (reg fees on sell + slippage both sides). */
export function equityRoundTripCost(notionalUsd: number, model: CostModel = DEFAULT_COSTS): number {
  const reg = notionalUsd * (model.equityRegBpsOnSell / 10_000); // sell side only
  const slip = 2 * notionalUsd * (model.equitySlippageBpsPerSide / 10_000);
  return round2(reg + slip);
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
