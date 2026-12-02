/**
 * Track H: the month-end report, its CSV export and the audit trail for one object.
 *
 * The service loads rows (db/queries/reports.ts) and Track C's reconciliation read model
 * (listPayoutStatuses), and hands them to the pure functions in @tally/shared/report for every
 * sum and check. Months are calendar months on posted_date; Stripe activity is by created
 * date; payouts are by arrival date.
 *
 * Opening and closing balances are not reported: the schema stores no account balances
 * (Plaid's balances aren't imported, and the demo has none), so a "balance" would only be
 * the sum of whatever history happens to be loaded, which is not what the bank shows.
 */
import { Readable } from "node:stream";
import {
  closeChecklist,
  csvHeaderLine,
  csvTxnLine,
  latestCompleteMonth,
  monthRange,
  summarizeCash,
  summarizePayouts,
  summarizeStripeActivity,
  type CashSummary,
  type PayoutSummary,
  type StripeActivity,
  type YearMonth,
} from "@tally/shared";
import type { Database } from "../db/database.js";
import {
  auditTrail,
  countPending,
  csvPage,
  listAccounts,
  listCategories,
  monthTransactions,
  payoutExists,
  postedDateRange,
  stripeLinesCreated,
  stripeLinesForPayouts,
  transactionExists,
  type StripeLineRow,
} from "../db/queries/reports.js";
import { notFound } from "../http.js";
import { listPayoutStatuses } from "./recon.js";

export const BALANCE_NOTE =
  "Opening and closing balances aren't shown: Tally doesn't store account balances, and adding up the loaded history wouldn't match the bank.";

export interface UnexpectedDepositItem {
  id: string;
  postedDate: string;
  amountCents: number;
  description: string;
  accountName: string;
}

export interface MonthReport {
  month: YearMonth;
  from: string;
  to: string;
  currency: string;
  /** Currencies with transactions this month. Each report covers one (C1). */
  currencies: string[];
  /** Settled data the company has, and the default month to show. */
  data: { first: string | null; last: string | null; latestCompleteMonth: YearMonth | null };
  /** Pending transactions dated this month, left out until they settle. */
  pendingExcluded: number;
  cash: CashSummary;
  stripe: {
    activity: StripeActivity;
    payouts: PayoutSummary;
    unexpectedDeposits: UnexpectedDepositItem[];
  };
  balance: null;
  balanceNote: string;
  checklist: ReturnType<typeof closeChecklist>;
}

/** The month to show when none is asked for: the latest the data covers in full. */
export async function defaultMonth(db: Database, orgId: string, today: string): Promise<YearMonth> {
  const { last } = await postedDateRange(db, orgId);
  return latestCompleteMonth(last ?? today);
}

function pickCurrency(rows: { currency: string }[], accounts: { currency: string }[], wanted?: string): string {
  if (wanted) return wanted;
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.currency, (counts.get(r.currency) ?? 0) + 1);
  if (counts.size === 0) for (const a of accounts) counts.set(a.currency, (counts.get(a.currency) ?? 0) + 1);
  // Most rows wins; ties alphabetically, so the choice never depends on row order.
  const best = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
  return best ? best[0] : "USD";
}

const lineInput = (l: StripeLineRow) => ({
  id: l.id,
  type: l.type,
  reportingCategory: l.reporting_category,
  amountCents: l.amount_cents,
  feeCents: l.fee_cents,
  netCents: l.net_cents,
  currency: l.currency,
});

