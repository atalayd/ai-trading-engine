// Starts the local cockpit. With no Alpaca keys it opens in demo mode on a
// simulated account. With paper keys it connects to that paper account. Any
// setting that points at real money stops the start with a message.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { Store } from "../lib/storage/sqliteStore.js";
import { SettingsStore } from "../lib/storage/settingsStore.js";
import { resolveTradingSetup, type TradingSetup } from "../lib/engine/localBroker.js";
import { alpacaPaperBroker, type Broker } from "../lib/engine/broker.js";
import { reconcileOnBoot } from "../lib/engine/reconcile.js";
import { runAllBots } from "../lib/engine/botsEngine.js";
import { isMarketOpen } from "../lib/engine/brokerConstraints.js";
import { withLock } from "../lib/engine/cycleLock.js";
import { migrateAutoMode } from "../lib/engine/autoMode.js";
import { initLocalLlm } from "../lib/engine/ai/localLlm.js";
import { loadSimulatedBroker, seedDemoIfEmpty } from "../lib/demo/demoMode.js";
import type { SimulatedBroker } from "../lib/demo/simulatedBroker.js";
import { createCockpitApp } from "../cockpit/app.js";
import { loadIncludedResults } from "../cockpit/includedResults.js";
import { errorMessage } from "../lib/errors.js";
import { logger } from "../lib/logger.js";

const PORT = Number(process.env["COCKPIT_PORT"] ?? 8787);
const HOST = "127.0.0.1";

let setup: TradingSetup;
try {
  setup = resolveTradingSetup();
} catch (err) {
  console.error(`AI Trading Engine did not start. ${errorMessage(err)}`);
  process.exit(1);
}

// Demo data lives in its own file so it never mixes with a paper account's journal.
const dbPath = setup.mode === "demo" ? process.env["DEMO_DB"] ?? "./demo.db" : process.env["ENGINE_DB"] ?? "./engine.db";
const store = new Store(dbPath);
const settings = new SettingsStore((store as unknown as { db: DatabaseSync }).db);
migrateAutoMode(store);
initLocalLlm(settings);

let broker: Broker | null = null;
let sim: SimulatedBroker | null = null;
let connectionNote: string;

if (setup.mode === "demo") {
  sim = loadSimulatedBroker(store);
  // The first-run replay opens and closes dozens of spreads; keep those out of the console.
  const level = logger.level;
  logger.level = "warn";
  const seeded = await seedDemoIfEmpty(store, sim);
  logger.level = level;
  if (seeded) console.log("Created the demo account and example bots.");
  broker = sim;
  connectionNote = "Demo mode: simulated account, sample data";
} else {
  try {
    const paper = alpacaPaperBroker(setup.keys);
    const { paused } = await reconcileOnBoot(paper, store);
    broker = paper;
    connectionNote = paused ? `Paper account connected. Paused ${paused} bot(s) whose positions were missing at Alpaca.` : "Paper account connected.";
  } catch (err) {
    connectionNote = `Could not reach the paper account, so trading is off. ${errorMessage(err)}`;
  }
}

function findPublicDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = [resolve(here, "../public"), resolve(here, "../../public")].find((d) => existsSync(resolve(d, "index.html")));
  if (!dir) throw new Error("Could not find the public folder with index.html.");
  return dir;
}

let included = null;
try {
  included = loadIncludedResults();
} catch (err) {
  console.warn(`Skipping the included results: ${errorMessage(err)}`);
}

const app = createCockpitApp({
  mode: setup.mode,
  store,
  settings,
  broker,
  sim,
  connectionNote,
  token: randomUUID(),
  publicDir: findPublicDir(),
  included,
});

// Express hands a failed start to this callback too. Without the exit, the bots' timer would run with no dashboard.
const server = app.listen(PORT, HOST, (err?: NodeJS.ErrnoException) => {
  if (err) {
    console.error(err.code === "EADDRINUSE"
      ? `Port ${PORT} is already in use. Set COCKPIT_PORT to another number and start again.`
      : `Could not start the dashboard. ${errorMessage(err)}`);
    process.exit(1);
  }
  console.log(`AI Trading Engine is running at http://localhost:${PORT}`);
  console.log(connectionNote);
});

// Scheduled cycles only run against a reconciled paper account.
const schedulerMin = Number(process.env["COCKPIT_SCHEDULER_MIN"] ?? 15);
let schedulerTimer: NodeJS.Timeout | null = null;
const paperBroker = setup.mode === "paper" ? broker : null;
if (paperBroker && Number.isFinite(schedulerMin) && schedulerMin > 0) {
  console.log(`Bots run every ${schedulerMin} minutes while the US market is open.`);
  schedulerTimer = setInterval(() => {
    if (!isMarketOpen("us_option", new Date())) return;
    void withLock("scheduler", async () => {
      const results = await runAllBots(paperBroker, store);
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
