/**
 * Find recurring charges (spec: "Recurring charges"). Pure and deterministic.
 */

import { addDays, addMonths, type IsoDate } from "./calendar.js";
import { roundHalfAwayFromZero, type Cents } from "./money.js";

export interface RecurringTxnInput {
  id: string;
  date: IsoDate;
  amountCents: Cents; // outflows are negative; only outflows are considered
  merchantName?: string | null;
  description: string;
}

export type Cadence = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly";

const CADENCES: { cadence: Cadence; days: number; tolerance: number }[] = [
  { cadence: "weekly", days: 7, tolerance: 2 },
  { cadence: "biweekly", days: 14, tolerance: 3 },
  { cadence: "monthly", days: 30, tolerance: 5 },
  { cadence: "quarterly", days: 91, tolerance: 10 },
  { cadence: "yearly", days: 365, tolerance: 20 },
];

const DUPLICATE_DAYS = 3;
const STABLE_PCT = 35; // bills vary; irregular shopping varies far more
const PRICE_PCT = 2;
const PRICE_MIN_CENTS = 100;

export interface RecurringSeries {
  /** Unique within one detection run. A merchant split by description gets "merchant/description". */
  merchantKey: string;
  displayName: string;
  /** The bank description, when one merchant has several series (payroll and payroll tax, say). */
  detail: string | null;
  cadence: Cadence;
  transactionIds: string[]; // every charge, duplicates included, oldest first
  typicalCents: Cents; // positive: the usual charge
  lastCents: Cents;
  lastDate: IsoDate;
  nextExpected: IsoDate;
  priceIncrease: { fromCents: Cents; toCents: Cents } | null;
  /** The first charge at the new price, when there is a price increase. */
  priceIncreaseOn: IsoDate | null;
  duplicateTransactionIds: string[]; // the extra charges in a cycle
  /** Each extra charge with the charge in the same cycle it repeats, and its size. */
  duplicates: { transactionId: string; originalId: string; chargeCents: Cents }[];
}

/**
 * The size of a charge, positive, as series amounts (typicalCents, lastCents) are given.
 * Outflows are stored negative (C2); this is the one place recurring code reads them as sizes.
 */
export function chargeCents(amountCents: Cents): Cents {
  if (amountCents >= 0) throw new Error(`not an outflow: ${amountCents}`);
  return -amountCents;
}

