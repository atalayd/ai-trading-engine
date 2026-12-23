// Crypto mean-reversion day-trading strategy (long-only): buy oversold dips that
// are still in a longer up-trend (RSI oversold + price below the short SMA but above
// the long trend EMA), targeting a bounce. Tighter target than breakout (lower R,
// aims for higher win rate). Pure — drives backtest and live identically.
import { rsi, sma, ema, atr } from "../../indicators.js";
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface CryptoMeanReversionParams {
  rsiPeriod: number;
  rsiOversold: number;
  smaPeriod: number; // short mean
  trendEma: number; // long trend filter — only buy dips above this
  atrPeriod: number;
  stopAtrMult: number;
  targetR: number;
  maxHoldBars: number;
}

export const DEFAULT_MEANREV: CryptoMeanReversionParams = {
  rsiPeriod: 14,
  rsiOversold: 30,
  smaPeriod: 20,
  trendEma: 200,
  atrPeriod: 14,
  stopAtrMult: 1.5,
  targetR: 1.2,
  maxHoldBars: 16,
};

export function cryptoMeanReversion(p: CryptoMeanReversionParams = DEFAULT_MEANREV): Strategy {
  return {
    name: "crypto_mean_reversion",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        if (i - position.entryIndex >= p.maxHoldBars) return { action: "exit", reason: "time_stop" };
        return { action: "hold", reason: "in_position" };
      }

      const warmup = Math.max(p.trendEma, p.rsiPeriod, p.smaPeriod, p.atrPeriod) + 1;
      if (i < warmup) return { action: "hold", reason: "warmup" };

      const from = Math.max(0, i - p.trendEma * 6);
      const recent = bars.slice(from, i + 1);
      const closes = recent.map((b) => b.c);
      const r = rsi(closes, p.rsiPeriod);
      const mean = sma(closes, p.smaPeriod);
      const trend = ema(closes, p.trendEma);
      const a = atr(recent, p.atrPeriod);

      if (r != null && mean != null && trend != null && a != null && a > 0 && r < p.rsiOversold && bar.c < mean && bar.c > trend) {
        const entry = bar.c;
        const stopDist = a * p.stopAtrMult;
        return {
          action: "enter_long",
          stopPrice: entry - stopDist,
          targetPrice: entry + stopDist * p.targetR,
          reason: `RSI ${r.toFixed(0)} oversold dip in up-trend`,
          rr: p.targetR,
        };
      }
      return { action: "hold", reason: "no_setup" };
    },
  };
}
