// Local engine broker keys, read from .env (APCA_API_KEY_ID / APCA_API_SECRET_KEY).
// Safe-by-default: paper unless ALLOW_LIVE_LOCAL=true (mirrors alpaca.ts). The data
// endpoints return the same bars for paper or live keys, so backtests work either way.
import type { AlpacaKeys } from "../alpaca.js";

export function localAlpacaKeys(): AlpacaKeys {
  const keyId = process.env["APCA_API_KEY_ID"];
  const secretKey = process.env["APCA_API_SECRET_KEY"];
  if (!keyId || !secretKey) {
    throw new Error("Set APCA_API_KEY_ID and APCA_API_SECRET_KEY in .env for the local engine");
  }
  const mode: AlpacaKeys["mode"] = process.env["ALLOW_LIVE_LOCAL"] === "true" ? "live" : "paper";
  return { keyId, secretKey, mode };
}
