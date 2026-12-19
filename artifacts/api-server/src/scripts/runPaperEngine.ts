// Local paper-trading engine for the vol-premium strategy. Runs a cycle
// on a cadence during US market hours, on Alpaca PAPER.
//   node --env-file=.env artifacts/api-server/dist/runPaperEngine.mjs
// Env: ENGINE_DB (default ./engine.db), ENGINE_INTERVAL_MIN (default 60),
//      ENGINE_UNDERLYING (default SPY), TICK_ONCE=1 (run a single cycle and exit).
import { Store } from "../lib/storage/sqliteStore.js";
import { localAlpacaKeys } from "../lib/engine/localBroker.js";
import { alpacaPaperBroker } from "../lib/engine/broker.js";
import { runVolPremiumPaperCycle, DEFAULT_LIVE } from "../lib/engine/volPremiumLive.js";
import { isMarketOpen } from "../lib/engine/brokerConstraints.js";
import { errorMessage } from "../lib/errors.js";

const store = new Store(process.env["ENGINE_DB"] ?? "./engine.db");
const broker = alpacaPaperBroker(localAlpacaKeys());
const cfg = { ...DEFAULT_LIVE, underlying: process.env["ENGINE_UNDERLYING"] ?? "SPY" };
const intervalMs = Number(process.env["ENGINE_INTERVAL_MIN"] ?? 60) * 60_000;

async function tick(): Promise<void> {
  const now = new Date();
  if (!isMarketOpen("us_option", now)) {
    console.log(`${now.toISOString()}  market closed, skipping`);
    return;
  }
  try {
    const status = await runVolPremiumPaperCycle(broker, store, cfg);
    console.log(`${now.toISOString()}  ${cfg.underlying}: ${status}`);
  } catch (err) {
    console.error(`${now.toISOString()}  cycle error: ${errorMessage(err)}`);
  }
}

async function main(): Promise<void> {
  console.log(`Paper engine starting: ${cfg.underlying} vol-premium, every ${intervalMs / 60000}min, paper account`);
  await tick();
  if (process.env["TICK_ONCE"] === "1") {
    store.close();
    return;
  }
  setInterval(() => {
    void tick();
  }, intervalMs);
}

main().catch((err) => {
  console.error(errorMessage(err));
  process.exit(1);
});
