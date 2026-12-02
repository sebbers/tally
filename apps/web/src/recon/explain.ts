/**
 * Track E: words for the reconciliation page. Statuses and amounts come from the API; this
 * only says them in plain English. Money is formatted with formatCents (C1).
 */
import { businessDaysBetween, EXCEPTION_STATUSES, formatCents, type PayoutStatus } from "@tally/shared";
import type { CheckProblem, Deposit, Payout } from "./api";

export const STATUS_LABEL: Record<PayoutStatus, string> = {
  matched: "Matched",
  awaiting_deposit: "Awaiting deposit",
  missing_deposit: "Missing deposit",
  amount_mismatch: "Amount mismatch",
  in_transit: "In transit",
  failed: "Failed",
  failed_but_deposited: "Failed, but deposited",
  dismissed: "Dismissed",
};

/** good / waiting / bad / quiet, for the status pill's color. */
export const STATUS_TONE: Record<PayoutStatus, "good" | "wait" | "bad" | "quiet"> = {
  matched: "good",
  awaiting_deposit: "wait",
  in_transit: "wait",
  missing_deposit: "bad",
  amount_mismatch: "bad",
  failed: "bad",
  failed_but_deposited: "bad",
  dismissed: "quiet",
};

/** The exception queue's order: the costliest problems first. */
const QUEUE_ORDER: PayoutStatus[] = ["missing_deposit", "amount_mismatch", "failed_but_deposited", "failed"];

export const isExceptionStatus = (s: PayoutStatus) => EXCEPTION_STATUSES.includes(s);

export type Entry =
  | { kind: "payout"; key: string; payout: Payout; problem: CheckProblem | null }
  | { kind: "deposit"; key: string; deposit: Deposit; dismissal: Payout["dismissal"] };

export const payoutEntry = (payout: Payout, problem: CheckProblem | null = null): Entry => ({
  kind: "payout",
  key: `p:${payout.id}`,
  payout,
  problem,
});
export const depositEntry = (deposit: Deposit, dismissal: Payout["dismissal"] = null): Entry => ({
  kind: "deposit",
  key: `d:${deposit.id}`,
  deposit,
  dismissal,
});

/**
 * Exception payouts (worst first, then newest arrival, as the API sends them), then payouts
 * whose lines don't add up (C6), then unexpected deposits. A payout appears once.
 */
export function exceptionQueue(payouts: Payout[], unexpected: Deposit[], problems: Map<string, CheckProblem>): Entry[] {
  const out: Entry[] = [];
  for (const status of QUEUE_ORDER)
    for (const p of payouts) if (p.status === status) out.push(payoutEntry(p, problems.get(p.id) ?? null));
  for (const p of payouts) {
    const problem = problems.get(p.id);
    if (problem && !QUEUE_ORDER.includes(p.status)) out.push(payoutEntry(p, problem));
  }
  for (const d of unexpected) out.push(depositEntry(d));
  return out;
}

/** The money in question for one exception, as a positive amount in its currency. */
export function attentionCents(e: Entry): { cents: number; currency: string } {
  if (e.kind === "deposit") return { cents: Math.abs(e.deposit.amountCents), currency: e.deposit.currency };
  const p = e.payout;
  if (e.problem && !QUEUE_ORDER.includes(p.status))
    return { cents: Math.abs(e.problem.differenceCents), currency: p.currency };
  if (p.status === "amount_mismatch" && p.mismatch)
    return { cents: Math.abs(p.mismatch.differenceCents), currency: p.currency };
  return { cents: Math.abs(p.amountCents), currency: p.currency };
}

/** Totals per currency (C1: currencies are never added together), largest first. */
export function attentionTotals(queue: Entry[]): { cents: number; currency: string }[] {
  const by = new Map<string, number>();
  for (const e of queue) {
    const { cents, currency } = attentionCents(e);
    by.set(currency, (by.get(currency) ?? 0) + cents);
  }
  return [...by]
    .map(([currency, cents]) => ({ currency, cents }))
    .sort((a, b) => b.cents - a.cents || (a.currency < b.currency ? -1 : 1));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-04" → "Mar 4, 2026", read from the digits so no time zone can shift the day. */
export function formatDate(iso: string, withYear = true): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  const month = MONTHS[Number(m) - 1] ?? m;
  return withYear ? `${month} ${Number(d)}, ${y}` : `${month} ${Number(d)}`;
}

