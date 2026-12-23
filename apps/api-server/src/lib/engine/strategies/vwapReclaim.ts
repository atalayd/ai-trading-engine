// VWAP Reclaim strategy — intraday: price reclaims VWAP after a dip with volume.
// Enter when price crosses back above VWAP after trading below it, with above-
// average volume confirming the move. Stop below the reclaim low, EOD exit. Pure.
import { vwap } from "../../indicators.js";
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface VwapReclaimParams {
  lookbackBars: number;    // bars to compute VWAP over (session-aware: use today's bars)
  volMult: number;         // bar volume must exceed avg × this
  exitTime: string;        // "HH:MM" — force flat at/after this time (EOD)
  targetR: number;         // target = entry + stopDistance × this
}

export const DEFAULT_VWAP_RECLAIM: VwapReclaimParams = {
  lookbackBars: 50,
  volMult: 1.3,
  exitTime: "15:50",
  targetR: 2,
};

const dateOf = (t: string): string => t.slice(0, 10);
const timeOf = (t: string): string => t.slice(11, 16);

export function vwapReclaim(params: VwapReclaimParams = DEFAULT_VWAP_RECLAIM): Strategy {
  return {
    name: "vwap_reclaim",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        // Force flat at EOD
        if (timeOf(bar.t) >= params.exitTime) return { action: "exit", reason: "time_stop" };
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        return { action: "hold", reason: "in_position" };
      }

      if (i < 10) return { action: "hold", reason: "warmup" };

      // Get today's bars
      let dayStart = i;
      while (dayStart > 0 && dateOf(bars[dayStart - 1]!.t) === dateOf(bar.t)) dayStart--;
      const todayBars = bars.slice(dayStart, i + 1);
      if (todayBars.length < 5) return { action: "hold", reason: "too_few_bars" };

      // Compute VWAP over today's bars
      const vw = vwap(todayBars);
      if (vw == null) return { action: "hold", reason: "no_vwap" };

      // Previous bar must have been below VWAP, current bar above
      const prevBar = bars[i - 1]!;
      const wasBelow = prevBar.c < vw;
      const nowAbove = bar.c > vw;

      if (!wasBelow || !nowAbove) return { action: "hold", reason: "no_reclaim" };

      // Volume confirmation
      const prevBars = todayBars.slice(0, -1);
      const avgVol = prevBars.reduce((s, b) => s + b.v, 0) / Math.max(1, prevBars.length);
      if (!(bar.v > avgVol * params.volMult)) return { action: "hold", reason: "low_volume" };

      // Stop below the reclaim low (the low of today's bars below VWAP)
      const belowBars = todayBars.filter((b) => b.c < vw);
      const reclaimLow = belowBars.length > 0 ? Math.min(...belowBars.map((b) => b.l)) : bar.l;
      const stopDist = bar.c - reclaimLow;
      if (stopDist <= 0) return { action: "hold", reason: "invalid_stop" };

      return {
        action: "enter_long",
        stopPrice: reclaimLow,
        targetPrice: bar.c + stopDist * params.targetR,
        reason: `VWAP reclaim at ${bar.c.toFixed(2)} > vwap=${vw.toFixed(2)} on ${(bar.v / avgVol).toFixed(1)}× vol`,
        rr: params.targetR,
      };
    },
  };
}