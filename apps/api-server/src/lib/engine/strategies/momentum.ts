// EMA/ADX trend-follow momentum strategy (long-only, swing/intraday).
// Enter on a pullback-then-resume in a confirmed uptrend (price > slow EMA,
// fast EMA > slow EMA). ATR-based stop, R-multiple target. Pure — drives
// backtest and live identically.
import { ema, atr, rsi } from "../../indicators.js";
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface MomentumParams {
  fastEma: number;       // fast trend EMA period
  slowEma: number;       // slow trend EMA period
  rsiPeriod: number;     // RSI period for pullback detection
  rsiOversold: number;   // RSI below this = pullback zone
  atrPeriod: number;     // ATR period
  stopAtrMult: number;   // stop = entry − ATR × this
  targetR: number;       // target = entry + stopDistance × this
  maxHoldBars: number;   // time-stop
}

export const DEFAULT_MOMENTUM: MomentumParams = {
  fastEma: 8,
  slowEma: 21,
  rsiPeriod: 2,
  rsiOversold: 20,
  atrPeriod: 14,
  stopAtrMult: 1.5,
  targetR: 2,
  maxHoldBars: 30,
};

export function momentum(params: MomentumParams = DEFAULT_MOMENTUM): Strategy {
  return {
    name: "momentum",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        if (i - position.entryIndex >= params.maxHoldBars) return { action: "exit", reason: "time_stop" };
        return { action: "hold", reason: "in_position" };
      }

      const warmup = Math.max(params.slowEma, params.atrPeriod, params.rsiPeriod + 1) * 6;
      if (i < warmup) return { action: "hold", reason: "warmup" };

      // Bound indicator window to ~6× longest period for O(n) backtests
      const from = Math.max(0, i - warmup);
      const recent = bars.slice(from, i + 1);
      const closes = recent.map((b) => b.c);

      const fast = ema(closes, params.fastEma);
      const slow = ema(closes, params.slowEma);
      const r = rsi(closes, params.rsiPeriod);
      const a = atr(recent, params.atrPeriod);

      if (fast == null || slow == null || r == null || a == null || a <= 0) {
        return { action: "hold", reason: "insufficient_data" };
      }

      // Uptrend confirmed: price > slow EMA AND fast EMA > slow EMA
      const uptrend = bar.c > slow && fast > slow;

      // Pullback-then-resume: RSI was recently oversold (previous bars)
      // and current bar is a green close (resumption)
      const prevCloses = closes.slice(0, -1);
      const prevRsi = prevCloses.length > params.rsiPeriod + 1 ? rsi(prevCloses, params.rsiPeriod) : null;
      const pullbackResume = (prevRsi != null && prevRsi < params.rsiOversold) || r < params.rsiOversold + 10;
      const greenClose = bar.c > bar.o;

      if (uptrend && pullbackResume && greenClose) {
        const entry = bar.c;
        const stopDist = a * params.stopAtrMult;
        return {
          action: "enter_long",
          stopPrice: entry - stopDist,
          targetPrice: entry + stopDist * params.targetR,
          reason: `momentum pullback-resume fast=${fast.toFixed(2)} slow=${slow.toFixed(2)} rsi=${r.toFixed(1)}`,
          rr: params.targetR,
        };
      }

      return { action: "hold", reason: "no_setup" };
    },
  };
}