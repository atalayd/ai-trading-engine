// EMA Pullback strategy — trend pullback to a fast EMA in a confirmed trend.
// Enter when price pulls back to the fast EMA while still above the slow EMA,
// then resumes (green close). ATR-based stop, R-multiple target. Pure.
import { ema, atr } from "../../indicators.js";
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface EmaPullbackParams {
  fastEma: number;       // fast EMA (pullback target)
  slowEma: number;       // slow EMA (trend filter)
  atrPeriod: number;
  stopAtrMult: number;   // stop = entry − ATR × this
  targetR: number;       // target = entry + stopDistance × this
  maxHoldBars: number;   // time-stop
  touchZonePct: number;  // price must be within this % of the fast EMA to count as "touch"
}

export const DEFAULT_EMA_PULLBACK: EmaPullbackParams = {
  fastEma: 10,
  slowEma: 30,
  atrPeriod: 14,
  stopAtrMult: 1.5,
  targetR: 2.5,
  maxHoldBars: 25,
  touchZonePct: 0.5,
};

export function emaPullback(params: EmaPullbackParams = DEFAULT_EMA_PULLBACK): Strategy {
  return {
    name: "ema_pullback",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        if (i - position.entryIndex >= params.maxHoldBars) return { action: "exit", reason: "time_stop" };
        return { action: "hold", reason: "in_position" };
      }

      const warmup = Math.max(params.slowEma, params.atrPeriod) * 6;
      if (i < warmup) return { action: "hold", reason: "warmup" };

      const from = Math.max(0, i - warmup);
      const recent = bars.slice(from, i + 1);
      const closes = recent.map((b) => b.c);

      const fast = ema(closes, params.fastEma);
      const slow = ema(closes, params.slowEma);
      const a = atr(recent, params.atrPeriod);

      if (fast == null || slow == null || a == null || a <= 0) {
        return { action: "hold", reason: "insufficient_data" };
      }

      // Trend confirmed: slow EMA rising, price above slow EMA
      const uptrend = bar.c > slow && fast > slow;

      // Pullback: bar's low touched the fast EMA zone
      const touchZone = fast * (params.touchZonePct / 100);
      const touchedFastEma = bar.l <= fast + touchZone && bar.l >= fast - touchZone;

      // Resumption: green close above the fast EMA
      const greenClose = bar.c > bar.o && bar.c > fast;

      if (uptrend && touchedFastEma && greenClose) {
        const entry = bar.c;
        const stopDist = a * params.stopAtrMult;
        return {
          action: "enter_long",
          stopPrice: entry - stopDist,
          targetPrice: entry + stopDist * params.targetR,
          reason: `EMA pullback to ${fast.toFixed(2)}, trend=${slow.toFixed(2)}`,
          rr: params.targetR,
        };
      }

      return { action: "hold", reason: "no_setup" };
    },
  };
}