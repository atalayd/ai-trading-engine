import { assertPaperKeys, PAPER_TRADING_BASE, type AlpacaKeys } from "../alpaca.js";

export type TradingSetup = { mode: "demo" } | { mode: "paper"; keys: AlpacaKeys };

type Env = Record<string, string | undefined>;

/**
 * Decide how the engine runs from the environment. No keys means demo mode.
 * Paper keys mean the user's Alpaca paper account. Anything that points at real
 * money is refused here, before a server or a scheduler starts.
 */
export function resolveTradingSetup(env: Env = process.env): TradingSetup {
  const keyId = env["APCA_API_KEY_ID"]?.trim() ?? "";
  const secretKey = env["APCA_API_SECRET_KEY"]?.trim() ?? "";

  for (const name of ["APCA_API_BASE_URL", "ALPACA_BASE_URL"]) {
    const url = env[name]?.trim().replace(/\/+$/, "").replace(/\/v2$/, "");
    if (url && url !== PAPER_TRADING_BASE) {
      throw new Error(`${name} points to ${url}. Only the Alpaca paper endpoint (${PAPER_TRADING_BASE}) is supported. Remove the variable or set it to the paper URL.`);
    }
  }

  if (!keyId && !secretKey) return { mode: "demo" };
  if (!keyId || !secretKey) {
    throw new Error("Set both APCA_API_KEY_ID and APCA_API_SECRET_KEY in .env, or leave both empty to run the demo.");
  }
  if (!keyId.startsWith("PK")) {
    throw new Error("APCA_API_KEY_ID is not an Alpaca paper key (paper keys start with PK). This app only trades paper accounts.");
  }
  const keys: AlpacaKeys = { keyId, secretKey, mode: "paper" };
  assertPaperKeys(keys);
  return { mode: "paper", keys };
}

/** For the command-line scripts, which need a paper account. */
export function localAlpacaKeys(env: Env = process.env): AlpacaKeys {
  const setup = resolveTradingSetup(env);
  if (setup.mode !== "paper") throw new Error("Set both Alpaca paper credentials in .env for this command.");
  return setup.keys;
}
