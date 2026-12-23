// Pricing in USD per 1M tokens. Approximate published list rates as of 2025.
export interface ModelPricing {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  "claude-sonnet-4-5-20250929": { inputUsdPerMTok: 3, outputUsdPerMTok: 15 },
  "claude-opus-4-1-20250805": { inputUsdPerMTok: 15, outputUsdPerMTok: 75 },
  "claude-3-5-haiku-20241022": { inputUsdPerMTok: 0.8, outputUsdPerMTok: 4 },
  "gpt-4o": { inputUsdPerMTok: 2.5, outputUsdPerMTok: 10 },
  "gpt-4o-mini": { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 },
  "gpt-4.1": { inputUsdPerMTok: 2, outputUsdPerMTok: 8 },
  "gemini-2.5-pro": { inputUsdPerMTok: 1.25, outputUsdPerMTok: 5 },
  "gemini-2.5-flash": { inputUsdPerMTok: 0.075, outputUsdPerMTok: 0.3 },
  "anthropic/claude-sonnet-4.5": { inputUsdPerMTok: 3, outputUsdPerMTok: 15 },
  "openai/gpt-4o": { inputUsdPerMTok: 2.5, outputUsdPerMTok: 10 },
  // MiMo — credits plan, nominal pricing
  "MiMo-VL-Plus": { inputUsdPerMTok: 0, outputUsdPerMTok: 0 },
  "mimo-v2.5-pro": { inputUsdPerMTok: 0, outputUsdPerMTok: 0 },
};

const FALLBACK: ModelPricing = { inputUsdPerMTok: 2, outputUsdPerMTok: 8 };

export function pricingFor(model: string): ModelPricing {
  return MODEL_PRICING[model] ?? FALLBACK;
}

export function computeCostUsd(model: string, tokensIn: number, tokensOut: number): number {
  const p = pricingFor(model);
  return (
    (tokensIn / 1_000_000) * p.inputUsdPerMTok +
    (tokensOut / 1_000_000) * p.outputUsdPerMTok
  );
}

// Pre-flight estimate: $/cycle and $/month given model, expected token shape, cadence.
export function estimateMonthlyUsd(args: {
  model: string;
  tokensInPerCycle: number;
  tokensOutPerCycle: number;
  cadenceMinutes: number;
  cycles24h?: number; // override (e.g. crypto = 24*60/cadence)
}): { perCycleUsd: number; perDayUsd: number; perMonthUsd: number } {
  const perCycle = computeCostUsd(args.model, args.tokensInPerCycle, args.tokensOutPerCycle);
  const cyclesPerDay = args.cycles24h ?? (24 * 60) / Math.max(1, args.cadenceMinutes);
  return {
    perCycleUsd: perCycle,
    perDayUsd: perCycle * cyclesPerDay,
    perMonthUsd: perCycle * cyclesPerDay * 30,
  };
}