/** A server timestamp, as a date in the viewer's own time zone. */
export function formatTimestamp(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "on the arrival date" / "2 business days after arrival". */
export function dayGap(delta: number | null): string {
  if (delta === null) return "no date recorded";
  if (delta === 0) return "on the arrival date";
  return `${plural(Math.abs(delta), "business day")} ${delta > 0 ? "after" : "before"} arrival`;
}

/** What's wrong and what to do, in one line. */
export function explainEntry(e: Entry, today: string): string {
  if (e.kind === "deposit") {
    const d = e.deposit;
    if (e.dismissal) return `Dismissed: ${e.dismissal.reason}`;
    return `A ${formatCents(d.amountCents, d.currency)} deposit on ${formatDate(d.postedDate)} looks like it came from Stripe, but no payout explains it. Match it to a payout, or dismiss it with a reason.`;
  }
  const p = e.payout;
  const base = explainStatus(p, today);
  if (!e.problem) return base;
  const off = formatCents(Math.abs(e.problem.differenceCents), p.currency);
  const lines =
    e.problem.differenceCents === 0
      ? "Some of its Stripe lines don't satisfy amount − fee = net."
      : `Its Stripe lines net to ${formatCents(e.problem.sumNetCents, p.currency)}, ${off} ${e.problem.differenceCents < 0 ? "less" : "more"} than the payout.`;
  if (QUEUE_ORDER.includes(p.status)) return `${base} ${lines}`;
  const next =
    e.problem.differenceCents === 0
      ? "Open it to see which lines."
      : `Open it to compare the lines, and ask Stripe about the ${off}.`;
  return `Doesn't add up: ${lines.charAt(0).toLowerCase()}${lines.slice(1)} ${next}`;
}

function explainStatus(p: Payout, today: string): string {
  const amount = formatCents(p.amountCents, p.currency);
  switch (p.status) {
    case "missing_deposit": {
      const late = businessDaysBetween(p.arrivalDate, today);
      return `Stripe sent ${amount}, due ${formatDate(p.arrivalDate)}, and no matching deposit has reached the bank in ${plural(late, "business day")}. Look for it in the bank and match it by hand, or ask Stripe where it went.`;
    }
    case "amount_mismatch": {
      if (!p.mismatch) return `No deposit for exactly ${amount}, but one is close. Compare them and match it by hand.`;
      const diff = p.mismatch.differenceCents;
      const by = formatCents(Math.abs(diff), p.currency);
      return diff < 0
        ? `Short deposit: the bank received ${formatCents(p.mismatch.deposit.amountCents, p.currency)} on ${formatDate(p.mismatch.deposit.postedDate)}, ${by} less than the payout. Find out where the ${by} went, then match it with a note.`
        : `Over deposit: the bank received ${formatCents(p.mismatch.deposit.amountCents, p.currency)} on ${formatDate(p.mismatch.deposit.postedDate)}, ${by} more than the payout. Find out where the extra came from, then match it with a note.`;
    }
    case "failed":
      return `Stripe says this ${amount} payout ${p.stripeStatus === "canceled" ? "was canceled" : "failed"}, so no deposit is coming; the money goes back to the Stripe balance. Check your bank details in Stripe, then dismiss it.`;
    case "failed_but_deposited":
      return `Stripe says this ${amount} payout failed, yet it's matched to a deposit on ${p.match ? formatDate(p.match.deposit.postedDate) : "the bank statement"}. Expect the bank to reverse it; unmatch if the match is wrong.`;
    case "in_transit":
      return `On its way: Stripe expects it to arrive ${formatDate(p.arrivalDate)}.`;
    case "awaiting_deposit":
      return `Due ${formatDate(p.arrivalDate)}; deposits can take up to 4 business days to post, so this isn't late yet.`;
    case "matched":
      return p.match ? p.match.explanation : "Matched.";
    case "dismissed":
      return p.dismissal ? `Dismissed: ${p.dismissal.reason}` : "Dismissed.";
  }
}
