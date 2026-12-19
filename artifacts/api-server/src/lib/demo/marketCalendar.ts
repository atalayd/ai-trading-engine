// US stock market holidays (NYSE full-day closures), so the demo clock never
// plays a simulated session on a day the real market is shut.

const iso = (y: number, m: number, d: number): string => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const weekday = (y: number, m: number, d: number): number => new Date(Date.UTC(y, m - 1, d)).getUTCDay();

/** The nth given weekday of a month (n = -1 for the last one). */
function nthWeekday(y: number, m: number, dow: number, n: number): string {
  if (n > 0) {
    const first = 1 + ((dow - weekday(y, m, 1) + 7) % 7);
    return iso(y, m, first + (n - 1) * 7);
  }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return iso(y, m, lastDay - ((weekday(y, m, lastDay) - dow + 7) % 7));
}

/** A fixed-date holiday moves to Friday when it falls on Saturday and to Monday on Sunday. */
function observed(y: number, m: number, d: number): string {
  const dow = weekday(y, m, d);
  return dow === 6 ? iso(y, m, d - 1) : dow === 0 ? iso(y, m, d + 1) : iso(y, m, d);
}

/** Easter Sunday, Gregorian calendar (anonymous algorithm). */
function easter(y: number): string {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return iso(y, month, ((h + l - 7 * m + 114) % 31) + 1);
}

function holidays(y: number): string[] {
  const goodFriday = new Date(`${easter(y)}T00:00:00Z`);
  goodFriday.setUTCDate(goodFriday.getUTCDate() - 2);
  return [
    // New Year's Day on a Saturday is not moved back into the old year.
    weekday(y, 1, 1) === 6 ? "" : observed(y, 1, 1),
    nthWeekday(y, 1, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(y, 2, 1, 3), // Washington's Birthday
    goodFriday.toISOString().slice(0, 10),
    nthWeekday(y, 5, 1, -1), // Memorial Day
    y >= 2022 ? observed(y, 6, 19) : "", // Juneteenth
    observed(y, 7, 4),
    nthWeekday(y, 9, 1, 1), // Labor Day
    nthWeekday(y, 11, 4, 4), // Thanksgiving
    observed(y, 12, 25),
  ];
}

export function isUsMarketHoliday(date: string): boolean {
  return holidays(Number(date.slice(0, 4))).includes(date.slice(0, 10));
}

/** Weekdays that are not US market holidays. */
export function isUsTradingDay(date: string): boolean {
  const dow = new Date(`${date.slice(0, 10)}T00:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6 && !isUsMarketHoliday(date);
}
