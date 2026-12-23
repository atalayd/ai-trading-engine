// Donchian Channel Breakout strategy — N-bar high breakout with volume.
// ATR-based stop, R-multiple target, time-stop. Classic trend-following. Pure.
import { atr } from "../../indicators.js";
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface DonchianBreakoutParams {
  lookback: number;      // N-bar high breakout window
  volMult: number;       // bar volume must exceed avg(window) × this
  atrPeriod: number;
  stopAtrMult: number;   // stop = entry − ATR × this
  targetR: number;       // target = entry + stopDistance × this
  maxHoldBars: number;   // time-stop
}

export const DEFAULT_DONCHIAN: DonchianBreakoutParams = {
  lookback: 20,
  volMult: 1.2,
  atrPeriod: 14,
  stopAtrMult: 2,
  targetR: 2,
  maxHoldBars: 40,
};

export function donchianBreakout(params: DonchianBreakoutParams = DEFAULT_DONCHIAN): Strategy {
  return {
    name: "donchian_breakout",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        if (i - position.entryIndex >= params.maxHoldBars) return { action: "exit", reason: "time_stop" };
        return { action: "hold", reason: "in_position" };
      }

      const warmup = Math.max(params.lookback, params.atrPeriod) + 1;
      if (i < warmup) return { action: "hold", reason: "warmup" };

      // Prior N-bar high (excluding current bar)
      const window = bars.slice(i - params.lookback, i);
      const priorHigh = Math.max(...window.map((b) => b.h));
      const avgVol = window.reduce((s, b) => s + b.v, 0) / params.lookback;

      // ATR from bounded window
      const from = Math.max(0, i - params.atrPeriod * 6);
      const recent = bars.slice(from, i + 1);
      const a = atr(recent, params.atrPeriod);

      if (a == null || a <= 0) return { action: "hold", reason: "insufficient_data" };

      const breakout = bar.c > priorHigh;
      const volOk = bar.v > avgVol * params.volMult;

      if (breakout && volOk) {
        const entry = bar.c;
        const stopDist = a * params.stopAtrMult;
        return {
          action: "enter_long",
          stopPrice: entry - stopDist,
          targetPrice: entry + stopDist * params.targetR,
          reason: `Donchian breakout > ${priorHigh.toFixed(2)} on ${(bar.v / avgVol).toFixed(1)}× vol`,
          rr: params.targetR,
        };
      }

      return { action: "hold", reason: "no_setup" };
    },
  };
}