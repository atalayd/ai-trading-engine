// The cockpit's HTTP API and page, as an Express app. The entry script decides
// demo or paper mode and passes everything in, so tests can build the same app
// around an in-memory store.
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Store, BotRow } from "../lib/storage/sqliteStore.js";
import { SETTINGS_KEYS, type SettingsStore } from "../lib/storage/settingsStore.js";
import type { Broker } from "../lib/engine/broker.js";
import type { SimulatedBroker } from "../lib/demo/simulatedBroker.js";
import { getDailyAdjusted } from "../lib/data/alphaVantage.js";
import { runBotCycle, runAllBots, accountOpenRiskUsd, VALIDATED_STRATEGIES } from "../lib/engine/botsEngine.js";
import { GOVERNOR_MAX_ACCOUNT_RISK_FRACTION } from "../lib/engine/volPremiumLive.js";
import { AGGRESSIVE_LIMITS, CONSERVATIVE_LIMITS } from "../lib/engine/riskEngine.js";
import { isMarketOpen } from "../lib/engine/brokerConstraints.js";
import { armBot } from "../lib/engine/autoMode.js";
import { runLab, type LabRequest, type LabResult } from "../lib/engine/backtest/lab.js";
import { DEFAULT_GATE, type GateThresholds } from "../lib/engine/backtest/promotionGate.js";
import { getAllStrategies, VOL_PREMIUM_STRATEGY_ID } from "../lib/engine/strategies/registry.js";
import { getUniverse, CORE_WATCHLIST } from "../lib/engine/universe.js";
import { askAi, getLocalAiKey } from "../lib/engine/ai/localLlm.js";
import { testKey, type AiProvider } from "../lib/llm.js";
import { seedPicks } from "../scripts/seedPicks.js";
import { isSyntheticSymbol, prepareSyntheticData, recordSimEquity, runSimulatedDay, syntheticOnlyError } from "../lib/demo/demoMode.js";
import { SYNTHETIC_COIN, SYNTHETIC_STOCK } from "../lib/demo/syntheticMarket.js";
import { errorMessage } from "../lib/errors.js";
import { demoChatReply } from "./demoChat.js";
import type { IncludedResults } from "./includedResults.js";

export type CockpitMode = "demo" | "paper";

export type CockpitContext = {
  mode: CockpitMode;
  store: Store;
  settings: SettingsStore;
  /** Null when paper keys are set but the account could not be reached. */
  broker: Broker | null;
  /** The simulated account, in demo mode only. */
  sim: SimulatedBroker | null;
  connectionNote: string;
  /** Guards state-changing requests against other sites. Not an account credential. */
  token: string;
  publicDir: string;
  included: IncludedResults | null;
  env?: Record<string, string | undefined>;
};

const AI_PROVIDERS = ["anthropic", "openai", "gemini", "openrouter", "deepseek", "mimo", "custom"] as const satisfies readonly AiProvider[];
const CUSTOM_BASE_URL = "ai.custom.baseUrl";
const CUSTOM_MODEL = "ai.custom.model";

type Job = {
  state: "queued" | "running" | "done" | "error";
  progress: { done: number; total: number; label: string };
  result: (LabResult & { synthetic: boolean; gate: GateThresholds }) | null;
  error: string | null;
  startedAt: number;
};

// Bot form errors are shown to the user as they are, so they read as sentences.
const BudgetSchema = z.coerce.number({ invalid_type_error: "Enter the budget as a number of dollars." })
  .min(100, "The budget has to be at least $100.")
  .max(10_000_000, "The budget can be at most $10,000,000.");

const CreateBotSchema = z.object({
  name: z.string().trim().min(1, "Give the bot a name.").max(40, "Keep the name to 40 characters or fewer."),
  symbol: z.string().trim().regex(/^[A-Za-z0-9./-]{1,12}$/, "Enter a ticker such as SPY."),
  stakeUsd: BudgetSchema,
  strategy: z.string().default(VOL_PREMIUM_STRATEGY_ID),
  assetClass: z.literal("option").default("option"),
  mode: z.enum(["directed", "auto"]).default("directed"),
  riskProfile: z.enum(["conservative", "aggressive"]).optional(),
});

