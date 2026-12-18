// Crypto momentum-breakout day-trading strategy (long-only, intraday in-and-out).
// Enter when the bar closes above the prior N-bar high WITH a volume surge and an
// up-trend (price > trend EMA). ATR-based stop, R-multiple target, and a time-stop
// so positions don't run overnight. Pure — drives backtest and live identically.
import { ema, atr } from "../../indicators.js";
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface CryptoBreakoutParams {
  lookback: number; // prior-high breakout window
  emaTrend: number; // trend filter EMA period
  volMult: number; // bar volume must exceed avg(window) × this
  atrPeriod: number;
  stopAtrMult: number; // stop = entry − ATR × this
  targetR: number; // target = entry + stopDistance × this
  maxHoldBars: number; // time-stop
}

export const DEFAULT_BREAKOUT: CryptoBreakoutParams = {
  lookback: 20,
  emaTrend: 50,
  volMult: 1.5,
  atrPeriod: 14,
  stopAtrMult: 1.5,
  targetR: 2,
  maxHoldBars: 24,
};

export function cryptoBreakout(params: CryptoBreakoutParams = DEFAULT_BREAKOUT): Strategy {
  return {
    name: "crypto_breakout",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        if (i - position.entryIndex >= params.maxHoldBars) return { action: "exit", reason: "time_stop" };
        return { action: "hold", reason: "in_position" };
      }

      const warmup = Math.max(params.lookback, params.emaTrend, params.atrPeriod) + 1;
      if (i < warmup) return { action: "hold", reason: "warmup" };

      const window = bars.slice(i - params.lookback, i); // prior bars, excluding the current
      const priorHigh = Math.max(...window.map((b) => b.h));
      const avgVol = window.reduce((s, b) => s + b.v, 0) / params.lookback;
      // Bound the indicator window to ~6× the longest period: EMA/ATR converge well
      // within that, and it keeps a long backtest O(n) instead of O(n²).
      const from = Math.max(0, i - Math.max(params.emaTrend, params.atrPeriod) * 6);
      const recent = bars.slice(from, i + 1);
      const emaTrend = ema(recent.map((b) => b.c), params.emaTrend);
      const a = atr(recent, params.atrPeriod);

      const breakout = bar.c > priorHigh;
      const trendOk = emaTrend != null && bar.c > emaTrend;
      const volOk = bar.v > avgVol * params.volMult;

      if (breakout && trendOk && volOk && a != null && a > 0) {
        const entry = bar.c;
        const stopDist = a * params.stopAtrMult;
        return {
          action: "enter_long",
          stopPrice: entry - stopDist,
          targetPrice: entry + stopDist * params.targetR,
          reason: `breakout > ${priorHigh.toFixed(2)} on ${(bar.v / avgVol).toFixed(1)}× vol`,
          rr: params.targetR,
        };
      }
      return { action: "hold", reason: "no_setup" };
    },
  };
}
