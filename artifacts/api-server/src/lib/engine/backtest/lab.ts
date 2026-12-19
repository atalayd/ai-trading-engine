// Multi-strategy / per-asset / combination orchestrator — the Backtest Lab.
// Runs backtests across (symbol × strategy) combinations, slices results by
// timeframe, computes Monte-Carlo robustness, and picks the winner.
// Data fetch is sequential + cached; compute can be parallel on cached data.
// On cache miss, fetches from Alpha Vantage (sequential, rate-limited).

import type { Store, BarRow } from "../../storage/sqliteStore.js";
import type { Bar } from "../strategies/types.js";
import { runBarStrategyBacktest } from "./barStrategyBacktest.js";
import { sliceByTimeframe, type TimeframeReport } from "./timeframeSlicer.js";
import {
  getStrategiesForAsset,
  createEnsembleCombinations,
  getStrategyById,
  VOL_PREMIUM_STRATEGY_ID,
  type AssetClass,
  type StrategyEntry,
} from "../strategies/registry.js";
import { AGGRESSIVE_LIMITS, CONSERVATIVE_LIMITS, type RiskLimits } from "../riskEngine.js";
import { evaluatePromotionGate, type GateInput } from "./promotionGate.js";
import { getDailyAdjusted, getIntraday, getCryptoIntraday, getHistoricalOptions, type Interval } from "../../data/alphaVantage.js";
import { runVolPremiumBacktest } from "./volPremiumBacktest.js";
import type { ChainContract } from "../strategies/volPremium.js";
import { judgeStrategies, deterministicSuggestion, type AiSuggestion, type JudgeInput } from "../ai/strategyJudge.js";
import type { AiProvider } from "../../llm.js";

export type { AssetClass };

export interface LabRequest {
  assetClass: AssetClass;
  symbols: string[];
  strategies: string[] | "auto";
  startISO: string;
  endISO: string;
  interval?: "5min" | "15min" | "1day";
  extendedHours?: boolean;
  riskProfile: "aggressive" | "conservative";
  judgeMode: "gate" | "ai" | "both";
  /** The provider for the AI comment. Without one the Lab gives the gate summary only. */
  aiProvider?: AiProvider;
}

export interface StrategyResult {
  symbol: string;
  strategy: string;
  report: TimeframeReport;
  equityCurve: { t: string; equity: number }[];
  trades: unknown[];
  gateVerdict: { pass: boolean; reasons: string[] };
  /** The full-run measurements the gate judged, so the page can show each check. */
  gateInput?: GateInput;
  aiVerdict?: { pass: boolean | null; rationale: string; rankScore: number };
  monteCarlo: {
    p5ReturnPct: number;
    p50ReturnPct: number;
    p95ReturnPct: number;
    pctAboveWater: number;
    shuffleCount: number;
  };
  /** Present when the strategy errored during backtest — shown in UI. */
  error?: string;
}

export interface LabResult {
  request: LabRequest;
  results: StrategyResult[];
  winner?: { symbol: string; strategy: string };
  dataCompletenessPct: number;
  warnings: string[];
  /** AI recommendation of which strategy/combo to trade (advisory; gate still decides). */
  aiSuggestion?: AiSuggestion;
}

/** Resolve which strategies to test for a given LabRequest. */
function resolveStrategies(req: LabRequest): StrategyEntry[] {
  if (req.strategies === "auto") {
    const base = getStrategiesForAsset(req.assetClass);
    const combos = createEnsembleCombinations(req.assetClass);
    return [...base, ...combos];
  }
  // Ensemble ids are generated per market, so look those up among the market's combinations.
  const ensembles = createEnsembleCombinations(req.assetClass);
  return req.strategies
    .map((id) => getStrategyById(id) ?? ensembles.find((e) => e.id === id))
    .filter((s): s is StrategyEntry => s != null && s.assetClasses.includes(req.assetClass));
}

/**
 * Monte-Carlo robustness: rebuild the run many times by drawing trades at random
 * with replacement (a bootstrap). Reordering alone cannot change a compounded
 * result, so sampling with replacement is what produces a range of outcomes.
 */
