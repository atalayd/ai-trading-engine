// AI strategy judge — turns the deterministic backtest metrics into a plain-English
// recommendation ("trade SPY with vol-premium; here's why"). ADVISORY ONLY: the
// promotion gate decides tradeability; this just helps the human pick WHICH passing
// strategy/combo to run. Sends compact metrics (never raw bars). Degrades gracefully:
// if the AI provider is unavailable or returns junk, falls back to the deterministic winner.
import { z } from "zod";
import { askAi } from "./localLlm.js";
import type { AiProvider } from "../../llm.js";

export interface AiSuggestion {
  recommendation: string; // one human sentence
  useStrategies: string[]; // strategy ids the AI suggests trading (may be empty)
  confidence: "low" | "medium" | "high";
  rationale: string;
  source: "ai" | "fallback"; // did the AI answer, or did we fall back to the gate?
}

/** Minimal shape the judge needs from a Lab StrategyResult (avoids a circular import). */
export interface JudgeInput {
  strategy: string;
  verdict: string; // strong | decaying | stale | weak
  gatePass: boolean;
  windows: { timeframe: string; returnPct: number; profitFactor: number | null; maxDrawdownPct: number; sharpe: number | null; tradeCount: number; pass: boolean }[];
  monteCarloAboveWaterPct: number;
}

const SuggestionSchema = z.object({
  recommendation: z.string().min(1),
  useStrategies: z.array(z.string()).default([]),
  confidence: z.enum(["low", "medium", "high"]).default("medium"),
  rationale: z.string().default(""),
});

function pick(windows: JudgeInput["windows"], tf: string): JudgeInput["windows"][number] | undefined {
  return windows.find((w) => w.timeframe === tf);
}

/** Deterministic recommendation: the best gate-passing "strong" strategy, else "no edge".
 *  Used directly in "gate" mode (no AI call) and as the fallback when MiMo is unavailable. */
export function deterministicSuggestion(symbol: string, inputs: JudgeInput[]): AiSuggestion {
  const strong = inputs
    .filter((i) => i.verdict === "strong" && i.gatePass)
    .sort((a, b) => {
      const aw = pick(a.windows, "ALL");
      const bw = pick(b.windows, "ALL");
      return (bw?.sharpe ?? 0) * (bw?.profitFactor ?? 0) - (aw?.sharpe ?? 0) * (aw?.profitFactor ?? 0);
    });
  if (strong.length === 0) {
    return {
      recommendation: `No strategy passed the gate on ${symbol} with healthy recent results, so a bot should not trade it.`,
      useStrategies: [],
      confidence: "high",
      rationale: "No strategy passed the deterministic gate (trades, profit factor, drawdown, expectancy) with healthy recent performance.",
      source: "fallback",
    };
  }
  const best = strong[0]!;
  return {
    recommendation: `Best strategy that passed the gate on ${symbol}: ${best.strategy}.`,
    useStrategies: [best.strategy],
    confidence: strong.length > 1 ? "medium" : "high",
    rationale: `${best.strategy} passed the gate with the best risk-adjusted score (Sharpe×profit-factor) across the full window.`,
    source: "fallback",
  };
}

/**
 * Ask an AI provider to recommend which strategy/combo to run on `symbol`, given the metrics.
 * Always returns a suggestion (AI if it answers cleanly, else the deterministic fallback).
 */
export async function judgeStrategies(symbol: string, inputs: JudgeInput[], provider: AiProvider): Promise<AiSuggestion> {
  if (inputs.length === 0) {
    return { recommendation: `No backtest results for ${symbol}.`, useStrategies: [], confidence: "high", rationale: "Nothing to judge.", source: "fallback" };
  }

  // Compact, numeric-only summary (no raw bars) to keep tokens small.
  const summary = inputs.map((i) => {
    const all = pick(i.windows, "ALL");
    const m1 = pick(i.windows, "1M");
    const m3 = pick(i.windows, "3M");
    return {
      strategy: i.strategy,
      verdict: i.verdict,
      gatePass: i.gatePass,
      allReturnPct: all?.returnPct ?? null,
      allPF: all?.profitFactor ?? null,
      allMaxDDPct: all?.maxDrawdownPct ?? null,
      allSharpe: all?.sharpe ?? null,
      trades: all?.tradeCount ?? 0,
      recent1MReturnPct: m1?.returnPct ?? null,
      recent3MReturnPct: m3?.returnPct ?? null,
      monteCarloAboveWaterPct: i.monteCarloAboveWaterPct,
    };
  });

  const system =
    "You are a disciplined quant trading advisor. You ADVISE only; a deterministic gate decides what may trade. " +
    "Given backtest metrics for one asset across strategies, recommend which strategy (or a small combo) to actually trade, " +
    "favoring those that PASS the gate AND are healthy in RECENT windows (1M/3M), not just over the full period. " +
    "Be honest: if nothing has an edge, say so. Reply with ONLY JSON: " +
    '{"recommendation": "<one sentence>", "useStrategies": ["<id>", ...], "confidence": "low|medium|high", "rationale": "<2 sentences>"}.';
  const user = `Asset: ${symbol}\nStrategies (metrics):\n${JSON.stringify(summary, null, 2)}`;

  try {
    // Reasoning models spend hidden tokens first, so leave room for the JSON
    // after thinking (600 truncates it).
    const res = await askAi(system, user, { provider, maxTokens: 1500 });
    const parsed = SuggestionSchema.parse(res.parsed);
    // Keep only strategy ids that actually exist in the inputs.
    const valid = new Set(inputs.map((i) => i.strategy));
    const useStrategies = parsed.useStrategies.filter((s) => valid.has(s));
    return { ...parsed, useStrategies, source: "ai" };
  } catch {
    return deterministicSuggestion(symbol, inputs);
  }
}
