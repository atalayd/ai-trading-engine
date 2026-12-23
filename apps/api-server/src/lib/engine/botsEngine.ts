// Multi-bot orchestrator + account-level Risk Governor. Each bot is a logical
// strategy unit that trades the ONE shared account but stays ISOLATED:
//   • its open spread + journal are private (keyed by the bot id),
//   • its broker orders are tagged with the bot id (client_order_id),
//   • it sizes against its OWN stake, not the whole account.
// The Governor sits above every bot and caps total capital-at-risk across the
// shared account, so bots can't collectively over-leverage it. Only strategies
// that PASSED validation may trade — others are paper-gated (honesty rule).
import type { Broker } from "./broker.js";
import type { Store, BotRow } from "../storage/sqliteStore.js";
import { runVolPremiumPaperCycle, DEFAULT_LIVE, type VolPremiumLiveConfig } from "./volPremiumLive.js";
import { AGGRESSIVE_LIMITS, CONSERVATIVE_LIMITS } from "./riskEngine.js";
import { withLock } from "./cycleLock.js";
import { errorMessage } from "../errors.js";

export { accountOpenRiskUsd } from "./volPremiumLive.js";
/** Auto-pause a bot after this many consecutive failed cycles (no more silent bleeding). */
const MAX_CONSECUTIVE_ERRORS = 5;

/** Errors caused by external infrastructure (broker outage, rate limits, network) —
 *  these should NOT count toward the auto-pause threshold because they're not the
 *  strategy's fault. The bot should keep retrying until the infra recovers. */
const INFRA_ERROR_PATTERNS = [
  "Alpaca", "ECONNREFUSED", "ETIMEDOUT", "timeout", "503", "429", "502", "500",
  "fetch failed", "network", "ECONNRESET", "ENOTFOUND", "socket hang up",
];

function isInfraError(error: string): boolean {
  return INFRA_ERROR_PATTERNS.some(p => error.toLowerCase().includes(p.toLowerCase()));
}

/** Strategies that have passed the promotion gate and may place paper orders. */
export const VALIDATED_STRATEGIES = new Set(["vol_premium"]);

export interface BotCycleResult {
  botId: string;
  name: string;
  status: string;
}

function botToConfig(bot: BotRow): VolPremiumLiveConfig {
  return {
    ...DEFAULT_LIVE,
    underlying: bot.symbol,
    riskLimits: bot.riskProfile === "aggressive" ? AGGRESSIVE_LIMITS : CONSERVATIVE_LIMITS,
    journalKey: bot.id, // private journal + open-spread state
    botId: bot.id, // tags broker client_order_ids
    equityOverrideUsd: bot.stakeUsd, // size against the bot's own stake
  };
}

/** Run one bot's cycle (manage-or-open), enforcing validation + the account governor. */
export async function runBotCycle(broker: Broker, store: Store, bot: BotRow): Promise<BotCycleResult> {
  const base = { botId: bot.id, name: bot.name };
  if (bot.enabled !== 1) return { ...base, status: "disabled" };

  if (bot.assetClass !== "option" || !VALIDATED_STRATEGIES.has(bot.strategy)) {
    return { ...base, status: "Only the validated options strategy can place paper orders." };
  }
  if (bot.mode !== "directed" && (bot.mode !== "auto" || bot.armState !== "armed" || bot.armedStrategy !== bot.strategy)) {
    return { ...base, status: "Auto mode requires a matching, armed strategy." };
  }

  try {
    // Serialize all cycles for this account so two overlapping triggers can't both
    // read "flat" and double-open (TOCTOU). Governor exposure is read inside the lock.
    const status = await withLock(`acct:${broker.id}`, async () => {
      // A bot can be paused or deleted while queued behind another cycle.
      const current = store.getBot(bot.id);
      if (!current?.enabled) return "disabled";
      if (current.mode !== bot.mode || current.strategy !== bot.strategy || current.assetClass !== bot.assetClass ||
          current.symbol !== bot.symbol || current.armState !== bot.armState || current.armedStrategy !== bot.armedStrategy) {
        return "Bot configuration changed. Retry the cycle.";
      }
      return runVolPremiumPaperCycle(broker, store, botToConfig(current));
    });
    return finalizeCycle(store, base, bot.id, status, status.startsWith("error:") ? status : null);
  } catch (err) {
    const msg = errorMessage(err);
    return finalizeCycle(store, base, bot.id, `error: ${msg}`, msg);
  }
}

/** Persist health for a cycle and auto-pause a bot that keeps failing (no silent bleed).
 *  Infrastructure errors (broker down, rate limits) don't count toward the threshold. */
function finalizeCycle(store: Store, base: { botId: string; name: string }, id: string, status: string, error: string | null): BotCycleResult {
  if (error && isInfraError(error)) {
    // Don't increment the error counter for infra failures — they're not the strategy's fault.
    store.recordBotRun(id, null); // null = success, resets consecutiveErrors
    return { ...base, status: `${status} (connection error, will retry next cycle)` };
  }
  store.recordBotRun(id, error);
  if (error) {
    const b = store.getBot(id);
    if (b && (b.consecutiveErrors ?? 0) >= MAX_CONSECUTIVE_ERRORS) {
      store.setBotEnabled(id, false);
      return { ...base, status: `${status}. Paused after ${MAX_CONSECUTIVE_ERRORS} consecutive failures` };
    }
  }
  return { ...base, status };
}

/** Run every enabled bot once, in sequence (shares the one account + governor). */
export async function runAllBots(broker: Broker, store: Store): Promise<BotCycleResult[]> {
  const out: BotCycleResult[] = [];
  for (const bot of store.listBots()) {
    if (bot.enabled === 1) out.push(await runBotCycle(broker, store, bot));
  }
  return out;
}
