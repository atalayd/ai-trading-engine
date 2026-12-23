import { describe, expect, it } from "vitest";
import { isUsMarketHoliday, isUsTradingDay } from "../marketCalendar";

describe("US market calendar", () => {
  it("knows the 2026 NYSE holidays", () => {
    const closed = ["2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25"];
    for (const day of closed) expect(isUsMarketHoliday(day), day).toBe(true);
  });

  it("moves weekend holidays the way the exchange does", () => {
    expect(isUsMarketHoliday("2027-06-18")).toBe(true); // Juneteenth on a Saturday
    expect(isUsMarketHoliday("2027-12-24")).toBe(true); // Christmas on a Saturday
    expect(isUsMarketHoliday("2021-12-31")).toBe(false); // New Year's Day 2022 fell on a Saturday
    expect(isUsMarketHoliday("2028-01-03")).toBe(false);
  });

  it("treats ordinary weekdays as trading days and weekends as closed", () => {
    expect(isUsTradingDay("2026-11-27")).toBe(true);
    expect(isUsTradingDay("2026-11-28")).toBe(false);
    expect(isUsTradingDay("2026-11-26")).toBe(false);
  });
});
