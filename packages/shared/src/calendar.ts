/**
 * Dates are ISO calendar dates ("2026-03-18"), never Date objects with a time zone, so a
 * deposit can't move a day because of where the server runs. Arithmetic goes through UTC.
 *
 * Business days skip weekends and the Federal Reserve's bank holidays. Fed rules: a holiday
 * on Sunday is observed Monday; a holiday on Saturday is not moved (banks open Friday).
 */

export type IsoDate = string;

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function assertIsoDate(d: string): asserts d is IsoDate {
  const m = ISO_RE.exec(d);
  if (!m) throw new Error(`not an ISO date: ${d}`);
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (toIso(t) !== d) throw new Error(`not a real date: ${d}`);
}

function toUtc(d: IsoDate): number {
  assertIsoDate(d);
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, day);
}

function toIso(t: number): IsoDate {
  return new Date(t).toISOString().slice(0, 10);
}

const DAY = 86_400_000;

export function addDays(d: IsoDate, n: number): IsoDate {
  return toIso(toUtc(d) + n * DAY);
}

/** Add calendar months, clamping to the month's last day (Jan 31 + 1 month = Feb 28/29). */
export function addMonths(d: IsoDate, n: number): IsoDate {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return toIso(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(day, lastDay)));
}

export function daysBetween(a: IsoDate, b: IsoDate): number {
  return Math.round((toUtc(b) - toUtc(a)) / DAY);
}

export function dayOfWeek(d: IsoDate): number {
  return new Date(toUtc(d)).getUTCDay(); // 0 = Sunday
}

function nthWeekday(year: number, month: number, weekday: number, n: number): IsoDate {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  return toIso(Date.UTC(year, month - 1, day));
}

function lastWeekday(year: number, month: number, weekday: number): IsoDate {
  const lastDate = new Date(Date.UTC(year, month, 0));
  const back = (lastDate.getUTCDay() - weekday + 7) % 7;
  return toIso(lastDate.getTime() - back * DAY);
}

function observed(d: IsoDate): IsoDate | null {
  const w = dayOfWeek(d);
  if (w === 0) return addDays(d, 1); // Sunday -> Monday
  if (w === 6) return null; // Saturday: not observed by the Fed
  return d;
}

const holidayCache = new Map<number, Set<IsoDate>>();

/** Federal Reserve bank holidays observed in a year. */
export function bankHolidays(year: number): Set<IsoDate> {
  const cached = holidayCache.get(year);
  if (cached) return cached;
  const fixed = (m: number, d: number) => toIso(Date.UTC(year, m - 1, d));
  const dates = [
    observed(fixed(1, 1)), // New Year's Day
    nthWeekday(year, 1, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(year, 2, 1, 3), // Washington's Birthday
    lastWeekday(year, 5, 1), // Memorial Day
    observed(fixed(6, 19)), // Juneteenth
    observed(fixed(7, 4)), // Independence Day
    nthWeekday(year, 9, 1, 1), // Labor Day
    nthWeekday(year, 10, 1, 2), // Columbus Day
    observed(fixed(11, 11)), // Veterans Day
    nthWeekday(year, 11, 4, 4), // Thanksgiving
    observed(fixed(12, 25)), // Christmas
  ].filter((d): d is IsoDate => d !== null);
  const set = new Set(dates);
  holidayCache.set(year, set);
  return set;
}

export function isBusinessDay(d: IsoDate): boolean {
  const w = dayOfWeek(d);
  if (w === 0 || w === 6) return false;
  return !bankHolidays(Number(d.slice(0, 4))).has(d);
}

/** Move n business days forward (or back, if n < 0). From a non-business day, n = 0 rolls forward. */
export function addBusinessDays(d: IsoDate, n: number): IsoDate {
  let cur = d;
  if (n === 0) {
    while (!isBusinessDay(cur)) cur = addDays(cur, 1);
    return cur;
  }
  const step = n > 0 ? 1 : -1;
  let left = Math.abs(n);
  while (left > 0) {
    cur = addDays(cur, step);
    if (isBusinessDay(cur)) left--;
  }
  return cur;
}

/** Signed count of business days from a to b (b later = positive); a itself is not counted. */
export function businessDaysBetween(a: IsoDate, b: IsoDate): number {
  if (a === b) return 0;
  const step = a < b ? 1 : -1;
  let count = 0;
  let cur = a;
  while (cur !== b) {
    cur = addDays(cur, step);
    if (isBusinessDay(cur)) count += step;
  }
  return count;
}
