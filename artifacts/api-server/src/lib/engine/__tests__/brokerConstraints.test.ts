import { describe, it, expect } from "vitest";
import { constraintsFor, isMarketOpen, canDayTrade } from "../brokerConstraints";

describe("constraintsFor", () => {
  it("crypto is 24/7, PDT-exempt, no bracket, fractional", () => {
    const c = constraintsFor("crypto");
    expect(c.tradesAroundTheClock).toBe(true);
    expect(c.subjectToPdt).toBe(false);
    expect(c.supportsFractional).toBe(true);
  });
  it("equity has RTH + bracket; PDT retired", () => {
    const e = constraintsFor("us_equity");
    expect(e.tradesAroundTheClock).toBe(false);
    expect(e.supportsBracket).toBe(true);
    expect(e.subjectToPdt).toBe(false);
  });
});

describe("isMarketOpen", () => {
  it("crypto always open", () => {
    expect(isMarketOpen("crypto", new Date("2026-06-06T03:00:00Z"))).toBe(true); // Saturday 3am
  });
  it("equity open during RTH on a weekday", () => {
    expect(isMarketOpen("us_equity", new Date("2026-06-04T15:00:00Z"))).toBe(true); // Thu 11am ET
    expect(isMarketOpen("us_equity", new Date("2026-06-04T21:00:00Z"))).toBe(false); // after close
    expect(isMarketOpen("us_equity", new Date("2026-06-06T15:00:00Z"))).toBe(false); // Saturday
  });
});

describe("canDayTrade budget", () => {
  const now = Date.parse("2026-06-04T12:00:00Z");
  it("always allowed when disabled", () => {
    expect(canDayTrade({ enabled: false, maxDayTradesPer5Days: 3 }, [], now)).toBe(true);
  });
  it("caps within the rolling 5-day window when enabled", () => {
    const recent = [1, 2, 3].map((d) => now - d * 24 * 3600 * 1000); // 3 day-trades in window
    expect(canDayTrade({ enabled: true, maxDayTradesPer5Days: 3 }, recent, now)).toBe(false);
    expect(canDayTrade({ enabled: true, maxDayTradesPer5Days: 4 }, recent, now)).toBe(true);
  });
  it("ignores day-trades older than 5 business days", () => {
    const old = [now - 6 * 24 * 3600 * 1000];
    expect(canDayTrade({ enabled: true, maxDayTradesPer5Days: 1 }, old, now)).toBe(true);
  });
});