/** A stable key for a merchant: Plaid's merchant name if any, else a cleaned description. */
export function merchantKey(merchantName: string | null | undefined, description: string): string {
  const base = (merchantName && merchantName.trim()) || description;
  return base
    .toLowerCase()
    .replace(/\b(pos|ach|debit|purchase|recurring|payment|card|visa|mc|checkcard|ppd|web)\b/g, " ")
    .replace(/\b(xx+|x{2,}\d+|\*+\d+|#\s*\d+)\b/g, " ")
    .replace(/\d+/g, " ")
    .replace(/[^a-z&' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

function within(value: number, reference: number, pct: number): boolean {
  return Math.abs(value - reference) * 100 <= reference * pct;
}

function fitCadence(intervals: number[]): Cadence | null {
  for (const c of CADENCES) {
    // Each gap is one cycle, or two (one missed charge); at least half must be a single cycle.
    let single = 0;
    const ok = intervals.every((gap) => {
      if (Math.abs(gap - c.days) <= c.tolerance) {
        single++;
        return true;
      }
      return Math.abs(gap - 2 * c.days) <= 2 * c.tolerance;
    });
    if (ok && single * 2 >= intervals.length) return c.cadence;
  }
  return null;
}

function nextDate(last: IsoDate, cadence: Cadence): IsoDate {
  switch (cadence) {
    case "weekly":
      return addDays(last, 7);
    case "biweekly":
      return addDays(last, 14);
    case "monthly":
      return addMonths(last, 1);
    case "quarterly":
      return addMonths(last, 3);
    case "yearly":
      return addMonths(last, 12);
  }
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since 1970-01-01. Called once per charge, so it avoids the general date helpers' checks. */
function dayNumber(d: IsoDate): number {
  const m = ISO.exec(d);
  if (!m) throw new Error(`not an ISO date: ${d}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

/** A charge with its date as a day number, computed once (date parsing dominates otherwise). */
interface Charge {
  t: RecurringTxnInput;
  day: number;
}

type Analysis = Omit<RecurringSeries, "merchantKey" | "displayName" | "detail">;

/** Decide whether one group of charges (oldest first) is a recurring series. */
function analyze(sorted: Charge[]): Analysis | null {
  // Collapse charges within a few days of the cycle's first charge; the extras are duplicates.
  const cycles: Charge[] = [];
  const duplicates: Analysis["duplicates"] = [];
  for (const c of sorted) {
    const prev = cycles[cycles.length - 1];
    if (prev && c.day - prev.day <= DUPLICATE_DAYS) {
      if (within(chargeCents(c.t.amountCents), chargeCents(prev.t.amountCents), PRICE_PCT))
        duplicates.push({ transactionId: c.t.id, originalId: prev.t.id, chargeCents: chargeCents(c.t.amountCents) });
      else cycles.push(c); // a different amount close by is a separate charge, not a duplicate
      continue;
    }
    cycles.push(c);
  }
  if (cycles.length < 2) return null;

  const intervals = cycles.slice(1).map((c, i) => c.day - cycles[i]!.day);
  const cadence = fitCadence(intervals);
  if (!cadence) return null;
  if (cycles.length < (cadence === "yearly" ? 2 : 3)) return null;

  // Amounts: stable overall (each within 35% of the median), or one step to a new price.
  const amounts = cycles.map((c) => chargeCents(c.t.amountCents));
  const lastCents = amounts[amounts.length - 1]!;
  let tailStart = amounts.length - 1;
  while (tailStart > 0 && within(amounts[tailStart - 1]!, lastCents, PRICE_PCT)) tailStart--;
  const before = amounts.slice(0, tailStart);
  const tail = amounts.slice(tailStart);
  const overallStable = amounts.every((a) => within(a, median(amounts), STABLE_PCT));
  const stepStable = before.length >= 2 && before.every((a) => within(a, median(before), STABLE_PCT));
  if (!overallStable && !stepStable) return null;

  // A price increase is a step up from a fixed price. Variable bills never get the flag.
  let priceIncrease: RecurringSeries["priceIncrease"] = null;
  let priceIncreaseOn: IsoDate | null = null;
  let typicalCents = median(amounts);
  const fixedBefore = before.length >= 2 && before.every((a) => within(a, median(before), PRICE_PCT));
  if (fixedBefore) {
    const from = median(before);
    if (lastCents - from >= PRICE_MIN_CENTS && (lastCents - from) * 100 >= from * PRICE_PCT) {
      priceIncrease = { fromCents: from, toCents: lastCents };
      priceIncreaseOn = cycles[tailStart]!.t.date;
      typicalCents = median(tail);
    }
  }
  const last = cycles[cycles.length - 1]!.t;

  return {
    cadence,
    transactionIds: sorted.map((c) => c.t.id),
    typicalCents,
    lastCents,
    lastDate: last.date,
    nextExpected: nextDate(last.date, cadence),
    priceIncrease,
    priceIncreaseOn,
    duplicateTransactionIds: duplicates.map((d) => d.transactionId),
    duplicates,
  };
}

const byDateThenId = (a: Charge, b: Charge) => a.day - b.day || (a.t.id < b.t.id ? -1 : a.t.id > b.t.id ? 1 : 0);

export function detectRecurring(txns: RecurringTxnInput[]): RecurringSeries[] {
  // Most charges repeat a merchant/description pair, so clean each pair once.
  const keyCache = new Map<string, string>();
  const keyOf = (name: string | null | undefined, description: string) => {
    const k = `${name ?? ""}\u0000${description}`;
    let v = keyCache.get(k);
    if (v === undefined) keyCache.set(k, (v = merchantKey(name, description)));
    return v;
  };
  const groups = new Map<string, { name: string; charges: Charge[] }>();
  for (const t of txns) {
    if (t.amountCents >= 0) continue;
    const key = keyOf(t.merchantName, t.description);
    if (!key) continue;
    const c = { t, day: dayNumber(t.date) };
    const g = groups.get(key);
    if (g) g.charges.push(c);
    else groups.set(key, { name: (t.merchantName && t.merchantName.trim()) || t.description, charges: [c] });
  }

  const out: RecurringSeries[] = [];
  for (const [key, g] of groups) {
    const sorted = g.charges.sort(byDateThenId);
    const whole = analyze(sorted);
    if (whole) {
      out.push({ merchantKey: key, displayName: g.name, detail: null, ...whole });
      continue;
    }
    // One merchant name can cover several bills (a payroll provider's payroll and its tax
    // impound, charged the same day). If the merchant as a whole isn't recurring, try each
    // of its descriptions on its own.
    const byDescription = new Map<string, { description: string; charges: Charge[] }>();
    for (const c of sorted) {
      const dk = keyOf(null, c.t.description);
      const d = byDescription.get(dk);
      if (d) d.charges.push(c);
      else byDescription.set(dk, { description: c.t.description, charges: [c] });
    }
    if (byDescription.size < 2) continue;
    for (const [dk, d] of byDescription) {
      const part = analyze(d.charges);
      if (part) out.push({ merchantKey: `${key}/${dk}`, displayName: g.name, detail: d.description, ...part });
    }
  }
  return out.sort((a, b) => (a.merchantKey < b.merchantKey ? -1 : 1));
}

/** What a series costs per month, in whole cents: weekly x 52 / 12, yearly / 12, and so on. */
export function monthlyEquivalentCents(typicalCents: Cents, cadence: Cadence): Cents {
  switch (cadence) {
    case "weekly":
      return roundHalfAwayFromZero(typicalCents * 52, 12);
    case "biweekly":
      return roundHalfAwayFromZero(typicalCents * 26, 12);
    case "monthly":
      return typicalCents;
    case "quarterly":
      return roundHalfAwayFromZero(typicalCents, 3);
    case "yearly":
      return roundHalfAwayFromZero(typicalCents, 12);
  }
}

/**
 * A series has lapsed (probably cancelled) when two expected charges in a row haven't come:
 * today is past the charge after the next one, plus the cadence's tolerance. Detection
 * already tolerates one missed charge, so one missing charge alone doesn't count.
 */
export function isLapsed(series: Pick<RecurringSeries, "cadence" | "nextExpected">, today: IsoDate): boolean {
  const c = CADENCES.find((x) => x.cadence === series.cadence)!;
  return today > addDays(nextDate(series.nextExpected, series.cadence), c.tolerance);
}
