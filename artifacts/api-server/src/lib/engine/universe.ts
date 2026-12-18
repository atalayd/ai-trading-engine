// Curated default universe — liquid, diverse, optionable assets.
// Used by the Lab orchestrator and auto-mode as the default candidate set.
// The owner can type any symbol too; these are just sensible defaults.

export interface UniverseEntry {
  symbol: string;
  assetClass: "equity" | "crypto";
  optionable: boolean;
  note: string;
}

export const EQUITY_UNIVERSE: UniverseEntry[] = [
  // ETFs (liquid + optionable + sector diversity)
  { symbol: "SPY", assetClass: "equity", optionable: true, note: "S&P 500 ETF — most liquid" },
  { symbol: "QQQ", assetClass: "equity", optionable: true, note: "Nasdaq 100 ETF — tech heavy" },
  { symbol: "IWM", assetClass: "equity", optionable: true, note: "Russell 2000 — small caps" },
  { symbol: "DIA", assetClass: "equity", optionable: true, note: "Dow 30 ETF" },
  { symbol: "SMH", assetClass: "equity", optionable: true, note: "Semiconductor ETF" },
  { symbol: "XLF", assetClass: "equity", optionable: true, note: "Financial sector ETF" },
  { symbol: "XLE", assetClass: "equity", optionable: true, note: "Energy sector ETF" },
  { symbol: "GLD", assetClass: "equity", optionable: true, note: "Gold ETF — safe haven" },
  // Mega-cap stocks (deep option chains)
  { symbol: "AAPL", assetClass: "equity", optionable: true, note: "Apple — consumer tech" },
  { symbol: "MSFT", assetClass: "equity", optionable: true, note: "Microsoft — enterprise/AI" },
  { symbol: "NVDA", assetClass: "equity", optionable: true, note: "Nvidia — AI/GPU leader" },
  { symbol: "AMD", assetClass: "equity", optionable: true, note: "AMD — semiconductors" },
  { symbol: "TSLA", assetClass: "equity", optionable: true, note: "Tesla — EV/energy" },
  { symbol: "AMZN", assetClass: "equity", optionable: true, note: "Amazon — e-commerce/cloud" },
  { symbol: "META", assetClass: "equity", optionable: true, note: "Meta — social/AI" },
  { symbol: "GOOGL", assetClass: "equity", optionable: true, note: "Alphabet — search/AI" },
  { symbol: "INTC", assetClass: "equity", optionable: true, note: "Intel — turnaround story" },
  { symbol: "DELL", assetClass: "equity", optionable: true, note: "Dell — turnaround/AI servers" },
];

export const CRYPTO_UNIVERSE: UniverseEntry[] = [
  // Alpaca-supported, liquid, 24/7
  { symbol: "BTC/USD", assetClass: "crypto", optionable: false, note: "Bitcoin — digital gold" },
  { symbol: "ETH/USD", assetClass: "crypto", optionable: false, note: "Ethereum — smart contracts" },
  { symbol: "SOL/USD", assetClass: "crypto", optionable: false, note: "Solana — high-throughput L1" },
  { symbol: "LTC/USD", assetClass: "crypto", optionable: false, note: "Litecoin — silver to BTC gold" },
  { symbol: "AVAX/USD", assetClass: "crypto", optionable: false, note: "Avalanche — multi-chain L1" },
  { symbol: "DOGE/USD", assetClass: "crypto", optionable: false, note: "Dogecoin — memecoin, high vol" },
];

/** Full universe. */
export const FULL_UNIVERSE: UniverseEntry[] = [...EQUITY_UNIVERSE, ...CRYPTO_UNIVERSE];

/** Get universe filtered by asset class. */
export function getUniverse(assetClass?: "equity" | "crypto"): UniverseEntry[] {
  if (!assetClass) return [...FULL_UNIVERSE];
  return FULL_UNIVERSE.filter((e) => e.assetClass === assetClass);
}

/** Core watchlist: best-fit assets for validated strategies.
 *  Tagged for the Lab UI "Core watchlist" group.
 *  Honest framing: these are the best FIT (liquidity, IV richness, trend quality),
 *  NOT "easy money." No asset is easy; the edge is strategy + risk discipline.
 */
export const CORE_WATCHLIST: { symbol: string; strategyFit: string; caveat: string }[] = [
  { symbol: "SPY", strategyFit: "vol-premium (core)", caveat: "Lower IV → thinner premium (price of safety)" },
  { symbol: "QQQ", strategyFit: "vol-premium", caveat: "Tech-concentrated" },
  { symbol: "IWM", strategyFit: "vol-premium", caveat: "Thinner qualifying-spread signal" },
  { symbol: "DIA", strategyFit: "vol-premium", caveat: "Least premium" },
  { symbol: "AAPL", strategyFit: "vol-premium + directional", caveat: "Earnings gaps 4×/yr → veto" },
  { symbol: "MSFT", strategyFit: "vol-premium + directional", caveat: "Earnings veto" },
  { symbol: "NVDA", strategyFit: "vol-premium + directional", caveat: "Violent earnings gaps → defined-risk + hard veto" },
  { symbol: "TSLA", strategyFit: "vol-premium (small)", caveat: "Wild; strict defined-risk + small size + event veto" },
  { symbol: "AMD", strategyFit: "vol-premium + directional", caveat: "High vol; earnings veto" },
  { symbol: "BTC/USD", strategyFit: "directional only", caveat: "No options on Alpaca; fees gate intraday" },
];

/** Get optionable symbols (for vol-premium strategy). */
export function getOptionableSymbols(): string[] {
  return EQUITY_UNIVERSE.filter((e) => e.optionable).map((e) => e.symbol);
}

/** Get core watchlist symbols. */
export function getCoreWatchlistSymbols(): string[] {
  return CORE_WATCHLIST.map((p) => p.symbol);
}
