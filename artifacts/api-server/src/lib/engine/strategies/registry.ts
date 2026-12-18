// Strategy registry — maps strategy IDs to their factories and asset-class
// compatibility. Used by the Lab orchestrator and auto-mode to discover and
// instantiate strategies. Add new strategies here after building them.
import type { Strategy } from "./types.js";
import { equityOrb } from "./equityOrb.js";
import { cryptoBreakout } from "./cryptoBreakout.js";
import { cryptoMeanReversion } from "./cryptoMeanReversion.js";
import { momentum } from "./momentum.js";
import { meanReversion } from "./meanReversion.js";
import { vwapReclaim } from "./vwapReclaim.js";
import { emaPullback } from "./emaPullback.js";
import { donchianBreakout } from "./donchianBreakout.js";
import { ensemble } from "./ensemble.js";

export type AssetClass = "option" | "equity" | "crypto";

export interface StrategyEntry {
  id: string;
  name: string;
  /** Asset classes this strategy is compatible with. */
  assetClasses: AssetClass[];
  /** Factory function to create the strategy instance. */
  factory: () => Strategy;
  /** Whether this strategy is an ensemble (combination). */
  isEnsemble: boolean;
  /** Human-readable description. */
  description: string;
}

/** All bar-based directional strategies (not vol-premium, which has its own harness). */
const STRATEGIES: StrategyEntry[] = [
  {
    id: "equity_orb",
    name: "Equity ORB",
    assetClasses: ["equity"],
    factory: equityOrb,
    isEnsemble: false,
    description: "Opening Range Breakout — intraday day-trade on the first N bars of the session.",
  },
  {
    id: "crypto_breakout",
    name: "Crypto Breakout",
    assetClasses: ["crypto"],
    factory: cryptoBreakout,
    isEnsemble: false,
    description: "Momentum breakout with volume surge and trend EMA filter.",
  },
  {
    id: "crypto_mean_reversion",
    name: "Crypto Mean Reversion",
    assetClasses: ["crypto"],
    factory: cryptoMeanReversion,
    isEnsemble: false,
    description: "Mean reversion on overextended crypto moves.",
  },
  {
    id: "momentum",
    name: "Momentum",
    assetClasses: ["equity", "crypto"],
    factory: momentum,
    isEnsemble: false,
    description: "EMA/ADX trend-follow; enter on pullback-then-resume in an uptrend.",
  },
  {
    id: "mean_reversion",
    name: "Mean Reversion",
    assetClasses: ["equity", "crypto"],
    factory: meanReversion,
    isEnsemble: false,
    description: "RSI(2)/Bollinger oversold in a higher-timeframe uptrend.",
  },
  {
    id: "vwap_reclaim",
    name: "VWAP Reclaim",
    assetClasses: ["equity"],
    factory: vwapReclaim,
    isEnsemble: false,
    description: "Intraday: price reclaims VWAP after a dip with volume confirmation.",
  },
  {
    id: "ema_pullback",
    name: "EMA Pullback",
    assetClasses: ["equity", "crypto"],
    factory: emaPullback,
    isEnsemble: false,
    description: "Trend pullback to a fast EMA in a confirmed trend.",
  },
  {
    id: "donchian_breakout",
    name: "Donchian Breakout",
    assetClasses: ["equity", "crypto"],
    factory: donchianBreakout,
    isEnsemble: false,
    description: "N-bar high breakout with volume and ATR stop.",
  },
];

/** Get all registered strategies (non-ensemble). */
export function getAllStrategies(): StrategyEntry[] {
  return [...STRATEGIES];
}

/** Get strategies compatible with a given asset class. */
export function getStrategiesForAsset(assetClass: AssetClass): StrategyEntry[] {
  return STRATEGIES.filter((s) => s.assetClasses.includes(assetClass));
}

/** Get a strategy by ID. */
export function getStrategyById(id: string): StrategyEntry | undefined {
  return STRATEGIES.find((s) => s.id === id);
}

/** Create ensemble combinations from compatible strategies for an asset class. */
export function createEnsembleCombinations(assetClass: AssetClass): StrategyEntry[] {
  const compatible = getStrategiesForAsset(assetClass).filter((s) => !s.isEnsemble);
  if (compatible.length < 2) return [];

  const combos: StrategyEntry[] = [];

  // Generate pairs (minAgree=2 of 2)
  for (let i = 0; i < compatible.length; i++) {
    for (let j = i + 1; j < compatible.length; j++) {
      const a = compatible[i]!;
      const b = compatible[j]!;
      combos.push({
        id: `ensemble_${a.id}+${b.id}`,
        name: `Ensemble: ${a.name} + ${b.name}`,
        assetClasses: [assetClass],
        factory: () => ensemble([a.factory(), b.factory()], { minAgree: 2 }),
        isEnsemble: true,
        description: `Combination: ${a.name} + ${b.name} (2-agree)`,
      });
    }
  }

  // If 3+ strategies, also add "any 2 of all" ensemble
  if (compatible.length >= 3) {
    const allIds = compatible.map((s) => s.id).join("+");
    combos.push({
      id: `ensemble_${allIds}_2of${compatible.length}`,
      name: `Ensemble: 2-of-${compatible.length} (${compatible.map((s) => s.name).join(", ")})`,
      assetClasses: [assetClass],
      factory: () => ensemble(compatible.map((s) => s.factory()), { minAgree: 2 }),
      isEnsemble: true,
      description: `Any 2 of ${compatible.length} strategies must agree.`,
    });
  }

  return combos;
}

/** The vol-premium strategy ID (separate harness, not a bar Strategy). */
export const VOL_PREMIUM_STRATEGY_ID = "vol_premium";

/** Check if a strategy ID is the vol-premium (options) strategy. */
export function isVolPremiumStrategy(id: string): boolean {
  return id === VOL_PREMIUM_STRATEGY_ID;
}