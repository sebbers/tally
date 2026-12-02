/**
 * Track F: recurring charges (spec: "Recurring charges").
 *
 * Computed on every read from the org's posted outflows, not stored in recurring_series.
 * On the demo company (about 45,000 transactions) the whole read takes well under a second
 * (see recurring.demo.test.ts for the measured numbers), and computing on read means the
 * list can never go stale after an import, a Plaid removal or a recategorization, with no
 * refresh hooks in the importers or the transactions routes.
 */
import {
  chargeCents,
  detectRecurring,
  isLapsed,
  monthlyEquivalentCents,
  sumCents,
  type Cadence,
  type RecurringTxnInput,
} from "@tally/shared";
import type { Database } from "../db/database.js";
import { listAccountNames, listOutflows, type OutflowRow } from "../db/queries/recurring.js";

export interface ChargeView {
  id: string;
  date: string;
  amountCents: number; // as stored: negative, money out
  chargeCents: number; // the size of the charge, positive, like the series amounts
  description: string;
  accountName: string;
  /** For a possible duplicate: the charge in the same cycle it repeats. */
  duplicateOf: string | null;
}

export interface SeriesView {
  key: string; // unique in the response: currency and merchant key
  merchantKey: string;
  displayName: string;
  detail: string | null;
  currency: string;
  cadence: Cadence;
  typicalCents: number; // positive: the usual charge
  monthlyCents: number; // typical charge as a monthly cost
  lastCents: number;
  lastDate: string;
  nextExpected: string;
  /** Two expected charges have not come: probably cancelled. Not counted in the totals. */
  lapsed: boolean;
  priceIncrease: { fromCents: number; toCents: number; on: string } | null;
  duplicates: { transactionId: string; originalId: string; chargeCents: number; date: string; originalDate: string }[];
  charges: ChargeView[]; // oldest first
}

export interface RecurringList {
  today: string;
  /** Monthly recurring spend per currency, active series only. */
  totals: { currency: string; monthlyCents: number; series: number }[];
  /** By currency, then most expensive per month first. */
  series: SeriesView[];
}

export async function listRecurring(db: Database, orgId: string, today: string): Promise<RecurringList> {
  const [rows, accounts] = await Promise.all([listOutflows(db, orgId), listAccountNames(db, orgId)]);
  const accountName = new Map(accounts.map((a) => [a.id, a.name]));
  const byId = new Map<string, OutflowRow>();
  // Amounts in different currencies are never compared or added (C1): detect per currency.
  const byCurrency = new Map<string, RecurringTxnInput[]>();
  for (const r of rows) {
    byId.set(r.id, r);
    const list = byCurrency.get(r.currency) ?? [];
    if (list.length === 0) byCurrency.set(r.currency, list);
    list.push({
      id: r.id,
      date: r.posted_date,
      amountCents: r.amount_cents,
      merchantName: r.merchant_name,
      description: r.description,
    });
  }

  const series: SeriesView[] = [];
  for (const [currency, txns] of byCurrency) {
    for (const s of detectRecurring(txns)) {
      const dupOf = new Map(s.duplicates.map((d) => [d.transactionId, d.originalId]));
      series.push({
        key: `${currency}:${s.merchantKey}`,
        merchantKey: s.merchantKey,
        displayName: s.displayName,
        detail: s.detail,
        currency,
        cadence: s.cadence,
        typicalCents: s.typicalCents,
        monthlyCents: monthlyEquivalentCents(s.typicalCents, s.cadence),
        lastCents: s.lastCents,
        lastDate: s.lastDate,
        nextExpected: s.nextExpected,
        lapsed: isLapsed(s, today),
        priceIncrease: s.priceIncrease && s.priceIncreaseOn ? { ...s.priceIncrease, on: s.priceIncreaseOn } : null,
        duplicates: s.duplicates.map((d) => ({
          ...d,
          date: byId.get(d.transactionId)!.posted_date,
          originalDate: byId.get(d.originalId)!.posted_date,
        })),
        charges: s.transactionIds.map((id) => {
          const r = byId.get(id)!;
          return {
            id,
            date: r.posted_date,
            amountCents: r.amount_cents,
            chargeCents: chargeCents(r.amount_cents),
            description: r.description,
            accountName: accountName.get(r.account_id) ?? "",
            duplicateOf: dupOf.get(id) ?? null,
          };
        }),
      });
    }
  }
  // Amounts in different currencies aren't compared, even to sort: currency first.
  series.sort(
    (a, b) =>
      (a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0) ||
      b.monthlyCents - a.monthlyCents ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );

  const totals = new Map<string, SeriesView[]>();
  for (const s of series) if (!s.lapsed) totals.set(s.currency, [...(totals.get(s.currency) ?? []), s]);
  return {
    today,
    totals: [...totals]
      .map(([currency, list]) => ({
        currency,
        monthlyCents: sumCents(list.map((s) => s.monthlyCents)),
        series: list.length,
      }))
      .sort((a, b) => (a.currency < b.currency ? -1 : 1)),
    series,
  };
}
