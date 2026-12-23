// Opening-Range Breakout (ORB) — the classic equity intraday day-trade. Define the
// day's opening range (high/low of the first N bars), go long on the FIRST close
// above the range high, stop at the range low, target an R-multiple of the range,
// and force-flat by the close (no overnight risk). One attempt per day. Pure: it
// reads only bars[0..i] (timestamps carry the trading day), so backtest and live
// drive it identically.
//
// Honest note: textbook ORB on a single liquid name is a WEAK edge — the documented
// edge comes from universe selection (highest relative-volume "stocks in play"),
// not the pattern alone. This module exists to MEASURE that, not to assume it.
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface EquityOrbParams {
  openingBars: number; // bars that define the opening range (e.g. 3 × 5min = first 15m)
  targetR: number; // target = entry + rangeStopDistance × this
  volMult: number; // breakout bar volume must exceed the day-so-far average × this (1 = off)
  entryCutoff: string; // "HH:MM" — no new entries at/after this time
  exitTime: string; // "HH:MM" — force flat at/after this time (EOD)
}

export const DEFAULT_ORB: EquityOrbParams = {
  openingBars: 3,
  targetR: 2,
  volMult: 1,
  entryCutoff: "14:30",
  exitTime: "15:55",
};

const dateOf = (t: string): string => t.slice(0, 10);
const timeOf = (t: string): string => t.slice(11, 16);

export function equityOrb(params: EquityOrbParams = DEFAULT_ORB): Strategy {
  return {
    name: "equity_orb",
    evaluate({ bars, i, position }: StrategyContext): StrategySignal {
      const bar = bars[i]!;

      if (position) {
        // Carried into a new day (only on a data gap — exitTime normally fires first).
        if (dateOf(bar.t) !== dateOf(bars[position.entryIndex]!.t)) return { action: "exit", reason: "eod" };
        if (bar.l <= position.stopPrice) return { action: "exit", reason: "stop" };
        if (bar.h >= position.targetPrice) return { action: "exit", reason: "target" };
        if (timeOf(bar.t) >= params.exitTime) return { action: "exit", reason: "time_stop" };
        return { action: "hold", reason: "in_position" };
      }

      // Locate the current day's bars [dayStart..i].
      let dayStart = i;
      while (dayStart > 0 && dateOf(bars[dayStart - 1]!.t) === dateOf(bar.t)) dayStart--;
      const barsToday = i - dayStart + 1;
      if (barsToday <= params.openingBars) return { action: "hold", reason: "forming_opening_range" };
      if (timeOf(bar.t) >= params.entryCutoff) return { action: "hold", reason: "past_entry_cutoff" };

      // Opening range = first `openingBars` bars of the day.
      const orBars = bars.slice(dayStart, dayStart + params.openingBars);
      const orHigh = Math.max(...orBars.map((b) => b.h));
      const orLow = Math.min(...orBars.map((b) => b.l));

      // Only the FIRST breakout of the day (don't re-enter after a prior break/stop).
      for (let j = dayStart + params.openingBars; j < i; j++) {
        if (bars[j]!.c > orHigh) return { action: "hold", reason: "breakout_already_occurred" };
      }

      const breakout = bar.c > orHigh;
      const stopDist = bar.c - orLow;
      if (!breakout || !(stopDist > 0)) return { action: "hold", reason: "no_breakout" };

      if (params.volMult > 1) {
        const dayBars = bars.slice(dayStart, i); // today's bars before this one
        const avgVol = dayBars.reduce((s, b) => s + b.v, 0) / Math.max(1, dayBars.length);
        if (!(bar.v > avgVol * params.volMult)) return { action: "hold", reason: "low_volume_breakout" };
      }

      return {
        action: "enter_long",
        stopPrice: orLow,
        targetPrice: bar.c + stopDist * params.targetR,
        reason: `ORB > ${orHigh.toFixed(2)} (range ${orLow.toFixed(2)}–${orHigh.toFixed(2)})`,
        rr: params.targetR,
      };
    },
  };
}