const UpdateBotSchema = z.object({
  stakeUsd: BudgetSchema.optional(),
  riskProfile: z.enum(["conservative", "aggressive"]).optional(),
}).refine((b) => b.stakeUsd != null || b.riskProfile != null, "Change the budget or the risk profile.");

const iso = z.string().datetime();
const LabSchema = z.object({
  assetClass: z.enum(["option", "equity", "crypto"]),
  symbols: z.array(z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z0-9./-]{1,16}$/))).nonempty().max(20),
  strategies: z.union([z.literal("auto"), z.array(z.string().min(1)).nonempty()]).default("auto"),
  startISO: iso,
  endISO: iso,
  interval: z.enum(["5min", "15min", "1day"]).default("15min"),
  extendedHours: z.boolean().default(false),
  riskProfile: z.enum(["aggressive", "conservative"]).default("conservative"),
  judgeMode: z.enum(["gate", "ai", "both"]).default("gate"),
}).refine((r) => Date.parse(r.startISO) <= Date.parse(r.endISO));

const ChatSchema = z.object({
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) })).min(1).max(40),
  provider: z.enum(AI_PROVIDERS).default("mimo"),
  model: z.string().max(100).optional(),
});

function zodMessage(err: z.ZodError): string {
  return [...new Set(err.issues.map((i) => i.message))].join(" ");
}

