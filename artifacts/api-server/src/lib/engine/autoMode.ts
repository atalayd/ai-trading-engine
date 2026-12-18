// Auto-mode: backtest-gated bot arming + AI research/selection.
// When a bot is in "auto" mode, armBot runs the Lab across candidate strategies
// and arms the bot with the best "strong" strategy (or sets "no_edge" if none qualify).
// A bot only trades when armState === 'armed'.

import type { Store, BotRow } from "../storage/sqliteStore.js";
import { runLab, type LabRequest, type LabResult, type StrategyResult } from "./backtest/lab.js";
import type { AlpacaKeys } from "../alpaca.js";
import { DEFAULT_GATE } from "./backtest/promotionGate.js";

export type ArmState = "unarmed" | "armed" | "no_edge";

export interface ArmResult {
  botId: string;
  armState: ArmState;
  armedStrategy: string | null;
  reason: string;
  labResult?: LabResult;
}

/** Migrate the bots table to add auto-mode columns. */
export function migrateAutoMode(store: Store): void {
  const db = (store as unknown as { db: { exec: (sql: string) => void; prepare: (sql: string) => { get: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown[] } } }).db;
  
  // Check existing columns
  const cols = db.prepare("PRAGMA table_info(bots)").all() as unknown as { name: string }[];
  const colNames = new Set(cols.map((c) => c.name));

  const addCol = (name: string, def: string): void => {
    if (!colNames.has(name)) {
      try {
        db.exec(`ALTER TABLE bots ADD COLUMN ${name} ${def}`);
      } catch {
        // Column may already exist from a concurrent migration
      }
    }
  };

  addCol("riskProfile", "TEXT DEFAULT 'conservative'");
  addCol("armedStrategy", "TEXT");
  addCol("armState", "TEXT DEFAULT 'unarmed'");
  addCol("liveEnabled", "INTEGER DEFAULT 0");
  addCol("lastBacktestJson", "TEXT");
}

/** Update a bot's auto-mode fields. */
export function updateBotArmState(
  store: Store,
  botId: string,
  armState: ArmState,
  armedStrategy: string | null,
  lastBacktestJson?: string,
): void {
  const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  db.prepare(
    "UPDATE bots SET armState = ?, armedStrategy = ?, lastBacktestJson = ? WHERE id = ?"
  ).run(armState, armedStrategy, lastBacktestJson ?? null, botId);
}

/** Update a bot's risk profile. */
export function updateBotRiskProfile(store: Store, botId: string, riskProfile: string): void {
  const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  db.prepare("UPDATE bots SET riskProfile = ? WHERE id = ?").run(riskProfile, botId);
}

/** Update a bot's live enabled state. */
export function updateBotLiveEnabled(store: Store, botId: string, liveEnabled: boolean): void {
  const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  db.prepare("UPDATE bots SET liveEnabled = ? WHERE id = ?").run(liveEnabled ? 1 : 0, botId);
}

/** Arm a bot: run the Lab and pick the best strategy. */
export async function armBot(
  store: Store,
  keys: AlpacaKeys,
  botId: string,
  onProgress?: (p: { done: number; total: number; label: string }) => void,
): Promise<ArmResult> {
  const bot = store.getBot(botId);
  if (!bot) throw new Error(`Bot ${botId} not found`);

  // Build the Lab request for this bot's asset/symbol
  // Default to 2 years of daily bars for the backtest
  const endISO = new Date().toISOString();
  const startDate = new Date();
  startDate.setFullYear(startDate.getFullYear() - 2);
  const startISO = startDate.toISOString();

  const req: LabRequest = {
    assetClass: bot.assetClass as "option" | "equity" | "crypto",
    symbols: [bot.symbol],
    strategies: "auto", // test all compatible + ensemble combos
    startISO,
    endISO,
    interval: bot.assetClass === "crypto" ? "15min" : "15min",
    riskProfile: "conservative",
    judgeMode: "gate",
  };

  try {
    const labResult = await runLab(store, req, onProgress);

    // Pick the best "strong" strategy by ALL-window Sharpe×PF
    let bestStrategy: string | null = null;
    let bestScore = -Infinity;

    for (const r of labResult.results) {
      if (r.report.verdict !== "strong") continue;
      
      // Additional D.7 checks: Monte-Carlo robustness
      if (r.monteCarlo.pctAboveWater < 80) continue;
      if (r.monteCarlo.p5ReturnPct <= 0) continue;
      
      const allWindow = r.report.windows.find((w) => w.timeframe === "ALL");
      if (!allWindow) continue;
      const score = (allWindow.sharpe ?? 0) * (allWindow.profitFactor ?? 0);
      if (score > bestScore) {
        bestScore = score;
        bestStrategy = r.strategy;
      }
    }

    if (bestStrategy) {
      const backtestJson = JSON.stringify({
        strategy: bestStrategy,
        score: bestScore,
        results: labResult.results.map((r) => ({
          strategy: r.strategy,
          verdict: r.report.verdict,
          allReturnPct: r.report.windows.find((w) => w.timeframe === "ALL")?.returnPct,
          monteCarlo: r.monteCarlo,
        })),
        armedAt: new Date().toISOString(),
      });
      updateBotArmState(store, botId, "armed", bestStrategy, backtestJson);
      return {
        botId,
        armState: "armed",
        armedStrategy: bestStrategy,
        reason: `Armed with ${bestStrategy} (score=${bestScore.toFixed(2)})`,
        labResult,
      };
    } else {
      const reason = labResult.results.length === 0
        ? "No strategies produced results (insufficient data)"
        : "No strategy passed all gates (deterministic + Monte-Carlo + recency)";
      updateBotArmState(store, botId, "no_edge", null, JSON.stringify({
        reason,
        checkedAt: new Date().toISOString(),
      }));
      return {
        botId,
        armState: "no_edge",
        armedStrategy: null,
        reason,
        labResult,
      };
    }
  } catch (err) {
    const reason = `Arming failed: ${err instanceof Error ? err.message : String(err)}`;
    updateBotArmState(store, botId, "no_edge", null, JSON.stringify({ reason }));
    return {
      botId,
      armState: "no_edge",
      armedStrategy: null,
      reason,
    };
  }
}