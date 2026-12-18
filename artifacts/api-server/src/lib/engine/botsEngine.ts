// Multi-bot orchestrator + account-level Risk Governor. Each bot is a logical
// strategy unit that trades the ONE shared Alpaca account but stays ISOLATED:
//   • its open spread + journal are private (keyed by the bot id),
//   • its broker orders are tagged with the bot id (client_order_id),
//   • it sizes against its OWN stake, not the whole account.
// The Governor sits above every bot and caps total capital-at-risk across the
// shared account, so bots can't collectively over-leverage it. Only strategies
// that PASSED validation may trade — others are paper-gated (honesty rule).
import { getAccount, type AlpacaKeys } from "../alpaca.js";
import type { Store, BotRow } from "../storage/sqliteStore.js";
import { runVolPremiumPaperCycle, DEFAULT_LIVE, type VolPremiumLiveConfig } from "./volPremiumLive.js";
import { AGGRESSIVE_LIMITS, CONSERVATIVE_LIMITS } from "./riskEngine.js";
import { withLock } from "./cycleLock.js";
import { errorMessage } from "../errors.js";

/** Max fraction of total account equity allowed at risk across ALL bots at once. */
const GOVERNOR_MAX_ACCOUNT_RISK_FRACTION = 0.5;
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

/** Strategies that have passed the promotion gate and may trade real/paper money. */
export const VALIDATED_STRATEGIES = new Set(["vol_premium"]);

export interface BotCycleResult {
  botId: string;
  name: string;
  status: string;
}

/** Σ defined-risk (maxLoss × units) across every bot's open spread — shared-book exposure. */
export function accountOpenRiskUsd(store: Store): number {
  let risk = 0;
  for (const t of store.listOpenTrades()) {
    if (!t.meta) continue;
    try {
      const m = JSON.parse(t.meta) as { widthUsd?: number; creditPerUnitUsd?: number; units?: number };
      if (m.widthUsd != null && m.creditPerUnitUsd != null && m.units != null) {
        risk += (m.widthUsd - m.creditPerUnitUsd) * m.units;
      }
    } catch {
      /* ignore malformed meta */
    }
  }
  return risk;
}

function botToConfig(bot: BotRow, suppressOpen: boolean): VolPremiumLiveConfig {
  return {
    ...DEFAULT_LIVE,
    underlying: bot.symbol,
    riskLimits: (bot as BotRowExtended).riskProfile === "aggressive" ? AGGRESSIVE_LIMITS : CONSERVATIVE_LIMITS,
    journalKey: bot.id, // private journal + open-spread state
    botId: bot.id, // tags broker client_order_ids
    equityOverrideUsd: bot.stakeUsd, // size against the bot's own stake
    suppressOpen,
  };
}

/** Extended bot row with auto-mode fields (present after migrateAutoMode). */
interface BotRowExtended extends BotRow {
  riskProfile?: string;
  armedStrategy?: string | null;
  armState?: string;
  liveEnabled?: number;
  lastBacktestJson?: string | null;
}

/** Run one bot's cycle (manage-or-open), enforcing validation + the account governor. */
export async function runBotCycle(keys: AlpacaKeys, store: Store, bot: BotRow): Promise<BotCycleResult> {
  const base = { botId: bot.id, name: bot.name };
  const ext = bot as BotRowExtended;
  if (bot.enabled !== 1) return { ...base, status: "disabled" };

  // Auto-mode: only trade when armed
  if (bot.mode === "auto") {
    const armState = ext.armState ?? "unarmed";
    if (armState !== "armed") {
      return { ...base, status: `auto-mode: ${armState} — not trading` };
    }
    // Armed — use the armed strategy
    if (!VALIDATED_STRATEGIES.has(ext.armedStrategy ?? bot.strategy)) {
      return { ...base, status: `armed strategy '${ext.armedStrategy}' not validated — paper-gated` };
    }
  } else {
    // Directed mode: check validation
    if (!VALIDATED_STRATEGIES.has(bot.strategy)) {
      return { ...base, status: `'${bot.strategy}' not validated — paper-gated, will not trade` };
    }
  }

  // Per-bot live gate: even if LIVE keys are active, a bot trades real money ONLY when
  // its own liveEnabled flag is set. Default-off blast radius (no global all-bots-live).
  if (keys.mode === "live" && ext.liveEnabled !== 1) {
    return { ...base, status: "live keys active but this bot is not live-enabled — skipped (safety)" };
  }

  try {
    // Serialize all cycles for this account so two overlapping triggers can't both
    // read "flat" and double-open (TOCTOU). Governor exposure is read inside the lock.
    const status = await withLock(`acct:${keys.keyId}`, async () => {
      const acct = await getAccount(keys);
      const accountEquity = parseFloat(acct.equity);
      const openRisk = accountOpenRiskUsd(store);
      const governorHalt = accountEquity > 0 && openRisk >= accountEquity * GOVERNOR_MAX_ACCOUNT_RISK_FRACTION;
      return runVolPremiumPaperCycle(keys, store, botToConfig(bot, governorHalt));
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
    return { ...base, status: `${status} (infra error — will retry next cycle)` };
  }
  store.recordBotRun(id, error);
  if (error) {
    const b = store.getBot(id);
    if (b && (b.consecutiveErrors ?? 0) >= MAX_CONSECUTIVE_ERRORS) {
      store.setBotEnabled(id, false);
      return { ...base, status: `${status} — auto-paused after ${MAX_CONSECUTIVE_ERRORS} consecutive failures` };
    }
  }
  return { ...base, status };
}

/** Run every enabled bot once, in sequence (shares the one account + governor). */
export async function runAllBots(keys: AlpacaKeys, store: Store): Promise<BotCycleResult[]> {
  const out: BotCycleResult[] = [];
  for (const bot of store.listBots()) {
    if (bot.enabled === 1) out.push(await runBotCycle(keys, store, bot));
  }
  return out;
}
