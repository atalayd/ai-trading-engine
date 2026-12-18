// Pluggable per-asset-class broker rules. This is the "PDT lesson" insurance:
// when a rule changes (FINRA RETIRED the PDT rule on 2026-06-04 and Alpaca is
// removing the fields), we change ONE module — strategies/risk query this.
// Crypto is 24/7 and was never subject to PDT.

export type AssetClass = "crypto" | "us_equity" | "us_option";

export interface BrokerConstraints {
  assetClass: AssetClass;
  tradesAroundTheClock: boolean;
  /** PDT is retired (2026-06-04); kept configurable for safety/other brokers. */
  subjectToPdt: boolean;
  minOrderNotionalUsd: number;
  supportsBracket: boolean;
  supportsFractional: boolean;
}

export const CRYPTO_CONSTRAINTS: BrokerConstraints = {
  assetClass: "crypto",
  tradesAroundTheClock: true,
  subjectToPdt: false,
  minOrderNotionalUsd: 1,
  supportsBracket: false,
  supportsFractional: true,
};

export const EQUITY_CONSTRAINTS: BrokerConstraints = {
  assetClass: "us_equity",
  tradesAroundTheClock: false,
  subjectToPdt: false, // retired 2026-06-04 → new intraday-margin framework
  minOrderNotionalUsd: 1,
  supportsBracket: true,
  supportsFractional: true,
};

export const OPTION_CONSTRAINTS: BrokerConstraints = {
  assetClass: "us_option",
  tradesAroundTheClock: false,
  subjectToPdt: false,
  minOrderNotionalUsd: 1,
  supportsBracket: false,
  supportsFractional: false,
};

export function constraintsFor(assetClass: AssetClass): BrokerConstraints {
  switch (assetClass) {
    case "crypto":
      return CRYPTO_CONSTRAINTS;
    case "us_equity":
      return EQUITY_CONSTRAINTS;
    case "us_option":
      return OPTION_CONSTRAINTS;
  }
}

/**
 * Is the venue open for this asset class at `now`? Crypto is always open. US
 * equities/options: regular session 13:30–20:00 UTC (9:30–16:00 ET, EDT), Mon–Fri.
 * NOTE: ignores market holidays — the live engine should also consult Alpaca's
 * `getClock`; this is the fast local gate (and the equities path is phase 2).
 */
export function isMarketOpen(assetClass: AssetClass, now: Date = new Date()): boolean {
  if (assetClass === "crypto") return true;
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 13 * 60 + 30 && mins < 20 * 60;
}

/**
 * Optional conservative day-trade budget (account-level, shared across bots).
 * Defaults to disabled because PDT is retired; when enabled it caps round-trip
 * day-trades in a rolling 5-business-day window so bots strategize "enter today /
 * exit tomorrow" instead of burning the budget.
 */
export interface DayTradeBudget {
  enabled: boolean;
  maxDayTradesPer5Days: number;
}

export const DAY_TRADE_BUDGET_OFF: DayTradeBudget = { enabled: false, maxDayTradesPer5Days: Infinity };

/** Can a new same-day round trip be opened given the recent day-trade timestamps (ms)? */
export function canDayTrade(budget: DayTradeBudget, recentDayTradeTimestampsMs: number[], nowMs: number = Date.now()): boolean {
  if (!budget.enabled) return true;
  const windowStart = nowMs - 5 * 24 * 60 * 60 * 1000;
  const count = recentDayTradeTimestampsMs.filter((t) => t >= windowStart).length;
  return count < budget.maxDayTradesPer5Days;
}
