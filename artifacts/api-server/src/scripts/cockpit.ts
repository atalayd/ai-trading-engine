// Cockpit v3 — self-contained, tabbed control panel for the local engine.
// Tabs: Overview, Backtest Lab, Bots, Journal, MiMo Chat, Settings, Guide.
// Open http://localhost:8787 after starting it.
//   node --env-file=.env artifacts/api-server/dist/cockpit.mjs
import express, { type Request, type Response, type NextFunction } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { withLock } from "../lib/engine/cycleLock.js";
import { Store, type BotRow } from "../lib/storage/sqliteStore.js";
import { SettingsStore, SETTINGS_KEYS } from "../lib/storage/settingsStore.js";
import { localAlpacaKeys } from "../lib/engine/localBroker.js";
import { getAccount, type AlpacaKeys } from "../lib/alpaca.js";
import { getDailyAdjusted } from "../lib/data/alphaVantage.js";
import { runVolPremiumPaperCycle, DEFAULT_LIVE } from "../lib/engine/volPremiumLive.js";
import { runBotCycle, runAllBots, accountOpenRiskUsd, VALIDATED_STRATEGIES } from "../lib/engine/botsEngine.js";
import { isMarketOpen } from "../lib/engine/brokerConstraints.js";
import { migrateAutoMode, armBot, updateBotRiskProfile, updateBotLiveEnabled } from "../lib/engine/autoMode.js";
import { runLab, type LabRequest, type LabResult } from "../lib/engine/backtest/lab.js";
import { getAllStrategies, createEnsembleCombinations, VOL_PREMIUM_STRATEGY_ID } from "../lib/engine/strategies/registry.js";
import { FULL_UNIVERSE, getUniverse, CORE_WATCHLIST, getCoreWatchlistSymbols } from "../lib/engine/universe.js";
import { askMimo, askMimoText, askAi, initLocalLlm, getLocalAiKey, probeMimo, getCustomBaseUrl, getCustomModel } from "../lib/engine/ai/localLlm.js";
import { testKey, type AiProvider } from "../lib/llm.js";
import { seedPicks } from "./seedPicks.js";
import { reconcileOnBoot } from "../lib/engine/reconcile.js";

const PORT = Number(process.env["COCKPIT_PORT"] ?? 8787);
const store = new Store(process.env["ENGINE_DB"] ?? "./engine.db");
const settingsStore = new SettingsStore((store as unknown as { db: import("node:sqlite").DatabaseSync }).db);
const keys = localAlpacaKeys();
const cfg = { ...DEFAULT_LIVE, underlying: process.env["ENGINE_UNDERLYING"] ?? "SPY" };
const GOVERNOR_RISK_FRACTION = 0.5;

// Run auto-mode migration on boot
migrateAutoMode(store);
// Wire SettingsStore into local LLM helpers for key resolution
initLocalLlm(settingsStore);
// Fire-and-forget MiMo connectivity probe (logs which endpoint/model answered).
void probeMimo().then((s) => console.log(s));
// Reconcile DB bots with broker state
void reconcileOnBoot(keys, store);

const VALIDATED = { return7yrPct: 593.6, annualizedPct: 32, maxDrawdownPct: 22.4, sharpe: 0.92, profitFactor: 3.8, winRatePct: 58, trades: 91, gate: "PASS" };

// Security: this control plane can hold live brokerage keys, so it must NOT be
// openly reachable. Default-bind to loopback; require a token for mutating routes
// when COCKPIT_TOKEN is set (the served page is given the token so the local UI works).
const HOST = process.env["COCKPIT_HOST"] ?? "127.0.0.1";
const TOKEN = process.env["COCKPIT_TOKEN"] ?? "";

const app = express();
app.use(express.json({ limit: "256kb" }));
app.use((req: Request, res: Response, next: NextFunction): void => {
  if (req.method === "GET" || req.method === "HEAD") { next(); return; }
  if (TOKEN && req.get("x-cockpit-token") !== TOKEN) { res.status(401).json({ error: "unauthorized" }); return; }
  next();
});

function enrichBot(b: BotRow): Record<string, unknown> {
  const trades = store.listTrades(b.id);
  const open = trades.filter((t) => t.closedAt == null).length;
  const realizedPnl = trades.filter((t) => t.pnlUsd != null).reduce((s, t) => s + (t.pnlUsd ?? 0), 0);
  const ext = b as unknown as Record<string, unknown>;
  return {
    ...b,
    openPositions: open,
    closedTrades: trades.filter((t) => t.closedAt != null).length,
    realizedPnlUsd: Math.round(realizedPnl),
    riskProfile: ext["riskProfile"] ?? "conservative",
    armedStrategy: ext["armedStrategy"] ?? null,
    armState: ext["armState"] ?? (b.mode === "auto" ? "unarmed" : null),
    liveEnabled: ext["liveEnabled"] ?? 0,
    lastBacktestJson: ext["lastBacktestJson"] ?? null,
  };
}

function governor(): { equity: number | null; openRiskUsd: number; capUsd: number | null; utilizationPct: number | null } {
  const curve = store.getEquityCurve();
  const equity = curve.length ? curve[curve.length - 1]!.equity : null;
  const openRiskUsd = Math.round(accountOpenRiskUsd(store));
  const capUsd = equity != null ? Math.round(equity * GOVERNOR_RISK_FRACTION) : null;
  const utilizationPct = capUsd && capUsd > 0 ? Math.round((openRiskUsd / capUsd) * 100) : null;
  return { equity, openRiskUsd, capUsd, utilizationPct };
}

// ---- Backtest job queue (in-process) ----
const backtestJobs = new Map<string, { state: string; progress: { done: number; total: number; label: string }; result: LabResult | null; error: string | null; startedAt: number }>();

