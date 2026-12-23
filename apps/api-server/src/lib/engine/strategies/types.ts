// Pluggable bar-based strategy interface for directional (long) intraday trading.
// Strategies are PURE: given the bar history up to the decision bar and the current
// position, return a signal. No I/O. The backtest + live loop drive them identically.

export interface Bar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface StrategyPosition {
  side: "long";
  entryPrice: number;
  entryIndex: number;
  stopPrice: number;
  targetPrice: number;
}

export interface StrategyContext {
  bars: Bar[]; // history [0..i] (the decision bar is bars[i]); NEVER includes future bars
  i: number;
  position: StrategyPosition | null;
}

export interface StrategySignal {
  action: "enter_long" | "exit" | "hold";
  stopPrice?: number;
  targetPrice?: number;
  reason: string;
  /** Optional edge estimate for sizing: probability of hitting target before stop. */
  winProb?: number;
  /** Optional reward:risk (target distance / stop distance). */
  rr?: number;
}

export interface Strategy {
  name: string;
  evaluate(ctx: StrategyContext): StrategySignal;
}
