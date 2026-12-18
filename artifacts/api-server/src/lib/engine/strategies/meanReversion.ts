// RSI(2)/Bollinger mean-reversion strategy (long-only, swing/intraday).
// Enter when RSI(2) is deeply oversold AND price touches the lower Bollinger band
// in a higher-timeframe uptrend (price > slow SMA). Range/chop only — no entries
// in a downtrend. ATR-based stop, R-multiple target. Pure.
import { ema, atr, rsi, sma } from "../../indicators.js";
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface MeanReversionParams {
  rsiPeriod: number;       // RSI period (short, e.g. 2)
  rsiOversold: number;     // RSI threshold for oversold
  bbPeriod: number;        // Bollinger band SMA period
  bbStdMult: number;       // Bollinger band width in standard deviations
  trendSma: number;        // higher-timeframe trend filter SMA
  atrPeriod: number;
  stopAtrMult: number;
  targetR: number;
  maxHoldBars: number;
}

export const DEFAULT_MEAN_REVERSION: MeanReversionParams = {
  rsiPeriod: 2,
  rsiOversold: 10,
  bbPeriod: 20,
  bbStdMult: 2,
  trendSma: 50,
  atrPeriod: 14,
  stopAtrMult: 1.5,
  targetR: 2,
  maxHoldBars: 20,
};

export function meanReversion(params: MeanReversionParams = DEFAULT_MEAN_REVERSION): Strategy {
  return {
    name: "mean_reversion",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        if (i - position.entryIndex >= params.maxHoldBars) return { action: "exit", reason: "time_stop" };
        return { action: "hold", reason: "in_position" };
      }

      const warmup = Math.max(params.trendSma, params.bbPeriod, params.atrPeriod, params.rsiPeriod + 1) * 6;
      if (i < warmup) return { action: "hold", reason: "warmup" };

      const from = Math.max(0, i - warmup);
      const recent = bars.slice(from, i + 1);
      const closes = recent.map((b) => b.c);

      const r = rsi(closes, params.rsiPeriod);
      const trend = sma(closes, params.trendSma);
      const a = atr(recent, params.atrPeriod);

      // Bollinger bands
      const bbSma = sma(closes, params.bbPeriod);
      let bbLower: number | null = null;
      if (bbSma != null && closes.length >= params.bbPeriod) {
        const bbSlice = closes.slice(-params.bbPeriod);
        const variance = bbSlice.reduce((s, v) => s + (v - bbSma) ** 2, 0) / params.bbPeriod;
        bbLower = bbSma - Math.sqrt(variance) * params.bbStdMult;
      }

      if (r == null || trend == null || a == null || a <= 0 || bbLower == null) {
        return { action: "hold", reason: "insufficient_data" };
      }

      // Higher-timeframe uptrend: price must be above the slow SMA
      const uptrend = bar.c > trend;

      // Oversold + touching lower Bollinger band
      const oversold = r < params.rsiOversold;
      const atLowerBand = bar.l <= bbLower;

      if (uptrend && oversold && atLowerBand) {
        const entry = bar.c;
        const stopDist = a * params.stopAtrMult;
        return {
          action: "enter_long",
          stopPrice: entry - stopDist,
          targetPrice: entry + stopDist * params.targetR,
          reason: `mean-reversion RSI=${r.toFixed(1)} BB_lower=${bbLower.toFixed(2)}`,
          rr: params.targetR,
        };
      }

      return { action: "hold", reason: "no_setup" };
    },
  };
}