// Cleanup stale jobs (older than 30 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of backtestJobs.entries()) {
    if (now - job.startedAt > 30 * 60 * 1000) {
      backtestJobs.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

function runBacktestJob(jobId: string, req: LabRequest): void {
  const job = backtestJobs.get(jobId)!;
  job.state = "running";
  runLab(store, req, (p) => {
    job.progress = p;
  }).then((result) => {
    job.state = "done";
    job.result = result;
  }).catch((err) => {
    job.state = "error";
    job.error = err instanceof Error ? err.message : String(err);
  });
}

// ---- API Routes ----
app.get("/api/status", (_req: Request, res: Response) => {
  const curve = store.getEquityCurve();
  const last = curve[curve.length - 1];
  res.json({ mode: keys.mode, underlying: cfg.underlying, marketOpen: isMarketOpen("us_option", new Date()), edge: VALIDATED, equity: last?.equity ?? null, cash: last?.cash ?? null, governor: governor(), botCount: store.listBots().length });
});
app.get("/api/journal", (_req: Request, res: Response) => res.json(store.listTrades().slice(-200).reverse()));
app.get("/api/equity", (_req: Request, res: Response) => res.json(store.getEquityCurve()));

// ---- bots ----
app.get("/api/bots", (_req: Request, res: Response) => res.json(store.listBots().map(enrichBot)));
const CreateBotSchema = z.object({
  name: z.string().trim().min(1).max(40),
  symbol: z.string().trim().regex(/^[A-Za-z0-9./-]{1,12}$/, "invalid symbol"),
  stakeUsd: z.coerce.number().positive().max(10_000_000),
  strategy: z.string().default("vol_premium"),
  assetClass: z.enum(["option", "equity", "crypto"]).default("option"),
  mode: z.enum(["directed", "auto"]).default("directed"),
  riskProfile: z.enum(["conservative", "aggressive"]).optional(),
});
app.post("/api/bots", (req: Request, res: Response): void => {
  const parsed = CreateBotSchema.safeParse(req.body ?? {});
  if (!parsed.success) { res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }); return; }
  const b = parsed.data;
  if (!VALIDATED_STRATEGIES.has(b.strategy)) { res.status(400).json({ error: `strategy '${b.strategy}' is not validated and cannot trade yet` }); return; }
  const defaultRisk = settingsStore.get(SETTINGS_KEYS.DEFAULT_RISK_PROFILE) ?? "conservative";
  const bot: BotRow = {
    id: `bot_${randomUUID().slice(0, 8)}`, name: b.name, assetClass: b.assetClass, strategy: b.strategy,
    mode: b.mode, symbol: b.symbol.toUpperCase(), stakeUsd: b.stakeUsd, enabled: 1,
    createdAt: new Date().toISOString(), riskProfile: b.riskProfile ?? defaultRisk,
  };
  store.upsertBot(bot);
  res.json(enrichBot(store.getBot(bot.id)!));
});
app.post("/api/bots/:id/toggle", (req: Request<{ id: string }>, res: Response): void => {
  const bot = store.getBot(req.params.id);
  if (!bot) { res.status(404).json({ error: "not found" }); return; }
  store.setBotEnabled(bot.id, bot.enabled !== 1);
  res.json(enrichBot(store.getBot(bot.id)!));
});
app.delete("/api/bots/:id", (req: Request<{ id: string }>, res: Response) => {
  store.deleteBot(req.params.id);
  res.json({ ok: true });
});
app.post("/api/bots/:id/cycle", async (req: Request<{ id: string }>, res: Response): Promise<void> => {
  const bot = store.getBot(req.params.id);
  if (!bot) { res.status(404).json({ error: "not found" }); return; }
  const cycleRes = await runBotCycle(keys, store, bot);
  res.json({ status: cycleRes.status, name: bot.name });
});
app.post("/api/picks/seed", async (_req: Request, res: Response): Promise<void> => {
  try {
    const result = await seedPicks(store);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});
app.post("/api/bots/cycle-all", async (_req: Request, res: Response) => res.json({ results: await runAllBots(keys, store) }));
app.post("/api/bots/kill", (_req: Request, res: Response) => {
  for (const b of store.listBots()) store.setBotEnabled(b.id, false);
  res.json({ ok: true, disabled: store.listBots().length });
});

// ---- auto-mode ----
app.post("/api/bots/:id/arm", async (req: Request<{ id: string }>, res: Response): Promise<void> => {
  const bot = store.getBot(req.params.id);
  if (!bot) { res.status(404).json({ error: "not found" }); return; }
  res.json(await armBot(store, keys, bot.id));
});
app.post("/api/bots/:id/risk-profile", (req: Request<{ id: string }>, res: Response): void => {
  const { profile } = req.body ?? {};
  if (profile !== "conservative" && profile !== "aggressive") { res.status(400).json({ error: "profile must be 'conservative' or 'aggressive'" }); return; }
  updateBotRiskProfile(store, req.params.id, profile);
  res.json({ ok: true });
});
app.post("/api/bots/:id/live-toggle", (req: Request<{ id: string }>, res: Response): void => {
  const { enabled } = req.body ?? {};
  if (typeof enabled !== "boolean") { res.status(400).json({ error: "enabled must be boolean" }); return; }
  const globallyEnabled = settingsStore.get(SETTINGS_KEYS.LIVE_GLOBALLY_ENABLED) === "true";
  if (enabled && !globallyEnabled) { res.status(400).json({ error: "Global live trading must be enabled first in Settings" }); return; }
  updateBotLiveEnabled(store, req.params.id, enabled);
  res.json({ ok: true });
});

// ---- backtest lab ----
app.post("/api/backtest", (req: Request, res: Response): void => {
  const body = req.body as Record<string, unknown>;
  const assetClass = body["assetClass"] as string;
  const symbols = body["symbols"] as string[];
  const strategies = body["strategies"] as string[] | "auto";
  const startISO = body["startISO"] as string;
  const endISO = body["endISO"] as string;

  if (!assetClass || !symbols?.length || !startISO || !endISO) {
    res.status(400).json({ error: "assetClass, symbols, startISO, endISO required" });
    return;
  }

  const labReq: LabRequest = {
    assetClass: assetClass as LabRequest["assetClass"],
    symbols,
    strategies: strategies ?? "auto",
    startISO,
    endISO,
    interval: (body["interval"] as "5min" | "15min" | "1day") ?? "15min",
    extendedHours: body["extendedHours"] as boolean,
    riskProfile: (body["riskProfile"] as string) === "aggressive" ? "aggressive" : "conservative",
    judgeMode: (body["judgeMode"] as string) === "ai" ? "ai" : (body["judgeMode"] as string) === "both" ? "both" : "gate",
  };

  const jobId = `bt_${randomUUID().slice(0, 8)}`;
  backtestJobs.set(jobId, { state: "queued", progress: { done: 0, total: 0, label: "queued" }, result: null, error: null, startedAt: Date.now() });
  // Run async (in-process queue)
  runBacktestJob(jobId, labReq);
  res.json({ jobId });
});

app.get("/api/backtest/:jobId", (req: Request<{ jobId: string }>, res: Response): void => {
  const job = backtestJobs.get(req.params.jobId);
  if (!job) { res.status(404).json({ error: "not found" }); return; }
  res.json(job);
});

app.get("/api/strategies", (_req: Request, res: Response) => {
  const all = getAllStrategies();
  const volPrem = { id: VOL_PREMIUM_STRATEGY_ID, name: "Vol Premium (Options)", assetClasses: ["option"], description: "Selling defined-risk put credit spreads on liquid underlyings." };
  res.json([volPrem, ...all.map((s) => ({ id: s.id, name: s.name, assetClasses: s.assetClasses, description: s.description }))]);
});

app.get("/api/universe", (req: Request, res: Response) => {
  const cls = req.query["class"] as string | undefined;
  const universe = getUniverse(cls as "equity" | "crypto" | undefined);
  res.json({ universe, coreWatchlist: CORE_WATCHLIST });
});

// ---- AI Chat (multi-provider) ----
app.post("/api/chat", async (req: Request, res: Response): Promise<void> => {
  const { messages, provider, model } = req.body as { messages?: { role: string; content: string }[]; provider?: AiProvider; model?: string };
  if (!messages?.length) { res.status(400).json({ error: "messages required" }); return; }

  const aiProvider: AiProvider = (provider ?? "mimo") as AiProvider;
  const apiKey = getLocalAiKey(aiProvider);
  if (!apiKey && aiProvider !== "custom") { res.status(400).json({ error: `${aiProvider} API key not set` }); return; }

  const bots = store.listBots();
  const curve = store.getEquityCurve();
  const lastEquity = curve.length ? curve[curve.length - 1]!.equity : null;

  const providerLabel = aiProvider === "mimo" ? "MiMo" : aiProvider === "custom" ? "Local AI" : aiProvider.charAt(0).toUpperCase() + aiProvider.slice(1);
  const systemContext = `You are ${providerLabel}, the AI analyst for AI Trade Connect — a local autonomous options/directional trading engine.
Current state: ${bots.length} bots, paper equity $${lastEquity?.toFixed(0) ?? "N/A"}.
Rules: You are an advisor only. You never place orders. The deterministic promotion gate is the source of truth for PASS/FAIL.
Be concise, honest, and data-driven. If asked about edge, reference the validated 7yr SPY vol-premium results (~32%/yr, 22% DD, PF 3.8).
If asked about a specific strategy, give the timeframe breakdown and verdict.`;

  // Build the full conversation from messages history
  const conversation = messages.map((m) => `${m.role}: ${m.content}`).join("\n\n");

  try {
    const result = await askAi(systemContext, conversation, { provider: aiProvider, model, maxTokens: 800, plainText: true });
    res.json({ content: result.raw, tokensIn: result.tokensIn, tokensOut: result.tokensOut, costUsd: result.costUsd, provider: aiProvider });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---- settings ----
app.get("/api/settings", (_req: Request, res: Response) => {
  res.json({
    alpacaPaper: {
      keyIdMasked: settingsStore.getMasked(SETTINGS_KEYS.ALPACA_PAPER_KEY_ID),
      hasKey: !!settingsStore.get(SETTINGS_KEYS.ALPACA_PAPER_KEY_ID),
    },
    alpacaLive: {
      keyIdMasked: settingsStore.getMasked(SETTINGS_KEYS.ALPACA_LIVE_KEY_ID),
      hasKey: !!settingsStore.get(SETTINGS_KEYS.ALPACA_LIVE_KEY_ID),
    },
    liveGloballyEnabled: settingsStore.get(SETTINGS_KEYS.LIVE_GLOBALLY_ENABLED) === "true",
    defaultRiskProfile: settingsStore.get(SETTINGS_KEYS.DEFAULT_RISK_PROFILE) ?? "conservative",
    mimoBaseUrl: settingsStore.get(SETTINGS_KEYS.MIMO_BASE_URL) ?? "",
    mimoModel: settingsStore.get(SETTINGS_KEYS.MIMO_MODEL) ?? "",
    aiKeys: {
      mimo: !!getLocalAiKey("mimo"),
      anthropic: !!getLocalAiKey("anthropic"),
      openai: !!getLocalAiKey("openai"),
      openrouter: !!getLocalAiKey("openrouter"),
      deepseek: !!getLocalAiKey("deepseek"),
      gemini: !!getLocalAiKey("gemini"),
      custom: !!getLocalAiKey("custom"),
    },
    customBaseUrl: settingsStore.get("ai.custom.baseUrl") ?? getCustomBaseUrl(),
    customModel: settingsStore.get("ai.custom.model") ?? getCustomModel(),
  });
});

app.post("/api/settings", (req: Request, res: Response): void => {
  const body = req.body as Record<string, unknown>;

  // Save Alpaca paper keys
  if (body["alpacaPaperKeyId"] && body["alpacaPaperSecret"]) {
    settingsStore.setSecret(SETTINGS_KEYS.ALPACA_PAPER_KEY_ID, body["alpacaPaperKeyId"] as string);
    settingsStore.setSecret(SETTINGS_KEYS.ALPACA_PAPER_SECRET, body["alpacaPaperSecret"] as string);
  }

  // Save Alpaca live keys
  if (body["alpacaLiveKeyId"] && body["alpacaLiveSecret"]) {
    settingsStore.setSecret(SETTINGS_KEYS.ALPACA_LIVE_KEY_ID, body["alpacaLiveKeyId"] as string);
    settingsStore.setSecret(SETTINGS_KEYS.ALPACA_LIVE_SECRET, body["alpacaLiveSecret"] as string);
  }

  // AI keys (including custom/LM Studio)
  for (const provider of ["mimo", "anthropic", "openai", "deepseek", "gemini", "openrouter", "custom"]) {
    const key = body[`aiKey_${provider}`];
    if (typeof key === "string" && key.trim()) {
      settingsStore.setSecret(`${SETTINGS_KEYS.AI_KEY_PREFIX}${provider}`, key.trim());
    }
  }

  // MiMo config
  if (typeof body["mimoBaseUrl"] === "string") settingsStore.set(SETTINGS_KEYS.MIMO_BASE_URL, body["mimoBaseUrl"] as string);
  if (typeof body["mimoModel"] === "string") settingsStore.set(SETTINGS_KEYS.MIMO_MODEL, body["mimoModel"] as string);

  // Custom / LM Studio config
  if (typeof body["customBaseUrl"] === "string") settingsStore.set("ai.custom.baseUrl", body["customBaseUrl"] as string);
  if (typeof body["customModel"] === "string") settingsStore.set("ai.custom.model", body["customModel"] as string);

  // Risk profile
  if (typeof body["defaultRiskProfile"] === "string") settingsStore.set(SETTINGS_KEYS.DEFAULT_RISK_PROFILE, body["defaultRiskProfile"] as string);

  // Live toggle (with hard confirmation)
  if (typeof body["liveGloballyEnabled"] === "boolean") {
    if (body["liveGloballyEnabled"] && !body["confirmLive"]) {
      res.status(400).json({ error: "Must confirm live trading enablement with confirmLive: true" });
      return;
    }
    settingsStore.set(SETTINGS_KEYS.LIVE_GLOBALLY_ENABLED, String(body["liveGloballyEnabled"]));
  }

  res.json({ ok: true });
});

app.post("/api/settings/test-key", async (req: Request, res: Response): Promise<void> => {
  const { kind } = req.body as { kind?: string };
  if (!kind) { res.status(400).json({ error: "kind required" }); return; }

  if (kind === "alpaca_paper" || kind === "alpaca_live") {
    // REAL probe: hit Alpaca /account and report equity (read-only, no order).
    try {
      const paper = kind === "alpaca_paper";
      const keyId = settingsStore.getSecret(paper ? SETTINGS_KEYS.ALPACA_PAPER_KEY_ID : SETTINGS_KEYS.ALPACA_LIVE_KEY_ID) ?? (paper ? process.env["APCA_API_KEY_ID"] : undefined);
      const secret = settingsStore.getSecret(paper ? SETTINGS_KEYS.ALPACA_PAPER_SECRET : SETTINGS_KEYS.ALPACA_LIVE_SECRET) ?? (paper ? process.env["APCA_API_SECRET_KEY"] : undefined);
      if (!keyId || !secret) { res.json({ ok: false, detail: "No keys saved" }); return; }
      const probeKeys: AlpacaKeys = { keyId, secretKey: secret, mode: paper ? "paper" : "live" };
      const acct = await getAccount(probeKeys);
      res.json({ ok: true, detail: `Connected — ${paper ? "paper" : "LIVE"} equity $${Math.round(parseFloat(acct.equity)).toLocaleString()}, status ${acct.status}` });
    } catch (err) {
      res.json({ ok: false, detail: `Failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    return;
  }

  if (kind === "alpha_vantage") {
    try {
      const bars = await getDailyAdjusted("SPY", "compact");
      res.json({ ok: bars.length > 0, detail: bars.length > 0 ? `OK — fetched ${bars.length} SPY daily bars` : "No data (rate-limited or bad key)" });
    } catch (err) {
      res.json({ ok: false, detail: `Failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    return;
  }

  if (kind === "ai_all") {
    try {
      const providers: AiProvider[] = ["mimo", "anthropic", "openai", "gemini", "deepseek", "openrouter", "custom"];
      const results: string[] = [];
      let anyFailed = false;
      let testedCount = 0;
      for (const p of providers) {
        const apiKey = getLocalAiKey(p);
        if (apiKey) {
          testedCount++;
          const res = await testKey(p, apiKey);
          results.push(`${p}: ${res.ok ? "OK" : "FAIL"} - ${res.detail}`);
          if (!res.ok) anyFailed = true;
        }
      }
      if (testedCount === 0) {
        res.json({ ok: false, detail: "No AI keys saved" });
      } else {
        res.json({ ok: !anyFailed, detail: results.join(" | ") });
      }
    } catch (err) {
      res.json({ ok: false, detail: String(err) });
    }
    return;
  }
});

// Legacy single-strategy cycle
app.post("/api/cycle", async (_req: Request, res: Response) => res.json({ status: await runVolPremiumPaperCycle(keys, store, cfg) }));

app.get("/favicon.ico", (_req: Request, res: Response) => res.status(204).end());
app.get("/", (_req: Request, res: Response) => res.type("html").send(HTML.replace("__COCKPIT_TOKEN__", TOKEN)));

const server = app.listen(PORT, HOST, () => console.log(`Cockpit v3 → http://${HOST}:${PORT}  (mode=${keys.mode}${TOKEN ? ", token required" : ""})`));

// Optional autonomous scheduler: run all enabled bots on a cadence DURING market hours,
// serialized by the per-account lock. Paper-safe by default (live needs the per-bot +
// global gates). Off unless COCKPIT_SCHEDULER_MIN > 0. Manages open spreads so positions
// don't rot between manual clicks (assignment risk).
const schedulerMin = Number(process.env["COCKPIT_SCHEDULER_MIN"] ?? 15); // default ON at 15 min
let schedulerTimer: NodeJS.Timeout | null = null;
if (schedulerMin > 0) {
  console.log(`Scheduler ON: every ${schedulerMin} min during market hours (mode=${keys.mode}).`);
  schedulerTimer = setInterval(() => {
    if (!isMarketOpen("us_option", new Date())) return;
    void withLock(`sched:${keys.keyId}`, async () => {
      const results = await runAllBots(keys, store);
      if (results.length) console.log(`[scheduler] ${results.map((r) => `${r.name}: ${r.status}`).join(" | ")}`);
    });
  }, schedulerMin * 60_000);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (schedulerTimer) clearInterval(schedulerTimer);
    server.close();
    store.close();
    process.exit(0);
  });
}

const HTML = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI Trade Connect — Cockpit v3</title>
<style>
:root{--bg:#080b12;--bg2:#0d1220;--card:#121a2b;--card2:#16203400;--bd:#243049;--fg:#eaf1fb;--mut:#8aa0bd;--accent:#3aa0ff;--accent2:#7c5cff;--good:#22c98a;--bad:#ff5c6c;--warn:#ffb13a;--strong:#22c98a;--decaying:#ffb13a;--stale:#ff9f43;--weak:#ff5c6c}
*{box-sizing:border-box}html,body{margin:0}body{font:14px/1.55 system-ui,Segoe UI,Roboto,sans-serif;background:radial-gradient(1200px 600px at 80% -10%,#16224033,transparent),var(--bg);color:var(--fg);min-height:100vh}
.wrap{max-width:1200px;margin:0 auto;padding:22px}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
h1{font-size:20px;margin:0;letter-spacing:.2px;display:flex;align-items:center;gap:9px}
.badges{display:flex;gap:8px;align-items:center}
.badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:20px;font-size:12px;border:1px solid var(--bd);background:var(--bg2)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--good);box-shadow:0 0 8px var(--good)}
.dot.bad{background:var(--bad);box-shadow:0 0 8px var(--bad)}
.tabs{display:flex;gap:4px;margin:18px 0 14px;border-bottom:1px solid var(--bd);flex-wrap:wrap}
.tab{padding:9px 15px;cursor:pointer;color:var(--mut);border-bottom:2px solid transparent;font-weight:600;user-select:none}
.tab:hover{color:var(--fg)}.tab.on{color:var(--fg);border-bottom-color:var(--accent)}
.panel{display:none;animation:fade .25s ease}.panel.on{display:block}
@keyframes fade{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.row{display:flex;gap:14px;flex-wrap:wrap}
.card{background:linear-gradient(180deg,#16203433,var(--card));border:1px solid var(--bd);border-radius:14px;padding:16px;flex:1;min-width:210px}
.card.full{flex-basis:100%}
.k{color:var(--mut);font-size:11px;text-transform:uppercase;letter-spacing:.05em}
.v{font-size:23px;font-weight:700;margin-top:2px}.v.sm{font-size:18px}
.good{color:var(--good)}.bad{color:var(--bad)}.warn{color:var(--warn)}.mut{color:var(--mut)}
.q{cursor:help;color:var(--accent);font-size:10px;vertical-align:super;margin-left:1px}
button{background:linear-gradient(180deg,var(--accent),#2a78d8);color:#03101f;border:0;border-radius:9px;padding:9px 14px;font-weight:700;cursor:pointer;font-size:13px}
button:hover{filter:brightness(1.08)}button:disabled{opacity:.45;cursor:not-allowed;filter:none}
button.ghost{background:transparent;color:var(--fg);border:1px solid var(--bd)}
button.warnb{background:transparent;color:var(--warn);border:1px solid var(--warn)}
button.danger{background:transparent;color:var(--bad);border:1px solid var(--bad)}
button.sm{padding:5px 9px;font-size:12px;border-radius:7px}
table{width:100%;border-collapse:collapse;margin-top:6px}th,td{text-align:left;padding:8px 8px;border-bottom:1px solid var(--bd);font-size:13px}
th{color:var(--mut);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
canvas{width:100%;height:200px;display:block}
.note{color:var(--mut);font-size:12px;border-left:3px solid var(--bd);padding:2px 0 2px 12px;margin-top:10px}
.meter{height:12px;border-radius:7px;background:var(--bg2);border:1px solid var(--bd);overflow:hidden;margin-top:8px}
.meter>div{height:100%;background:linear-gradient(90deg,var(--good),var(--warn) 70%,var(--bad));transition:width .4s}
label{display:block;font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em;margin:10px 0 4px}
input,select,textarea{width:100%;background:var(--bg2);border:1px solid var(--bd);color:var(--fg);border-radius:8px;padding:9px 10px;font-size:14px;font-family:inherit}
input:focus,select:focus,textarea:focus{outline:1px solid var(--accent)}
textarea{resize:vertical;min-height:60px}
.pill{font-size:11px;padding:2px 8px;border-radius:20px;border:1px solid var(--bd);display:inline-block}
.pill.on{color:var(--good);border-color:#1c5}.pill.off{color:var(--mut)}
.pill.strong{color:var(--strong);border-color:var(--strong)}.pill.decaying{color:var(--decaying);border-color:var(--decaying)}
.pill.stale{color:var(--stale);border-color:var(--stale)}.pill.weak{color:var(--weak);border-color:var(--weak)}
.hd{font-size:15px;font-weight:700;margin:0 0 4px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px}
a{color:var(--accent)}
.progress{height:6px;border-radius:3px;background:var(--bg2);border:1px solid var(--bd);overflow:hidden;margin:10px 0}
.progress>div{height:100%;background:var(--accent);transition:width .3s;width:0%}
.chat-box{max-height:400px;overflow-y:auto;padding:10px;background:var(--bg2);border-radius:8px;border:1px solid var(--bd);margin-bottom:10px}
.chat-msg{margin:8px 0;padding:8px 12px;border-radius:8px;max-width:85%}
.chat-msg.user{background:var(--accent);color:#03101f;margin-left:auto;text-align:right}
.chat-msg.ai{background:var(--card);border:1px solid var(--bd)}
.tf-table{font-size:12px}.tf-table td,.tf-table th{padding:5px 6px}
.tf-table tr.pass td:first-child{border-left:3px solid var(--good)}
.tf-table tr.fail td:first-child{border-left:3px solid var(--bad)}
.multi-select{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}
.multi-select .chip{padding:4px 10px;border-radius:16px;border:1px solid var(--bd);cursor:pointer;font-size:12px;user-select:none}
.multi-select .chip.on{background:var(--accent);color:#03101f;border-color:var(--accent)}
.result-card{margin:14px 0;padding:16px;background:var(--card);border:1px solid var(--bd);border-radius:12px}
.result-card.winner{border-color:var(--good);box-shadow:0 0 12px rgba(34,201,138,.15)}
</style></head><body><div class="wrap">

<div class="top">
  <h1>🛰️ AI Trade Connect <span class="mut" style="font-weight:500">· Cockpit v3</span></h1>
  <div class="badges">
    <span class="badge" id="mode"><span class="dot" id="modedot"></span><span id="modetxt">…</span></span>
    <span class="badge" id="market">…</span>
    <button class="danger sm" id="kill" title="Disable every bot immediately">⏻ Kill all bots</button>
  </div>
</div>

<div class="tabs">
  <div class="tab on" data-t="overview">Overview</div>
  <div class="tab" data-t="lab">Backtest Lab</div>
  <div class="tab" data-t="bots">Bots</div>
  <div class="tab" data-t="journal">Journal</div>
  <div class="tab" data-t="chat">MiMo Chat</div>
  <div class="tab" data-t="settings">Settings</div>
  <div class="tab" data-t="guide">Guide</div>
</div>

<!-- OVERVIEW -->
<div class="panel on" id="overview">
  <div class="row">
    <div class="card"><div class="k">Paper account</div><div class="v" id="equity">…</div><div class="mut" id="cash"></div></div>
    <div class="card"><div class="k">Active bots</div><div class="v" id="botcount">…</div><div class="mut">each isolated · own stake</div></div>
    <div class="card"><div class="k">Account risk used <span class="q" title="How much of your account's risk budget is currently committed across ALL bots.">❓</span></div><div class="v sm" id="govtxt">…</div><div class="meter"><div id="govbar" style="width:0%"></div></div></div>
  </div>
  <div class="card full" style="margin-top:14px">
    <div class="row" style="justify-content:space-between;align-items:center"><div class="hd">Equity curve</div><button class="ghost sm" id="runall">▶ Run all bots once</button></div>
    <canvas id="chart" width="1100" height="200"></canvas>
    <div class="note" id="runmsg">A cycle manages open spreads or opens a new one when flat. Only trades during US market hours.</div>
  </div>
  <div class="card full" style="margin-top:14px">
    <div class="k">Backtest: options vol-premium, SPY, 2019–2026, after costs</div>
    <div class="row" style="margin-top:10px">
      <div><div class="k">Return (7yr)</div><div class="v good" id="e_ret">…</div></div>
      <div><div class="k">~Annualized</div><div class="v" id="e_ann">…</div></div>
      <div><div class="k">Max drawdown</div><div class="v bad" id="e_dd">…</div></div>
      <div><div class="k">Sharpe</div><div class="v" id="e_sh">…</div></div>
      <div><div class="k">Profit factor</div><div class="v" id="e_pf">…</div></div>
      <div><div class="k">Win rate</div><div class="v" id="e_wr">…</div></div>
    </div>
  </div>
  <div class="note">Backtest result, not a forecast. Paper-test first; size real money conservatively.</div>
</div>

<!-- BACKTEST LAB -->
<div class="panel" id="lab">
  <div class="card full">
    <div class="hd">Backtest Lab <span class="q" title="Run multi-strategy backtests across timeframes. The slicer runs ONE long backtest and slices the equity trail into trailing windows (1W/1M/3M/1Y/2Y/3Y/ALL).">❓</span></div>
    <div class="grid3" style="margin-top:12px">
      <div>
        <label>Asset class</label>
        <select id="lab_asset"><option value="equity">Equity</option><option value="crypto">Crypto</option><option value="option">Options (vol-premium)</option></select>
      </div>
      <div>
        <label>Interval</label>
        <select id="lab_interval"><option value="15min">15 min</option><option value="5min">5 min</option><option value="1day">1 day</option></select>
      </div>
      <div>
        <label>Risk profile</label>
        <select id="lab_risk"><option value="conservative">Conservative (default)</option><option value="aggressive">Aggressive</option></select>
      </div>
    </div>
    <div class="grid2" style="margin-top:8px">
      <div>
        <label>Start date</label>
        <input type="date" id="lab_start" value="2023-01-01">
      </div>
      <div>
        <label>End date</label>
        <input type="date" id="lab_end">
      </div>
    </div>
    <label>Symbols <span class="q" title="Click to toggle symbols from the curated universe, or type custom symbols separated by commas.">❓</span></label>
    <div class="multi-select" id="lab_symbols"></div>
    <input id="lab_custom_symbols" placeholder="Custom symbols (comma-separated)" style="margin-top:6px">
    <label>Strategies</label>
    <select id="lab_strat_mode"><option value="auto">Auto: test all + combinations</option><option value="select">Select specific strategies</option></select>
    <div id="lab_strat_select" style="display:none;margin-top:6px"><div class="multi-select" id="lab_strategies"></div></div>
    <label>Judge mode</label>
    <select id="lab_judge"><option value="gate">Gate (deterministic, default)</option><option value="ai">AI (MiMo, advisory only)</option><option value="both">Both (gate + AI annotation)</option></select>
    <div style="margin-top:14px"><button id="lab_run" style="width:100%">▶ Run backtest</button></div>
    <div class="progress" id="lab_progress" style="display:none"><div id="lab_progress_bar"></div></div>
    <div class="note" id="lab_status"></div>
  </div>
  <div id="lab_results"></div>
</div>

<!-- BOTS -->
<div class="panel" id="bots">
  <div class="row">
    <div class="card" style="flex:2;min-width:300px">
      <div class="hd" style="display:flex;justify-content:space-between;align-items:center">
        <span>Your bots</span>
        <button class="ghost sm" id="seed_picks">Load core watchlist</button>
      </div>
      <table id="bottbl"><thead><tr><th>Bot</th><th>Symbol</th><th>Mode</th><th>Stake</th><th>Open</th><th>P&L</th><th>State</th><th></th></tr></thead><tbody></tbody></table>
      <div class="note" id="botnote">No bots yet — create one on the right.</div>
    </div>
    <div class="card" style="flex:1;min-width:240px">
      <div class="hd">Create a bot</div>
      <label>Name</label><input id="f_name" placeholder="SPY Income" value="SPY Income">
      <label>Asset class</label>
      <select id="f_asset">
        <option value="option">Options — vol-premium</option>
        <option value="crypto">Crypto — directional</option>
        <option value="equity">Equities — directional</option>
      </select>
      <div class="grid2">
        <div><label>Symbol</label><input id="f_symbol" value="SPY"></div>
        <div><label>Stake (USD)</label><input id="f_stake" type="number" value="5000"></div>
      </div>
      <label>Mode</label>
      <select id="f_mode"><option value="directed">Directed — trade this symbol</option><option value="auto">Auto — test all strategies</option></select>
      <div style="margin-top:14px"><button id="create" style="width:100%">+ Create bot</button></div>
      <div class="note" id="createmsg">Only validated strategies can be created.</div>
    </div>
  </div>
</div>

<!-- JOURNAL -->
<div class="panel" id="journal">
  <div class="card full">
    <div class="hd">Trade journal</div>
    <table id="jtbl"><thead><tr><th>Opened</th><th>Bot</th><th>Symbol</th><th>Qty</th><th>Entry</th><th>Closed</th><th>P&L</th></tr></thead><tbody></tbody></table>
    <div class="note" id="jnote">No trades yet.</div>
  </div>
</div>

<!-- AI CHAT -->
<div class="panel" id="chat">
  <div class="card full">
    <div class="hd">AI Chat <span class="q" title="Talk to your AI analyst. Choose any configured provider. It never places orders — it only advises.">❓</span></div>
    <label>AI Provider</label>
    <select id="chat_provider">
      <option value="mimo">MiMo</option>
      <option value="anthropic">Anthropic (Claude)</option>
      <option value="openai">OpenAI (GPT)</option>
      <option value="openrouter">OpenRouter</option>
      <option value="deepseek">DeepSeek</option>
      <option value="gemini">Google Gemini</option>
      <option value="custom">Custom / LM Studio</option>
    </select>
    <div class="chat-box" id="chatbox"><div class="chat-msg ai">Hi! I'm your AI trading analyst. Choose a provider above, then ask about strategies, backtests, or market analysis.</div></div>
    <div class="grid2" style="gap:8px">
      <input id="chatinput" placeholder="Ask about your trading engine..." style="flex:1">
      <button id="chatsend" style="white-space:nowrap">Send</button>
    </div>
    <div class="mut" style="font-size:11px;margin-top:6px" id="chatcost"></div>
  </div>
</div>

<!-- SETTINGS -->
<div class="panel" id="settings">
  <div class="row">
    <div class="card" style="flex:1;min-width:300px">
      <div class="hd">Alpaca Broker</div>
      <label>Paper API Key ID</label><input id="s_paper_key" placeholder="••••" type="password">
      <label>Paper Secret Key</label><input id="s_paper_secret" placeholder="••••" type="password">
      <button class="ghost sm" id="s_paper_save" style="margin-top:8px">Save paper keys</button>
      <button class="ghost sm" id="s_paper_test" style="margin-top:4px">Test paper keys</button>
      <div class="note" id="s_paper_msg"></div>
      <hr style="border-color:var(--bd);margin:14px 0">
      <label>Live API Key ID</label><input id="s_live_key" placeholder="••••" type="password">
      <label>Live Secret Key</label><input id="s_live_secret" placeholder="••••" type="password">
      <button class="ghost sm" id="s_live_save" style="margin-top:8px">Save live keys</button>
      <div class="note">Live keys are saved but trading stays PAPER until explicitly enabled below.</div>
    </div>
    <div class="card" style="flex:1;min-width:300px">
      <div class="hd">AI Provider Keys</div>
      <label>MiMo API Key</label><input id="s_mimo_key" placeholder="••••" type="password">
      <label>MiMo Base URL</label><input id="s_mimo_url" placeholder="https://token-plan-sgp.xiaomimimo.com/v1">
      <label>MiMo Model</label><input id="s_mimo_model" placeholder="mimo-v2.5-pro">
      <label>Anthropic API Key</label><input id="s_anthropic_key" placeholder="••••" type="password">
      <label>OpenAI API Key</label><input id="s_openai_key" placeholder="••••" type="password">
      <label>OpenRouter API Key</label><input id="s_openrouter_key" placeholder="••••" type="password">
      <label>DeepSeek API Key</label><input id="s_deepseek_key" placeholder="••••" type="password">
      <label>Gemini API Key</label><input id="s_gemini_key" placeholder="••••" type="password">
      <hr style="border-color:var(--bd);margin:14px 0">
      <div class="hd" style="font-size:13px">Custom / LM Studio</div>
      <label>Custom API Key (optional)</label><input id="s_custom_key" placeholder="lm-studio (optional)" type="password">
      <label>Custom Base URL</label><input id="s_custom_url" placeholder="http://localhost:1234/v1">
      <label>Custom Model</label><input id="s_custom_model" placeholder="local-model">
      <button class="ghost sm" id="s_ai_save" style="margin-top:8px">Save AI keys</button>
      <button class="ghost sm" id="s_ai_test" style="margin-top:8px">Test AI keys</button>
      <div class="note" id="s_ai_msg"></div>
    </div>
    <div class="card" style="flex:1;min-width:300px">
      <div class="hd">Trading Mode</div>
      <div style="margin:12px 0">
        <div class="k">Global live trading</div>
        <div style="display:flex;align-items:center;gap:10px;margin-top:6px">
          <span class="pill off" id="s_live_status">PAPER only</span>
          <button class="warnb sm" id="s_enable_live">Enable live trading</button>
        </div>
      </div>
      <label>Default risk profile</label>
      <select id="s_risk_profile"><option value="conservative">Conservative (default)</option><option value="aggressive">Aggressive</option></select>
      <div class="note" style="margin-top:12px">⚠️ Live trading is OFF by default. Even when globally enabled, each bot must be individually toggled to live. Owner approval gates everything.</div>
    </div>
  </div>
</div>

<!-- GUIDE -->
<div class="panel" id="guide">
  <div class="card full">
    <div class="hd">Quick guide</div>
    <p><b>What this is.</b> A control panel for your local trading engine. Paper by default.</p>
    <p><b>Backtest Lab.</b> Pick assets + strategies → run → see per-timeframe results with verdict badges. The winner is highlighted.</p>
    <p><b>Auto-mode bots.</b> Create a bot in "Auto" mode → Arm it → the Lab picks the best strategy automatically.</p>
    <p><b>MiMo Chat.</b> Your AI analyst — ask about strategies, backtests, or market analysis. Advisory only.</p>
    <table><tbody>
      <tr><td><b>Verdict: strong</b></td><td>Passes ALL gate + recent (1M/3M) healthy. Tradeable.</td></tr>
      <tr><td><b>Verdict: decaying</b></td><td>Overall passes but recent windows negative. Caution.</td></tr>
      <tr><td><b>Verdict: stale</b></td><td>Older windows pass but recent/overall fail. Not tradeable.</td></tr>
      <tr><td><b>Verdict: weak</b></td><td>Overall fail. Not tradeable.</td></tr>
    </tbody></table>
    <div class="note">These are backtest results, not a forecast. Paper-test first.</div>
  </div>
</div>

</div>
<script>
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const TOKEN='__COCKPIT_TOKEN__';
async function j(u,o){o=o||{};if(TOKEN)o.headers=Object.assign({'x-cockpit-token':TOKEN},o.headers||{});const r=await fetch(u,o);return r.json()}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function money(n){return n==null?'—':(n<0?'-$':'$')+Math.abs(Number(n)).toLocaleString(undefined,{maximumFractionDigits:0})}
function pct(n){return n==null?'—':n.toFixed(1)+'%'}

// Tab switching
$$('.tab').forEach(t=>t.onclick=()=>{$$('.tab').forEach(x=>x.classList.remove('on'));$$('.panel').forEach(x=>x.classList.remove('on'));t.classList.add('on');$('#'+t.dataset.t).classList.add('on');
  if(t.dataset.t==='lab')loadLabSymbols();if(t.dataset.t==='settings')loadSettings();});

// Overview
async function load(){
  const s=await j('/api/status');
  $('#modetxt').textContent=s.mode==='live'?'LIVE':'PAPER';$('#modedot').className='dot'+(s.mode==='live'?' bad':'');
  $('#market').textContent=s.marketOpen?'● market open':'○ market closed';
  $('#equity').textContent=money(s.equity);$('#cash').textContent=s.cash!=null?money(s.cash)+' cash':'';
  $('#botcount').textContent=s.botCount;
  const g=s.governor;$('#govtxt').innerHTML=g.capUsd!=null?money(g.openRiskUsd)+' <span class=mut>/ '+money(g.capUsd)+'</span>':'—';
  $('#govbar').style.width=Math.min(100,g.utilizationPct??0)+'%';
  $('#e_ret').textContent='+'+s.edge.return7yrPct+'%';$('#e_ann').textContent='~'+s.edge.annualizedPct+'%/yr';
  $('#e_dd').textContent='-'+s.edge.maxDrawdownPct+'%';$('#e_sh').textContent=s.edge.sharpe;
  $('#e_pf').textContent=s.edge.profitFactor;$('#e_wr').textContent=s.edge.winRatePct+'%';
  drawChart(await j('/api/equity'));
  loadBots();loadJournal();
}

// Bots
async function loadBots(){
  const bots=await j('/api/bots');const tb=$('#bottbl tbody');tb.innerHTML='';
  $('#botnote').style.display=bots.length?'none':'block';
  for(const b of bots){const r=tb.insertRow();
    if(b.starred) r.style.background='#16203466';
    const armState=b.armState?(b.armState==='armed'?'<span class="pill strong">armed</span>':b.armState==='no_edge'?'<span class="pill weak">no edge</span>':'<span class="pill off">unarmed</span>'):'';  
    r.innerHTML='<td><b>'+(b.starred?'⭐ ':'')+esc(b.name)+'</b><div class=mut style="font-size:11px">'+esc(b.strategy)+(b.armedStrategy?' → '+esc(b.armedStrategy):'')+'</div></td><td>'+esc(b.symbol)+'</td><td>'+(b.mode==='auto'?'🤖 Auto':'🎯 Directed')+'</td><td>'+money(b.stakeUsd)+'</td><td>'+b.openPositions+'</td><td class="'+(b.realizedPnlUsd>0?'good':b.realizedPnlUsd<0?'bad':'mut')+'">'+money(b.realizedPnlUsd)+'</td>'+
      '<td>'+armState+' <span class="pill '+(b.enabled?'on':'off')+'">'+(b.enabled?'enabled':'paused')+'</span></td>'+
      '<td style="white-space:nowrap"><button class="ghost sm" onclick="runBot(\''+b.id+'\')">▶</button> '+(b.mode==='auto'?'<button class="ghost sm" onclick="armBot(\''+b.id+'\')">🔧 Arm</button> ':'')+'<button class="ghost sm" onclick="toggleBot(\''+b.id+'\')">'+(b.enabled?'⏸':'▶▶')+'</button> <button class="danger sm" onclick="delBot(\''+b.id+'\')">✕</button></td>';}
}

// Journal
async function loadJournal(){
  const tr=await j('/api/journal');const tb=$('#jtbl tbody');tb.innerHTML='';
  $('#jnote').style.display=tr.length?'none':'block';
  for(const t of tr){const r=tb.insertRow();const pnl=t.pnlUsd;
    r.innerHTML='<td>'+esc((t.openedAt||'').slice(0,16).replace('T',' '))+'</td><td class=mut>'+esc(t.strategy||'')+'</td><td>'+esc(t.symbol)+'</td><td>'+esc(t.qty)+'</td><td>$'+esc(t.entryPrice)+'</td><td>'+(t.closedAt?esc(t.closedAt.slice(0,16).replace('T',' ')):'<span class=mut>open</span>')+'</td><td class="'+(pnl>0?'good':pnl<0?'bad':'mut')+'">'+(pnl==null?'—':money(pnl))+'</td>';}
}

// Backtest Lab
async function loadLabSymbols(){
  const data=await j('/api/universe');const el=$('#lab_symbols');el.innerHTML='';
  const picks=new Set((data.coreWatchlist||[]).map(p=>p.symbol));
  // Core watchlist group first
  for(const p of (data.coreWatchlist||[])){
    const chip=document.createElement('span');chip.className='chip';chip.textContent='⭐ '+p.symbol;chip.dataset.sym=p.symbol;
    chip.title=p.strategyFit+' — '+p.caveat;
    chip.onclick=()=>chip.classList.toggle('on');el.appendChild(chip);
  }
  // Separator
  if(data.coreWatchlist?.length&&data.universe?.length){const sep=document.createElement('span');sep.style.cssText='width:1px;height:24px;background:#243049;margin:0 4px';el.appendChild(sep);}
  // Rest of universe (skip picks already shown)
  for(const u of (data.universe||[])){
    if(picks.has(u.symbol))continue;
    const chip=document.createElement('span');chip.className='chip';chip.textContent=u.symbol;chip.dataset.sym=u.symbol;
    chip.title=u.note;
    chip.onclick=()=>chip.classList.toggle('on');el.appendChild(chip);}
  // Set end date to today
  $('#lab_end').value=new Date().toISOString().slice(0,10);
  loadStrategies();
}
async function loadStrategies(){
  const strats=await j('/api/strategies');const el=$('#lab_strategies');el.innerHTML='';
  for(const s of strats){const chip=document.createElement('span');chip.className='chip';chip.textContent=s.name;chip.dataset.id=s.id;
    chip.onclick=()=>chip.classList.toggle('on');el.appendChild(chip);}
}
$('#lab_strat_mode').onchange=()=>{$('#lab_strat_select').style.display=$('#lab_strat_mode').value==='select'?'block':'none';};
$('#lab_run').onclick=async()=>{
  const symbols=[...$('#lab_symbols').querySelectorAll('.chip.on')].map(c=>c.dataset.sym);
  const custom=$('#lab_custom_symbols').value.split(',').map(s=>s.trim().toUpperCase()).filter(Boolean);
  symbols.push(...custom);
  if(!symbols.length){$('#lab_status').textContent='⛔ Select at least one symbol';return;}
  const stratMode=$('#lab_strat_mode').value;
  let strategies=stratMode==='auto'?'auto':[...$('#lab_strategies').querySelectorAll('.chip.on')].map(c=>c.dataset.id);
  if(stratMode==='select'&&(!Array.isArray(strategies)||!strategies.length)){$('#lab_status').textContent='⛔ Select at least one strategy';return;}
  const req={assetClass:$('#lab_asset').value,symbols,strategies,startISO:$('#lab_start').value+'T00:00:00Z',endISO:$('#lab_end').value+'T23:59:59Z',interval:$('#lab_interval').value,riskProfile:$('#lab_risk').value,judgeMode:$('#lab_judge').value};
  $('#lab_run').disabled=true;$('#lab_run').textContent='Running…';$('#lab_progress').style.display='block';$('#lab_status').textContent='Starting…';$('#lab_results').innerHTML='';
  const {jobId}=await j('/api/backtest',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(req)});
  pollJob(jobId);
};
async function pollJob(jobId){
  const iv=setInterval(async()=>{
    const job=await j('/api/backtest/'+jobId);
    if(job.progress){$('#lab_progress_bar').style.width=Math.round(job.progress.done/Math.max(1,job.progress.total)*100)+'%';$('#lab_status').textContent=job.progress.label;}
    if(job.state==='done'){clearInterval(iv);$('#lab_run').disabled=false;$('#lab_run').textContent='▶ Run backtest';$('#lab_progress').style.display='none';renderLabResults(job.result);}
    if(job.state==='error'){clearInterval(iv);$('#lab_run').disabled=false;$('#lab_run').textContent='▶ Run backtest';$('#lab_progress').style.display='none';$('#lab_status').textContent='⛔ '+job.error;}
  },800);
}
// ---- Comprehensive Backtest Lab results ----
let LAB=null,LAB_SORT={k:'ret',d:-1},LAB_SEL=0,LAB_TF='ALL';
window.labTrades=false;window.labCap=5000;
const SC=['#3aa0ff','#22c98a','#ffb13a','#ff5c6c','#7c5cff','#36d1dc','#ff9f43','#b388ff','#4dd0e1','#f48fb1'];
function aw(r){return (r.report.windows||[]).find(w=>w.timeframe==='ALL')||{};}
function renderLabResults(result){
  LAB=result;
  if(!result||!result.results||!result.results.length){$('#lab_results').innerHTML='<div class="note" style="border-left-color:var(--warn);color:var(--warn)">No results'+(result&&result.warnings&&result.warnings.length?': '+result.warnings.map(esc).join('; '):' (try a wider date range or different symbol)')+'</div>';return;}
  result.results.forEach((r,i)=>{r._color=SC[i%SC.length];if(r._vis===undefined)r._vis=true;});
  LAB_SEL=0;
  if(result.winner){const wi=result.results.findIndex(r=>r.symbol===result.winner.symbol&&r.strategy===result.winner.strategy);if(wi>=0)LAB_SEL=wi;}
  drawLab();
}
function drawLab(){
  const result=LAB;let html='';
  if(result.aiSuggestion){const a=result.aiSuggestion;
    html+='<div class="card full" style="border-color:var(--accent);margin:14px 0"><div class="hd" style="color:var(--accent)">⭐ AI Recommendation <span class=mut style="font-size:11px;font-weight:400">'+(a.source==='fallback'?'(gate-derived)':'(MiMo · '+esc(a.confidence)+')')+'</span></div><div style="font-size:15px;margin:6px 0">'+esc(a.recommendation)+'</div>'+(a.rationale?'<div class="note">'+esc(a.rationale)+'</div>':'')+'<div class="note" style="margin-top:6px">AI advises; the deterministic gate decides tradeability.</div></div>';}
  if(result.warnings&&result.warnings.length)html+='<div class="note" style="border-left-color:var(--warn);color:var(--warn)">⚠ '+result.warnings.slice(0,6).map(esc).join(' · ')+'</div>';
  html+='<div class="card full" style="margin-top:14px"><div class="row" style="justify-content:space-between;align-items:center"><div class="hd">Equity curves <span class=mut style="font-size:11px">(% return · click legend to toggle)</span></div><div>'+['1M','3M','1Y','ALL'].map(function(t){return '<button class="ghost sm" style="'+(LAB_TF===t?'border-color:var(--accent);color:var(--accent)':'')+'" onclick="labTf(\''+t+'\')">'+t+'</button>';}).join(' ')+'</div></div><canvas id="lab_chart" width="1100" height="240"></canvas><div id="lab_legend" style="display:flex;flex-wrap:wrap;gap:12px;margin-top:8px;font-size:12px"></div></div>';
  html+='<div class="card full" style="margin-top:14px"><div class="hd">Strategy comparison — '+esc(result.results[0].symbol)+' <span class=mut style="font-size:11px">(click a row for detail · click a header to sort)</span></div>'+cmpTable(result)+'</div>';
  html+='<div id="lab_detail"></div>';
  $('#lab_results').innerHTML=html;
  drawOverlay();renderLegend();renderDetail();
}
function cmpTable(result){
  const cols=[['strat','Strategy'],['ret','Return(ALL)'],['pf','PF'],['dd','MaxDD'],['sharpe','Sharpe'],['tr','Trades'],['mc','MC>0%'],['gate','Gate'],['verdict','Verdict']];
  const rows=result.results.map(function(r,i){const a=aw(r);return {r:r,i:i,strat:r.strategy,ret:a.returnPct==null?-1e9:a.returnPct,pf:a.profitFactor==null?-1:a.profitFactor,dd:a.maxDrawdownPct==null?1e9:a.maxDrawdownPct,sharpe:a.sharpe==null?-1e9:a.sharpe,tr:a.tradeCount||0,mc:r.monteCarlo.pctAboveWater,gate:r.gateVerdict.pass?1:0,verdict:r.report.verdict};});
  rows.sort(function(a,b){const k=LAB_SORT.k;if(k==='strat'||k==='verdict')return LAB_SORT.d*String(a[k]).localeCompare(String(b[k]));return LAB_SORT.d*((a[k]||0)-(b[k]||0));});
  let h='<table style="font-size:13px"><thead><tr>';
  for(const c of cols)h+='<th style="cursor:pointer" onclick="labSort(\''+c[0]+'\')">'+c[1]+(LAB_SORT.k===c[0]?(LAB_SORT.d<0?' ▼':' ▲'):'')+'</th>';
  h+='</tr></thead><tbody>';
  for(const row of rows){const r=row.r;const a=aw(r);const sel=row.i===LAB_SEL;const win=LAB.winner&&r.symbol===LAB.winner.symbol&&r.strategy===LAB.winner.strategy;
    h+='<tr style="cursor:pointer;'+(sel?'background:#16203466':'')+'" onclick="labSelect('+row.i+')">'+
      '<td><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:'+r._color+';margin-right:6px"></span>'+(win?'🏆 ':'')+esc(r.strategy)+(r.error?' <span class=bad>(err)</span>':'')+'</td>'+
      '<td class="'+((a.returnPct||0)>=0?'good':'bad')+'">'+pct(a.returnPct)+'</td>'+
      '<td>'+(a.profitFactor==null?'—':a.profitFactor.toFixed(2))+'</td>'+
      '<td>'+pct(a.maxDrawdownPct)+'</td>'+
      '<td>'+(a.sharpe==null?'—':a.sharpe.toFixed(2))+'</td>'+
      '<td>'+(a.tradeCount||0)+'</td>'+
      '<td>'+r.monteCarlo.pctAboveWater+'%</td>'+
      '<td class="'+(r.gateVerdict.pass?'good':'bad')+'">'+(r.gateVerdict.pass?'PASS':'FAIL')+'</td>'+
      '<td><span class="pill '+esc(r.report.verdict)+'">'+esc(r.report.verdict)+'</span></td></tr>';
  }
  return h+'</tbody></table>';
}
function renderDetail(){
  const r=LAB.results[LAB_SEL];if(!r){$('#lab_detail').innerHTML='';return;}
  let h='<div class="card full" style="margin-top:14px;border-color:'+r._color+'66">';
  h+='<div class="hd"><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:'+r._color+';margin-right:6px"></span>'+esc(r.strategy)+' — '+esc(r.symbol)+' <span class="pill '+esc(r.report.verdict)+'">'+esc(r.report.verdict)+'</span></div>';
  if(r.error){$('#lab_detail').innerHTML=h+'<div class="note" style="border-left-color:var(--bad);color:var(--bad)">'+esc(r.error)+'</div></div>';return;}
  if(r.gateVerdict.reasons&&r.gateVerdict.reasons.length)h+='<div class="note">Gate: '+r.gateVerdict.reasons.map(esc).join('; ')+'</div>';
  h+='<div class="k" style="margin-top:10px">Performance by relative period <span class="q" title="The same backtest sliced into trailing windows ending now. Shows whether the edge works RECENTLY (1W/1M/3M) vs only long ago.">❓</span></div>';
  h+='<table class="tf-table"><thead><tr><th>Window</th><th>Return</th><th>Trades</th><th>Win%</th><th>PF</th><th>MaxDD</th><th>Sharpe</th><th>OK</th></tr></thead><tbody>';
  for(const w of r.report.windows)h+='<tr class="'+(w.pass?'pass':'fail')+'"><td>'+w.timeframe+'</td><td class="'+(w.returnPct>=0?'good':'bad')+'">'+pct(w.returnPct)+'</td><td>'+w.tradeCount+'</td><td>'+pct(w.winRatePct)+'</td><td>'+(w.profitFactor==null?'—':w.profitFactor.toFixed(2))+'</td><td>'+pct(w.maxDrawdownPct)+'</td><td>'+(w.sharpe==null?'—':w.sharpe.toFixed(2))+'</td><td>'+(w.pass?'✅':'❌')+'</td></tr>';
  h+='</tbody></table>';
  h+=forecastHtml(r);
  const nt=r.trades?r.trades.length:0;
  h+='<div style="margin-top:10px"><button class="ghost sm" onclick="window.labTrades=!window.labTrades;renderDetail()">'+(window.labTrades?'▾ Hide':'▸ Show')+' '+nt+' trades</button> <button class="sm" onclick="labCreateBot('+LAB_SEL+')">+ Create a bot from this</button> <span class=mut id="lab_botmsg"></span></div>';
  if(window.labTrades&&nt)h+=tradesTable(r);
  $('#lab_detail').innerHTML=h+'</div>';
  labForecast();
}
function forecastHtml(r){return '<div class="k" style="margin-top:12px">Profit projection <span class="q" title="Projection from PAST backtest trades over a window like this one. NOT a guarantee — markets change. Monte-Carlo reshuffles trade order to show the luck range.">❓</span></div>'+
  '<div class="row" style="align-items:flex-end;gap:14px;margin-top:4px"><div style="max-width:150px"><label style="margin:0">Capital ($)</label><input id="lab_cap" type="number" value="'+(window.labCap||5000)+'" oninput="labForecast()"></div>'+
  '<div><div class=k>Backtest pace</div><div class="v sm" id="fc_pace">—</div></div><div><div class=k>Median (MC)</div><div class="v sm" id="fc_med">—</div></div>'+
  '<div><div class=k>Unlucky 5%</div><div class="v sm bad" id="fc_p5">—</div></div><div><div class=k>Lucky 95%</div><div class="v sm good" id="fc_p95">—</div></div></div><div class="note" id="fc_note"></div>';}
window.labForecast=function(){const r=LAB.results[LAB_SEL];if(!r)return;const el=document.getElementById('lab_cap');const cap=el?+el.value||0:window.labCap;window.labCap=cap;const a=aw(r),mc=r.monteCarlo;
  const set=function(id,ret){const e=document.getElementById(id);if(e)e.textContent=money(cap*(1+(ret||0)/100));};
  set('fc_pace',a.returnPct);set('fc_med',mc.p50ReturnPct);set('fc_p5',mc.p5ReturnPct);set('fc_p95',mc.p95ReturnPct);
  const n=document.getElementById('fc_note');if(n)n.textContent='Over a period like this backtest of '+r.symbol+'. '+mc.pctAboveWater+'% of trade-order reshuffles ended profitable. Past performance is NOT a guarantee.';};
function tradesTable(r){let h='<table style="font-size:12px;margin-top:6px"><thead><tr><th>#</th><th>Entry</th><th>Exit</th><th>P&L</th><th>Reason</th></tr></thead><tbody>';
  r.trades.slice(-80).reverse().forEach(function(t,i){const entry=t.entryDate||(t.entryIndex!=null?'bar '+t.entryIndex:'—');const exit=t.exitDate||(t.exitIndex!=null?'bar '+t.exitIndex:'—');const pnl=t.pnlUsd;const reason=t.exitReason||t.reason||'';
    h+='<tr><td>'+(i+1)+'</td><td>'+esc(String(entry).slice(0,16))+'</td><td>'+esc(String(exit).slice(0,16))+'</td><td class="'+(pnl>0?'good':pnl<0?'bad':'mut')+'">'+(pnl==null?'—':money(pnl))+'</td><td class=mut>'+esc(reason)+'</td></tr>';});
  return h+'</tbody></table>';}
function tfCutoff(tf){if(tf==='ALL')return null;const d=new Date();d.setMonth(d.getMonth()-({'1M':1,'3M':3,'1Y':12}[tf]||0));return d.toISOString().slice(0,10);}
function drawOverlay(){const cv=document.getElementById('lab_chart');if(!cv)return;const x=cv.getContext('2d');const W=cv.width,H=cv.height,pad=10;x.clearRect(0,0,W,H);
  const cutoff=tfCutoff(LAB_TF);
  const series=LAB.results.filter(function(r){return r._vis&&r.equityCurve&&r.equityCurve.length>1;}).map(function(r){let pts=r.equityCurve;if(cutoff){const f=pts.filter(function(p){return p.t>=cutoff;});if(f.length>1)pts=f;}const base=pts[0].equity||1;return {color:r._color,sel:LAB.results.indexOf(r)===LAB_SEL,pts:pts.map(function(p){return (p.equity/base-1)*100;})};});
  if(!series.length){x.fillStyle='#8aa0bd';x.font='13px system-ui';x.fillText('No visible curves',12,H/2);return;}
  let mn=Infinity,mx=-Infinity;series.forEach(function(s){s.pts.forEach(function(v){if(v<mn)mn=v;if(v>mx)mx=v;});});if(mn===mx){mn-=1;mx+=1;}const rng=mx-mn;const py=function(v){return H-pad-(v-mn)/rng*(H-2*pad);};
  x.strokeStyle='#243049';x.lineWidth=1;x.beginPath();x.moveTo(pad,py(0));x.lineTo(W-pad,py(0));x.stroke();
  x.fillStyle='#8aa0bd';x.font='10px system-ui';x.fillText('0%',2,py(0)-2);x.fillText(mx.toFixed(0)+'%',2,pad+8);x.fillText(mn.toFixed(0)+'%',2,H-pad);
  series.forEach(function(s){const n=s.pts.length;const px=function(i){return pad+i/Math.max(1,n-1)*(W-2*pad);};x.beginPath();x.strokeStyle=s.color;x.lineWidth=s.sel?2.6:1.3;x.globalAlpha=s.sel?1:0.65;s.pts.forEach(function(v,i){i?x.lineTo(px(i),py(v)):x.moveTo(px(i),py(v));});x.stroke();x.globalAlpha=1;});}
function renderLegend(){const el=document.getElementById('lab_legend');if(!el)return;el.innerHTML=LAB.results.map(function(r,i){return '<span style="cursor:pointer;opacity:'+(r._vis?1:0.35)+'" onclick="labLegendToggle('+i+')"><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:'+r._color+';margin-right:5px"></span>'+esc(r.strategy)+'</span>';}).join('');}
window.labSort=function(k){if(LAB_SORT.k===k)LAB_SORT.d*=-1;else{LAB_SORT.k=k;LAB_SORT.d=(k==='strat'||k==='verdict')?1:-1;}drawLab();};
window.labSelect=function(i){LAB_SEL=i;drawLab();};
window.labTf=function(t){LAB_TF=t;drawOverlay();};
window.labLegendToggle=function(i){LAB.results[i]._vis=!LAB.results[i]._vis;drawOverlay();renderLegend();};
window.labCreateBot=async function(i){const r=LAB.results[i];const ac=LAB.request.assetClass;const body={name:r.strategy+' '+r.symbol,symbol:r.symbol,stakeUsd:window.labCap||5000,assetClass:ac,strategy:ac==='option'?'vol_premium':r.strategy,mode:'directed'};const res=await j('/api/bots',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const m=document.getElementById('lab_botmsg');if(m)m.textContent=res.error?('⛔ '+res.error):('✅ created bot — see Bots tab');};

// MiMo Chat
const chatHistory=[];
$('#chatinput').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();sendChat();}};
$('#chatsend').onclick=sendChat;
async function sendChat(){
  const input=$('#chatinput');const msg=input.value.trim();if(!msg)return;
  input.value='';chatHistory.push({role:'user',content:msg});
  const box=$('#chatbox');
  box.innerHTML+='<div class="chat-msg user">'+esc(msg)+'</div>';
  box.innerHTML+='<div class="chat-msg ai" id="typing">Thinking…</div>';
  box.scrollTop=box.scrollHeight;
  try{
    const chatProvider=$('#chat_provider').value;
    const r=await j('/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({messages:chatHistory,provider:chatProvider})});
    chatHistory.push({role:'assistant',content:r.content});
    const t=$('#typing');if(t){t.id='';t.textContent=r.content;}
    $('#chatcost').textContent='Tokens: '+(r.tokensIn||0)+' in / '+(r.tokensOut||0)+' out • Cost: $'+(r.costUsd||0).toFixed(4);
  }catch(err){
    const t=$('#typing');if(t){t.id='';t.textContent='⛔ Error: '+(err.message||'Failed');}
  }
  box.scrollTop=box.scrollHeight;
}

// Settings
async function loadSettings(){
  const s=await j('/api/settings');
  if(s.alpacaPaper.keyIdMasked)$('#s_paper_key').placeholder=s.alpacaPaper.keyIdMasked;
  if(s.alpacaLive.keyIdMasked)$('#s_live_key').placeholder=s.alpacaLive.keyIdMasked;
  if(s.mimoBaseUrl)$('#s_mimo_url').value=s.mimoBaseUrl;
  if(s.mimoModel)$('#s_mimo_model').value=s.mimoModel;
  if(s.customBaseUrl)$('#s_custom_url').value=s.customBaseUrl;
  if(s.customModel)$('#s_custom_model').value=s.customModel;
  $('#s_live_status').textContent=s.liveGloballyEnabled?'LIVE enabled':'PAPER only';
  $('#s_live_status').className='pill '+(s.liveGloballyEnabled?'on':'off');
  $('#s_risk_profile').value=s.defaultRiskProfile||'conservative';
}
$('#s_paper_save').onclick=async()=>{
  const keyId=$('#s_paper_key').value;const secret=$('#s_paper_secret').value;
  if(!keyId||!secret){$('#s_paper_msg').textContent='⛔ Both fields required';return;}
  await j('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({alpacaPaperKeyId:keyId,alpacaPaperSecret:secret})});
  $('#s_paper_key').value='';$('#s_paper_secret').value='';$('#s_paper_msg').textContent='✅ Paper keys saved';loadSettings();
};
$('#s_paper_test').onclick=async()=>{const r=await j('/api/settings/test-key',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({kind:'alpaca_paper'})});$('#s_paper_msg').textContent=r.ok?'✅ '+r.detail:'⛔ '+r.detail;};
$('#s_live_save').onclick=async()=>{
  const keyId=$('#s_live_key').value;const secret=$('#s_live_secret').value;
  if(!keyId||!secret){return;}
  await j('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({alpacaLiveKeyId:keyId,alpacaLiveSecret:secret})});
  $('#s_live_key').value='';$('#s_live_secret').value='';loadSettings();
};
$('#s_ai_save').onclick=async()=>{
  const body={};
  if($('#s_mimo_key').value)body.aiKey_mimo=$('#s_mimo_key').value;
  if($('#s_anthropic_key').value)body.aiKey_anthropic=$('#s_anthropic_key').value;
  if($('#s_openai_key').value)body.aiKey_openai=$('#s_openai_key').value;
  if($('#s_openrouter_key').value)body.aiKey_openrouter=$('#s_openrouter_key').value;
  if($('#s_deepseek_key').value)body.aiKey_deepseek=$('#s_deepseek_key').value;
  if($('#s_gemini_key').value)body.aiKey_gemini=$('#s_gemini_key').value;
  if($('#s_custom_key').value)body.aiKey_custom=$('#s_custom_key').value;
  body.mimoBaseUrl=$('#s_mimo_url').value;body.mimoModel=$('#s_mimo_model').value;
  body.customBaseUrl=$('#s_custom_url').value;body.customModel=$('#s_custom_model').value;
  await j('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  $('#s_ai_msg').textContent='✅ AI keys saved';
};
$('#s_ai_test').onclick=async()=>{
  $('#s_ai_test').disabled=true;$('#s_ai_test').textContent='Testing...';
  const r=await j('/api/settings/test-key',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({kind:'ai_all'})});
  $('#s_ai_msg').textContent=r.ok?'✅ '+r.detail:'⛔ '+r.detail;
  $('#s_ai_test').disabled=false;$('#s_ai_test').textContent='Test AI keys';
};
$('#s_enable_live').onclick=async()=>{
  if(!confirm('⚠️ Enable LIVE trading globally?\n\nThis allows individual bots to be toggled to live mode. Each bot must still be individually enabled.'))return;
  if(!confirm('Are you SURE? This is a real money risk.'))return;
  await j('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({liveGloballyEnabled:true,confirmLive:true})});
  loadSettings();
};

// Chart drawing
function drawChart(c){const cv=$('#chart'),x=cv.getContext('2d');const W=cv.width,H=cv.height;x.clearRect(0,0,W,H);
  if(!c||c.length<2){x.fillStyle='#8aa0bd';x.font='13px system-ui';x.fillText('No equity history yet — run a cycle.',12,H/2);return;}
  drawCurve(cv,c);}
function drawCurve(cv,data){
  const x=cv.getContext('2d');const W=cv.width,H=cv.height;x.clearRect(0,0,W,H);
  if(!data||data.length<2)return;
  const ys=data.map(p=>p.equity),mn=Math.min(...ys),mx=Math.max(...ys),pad=8,rng=(mx-mn)||1;
  const px=i=>pad+i/(data.length-1)*(W-2*pad),py=v=>H-pad-(v-mn)/rng*(H-2*pad);
  const grad=x.createLinearGradient(0,0,0,H);grad.addColorStop(0,'#3aa0ff55');grad.addColorStop(1,'#3aa0ff00');
  x.beginPath();x.moveTo(px(0),py(ys[0]));data.forEach((p,i)=>x.lineTo(px(i),py(p.equity)));
  x.lineTo(px(data.length-1),H-pad);x.lineTo(px(0),H-pad);x.closePath();x.fillStyle=grad;x.fill();
  x.beginPath();x.strokeStyle='#3aa0ff';x.lineWidth=2;data.forEach((p,i)=>i?x.lineTo(px(i),py(p.equity)):x.moveTo(px(i),py(p.equity)));x.stroke();
}

// Actions
window.runBot=async id=>{const r=await j('/api/bots/'+id+'/cycle',{method:'POST'});$('#runmsg').textContent=r.name+': '+r.status;load();};
window.toggleBot=async id=>{await j('/api/bots/'+id+'/toggle',{method:'POST'});loadBots();};
window.delBot=async id=>{if(confirm('Delete this bot?')){await j('/api/bots/'+id,{method:'DELETE'});loadBots();}};
window.armBot=async id=>{$('#runmsg').textContent='Arming bot… (running backtests)';const r=await j('/api/bots/'+id+'/arm',{method:'POST'});$('#runmsg').textContent='Arm result: '+r.reason;loadBots();};
$('#runall').onclick=async e=>{e.target.disabled=true;e.target.textContent='running…';const r=await j('/api/bots/cycle-all',{method:'POST'});$('#runmsg').textContent=r.results.length?r.results.map(x=>x.name+': '+x.status).join('  |  '):'No enabled bots to run.';e.target.disabled=false;e.target.textContent='▶ Run all bots once';load();};
$('#kill').onclick=async()=>{if(confirm('Disable ALL bots now?')){await j('/api/bots/kill',{method:'POST'});load();}};
const sdBtn=$('#seed_picks');if(sdBtn){sdBtn.onclick=async()=>{if(!confirm('Load the core watchlist? This will backtest standard conservative and aggressive option bots for the major ETFs using cached data. It takes about 10 seconds.'))return;sdBtn.disabled=true;sdBtn.textContent='Loading...';const r=await j('/api/picks/seed',{method:'POST'});sdBtn.disabled=false;sdBtn.textContent='Load core watchlist';alert(r.ok?('Created '+r.created+' bots.\\nLogs:\\n'+r.logs.join('\\n')):r.error);loadBots();};}
$('#create').onclick=async()=>{
  const body={name:$('#f_name').value,symbol:$('#f_symbol').value,stakeUsd:+$('#f_stake').value,assetClass:$('#f_asset').value,mode:$('#f_mode').value,strategy:$('#f_asset').value==='option'?'vol_premium':'equity_orb'};
  const r=await j('/api/bots',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  $('#createmsg').textContent=r.error?'⛔ '+r.error:'✅ created '+r.name;if(!r.error)loadBots();
};
load();setInterval(load,30000);
</script></body></html>`;