export function createCockpitApp(ctx: CockpitContext): Express {
  const { store, settings } = ctx;
  const env = ctx.env ?? process.env;
  const dataConfigured = (): boolean => !!env["ALPHA_VANTAGE_API_KEY"]?.trim();
  const page = readFileSync(join(ctx.publicDir, "index.html"), "utf8").replace("__COCKPIT_TOKEN__", ctx.token);
  const jobs = new Map<string, Job>();

  const app = express();
  app.disable("x-powered-by");

  // Only answer requests addressed to this machine's own port, so a web page
  // cannot reach the API through a DNS trick.
  app.use((req, res, next) => {
    const port = req.socket.localPort;
    const host = req.get("host") ?? "";
    const origin = req.get("origin");
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(host) || (origin && origin !== `http://${host}`)) {
      res.status(403).json({ error: "Use the local dashboard address." });
      return;
    }
    res.set("Cache-Control", "no-store");
    res.set("X-Frame-Options", "DENY");
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  app.use((req: Request, res: Response, next: NextFunction): void => {
    if (req.method === "GET" || req.method === "HEAD") { next(); return; }
    const sent = Buffer.from(req.get("x-cockpit-token") ?? "");
    const expected = Buffer.from(ctx.token);
    if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) { res.status(401).json({ error: "unauthorized" }); return; }
    next();
  });

  const enrichBot = (b: BotRow): Record<string, unknown> => {
    const trades = store.listTrades(b.id);
    return {
      ...b,
      lastBacktestJson: undefined,
      openPositions: trades.filter((t) => t.closedAt == null).length,
      closedTrades: trades.filter((t) => t.closedAt != null).length,
      realizedPnlUsd: Math.round(trades.reduce((s, t) => s + (t.pnlUsd ?? 0), 0)),
      riskProfile: b.riskProfile ?? "conservative",
      armedStrategy: b.armedStrategy ?? null,
      armState: b.armState ?? (b.mode === "auto" ? "unarmed" : null),
    };
  };

  const governor = (): { equity: number | null; openRiskUsd: number; capUsd: number | null; utilizationPct: number | null } => {
    const curve = store.getEquityCurve();
    const equity = curve.length ? curve[curve.length - 1]!.equity : null;
    const openRiskUsd = Math.round(accountOpenRiskUsd(store));
    // Each bot stops opening trades at its profile's share of account equity, so show
    // the highest cap among the running bots (or all bots when none is running).
    const bots = store.listBots();
    const active = bots.some((b) => b.enabled === 1) ? bots.filter((b) => b.enabled === 1) : bots;
    const fraction = Math.min(
      GOVERNOR_MAX_ACCOUNT_RISK_FRACTION,
      Math.max(CONSERVATIVE_LIMITS.maxAggregateRiskFraction, ...active.map((b) => (b.riskProfile === "aggressive" ? AGGRESSIVE_LIMITS : CONSERVATIVE_LIMITS).maxAggregateRiskFraction)),
    );
    const capUsd = equity != null ? Math.round(equity * fraction) : null;
    const utilizationPct = capUsd && capUsd > 0 ? Math.round((openRiskUsd / capUsd) * 100) : null;
    return { equity, openRiskUsd, capUsd, utilizationPct };
  };

  const aiReady = (provider: AiProvider): boolean =>
    provider === "custom"
      ? !!(settings.get(CUSTOM_BASE_URL) || env["CUSTOM_LLM_BASE_URL"])
      : !!getLocalAiKey(provider);

  const needBroker = (res: Response): Broker | null => {
    if (!ctx.broker) res.status(409).json({ error: ctx.connectionNote });
    return ctx.broker;
  };

  /** Synthetic symbols always use generated data. Real symbols need a market data key. */
  const checkLabSymbols = (symbols: string[]): string | null => {
    const synthetic = symbols.filter(isSyntheticSymbol);
    if (synthetic.length && synthetic.length !== symbols.length) return `Test ${SYNTHETIC_STOCK} or ${SYNTHETIC_COIN} on their own. They are synthetic and cannot be mixed with real symbols.`;
    if (!synthetic.length && !dataConfigured()) return syntheticOnlyError();
    return null;
  };

  // ---- status, journal, equity ----
  app.get("/api/status", (_req, res) => {
    const curve = store.getEquityCurve();
    const last = curve[curve.length - 1];
    res.json({
      mode: ctx.mode,
      connected: !!ctx.broker,
      connectionNote: ctx.connectionNote,
      dataConfigured: dataConfigured(),
      simDate: ctx.sim?.state().date ?? null,
      marketOpen: ctx.mode === "demo" ? null : isMarketOpen("us_option", new Date()),
      equity: last?.equity ?? null,
      cash: last?.cash ?? null,
      governor: governor(),
      botCount: store.listBots().length,
      enabledBots: store.listBots().filter((b) => b.enabled === 1).length,
      aiConfigured: AI_PROVIDERS.some(aiReady),
      aiProviders: AI_PROVIDERS.filter(aiReady),
      syntheticSymbols: { stock: SYNTHETIC_STOCK, coin: SYNTHETIC_COIN },
    });
  });
  app.get("/api/journal", (_req, res) => {
    const names = new Map(store.listBots().map((b) => [b.id, b.name]));
    res.json(store.listTrades().slice(-200).reverse().map((t) => ({ ...t, meta: undefined, botName: names.get(t.strategy) ?? null })));
  });
  app.get("/api/equity", (_req, res) => res.json(store.getEquityCurve()));

  // ---- bots ----
  app.get("/api/bots", (_req, res) => res.json(store.listBots().map(enrichBot)));

  app.post("/api/bots", (req, res): void => {
    const parsed = CreateBotSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: zodMessage(parsed.error) }); return; }
    const b = parsed.data;
    const symbol = b.symbol.toUpperCase();
    if (!VALIDATED_STRATEGIES.has(b.strategy)) { res.status(400).json({ error: `Strategy '${b.strategy}' has not passed validation, so a bot cannot trade it.` }); return; }
    if (ctx.mode === "demo" && symbol !== SYNTHETIC_STOCK) { res.status(400).json({ error: `In demo mode bots trade the synthetic symbol ${SYNTHETIC_STOCK}.` }); return; }
    if (ctx.mode === "paper" && isSyntheticSymbol(symbol)) { res.status(400).json({ error: `${symbol} only exists in demo mode.` }); return; }
    const defaultRisk = settings.get(SETTINGS_KEYS.DEFAULT_RISK_PROFILE) ?? "conservative";
    const bot: BotRow = {
      id: `bot_${randomUUID().slice(0, 8)}`, name: b.name, assetClass: b.assetClass, strategy: b.strategy,
      mode: b.mode, symbol, stakeUsd: b.stakeUsd, enabled: 0,
      createdAt: new Date().toISOString(), riskProfile: b.riskProfile ?? defaultRisk,
    };
    store.upsertBot(bot);
    res.json(enrichBot(store.getBot(bot.id)!));
  });

  app.patch("/api/bots/:id", (req: Request<{ id: string }>, res): void => {
    const bot = store.getBot(req.params.id);
    if (!bot) { res.status(404).json({ error: "not found" }); return; }
    const parsed = UpdateBotSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: zodMessage(parsed.error) }); return; }
    store.upsertBot({ ...bot, stakeUsd: parsed.data.stakeUsd ?? bot.stakeUsd, riskProfile: parsed.data.riskProfile ?? bot.riskProfile });
    res.json(enrichBot(store.getBot(bot.id)!));
  });

  app.post("/api/bots/:id/toggle", (req: Request<{ id: string }>, res): void => {
    const bot = store.getBot(req.params.id);
    if (!bot) { res.status(404).json({ error: "not found" }); return; }
    store.setBotEnabled(bot.id, bot.enabled !== 1);
    res.json(enrichBot(store.getBot(bot.id)!));
  });

  app.delete("/api/bots/:id", (req: Request<{ id: string }>, res): void => {
    if (!store.getBot(req.params.id)) { res.status(404).json({ error: "not found" }); return; }
    if (store.listTrades(req.params.id).some((t) => t.closedAt == null)) {
      res.status(409).json({ error: "This bot has an open position. Let it close before deleting the bot." });
      return;
    }
    store.deleteBot(req.params.id);
    res.json({ ok: true });
  });

  app.post("/api/bots/:id/cycle", async (req: Request<{ id: string }>, res): Promise<void> => {
    const bot = store.getBot(req.params.id);
    if (!bot) { res.status(404).json({ error: "not found" }); return; }
    const broker = needBroker(res);
    if (!broker) return;
    const result = await runBotCycle(broker, store, bot);
    if (ctx.sim) await recordSimEquity(store, ctx.sim);
    res.json({ status: result.status, name: bot.name });
  });

  app.post("/api/bots/cycle-all", async (_req, res): Promise<void> => {
    if (ctx.sim) {
      res.json(await runSimulatedDay(store, ctx.sim));
      return;
    }
    const broker = needBroker(res);
    if (!broker) return;
    res.json({ date: null, results: await runAllBots(broker, store) });
  });

  app.post("/api/bots/kill", (_req, res) => {
    const running = store.listBots().filter((b) => b.enabled === 1);
    for (const b of running) store.setBotEnabled(b.id, false);
    res.json({ ok: true, disabled: running.length });
  });

  app.post("/api/bots/:id/arm", async (req: Request<{ id: string }>, res): Promise<void> => {
    const bot = store.getBot(req.params.id);
    if (!bot) { res.status(404).json({ error: "not found" }); return; }
    const problem = checkLabSymbols([bot.symbol]);
    if (problem) { res.status(409).json({ error: problem }); return; }
    const result = await armBot(store, bot.id, {
      prepareData: isSyntheticSymbol(bot.symbol) ? (labReq) => prepareSyntheticData(store, labReq) : undefined,
      now: ctx.broker?.now(),
    });
    res.json({ botId: result.botId, armState: result.armState, armedStrategy: result.armedStrategy, reason: result.reason });
  });

  app.post("/api/picks/seed", async (_req, res): Promise<void> => {
    if (ctx.mode === "demo") { res.status(409).json({ error: "The core watchlist needs cached market data, so it is not available in demo mode." }); return; }
    try {
      res.json(await seedPicks(store));
    } catch {
      res.status(500).json({ error: "Could not evaluate the cached watchlist." });
    }
  });

  // ---- orders: cancelling is always an explicit request ----
  app.post("/api/orders/cancel-all", async (_req, res): Promise<void> => {
    const broker = needBroker(res);
    if (!broker) return;
    if (broker.kind === "simulated") {
      res.json({ ok: true, detail: "Simulated orders fill at once, so there was nothing to cancel." });
      return;
    }
    try {
      await broker.cancelAllOrders();
      res.json({ ok: true, detail: "Alpaca confirmed that every open paper order is cancelled." });
    } catch {
      res.status(502).json({ error: "Alpaca did not confirm the cancellation. Check open orders in the Alpaca dashboard." });
    }
  });

  // ---- Backtest Lab ----
  app.post("/api/backtest", (req, res): void => {
    const parsed = LabSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Choose a market, valid symbols, strategies and a valid date range." });
      return;
    }
    // The AI comment uses the first provider that is set up, in the same order as the chat list.
    const labReq: LabRequest = { ...parsed.data, aiProvider: parsed.data.judgeMode === "gate" ? undefined : AI_PROVIDERS.find(aiReady) };
    const problem = checkLabSymbols(labReq.symbols);
    if (problem) { res.status(400).json({ error: problem }); return; }
    const synthetic = labReq.symbols.every(isSyntheticSymbol);

    const jobId = `bt_${randomUUID().slice(0, 8)}`;
    const job: Job = { state: "queued", progress: { done: 0, total: 0, label: "Queued" }, result: null, error: null, startedAt: Date.now() };
    jobs.set(jobId, job);
    for (const [id, old] of jobs) if (Date.now() - old.startedAt > 30 * 60_000) jobs.delete(id);

    void (async () => {
      job.state = "running";
      try {
        if (synthetic) {
          job.progress = { done: 0, total: 1, label: "Generating the synthetic series" };
          prepareSyntheticData(store, labReq);
        }
        const result = await runLab(store, labReq, (p) => { job.progress = p; });
        job.result = { ...result, synthetic, gate: DEFAULT_GATE };
        job.state = "done";
      } catch (err) {
        job.error = err instanceof Error ? err.message : String(err);
        job.state = "error";
      }
    })();
    res.json({ jobId, synthetic });
  });

  app.get("/api/backtest/:jobId", (req: Request<{ jobId: string }>, res): void => {
    const job = jobs.get(req.params.jobId);
    if (!job) { res.status(404).json({ error: "not found" }); return; }
    res.json(job);
  });

  app.get("/api/included", (_req, res): void => {
    if (!ctx.included) { res.status(404).json({ error: "No included results found in data/sample." }); return; }
    res.json(ctx.included);
  });

  app.get("/api/strategies", (_req, res) => {
    const volPrem = { id: VOL_PREMIUM_STRATEGY_ID, name: "Put credit spreads (options)", assetClasses: ["option"], description: "Sells defined-risk put credit spreads." };
    res.json([volPrem, ...getAllStrategies().map((s) => ({ id: s.id, name: s.name, assetClasses: s.assetClasses, description: s.description }))]);
  });

  app.get("/api/universe", (req, res) => {
    const cls = req.query["class"];
    const universe = getUniverse(cls === "equity" || cls === "crypto" ? cls : undefined);
    res.json({ universe, coreWatchlist: CORE_WATCHLIST, synthetic: { stock: SYNTHETIC_STOCK, coin: SYNTHETIC_COIN }, dataConfigured: dataConfigured() });
  });

  // ---- chat ----
  app.post("/api/chat", async (req, res): Promise<void> => {
    const parsed = ChatSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: "Send at least one message." }); return; }
    const { messages, provider, model } = parsed.data;
    const bots = store.listBots();
    const curve = store.getEquityCurve();
    const lastEquity = curve.length ? curve[curve.length - 1]!.equity : null;

    if (!aiReady(provider)) {
      const question = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
      res.json({ content: demoChatReply(question, { bots: bots.length, equity: lastEquity }), demo: true, provider });
      return;
    }

    const systemContext = `You are the analyst inside AI Trading Engine, a local paper trading dashboard.
Current state: ${ctx.mode === "demo" ? "demo mode with a simulated account and synthetic prices" : "connected to an Alpaca paper account"}, ${bots.length} bots, equity $${lastEquity?.toFixed(0) ?? "N/A"}.
Rules: you are an advisor only and never place orders. The deterministic promotion gate decides PASS or FAIL.
Only describe figures given in the conversation or the current state. Say what data is missing when needed. Do not give investment advice.`;
    const conversation = messages.map((m) => `${m.role}: ${m.content}`).join("\n\n");
    try {
      const result = await askAi(systemContext, conversation, { provider, model, maxTokens: 800, plainText: true });
      res.json({ content: result.raw, tokensIn: result.tokensIn, tokensOut: result.tokensOut, costUsd: result.costUsd, provider, demo: false });
    } catch {
      res.status(502).json({ error: "The AI request failed. Check the key, model and provider in Settings." });
    }
  });

  // ---- settings ----
  app.get("/api/settings", (_req, res) => {
    res.json({
      mode: ctx.mode,
      connected: !!ctx.broker,
      connectionNote: ctx.connectionNote,
      dataConfigured: dataConfigured(),
      defaultRiskProfile: settings.get(SETTINGS_KEYS.DEFAULT_RISK_PROFILE) ?? "conservative",
      mimoBaseUrl: settings.get(SETTINGS_KEYS.MIMO_BASE_URL) ?? "",
      mimoModel: settings.get(SETTINGS_KEYS.MIMO_MODEL) ?? "",
      aiKeys: Object.fromEntries(AI_PROVIDERS.map((p) => [p, !!getLocalAiKey(p)])),
      // Only values someone chose. The defaults stay placeholders in the form, so
      // saving an empty form cannot switch the local model on.
      customBaseUrl: settings.get(CUSTOM_BASE_URL) || env["CUSTOM_LLM_BASE_URL"] || "",
      customModel: settings.get(CUSTOM_MODEL) || env["CUSTOM_LLM_MODEL"] || "",
    });
  });

  app.post("/api/settings", (req, res): void => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object") { res.status(400).json({ error: "Send settings as JSON." }); return; }
    if (Object.keys(body).some((key) => /live|alpaca|apca/i.test(key))) {
      res.status(400).json({ error: "Broker keys are read from .env only. Put Alpaca paper keys there and restart." });
      return;
    }
    for (const provider of AI_PROVIDERS) {
      const key = body[`aiKey_${provider}`];
      if (typeof key === "string" && key.trim()) settings.setSecret(`${SETTINGS_KEYS.AI_KEY_PREFIX}${provider}`, key.trim());
    }
    const text = (k: string): string | null => (typeof body[k] === "string" ? (body[k] as string).trim().slice(0, 300) : null);
    const saveText = (field: string, key: string): void => {
      const value = text(field);
      if (value) settings.set(key, value);
      else if (value === "") settings.delete(key);
    };
    saveText("mimoBaseUrl", SETTINGS_KEYS.MIMO_BASE_URL);
    saveText("mimoModel", SETTINGS_KEYS.MIMO_MODEL);
    saveText("customBaseUrl", CUSTOM_BASE_URL);
    saveText("customModel", CUSTOM_MODEL);
    const risk = text("defaultRiskProfile");
    if (risk != null) {
      if (risk !== "conservative" && risk !== "aggressive") { res.status(400).json({ error: "Risk profile must be conservative or aggressive." }); return; }
      settings.set(SETTINGS_KEYS.DEFAULT_RISK_PROFILE, risk);
    }
    res.json({ ok: true });
  });

  app.post("/api/settings/test-key", async (req, res): Promise<void> => {
    const kind = (req.body as { kind?: string } | undefined)?.kind;
    if (kind === "alpha_vantage") {
      if (!dataConfigured()) { res.json({ ok: false, detail: "No Alpha Vantage key in .env." }); return; }
      try {
        const bars = await getDailyAdjusted("SPY", "compact");
        res.json({ ok: bars.length > 0, detail: bars.length > 0 ? `Fetched ${bars.length} SPY daily bars.` : "No data came back. The key may be rate limited or wrong." });
      } catch {
        res.json({ ok: false, detail: "The provider request failed. Check the key." });
      }
      return;
    }
    if (kind === "ai_all") {
      const results: string[] = [];
      let anyFailed = false;
      for (const p of AI_PROVIDERS) {
        const apiKey = getLocalAiKey(p);
        if (!apiKey) continue;
        try {
          const r = await testKey(p, apiKey);
          results.push(`${p}: ${r.ok ? "OK" : "failed"}`);
          if (!r.ok) anyFailed = true;
        } catch {
          results.push(`${p}: failed`);
          anyFailed = true;
        }
      }
      res.json(results.length ? { ok: !anyFailed, detail: results.join(" | ") } : { ok: false, detail: "No AI keys saved yet." });
      return;
    }
    res.status(400).json({ error: "Unknown check." });
  });

  // ---- page ----
  app.get("/", (_req, res) => { res.type("html").send(page); });
  app.get("/favicon.ico", (_req, res) => { res.status(204).end(); });
  app.use(express.static(ctx.publicDir, { index: false, maxAge: 0 }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error(`Request failed: ${errorMessage(err)}`);
    res.status(500).json({ error: "The request could not be completed. Check the terminal for details." });
  });
  return app;
}
