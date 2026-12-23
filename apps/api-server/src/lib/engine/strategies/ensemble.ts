// Ensemble strategy — combines multiple sub-strategies and emits enter_long
// only when ≥ minAgree sub-strategies agree on the same bar. Uses the tightest
// stop and median target. This is the "do combinations increase win rate?" test.
import type { Strategy, StrategyContext, StrategySignal } from "./types.js";

export interface EnsembleOpts {
  minAgree: number; // minimum number of sub-strategies that must emit enter_long
}

export function ensemble(strategies: Strategy[], opts: EnsembleOpts): Strategy {
  if (strategies.length === 0) throw new Error("ensemble requires at least one strategy");
  if (opts.minAgree < 1) throw new Error("minAgree must be >= 1");

  const name = `ensemble(${strategies.map((s) => s.name).join("+")})_${opts.minAgree}of${strategies.length}`;

  return {
    name,
    evaluate(ctx: StrategyContext): StrategySignal {
      const bar = ctx.bars[ctx.i]!;

      // If in a position, delegate to the first strategy that wants to exit
      // (unified exit: any sub-strategy can trigger stop/target/time_stop)
      if (ctx.position) {
        for (const s of strategies) {
          const sig = s.evaluate(ctx);
          if (sig.action === "exit") return sig;
        }
        return { action: "hold", reason: "in_position" };
      }

      // Collect all enter_long signals from sub-strategies
      const entries = strategies
        .map((s) => s.evaluate(ctx))
        .filter((sig) => sig.action === "enter_long" && sig.stopPrice != null && sig.targetPrice != null);

      if (entries.length < opts.minAgree) {
        return { action: "hold", reason: `${entries.length}/${opts.minAgree} agree` };
      }

      // Tightest stop (highest stop price = smallest risk)
      const tightestStop = Math.max(...entries.map((e) => e.stopPrice!));
      // Median target
      const sortedTargets = entries.map((e) => e.targetPrice!).sort((a, b) => a - b);
      const medianTarget = sortedTargets[Math.floor(sortedTargets.length / 2)]!;

      const stopDist = bar.c - tightestStop;
      if (stopDist <= 0) return { action: "hold", reason: "invalid_stop_distance" };

      const rr = (medianTarget - bar.c) / stopDist;

      return {
        action: "enter_long",
        stopPrice: tightestStop,
        targetPrice: medianTarget,
        reason: `ensemble ${entries.length}/${strategies.length} agree`,
        rr: Math.round(rr * 100) / 100,
      };
    },
  };
}