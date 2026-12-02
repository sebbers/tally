/**
 * Find recurring charges (spec: "Recurring charges"). Pure and deterministic.
 */

import { addDays, addMonths, daysBetween, type IsoDate } from "./calendar.js";
import type { Cents } from "./money.js";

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
  merchantKey: string;
  displayName: string;
  cadence: Cadence;
  transactionIds: string[];
  typicalCents: Cents; // positive: the usual charge
  lastCents: Cents;
  lastDate: IsoDate;
  nextExpected: IsoDate;
  priceIncrease: { fromCents: Cents; toCents: Cents } | null;
  duplicateTransactionIds: string[]; // the extra charges in a cycle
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

export function detectRecurring(txns: RecurringTxnInput[]): RecurringSeries[] {
  const groups = new Map<string, { name: string; txns: RecurringTxnInput[] }>();
  for (const t of txns) {
    if (t.amountCents >= 0) continue;
    const key = merchantKey(t.merchantName, t.description);
    if (!key) continue;
    const g = groups.get(key);
    if (g) g.txns.push(t);
    else groups.set(key, { name: (t.merchantName && t.merchantName.trim()) || t.description, txns: [t] });
  }

  const out: RecurringSeries[] = [];
  for (const [key, g] of groups) {
    const sorted = [...g.txns].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));

    // Collapse charges within a few days of the cycle's first charge; the extras are duplicates.
    const cycles: RecurringTxnInput[] = [];
    const duplicates: string[] = [];
    for (const t of sorted) {
      const prev = cycles[cycles.length - 1];
      if (prev && daysBetween(prev.date, t.date) <= DUPLICATE_DAYS) {
        if (within(-t.amountCents, -prev.amountCents, PRICE_PCT)) duplicates.push(t.id);
        else cycles.push(t); // a different amount close by is a separate charge, not a duplicate
        continue;
      }
      cycles.push(t);
    }
    if (cycles.length < 2) continue;

    const intervals = cycles.slice(1).map((t, i) => daysBetween(cycles[i]!.date, t.date));
    const cadence = fitCadence(intervals);
    if (!cadence) continue;
    if (cycles.length < (cadence === "yearly" ? 2 : 3)) continue;

    // Amounts: stable overall (within 15% of the median), or one step to a new price.
    const amounts = cycles.map((t) => -t.amountCents);
    const lastCents = amounts[amounts.length - 1]!;
    let tailStart = amounts.length - 1;
    while (tailStart > 0 && within(amounts[tailStart - 1]!, lastCents, PRICE_PCT)) tailStart--;
    const before = amounts.slice(0, tailStart);
    const tail = amounts.slice(tailStart);
    const overallStable = amounts.every((a) => within(a, median(amounts), STABLE_PCT));
    const stepStable = before.length >= 2 && before.every((a) => within(a, median(before), STABLE_PCT));
    if (!overallStable && !stepStable) continue;

    // A price increase is a step up from a fixed price. Variable bills never get the flag.
    let priceIncrease: RecurringSeries["priceIncrease"] = null;
    let typicalCents = median(amounts);
    const fixedBefore = before.length >= 2 && before.every((a) => within(a, median(before), PRICE_PCT));
    if (fixedBefore) {
      const from = median(before);
      if (lastCents - from >= PRICE_MIN_CENTS && (lastCents - from) * 100 >= from * PRICE_PCT) {
        priceIncrease = { fromCents: from, toCents: lastCents };
        typicalCents = median(tail);
      }
    }
    const last = cycles[cycles.length - 1]!;

    out.push({
      merchantKey: key,
      displayName: g.name,
      cadence,
      transactionIds: sorted.map((t) => t.id),
      typicalCents,
      lastCents,
      lastDate: last.date,
      nextExpected: nextDate(last.date, cadence),
      priceIncrease,
      duplicateTransactionIds: duplicates,
    });
  }
  return out.sort((a, b) => (a.merchantKey < b.merchantKey ? -1 : 1));
}
