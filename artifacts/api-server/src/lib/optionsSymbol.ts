// Pure helpers for OCC option symbols and multi-leg ratio validation.
// OCC/OSI concatenated form used by Alpaca: ROOT + YYMMDD + (C|P) + strike*1000
// zero-padded to 8 digits, e.g. AAPL250117C00150000 = AAPL 2025-01-17 Call $150.

export type OptionType = "call" | "put";

export interface ParsedOption {
  underlying: string;
  expiration: string; // YYYY-MM-DD
  type: OptionType;
  strike: number;
}

export function buildOccSymbol(o: ParsedOption): string {
  if (!o.underlying || !/^[A-Z]{1,6}$/.test(o.underlying.toUpperCase())) {
    throw new Error(`Invalid underlying: ${o.underlying}`);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(o.expiration);
  if (!m) throw new Error(`Invalid expiration (need YYYY-MM-DD): ${o.expiration}`);
  if (!Number.isFinite(o.strike) || o.strike <= 0) throw new Error(`Invalid strike: ${o.strike}`);
  const yy = m[1]!.slice(2);
  const date = `${yy}${m[2]}${m[3]}`;
  const t = o.type === "call" ? "C" : "P";
  const strikeInt = Math.round(o.strike * 1000);
  const strike = String(strikeInt).padStart(8, "0");
  if (strike.length > 8) throw new Error(`Strike too large: ${o.strike}`);
  return `${o.underlying.toUpperCase()}${date}${t}${strike}`;
}

export function parseOccSymbol(symbol: string): ParsedOption {
  // Strike = last 8, type = char before, date = 6 before that, root = remainder.
  if (symbol.length < 16) throw new Error(`Not an OCC option symbol: ${symbol}`);
  const strikeStr = symbol.slice(-8);
  const typeChar = symbol.slice(-9, -8);
  const dateStr = symbol.slice(-15, -9);
  const underlying = symbol.slice(0, -15);
  if (!/^\d{8}$/.test(strikeStr)) throw new Error(`Bad strike segment in ${symbol}`);
  if (typeChar !== "C" && typeChar !== "P") throw new Error(`Bad type segment in ${symbol}`);
  if (!/^\d{6}$/.test(dateStr)) throw new Error(`Bad date segment in ${symbol}`);
  if (!/^[A-Z]{1,6}$/.test(underlying)) throw new Error(`Bad underlying in ${symbol}`);
  const expiration = `20${dateStr.slice(0, 2)}-${dateStr.slice(2, 4)}-${dateStr.slice(4, 6)}`;
  return {
    underlying,
    expiration,
    type: typeChar === "C" ? "call" : "put",
    strike: parseInt(strikeStr, 10) / 1000,
  };
}

export function isOptionSymbol(symbol: string): boolean {
  return /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol);
}

function gcd(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

/** GCD of a set of leg ratio quantities (must be 1 for Alpaca to accept the order). */
export function ratioGcd(ratios: number[]): number {
  return ratios.reduce((acc, r) => gcd(acc, r), 0);
}

export interface OptionLegSpec {
  symbol: string;
  ratioQty: number;
  side: "buy" | "sell";
  positionIntent: "buy_to_open" | "sell_to_open" | "buy_to_close" | "sell_to_close";
}

export interface LegValidation {
  ok: boolean;
  reason: string | null;
}

/** Validate a multi-leg structure against Alpaca's constraints. */
export function validateLegs(legs: OptionLegSpec[]): LegValidation {
  if (legs.length < 1) return { ok: false, reason: "No legs provided" };
  if (legs.length > 4) return { ok: false, reason: "At most 4 legs are allowed" };
  for (const leg of legs) {
    if (!isOptionSymbol(leg.symbol)) return { ok: false, reason: `Leg symbol is not an option: ${leg.symbol}` };
    if (!Number.isInteger(leg.ratioQty) || leg.ratioQty <= 0) {
      return { ok: false, reason: `Leg ratio must be a positive integer: ${leg.symbol}` };
    }
  }
  if (legs.length > 1 && ratioGcd(legs.map((l) => l.ratioQty)) !== 1) {
    return { ok: false, reason: "Leg ratios must be in simplest form (GCD = 1)" };
  }
  return { ok: true, reason: null };
}