export async function monthReport(
  db: Database,
  orgId: string,
  month: YearMonth,
  today: string,
  wantedCurrency?: string,
): Promise<MonthReport> {
  const { from, to } = monthRange(month);
  const [range, rows, categories, accounts, pending, stripeLines, recon] = await Promise.all([
    postedDateRange(db, orgId),
    monthTransactions(db, orgId, from, to),
    listCategories(db, orgId),
    listAccounts(db, orgId),
    countPending(db, orgId, from, to),
    stripeLinesCreated(db, orgId, from, to),
    listPayoutStatuses(db, orgId, today),
  ]);

  const currencies = [...new Set(rows.map((r) => r.currency))].sort();
  const currency = pickCurrency(rows, accounts, wantedCurrency);

  const cash = summarizeCash({
    month,
    currency,
    transactions: rows
      .filter((r) => r.currency === currency)
      .map((r) => ({
        id: r.id,
        postedDate: r.posted_date,
        amountCents: r.amount_cents,
        currency: r.currency,
        accountId: r.account_id,
        categoryId: r.category_id,
      })),
    categories,
    accounts,
  });

  const activity = summarizeStripeActivity(currency, stripeLines.filter((l) => l.currency === currency).map(lineInput));

  const monthPayouts = recon.payouts.filter(
    (p) => p.currency === currency && p.arrivalDate >= from && p.arrivalDate <= to,
  );
  const payoutLines = await stripeLinesForPayouts(
    db,
    orgId,
    monthPayouts.map((p) => p.id),
  );
  const linesByPayout = new Map<string, ReturnType<typeof lineInput>[]>();
  for (const l of payoutLines) {
    const list = linesByPayout.get(l.payout_id!) ?? [];
    list.push(lineInput(l));
    linesByPayout.set(l.payout_id!, list);
  }
  const payouts = summarizePayouts(
    currency,
    monthPayouts.map((p) => ({
      id: p.id,
      stripePayoutId: p.stripePayoutId,
      amountCents: p.amountCents,
      currency: p.currency,
      arrivalDate: p.arrivalDate,
      stripeStatus: p.stripeStatus,
      status: p.status,
      depositCents: p.match ? p.match.deposit.amountCents : null,
      differenceCents: p.match ? p.match.differenceCents : p.mismatch ? p.mismatch.differenceCents : null,
      lines: linesByPayout.get(p.id) ?? [],
    })),
  );

  const unexpectedDeposits = recon.unexpectedDeposits
    .filter((d) => d.currency === currency && d.postedDate >= from && d.postedDate <= to)
    .map((d) => ({
      id: d.id,
      postedDate: d.postedDate,
      amountCents: d.amountCents,
      description: d.description,
      accountName: d.accountName,
    }))
    .sort((a, b) => (a.postedDate !== b.postedDate ? (a.postedDate < b.postedDate ? -1 : 1) : a.id < b.id ? -1 : 1));

  return {
    month,
    from,
    to,
    currency,
    currencies,
    data: { ...range, latestCompleteMonth: range.last ? latestCompleteMonth(range.last) : null },
    pendingExcluded: pending,
    cash,
    stripe: { activity, payouts, unexpectedDeposits },
    balance: null,
    balanceNote: BALANCE_NOTE,
    checklist: closeChecklist({
      uncategorizedCount: cash.uncategorized.count,
      payoutExceptions: payouts.exceptions.length,
      unexpectedDeposits: unexpectedDeposits.length,
      payoutsNotAddingUp: payouts.notAddingUp.length,
    }),
  };
}

// ---------------------------------------------------------------------------------------
// CSV

export const CSV_PAGE = 1_000;

/**
 * The month's settled transactions as CSV, all currencies (each row carries its own), oldest
 * first. Starts with a UTF-8 byte-order mark so spreadsheets read accented names correctly.
 * Pages through the month with a keyset, so memory stays flat however large the month is.
 */
export function monthCsv(db: Database, orgId: string, month: YearMonth, pageSize = CSV_PAGE): Readable {
  const { from, to } = monthRange(month);
  async function* lines() {
    yield "﻿" + csvHeaderLine();
    let after: { postedDate: string; id: string } | null = null;
    for (;;) {
      const page = await csvPage(db, orgId, from, to, after, pageSize);
      if (page.length === 0) return;
      let chunk = "";
      for (const r of page) {
        chunk += csvTxnLine({
          postedDate: r.posted_date,
          description: r.description,
          merchantName: r.merchant_name,
          accountName: r.account_mask ? `${r.account_name} (${r.account_mask})` : r.account_name,
          categoryName: r.category_name,
          amountCents: r.amount_cents,
          currency: r.currency,
          note: r.note,
        });
      }
      yield chunk;
      if (page.length < pageSize) return;
      const last = page[page.length - 1]!;
      after = { postedDate: last.posted_date, id: last.id };
    }
  }
  return Readable.from(lines(), { objectMode: false });
}

// ---------------------------------------------------------------------------------------
// Audit trail

export const AUDIT_ENTITIES = ["transaction", "payout"] as const;
export type AuditEntity = (typeof AUDIT_ENTITIES)[number];
export const AUDIT_LIMIT = 500;

export interface AuditEntryView {
  id: number;
  at: Date;
  action: string;
  entity: string;
  entityId: string;
  actor: { id: string; displayName: string } | null;
  before: unknown;
  after: unknown;
}

/**
 * Who did what to one object, newest first. A transaction's trail also has the payout
 * match/unmatch rows that name it (Track C files those under the payout). 404 when the
 * object isn't this company's (C9).
 */
export async function auditFor(
  db: Database,
  orgId: string,
  entity: AuditEntity,
  entityId: string,
): Promise<{ entity: AuditEntity; entityId: string; entries: AuditEntryView[]; truncated: boolean }> {
  const exists =
    entity === "transaction" ? await transactionExists(db, orgId, entityId) : await payoutExists(db, orgId, entityId);
  if (!exists) throw notFound(entity === "transaction" ? "Transaction not found." : "Payout not found.");
  const rows = await auditTrail(db, orgId, entity, entityId, {
    matchesOfTransaction: entity === "transaction",
    limit: AUDIT_LIMIT + 1,
  });
  return {
    entity,
    entityId,
    truncated: rows.length > AUDIT_LIMIT,
    entries: rows.slice(0, AUDIT_LIMIT).map((r) => ({
      id: r.id,
      at: r.at,
      action: r.action,
      entity: r.entity,
      entityId: r.entity_id,
      actor: r.actor_id ? { id: r.actor_id, displayName: r.actor_name ?? "Unknown" } : null,
      before: r.before,
      after: r.after,
    })),
  };
}
