// Every threshold must pass before a backtest qualifies for further review.

export interface GateThresholds {
  minTrades: number;
  minProfitFactor: number;
  minExpectancyUsd: number;
  maxDrawdownPct: number;
  minTotalReturnPct: number;
}

export const DEFAULT_GATE: GateThresholds = {
  minTrades: 30,
  minProfitFactor: 1.3,
  minExpectancyUsd: 0, // strictly positive expectancy required
  maxDrawdownPct: 30,
  minTotalReturnPct: 0,
};

export interface GateInput {
  tradeCount: number;
  profitFactor: number | null;
  expectancyUsd: number | null;
  maxDrawdownPct: number;
  totalReturnPct: number;
}

export interface GateResult {
  pass: boolean;
  reasons: string[]; // why it failed (empty when it passes)
}

export function evaluatePromotionGate(r: GateInput, t: GateThresholds = DEFAULT_GATE): GateResult {
  const reasons: string[] = [];
  // A positive profit factor can be infinite when no trade lost money.
  // The other measurements must be finite before any thresholds are compared.
  if (!Number.isInteger(r.tradeCount) || !Number.isFinite(r.maxDrawdownPct) ||
      r.maxDrawdownPct < 0 || !Number.isFinite(r.totalReturnPct) ||
      (r.expectancyUsd != null && !Number.isFinite(r.expectancyUsd))) {
    return { pass: false, reasons: ["invalid backtest measurements"] };
  }
  if (r.tradeCount < t.minTrades) reasons.push(`too few trades: ${r.tradeCount} < ${t.minTrades}`);
  if (!(r.profitFactor != null && r.profitFactor >= t.minProfitFactor)) {
    reasons.push(`profit factor ${r.profitFactor ?? "n/a"} < ${t.minProfitFactor}`);
  }
  if (!(r.expectancyUsd != null && r.expectancyUsd > t.minExpectancyUsd)) {
    reasons.push(`expectancy ${r.expectancyUsd ?? "n/a"} ≤ ${t.minExpectancyUsd}`);
  }
  if (r.maxDrawdownPct > t.maxDrawdownPct) reasons.push(`max drawdown ${r.maxDrawdownPct}% > ${t.maxDrawdownPct}%`);
  if (r.totalReturnPct < t.minTotalReturnPct) reasons.push(`total return ${r.totalReturnPct}% < ${t.minTotalReturnPct}%`);
  return { pass: reasons.length === 0, reasons };
}