export function monteCarloShuffle(
  trades: { pnlUsd: number }[],
  startingEquity: number,
  shuffleCount = 1000,
  seed = 42,
): { p5ReturnPct: number; p50ReturnPct: number; p95ReturnPct: number; pctAboveWater: number; shuffleCount: number } {
  if (trades.length < 5) return { p5ReturnPct: 0, p50ReturnPct: 0, p95ReturnPct: 0, pctAboveWater: 0, shuffleCount };

  // Simple seeded PRNG (mulberry32)
  let s = seed;
  function rand(): number {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  const returns = trades.map((t) => t.pnlUsd / startingEquity);
  const finals: number[] = [];

  for (let n = 0; n < shuffleCount; n++) {
    let cum = 1;
    for (let i = 0; i < returns.length; i++) {
      cum *= 1 + returns[Math.floor(rand() * returns.length)]!;
    }
    finals.push((cum - 1) * 100);
  }

  finals.sort((a, b) => a - b);
  const at = (q: number): number => Math.round((finals[Math.min(shuffleCount - 1, Math.floor(shuffleCount * q))] ?? 0) * 100) / 100;
  const aboveWater = finals.filter((r) => r > 0).length;
  const pctAboveWater = Math.round((aboveWater / shuffleCount) * 10000) / 100;

  return { p5ReturnPct: at(0.05), p50ReturnPct: at(0.5), p95ReturnPct: at(0.95), pctAboveWater, shuffleCount };
}

/** Run the Lab — the main orchestrator. */
export async function runLab(
  store: Store,
  req: LabRequest,
  onProgress?: (p: { done: number; total: number; label: string }) => void,
): Promise<LabResult> {
  const strategies = resolveStrategies(req);
  // Vol-premium (the validated options strategy) has its own chain-based harness; it
  // runs for the "option" asset class (the directional bar strategies don't apply there).
  const volPremiumEnabled =
    req.assetClass === "option" &&
    (req.strategies === "auto" || (Array.isArray(req.strategies) && req.strategies.includes(VOL_PREMIUM_STRATEGY_ID)));
  const perSymbol = strategies.length + (volPremiumEnabled ? 1 : 0);
  const total = req.symbols.length * perSymbol;
  let done = 0;
  const warnings: string[] = [];
  const symbolCompleteness = new Map<string, number[]>();

  const results: StrategyResult[] = [];

  for (const symbol of req.symbols) {
    // ---- Vol-premium options backtest (real chains, the validated edge) ----
    if (volPremiumEnabled) {
      done++;
      onProgress?.({ done, total, label: `${symbol}: vol-premium (fetching option chains…)` });
      try {
        const vp = await runVolPremiumLab(store, symbol, req, warnings, (label) => onProgress?.({ done, total, label }));
        if (!symbolCompleteness.has(symbol)) symbolCompleteness.set(symbol, []);
        symbolCompleteness.get(symbol)!.push(vp.completenessPct);
        results.push(vp.result);
      } catch (err) {
        const errMsg = `${symbol} vol_premium: ${err instanceof Error ? err.message : String(err)}`;
        warnings.push(errMsg);
        results.push(errorResult(symbol, VOL_PREMIUM_STRATEGY_ID, errMsg));
      }
    }

    if (strategies.length === 0) continue; // option-only: no bar strategies to run

    // ---- Directional bar strategies (equity/crypto) ----
    try {
      onProgress?.({ done, total, label: `${symbol}: loading data…` });
      const { bars, completenessPct } = await loadBars(store, symbol, req, warnings);
      if (!symbolCompleteness.has(symbol)) symbolCompleteness.set(symbol, []);
      symbolCompleteness.get(symbol)!.push(completenessPct);

      if (bars.length < 50) {
        const msg = `${symbol}: only ${bars.length} bars found, and a backtest needs at least 50`;
        warnings.push(msg);
        for (const strat of strategies) {
          done++;
          onProgress?.({ done, total, label: `${symbol} ${strat.name} (skipped: ${bars.length} bars)` });
        }
        continue;
      }

      // Run each strategy on the cached bars (compute is fast)
      for (const strat of strategies) {
        done++;
        onProgress?.({ done, total, label: `${symbol} ${strat.name}` });

        try {
          const result = runSingleBacktest(symbol, strat, bars, req, store);
          results.push(result);
        } catch (err) {
          const errMsg = `${symbol} ${strat.id}: ${err instanceof Error ? err.message : String(err)}`;
          warnings.push(errMsg);
          results.push(errorResult(symbol, strat.id, errMsg));
        }
      }
    } catch (err) {
      const errMsg = `${symbol}: data fetch failed: ${err instanceof Error ? err.message : String(err)}`;
      warnings.push(errMsg);
      for (const strat of strategies) {
        done++;
        onProgress?.({ done, total, label: `${symbol} ${strat.name} (fetch failed)` });
      }
    }
  }

  // Aggregate data completeness
  const completenessValues = Array.from(symbolCompleteness.values()).flat();
  const dataCompletenessPct = completenessValues.length > 0
    ? Math.round(completenessValues.reduce((a, b) => a + b, 0) / completenessValues.length)
    : 0;

  // Pick winner: best verdict=="strong", ranked by ALL-window Sharpe×PF
  let winner: { symbol: string; strategy: string } | undefined;
  let bestScore = -Infinity;
  for (const r of results) {
    if (r.report.verdict !== "strong") continue;
    const allWindow = r.report.windows.find((w) => w.timeframe === "ALL");
    if (!allWindow) continue;
    const sharpe = allWindow.sharpe ?? 0;
    const pf = allWindow.profitFactor ?? 0;
    const score = sharpe * pf;
    if (score > bestScore) {
      bestScore = score;
      winner = { symbol: r.symbol, strategy: r.strategy };
    }
  }

  // Recommendation of which strategy/combo to trade. Always produced: deterministic
  // (free) in "gate" mode or with no AI provider; AI-written in "ai"/"both" (which falls back to the
  // deterministic pick on error). Advisory only — the gate/winner decide tradeability.
  let aiSuggestion: AiSuggestion | undefined;
  if (results.length > 0) {
    const judgeInputs: JudgeInput[] = results.map((r) => ({
      strategy: r.strategy,
      verdict: r.report.verdict,
      gatePass: r.gateVerdict.pass,
      windows: r.report.windows.map((w) => ({
        timeframe: w.timeframe, returnPct: w.returnPct, profitFactor: w.profitFactor,
        maxDrawdownPct: w.maxDrawdownPct, sharpe: w.sharpe, tradeCount: w.tradeCount, pass: w.pass,
      })),
      monteCarloAboveWaterPct: r.monteCarlo.pctAboveWater,
    }));
    const label = req.symbols.join(", ");
    if ((req.judgeMode === "ai" || req.judgeMode === "both") && req.aiProvider) {
      try {
        aiSuggestion = await judgeStrategies(label, judgeInputs, req.aiProvider);
      } catch (err) {
        warnings.push(`AI judge unavailable: ${err instanceof Error ? err.message : String(err)}`);
        aiSuggestion = deterministicSuggestion(label, judgeInputs);
      }
    } else {
      aiSuggestion = deterministicSuggestion(label, judgeInputs);
    }
  }

  return { request: req, results, winner, dataCompletenessPct, warnings, aiSuggestion };
}

/** Placeholder result so a failed (symbol, strategy) still shows its error in the UI. */
function errorResult(symbol: string, strategy: string, errMsg: string): StrategyResult {
  return {
    symbol,
    strategy,
    report: { windows: [], recencyHealthy: false, overallPass: false, verdict: "weak" },
    equityCurve: [],
    trades: [],
    gateVerdict: { pass: false, reasons: [errMsg] },
    monteCarlo: { p5ReturnPct: 0, p50ReturnPct: 0, p95ReturnPct: 0, pctAboveWater: 0, shuffleCount: 0 },
    error: errMsg,
  };
}

// Validated vol-premium entry criteria (matches the 7yr SPY backtest config).
const VP_CRITERIA = { type: "put" as const, targetShortDelta: 0.2, widthStrikes: 5, maxSpreadPct: 60 };

/**
 * Vol-premium options backtest for the Lab: fetch daily-derived trading dates +
 * historical option chains (cache→AV, sequential), run the validated credit-spread
 * harness, and slice the result by timeframe. This is the ONLY validated edge, so
 * the Lab must be able to evaluate it (the bar strategies are directional-only).
 */
async function runVolPremiumLab(
  store: Store,
  symbol: string,
  req: LabRequest,
  warnings: string[],
  onProgress?: (label: string) => void,
): Promise<{ result: StrategyResult; completenessPct: number }> {
  const startDate = req.startISO.slice(0, 10);
  const endDate = req.endISO.slice(0, 10);

  // 1) Trading dates from daily bars (cache → fetch).
  let dailyRows = cachedBars(store, symbol, "1day", req);
  if (dailyRows.length < 20) {
    await fetchDailyBars(store, symbol, req, warnings);
    dailyRows = cachedBars(store, symbol, "1day", req);
  }
  const dates = dailyRows.map((r) => r.t.slice(0, 10)).filter((t) => t >= startDate && t <= endDate).sort();
  if (dates.length < 20) {
    return { result: errorResult(symbol, VOL_PREMIUM_STRATEGY_ID, `${symbol}: only ${dates.length} trading days, and a backtest needs at least 20`), completenessPct: 0 };
  }

  // 2) Ensure each day's chain is cached (sequential — shared AV rate limit), build map.
  const map = new Map<string, ChainContract[]>();
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i]!;
    if (!store.hasOptions(symbol, date)) {
      try {
        const chain = await getHistoricalOptions(symbol, date);
        store.upsertOptions(chain.map((c) => ({
          underlying: symbol, date, contractID: c.contractID, expiration: c.expiration,
          strike: c.strike, type: c.type, bid: c.bid, ask: c.ask, mark: c.mark, iv: c.impliedVolatility,
          delta: c.delta, gamma: c.gamma, theta: c.theta, vega: c.vega, oi: c.openInterest,
        })));
        if ((i + 1) % 20 === 0) onProgress?.(`${symbol}: fetching option chains ${i + 1}/${dates.length} days…`);
      } catch (err) {
        warnings.push(`${symbol} ${date}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const rows = store.getOptions(symbol, date);
    map.set(date, rows
      .filter((r) => r.type === "put" && Number.isFinite(r.delta) && r.bid > 0 && r.ask >= r.bid)
      .map((r) => ({ symbol: r.contractID, type: "put" as const, strike: r.strike, expiration: r.expiration, delta: r.delta, bid: r.bid, ask: r.ask, iv: r.iv })));
  }

  // 3) Data-completeness — proceed but warn loudly if sparse (rate-limited / unsupported).
  const missing = dates.filter((d) => (map.get(d) ?? []).length === 0).length;
  const completenessPct = dates.length ? Math.round((1 - missing / dates.length) * 100) : 0;
  if (completenessPct < 95) {
    warnings.push(`${symbol} vol-premium: only ${completenessPct}% of dates have option chains, so the result may be unreliable (re-run to fetch the rest; AV is rate-limited).`);
  }

  // 4) Run the validated harness.
  const limits = req.riskProfile === "aggressive" ? AGGRESSIVE_LIMITS : CONSERVATIVE_LIMITS;
  const bt = runVolPremiumBacktest({
    allDates: dates,
    isEntryDate: () => true,
    getChain: (d) => map.get(d) ?? [],
    criteria: VP_CRITERIA,
    targetDteMin: 20,
    targetDteMax: 50,
    riskLimits: limits,
    startingEquity: 10000,
    profitTargetPct: 0.5,
    stopLossMultiple: 2,
    rollDte: 21,
  });

  return { result: evaluateVolPremiumResult(symbol, bt), completenessPct };
}

/** Use the same checks and report for a cached run or an injected option-chain fixture. */
export function evaluateVolPremiumResult(
  symbol: string,
  bt: ReturnType<typeof runVolPremiumBacktest>,
): StrategyResult {
  const monteCarlo = monteCarloShuffle(bt.trades.map((t) => ({ pnlUsd: t.pnlUsd })), bt.startingEquity);
  const gp = bt.trades.filter((t) => t.pnlUsd > 0).reduce((s, t) => s + t.pnlUsd, 0);
  const gl = -bt.trades.filter((t) => t.pnlUsd < 0).reduce((s, t) => s + t.pnlUsd, 0);
  const profitFactor = gl > 0 ? Math.round((gp / gl) * 100) / 100 : gp > 0 ? Infinity : null;
  const gateInput: GateInput = {
    tradeCount: bt.tradeCount,
    profitFactor,
    expectancyUsd: bt.expectancyUsd,
    maxDrawdownPct: bt.maxDrawdownPct,
    totalReturnPct: bt.totalReturnPct,
  };
  const gateVerdict = evaluatePromotionGate(gateInput);

  const report = sliceByTimeframe(bt.equityCurve, bt.trades, { fullRunGate: gateVerdict });
  return { symbol, strategy: VOL_PREMIUM_STRATEGY_ID, report, equityCurve: bt.equityCurve, trades: bt.trades, gateVerdict, gateInput, monteCarlo };
}

// The provider returns YYYY-MM-DD or YYYY-MM-DD HH:mm:ss. ISO requests
// use a T separator. Compare the same calendar fields in both cases.
function inRequestedRange(req: LabRequest): (bar: Bar) => boolean {
  const key = (t: string) => t.replace(" ", "T").replace(/(?:\.000)?Z$/, "");
  const start = key(req.startISO);
  const end = key(req.endISO);
  return ({ t }) => {
    if (t.length === 10) return t >= start.slice(0, 10) && t <= end.slice(0, 10);
    const time = key(t);
    return time >= start && time <= (end.length === 10 ? end + "T23:59:59.999" : end);
  };
}

function cachedBars(store: Store, symbol: string, interval: string, req: LabRequest): BarRow[] {
  // SQLite compares raw text, so query both boundary days before filtering by time.
  return store.getBars(symbol, interval, req.startISO.slice(0, 10), req.endISO.slice(0, 10) + "T23:59:59Z")
    .filter(inRequestedRange(req));
}

/**
 * Load bars: try cache first, fetch from Alpha Vantage on miss.
 * Sequential fetch (respects AV rate limiter). Returns bars + completeness %.
 */
async function loadBars(
  store: Store,
  symbol: string,
  req: LabRequest,
  warnings: string[],
): Promise<{ bars: Bar[]; completenessPct: number }> {
  const interval = req.interval ?? "15min";

  // 1) Try cache
  let rows = cachedBars(store, symbol, interval, req);
  if (rows.length >= 50) {
    return { bars: rows.map(barRowToBar), completenessPct: 100 };
  }

  // 2) Cache miss — fetch from Alpha Vantage
  if (req.assetClass === "crypto") {
    await fetchCryptoBars(store, symbol, interval, req, warnings);
  } else {
    // equity or option — use daily or intraday
    if (interval === "1day") {
      await fetchDailyBars(store, symbol, req, warnings);
    } else {
      await fetchIntradayBars(store, symbol, interval, req, warnings);
    }
  }

  // 3) Re-read from cache
  rows = cachedBars(store, symbol, interval, req);
  const bars = rows.map(barRowToBar);

  // A skipped symbol must not count as a usable data set.
  const completenessPct = bars.length >= 50 ? 100 : 0;
  if (bars.length < 50) {
    warnings.push(`${symbol}: fetched but only ${bars.length} bars available (may be rate-limited or symbol not found)`);
  }

  return { bars, completenessPct };
}

function barRowToBar(r: BarRow): Bar {
  return { t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v };
}

/** Fetch daily adjusted bars from AV and cache them. */
async function fetchDailyBars(
  store: Store,
  symbol: string,
  req: LabRequest,
  warnings: string[],
): Promise<void> {
  try {
    const allBars = await getDailyAdjusted(symbol, "full");
    const filtered = allBars.filter(inRequestedRange(req));
    if (filtered.length > 0) {
      store.upsertBars(filtered.map((b) => ({
        symbol,
        interval: "1day",
        t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v,
      })));
    }
  } catch (err) {
    warnings.push(`${symbol} daily fetch: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Fetch intraday bars from AV (monthly loops for historical) and cache them. */
async function fetchIntradayBars(
  store: Store,
  symbol: string,
  interval: string,
  req: LabRequest,
  warnings: string[],
): Promise<void> {
  const avInterval = interval as Interval;
  // Anchor at day one to avoid skipping short months after a 29th, 30th or 31st.
  const current = new Date(req.startISO.slice(0, 7) + "-01");
  const endDate = new Date(req.endISO.slice(0, 10));

  while (current <= endDate) {
    const month = current.toISOString().slice(0, 7);
    try {
      const bars = await getIntraday(symbol, avInterval, {
        month,
        outputsize: "full",
        extendedHours: req.extendedHours ?? true,
      });
      const filtered = bars.filter(inRequestedRange(req));
      if (filtered.length > 0) {
        store.upsertBars(filtered.map((b) => ({
          symbol,
          interval,
          t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v,
        })));
      }
    } catch (err) {
      warnings.push(`${symbol} intraday ${month}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Advance to next month
    current.setUTCMonth(current.getUTCMonth() + 1);
  }
}

/** Fetch crypto intraday bars from AV and cache them. */
async function fetchCryptoBars(
  store: Store,
  symbol: string,
  interval: string,
  req: LabRequest,
  warnings: string[],
): Promise<void> {
  // AV crypto uses "BTC" not "BTC/USD"
  const avSymbol = symbol.replace("/USD", "").replace("/", "");
  const avInterval = interval as Interval;
  try {
    const bars = await getCryptoIntraday(avSymbol, {
      market: "USD",
      interval: avInterval,
      outputsize: "full",
    });
    const filtered = bars.filter(inRequestedRange(req));
    if (filtered.length > 0) {
      store.upsertBars(filtered.map((b) => ({
        symbol,
        interval,
        t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v,
      })));
    }
  } catch (err) {
    warnings.push(`${symbol} crypto fetch: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Run a single backtest for a (symbol, strategy) pair. */
function runSingleBacktest(
  symbol: string,
  strat: StrategyEntry,
  bars: Bar[],
  req: LabRequest,
  _store: Store,
): StrategyResult {
  const strategy = strat.factory();
  const limits: RiskLimits = req.riskProfile === "aggressive" ? AGGRESSIVE_LIMITS : CONSERVATIVE_LIMITS;

  const btResult = runBarStrategyBacktest({
    bars,
    strategy,
    riskLimits: limits,
    startingEquity: 10000,
    assetClass: req.assetClass === "option" ? "us_equity" : req.assetClass === "crypto" ? "crypto" : "us_equity",
  });

  // Map trades for the slicer
  const mappedTrades = btResult.trades.map((t) => ({
    entryDate: bars[t.entryIndex]?.t,
    exitDate: bars[t.exitIndex]?.t,
    pnlUsd: t.pnlUsd,
  }));

  // Monte-Carlo robustness
  const monteCarlo = monteCarloShuffle(btResult.trades, btResult.startingEquity);

  // Deterministic gate verdict
  const gateInput = {
    tradeCount: btResult.tradeCount,
    profitFactor: btResult.profitFactor,
    expectancyUsd: btResult.expectancyUsd,
    maxDrawdownPct: btResult.maxDrawdownPct,
    totalReturnPct: btResult.totalReturnPct,
  };
  const gateVerdict = evaluatePromotionGate(gateInput);
  const report = sliceByTimeframe(btResult.equityCurve, mappedTrades, { fullRunGate: gateVerdict });

  return {
    symbol,
    strategy: strat.id,
    report,
    equityCurve: btResult.equityCurve,
    trades: btResult.trades,
    gateVerdict,
    gateInput,
    monteCarlo,
  };
}
