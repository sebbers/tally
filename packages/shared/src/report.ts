/**
 * Track H: the month-end report and its CSV export, as pure functions.
 *
 * The api loads one calendar month of rows and calls these; every total is a sumCents over
 * integer cents (C1), and the rows of one report all share one currency (C1: currencies are
 * never added together). Positive is money in, negative is money out (C2); nothing here
 * flips a sign.
 */

import { addMonths, type IsoDate } from "./calendar.js";
import type { PayoutStatus } from "./matching.js";
import { assertCents, MoneyError, sumCents, type Cents } from "./money.js";
import { checkPayout, type BalanceTxnInput } from "./payoutCheck.js";
import { isException } from "./recon.js";

// ---------------------------------------------------------------------------------------
// Months

/** A calendar month, "2026-10". */
export type YearMonth = string;

const YM_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function isYearMonth(value: string): boolean {
  return YM_RE.test(value);
}

function daysInMonth(year: number, month: number): number {
  // Day 0 of the next month is the last day of this one; UTC so the time zone can't shift it.
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** First and last day of a month, inclusive. */
export function monthRange(month: YearMonth): { from: IsoDate; to: IsoDate } {
  const m = YM_RE.exec(month);
  if (!m) throw new Error(`not a month: ${JSON.stringify(month)}`);
  const last = daysInMonth(Number(m[1]), Number(m[2]));
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}

export function shiftMonth(month: YearMonth, n: number): YearMonth {
  return addMonths(`${month}-01`, n).slice(0, 7);
}

/**
 * The latest month the data covers in full, given the last date that has data. When that
 * date is the month's last day the month is complete; otherwise it's the month before.
 */
export function latestCompleteMonth(lastDataDate: IsoDate): YearMonth {
  const month = lastDataDate.slice(0, 7);
  return monthRange(month).to === lastDataDate ? month : shiftMonth(month, -1);
}

// ---------------------------------------------------------------------------------------
// Cash in and out

export type CategoryKind = "income" | "expense" | "transfer";

export interface ReportTxn {
  id: string;
  postedDate: IsoDate;
  amountCents: Cents;
  currency: string;
  accountId: string;
  categoryId: string | null;
}

export interface ReportCategory {
  id: string;
  name: string;
  kind: CategoryKind;
}

export interface ReportAccount {
  id: string;
  name: string;
  mask: string | null;
}

export interface Flow {
  inCents: Cents;
  outCents: Cents; // zero or negative
  netCents: Cents;
  count: number;
}

export interface CategoryLine extends Flow {
  categoryId: string | null; // null: uncategorized
  name: string;
  kind: CategoryKind | null;
}

export interface AccountLine extends Flow {
  accountId: string;
  name: string;
  mask: string | null;
}

export interface CashSummary {
  /** Everything except transfers between the company's own accounts. */
  operating: Flow;
  /** Rows categorized as a transfer (e.g. paying the card from checking): both sides cancel out. */
  transfers: Flow;
  /** Every row, transfers included: the change in what the accounts hold. */
  all: Flow;
  uncategorized: Flow;
  byCategory: CategoryLine[];
  byAccount: AccountLine[];
}

function flowOf(amounts: Cents[]): Flow {
  const inCents = sumCents(amounts.filter((a) => a > 0));
  const outCents = sumCents(amounts.filter((a) => a < 0));
  return { inCents, outCents, netCents: sumCents([inCents, outCents]), count: amounts.length };
}

const KIND_ORDER: Record<string, number> = { income: 0, expense: 1, transfer: 2 };

/** Larger movements first; ties by name then id, so the order never depends on the input order. */
function bySize<T extends Flow & { name: string }>(key: (x: T) => string) {
  return (a: T, b: T) => {
    const sa = a.inCents - a.outCents;
    const sb = b.inCents - b.outCents;
    if (sa !== sb) return sb - sa;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
  };
}

/**
 * Cash in and out for one month in one currency. Throws if a row is in another currency or
 * outside the month, so a caller's bad query can't quietly mix currencies or months.
 */
export function summarizeCash(input: {
  month: YearMonth;
  currency: string;
  transactions: ReportTxn[];
  categories: ReportCategory[];
  accounts: ReportAccount[];
}): CashSummary {
  const { from, to } = monthRange(input.month);
  const cats = new Map(input.categories.map((c) => [c.id, c]));
  const accts = new Map(input.accounts.map((a) => [a.id, a]));

  const byCat = new Map<string | null, Cents[]>();
  const byAcct = new Map<string, Cents[]>();
  const operating: Cents[] = [];
  const transfers: Cents[] = [];
  for (const t of input.transactions) {
    assertCents(t.amountCents);
    if (t.currency !== input.currency) throw new MoneyError(`cannot add ${t.currency} to ${input.currency}`);
    if (t.postedDate < from || t.postedDate > to) throw new Error(`${t.postedDate} is outside ${input.month}`);
    const cat = t.categoryId ? cats.get(t.categoryId) : undefined;
    // A category id we don't know (deleted meanwhile) counts as uncategorized.
    const catKey = cat ? cat.id : null;
    (byCat.get(catKey) ?? byCat.set(catKey, []).get(catKey)!).push(t.amountCents);
    (byAcct.get(t.accountId) ?? byAcct.set(t.accountId, []).get(t.accountId)!).push(t.amountCents);
    (cat?.kind === "transfer" ? transfers : operating).push(t.amountCents);
  }

  const byCategory: CategoryLine[] = [...byCat].map(([id, amounts]) => {
    const c = id ? cats.get(id)! : null;
    return { categoryId: id, name: c ? c.name : "Uncategorized", kind: c ? c.kind : null, ...flowOf(amounts) };
  });
  byCategory.sort((a, b) => {
    // Income, then expenses, then transfers, then uncategorized; within each, largest first.
    const ka = a.kind ? KIND_ORDER[a.kind]! : 3;
    const kb = b.kind ? KIND_ORDER[b.kind]! : 3;
    return ka !== kb ? ka - kb : bySize<CategoryLine>((x) => x.categoryId ?? "")(a, b);
  });

  const byAccount: AccountLine[] = [...byAcct].map(([id, amounts]) => {
    const a = accts.get(id);
    return { accountId: id, name: a?.name ?? "Unknown account", mask: a?.mask ?? null, ...flowOf(amounts) };
  });
  byAccount.sort(bySize<AccountLine>((x) => x.accountId));

  return {
    operating: flowOf(operating),
    transfers: flowOf(transfers),
    all: flowOf(input.transactions.map((t) => t.amountCents)),
    uncategorized: flowOf(byCat.get(null) ?? []),
    byCategory,
    byAccount,
  };
}

// ---------------------------------------------------------------------------------------
// Stripe

export interface StripeLineInput extends BalanceTxnInput {
  currency: string;
}

export interface StripeActivity {
  chargesCents: Cents; // gross, before fees
  refundsCents: Cents; // negative
  disputesCents: Cents; // negative (or positive when a dispute is won back)
  adjustmentsCents: Cents;
  otherCents: Cents;
  feesCents: Cents; // all fees, negative
  netCents: Cents; // what the activity added to the Stripe balance
  count: number;
}

/**
 * Reporting categories that move the balance rather than earn or cost anything: the payout
 * itself and a failed payout's funds coming back. They are left out of the month's activity.
 */
export const BALANCE_MOVEMENTS = new Set(["payout", "payout_reversal"]);

/**
 * Stripe activity created in the month: gross charges, refunds, disputes, fees and the net,
 * using checkPayout's line rules so the report and the payout breakdown agree.
 */
export function summarizeStripeActivity(currency: string, lines: StripeLineInput[]): StripeActivity {
  const activity = lines.filter((l) => !BALANCE_MOVEMENTS.has(l.reportingCategory) && l.type !== "payout_failure");
  for (const l of activity)
    if (l.currency !== currency) throw new MoneyError(`cannot add ${l.currency} to ${currency}`);
  // checkPayout against 0 gives the line totals; its addsUp is meaningless here.
  const c = checkPayout(0, activity);
  return {
    chargesCents: c.gross.charges,
    refundsCents: c.gross.refunds,
    disputesCents: c.gross.disputes,
    adjustmentsCents: c.gross.adjustments,
    otherCents: c.gross.other,
    feesCents: c.feesCents,
    netCents: c.sumNetCents,
    count: c.count,
  };
}

export interface ReportPayoutInput {
  id: string;
  stripePayoutId: string;
  amountCents: Cents;
  currency: string;
  arrivalDate: IsoDate;
  stripeStatus: "paid" | "pending" | "in_transit" | "canceled" | "failed";
  status: PayoutStatus;
  /** The matched deposit's amount, or null when unmatched. */
  depositCents: Cents | null;
  /** Deposit minus payout, for a match or an amount mismatch; null when there's nothing to compare. */
  differenceCents: Cents | null;
  /** The payout's balance transactions, for the C6 check. */
  lines: BalanceTxnInput[];
}

export interface PayoutProblem {
  id: string;
  stripePayoutId: string;
  amountCents: Cents;
  arrivalDate: IsoDate;
  status: PayoutStatus;
  /** Exceptions: deposit minus payout (null when no deposit). Not adding up: lines minus payout. */
  differenceCents: Cents | null;
}

export interface PayoutSummary {
  count: number;
  /** Payouts Stripe says were paid, by arrival date in the month. */
  paidOutCents: Cents;
  /** The bank deposits those payouts are matched to. */
  depositedCents: Cents;
  statusCounts: Record<PayoutStatus, number>;
  /** Exceptions still open (dismissed ones have status "dismissed" and aren't here). */
  exceptions: PayoutProblem[];
  /** Payouts whose balance transactions don't add up to the payout (C6). */
  notAddingUp: PayoutProblem[];
}

const byArrival = (a: PayoutProblem, b: PayoutProblem) =>
  a.arrivalDate !== b.arrivalDate ? (a.arrivalDate < b.arrivalDate ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function summarizePayouts(currency: string, payouts: ReportPayoutInput[]): PayoutSummary {
  const statusCounts = {
    matched: 0,
    awaiting_deposit: 0,
    missing_deposit: 0,
    amount_mismatch: 0,
    in_transit: 0,
    failed: 0,
    failed_but_deposited: 0,
    dismissed: 0,
  } satisfies Record<PayoutStatus, number>;
  const exceptions: PayoutProblem[] = [];
  const notAddingUp: PayoutProblem[] = [];
  for (const p of payouts) {
    if (p.currency !== currency) throw new MoneyError(`cannot add ${p.currency} to ${currency}`);
    statusCounts[p.status]++;
    const base = {
      id: p.id,
      stripePayoutId: p.stripePayoutId,
      amountCents: p.amountCents,
      arrivalDate: p.arrivalDate,
      status: p.status,
    };
    if (isException(p.status)) exceptions.push({ ...base, differenceCents: p.differenceCents });
    // A payout with no balance transactions loaded can't be checked; it isn't reported as broken.
    if (p.lines.length > 0) {
      const check = checkPayout(p.amountCents, p.lines);
      if (!check.addsUp) notAddingUp.push({ ...base, differenceCents: check.differenceCents });
    }
  }
  return {
    count: payouts.length,
    paidOutCents: sumCents(payouts.filter((p) => p.stripeStatus === "paid").map((p) => p.amountCents)),
    depositedCents: sumCents(payouts.flatMap((p) => (p.depositCents === null ? [] : [p.depositCents]))),
    statusCounts,
    exceptions: exceptions.sort(byArrival),
    notAddingUp: notAddingUp.sort(byArrival),
  };
}

// ---------------------------------------------------------------------------------------
// Ready to close?

export interface ChecklistItem {
  key: "uncategorized" | "payout_exceptions" | "unexpected_deposits" | "payouts_not_adding_up";
  label: string;
  count: number;
  ok: boolean;
}

export function closeChecklist(input: {
  uncategorizedCount: number;
  payoutExceptions: number;
  unexpectedDeposits: number;
  payoutsNotAddingUp: number;
}): { ready: boolean; items: ChecklistItem[] } {
  const items: ChecklistItem[] = [
    { key: "uncategorized", label: "Uncategorized transactions", count: input.uncategorizedCount, ok: false },
    { key: "payout_exceptions", label: "Unreconciled payout exceptions", count: input.payoutExceptions, ok: false },
    { key: "unexpected_deposits", label: "Unexpected Stripe deposits", count: input.unexpectedDeposits, ok: false },
    { key: "payouts_not_adding_up", label: "Payouts that don't add up", count: input.payoutsNotAddingUp, ok: false },
  ];
  for (const i of items) i.ok = i.count === 0;
  return { ready: items.every((i) => i.ok), items };
}

// ---------------------------------------------------------------------------------------
// CSV (RFC 4180)

/** "-1234.56" from -123456: built from the digits, never through a float. No grouping. */
export function centsToDecimal(cents: Cents): string {
  assertCents(cents);
  const digits = String(Math.abs(cents)).padStart(3, "0");
  return `${cents < 0 ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** A plain decimal amount: what centsToDecimal makes, and the only cell exempt from the formula guard. */
export const DECIMAL_RE = /^-?\d+\.\d{2}$/;

/**
 * Characters that make a spreadsheet read a cell as a formula (OWASP's list). Tab and CR are
 * included because some spreadsheets strip them and then see what follows.
 */
const FORMULA_START = /^[=+\-@\t\r]/;

function quote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * A text cell: neutralize a formula with a leading apostrophe, then quote per RFC 4180.
 * Every user- or provider-supplied value (description, merchant, note, names) goes through this.
 */
export function csvText(value: string | null | undefined): string {
  const v = value ?? "";
  return quote(FORMULA_START.test(v) ? `'${v}` : v);
}

/**
 * An amount cell. Built by us from integer cents, so it is always `-?digits.dd`: a number to
 * every spreadsheet, never a formula, and left unescaped so it stays a number (a leading
 * apostrophe would turn -12.50 into text and break sums).
 */
export function csvAmount(cents: Cents): string {
  const s = centsToDecimal(cents);
  if (!DECIMAL_RE.test(s)) throw new MoneyError(`not a decimal amount: ${s}`);
  return s;
}

export const CSV_HEADER = ["Date", "Description", "Merchant", "Account", "Category", "Amount", "Currency", "Note"];

export interface CsvTxn {
  postedDate: IsoDate;
  description: string;
  merchantName: string | null;
  accountName: string;
  categoryName: string | null;
  amountCents: Cents;
  currency: string;
  note: string | null;
}

/** One record, CRLF-terminated (RFC 4180). */
export function csvLine(cells: string[]): string {
  return `${cells.join(",")}\r\n`;
}

export function csvHeaderLine(): string {
  return csvLine(CSV_HEADER.map(csvText));
}

export function csvTxnLine(t: CsvTxn): string {
  return csvLine([
    csvText(t.postedDate),
    csvText(t.description),
    csvText(t.merchantName),
    csvText(t.accountName),
    csvText(t.categoryName ?? "Uncategorized"),
    csvAmount(t.amountCents),
    csvText(t.currency),
    csvText(t.note),
  ]);
}

/**
 * Parse RFC 4180 CSV into rows of fields (quotes removed, "" unescaped). A leading byte-order
 * mark is skipped. Used by the tests to read exports back; strict about stray quotes.
 */
export function parseCsv(text: string): string[][] {
  const s = text.startsWith("﻿") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  let quoted = false;
  let fieldStarted = false;
  while (i < s.length) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        if (i < s.length && s[i] !== "," && s[i] !== "\r" && s[i] !== "\n")
          throw new Error(`unexpected character after a closing quote at ${i}`);
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      if (fieldStarted && field !== "") throw new Error(`stray quote at ${i}`);
      quoted = true;
      fieldStarted = true;
      i++;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      fieldStarted = false;
      i++;
    } else if (ch === "\r" || ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldStarted = false;
      i += ch === "\r" && s[i + 1] === "\n" ? 2 : 1;
    } else {
      field += ch;
      fieldStarted = true;
      i++;
    }
  }
  if (quoted) throw new Error("unterminated quoted field");
  if (fieldStarted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
