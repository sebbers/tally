/**
 * Match Stripe payouts to the bank deposits they became (spec: "Reconciliation rules").
 *
 * Pure and deterministic (C5): the same inputs, in any order, give the same output.
 * One-to-one: a payout takes at most one deposit and a deposit at most one payout.
 */

import { addBusinessDays, businessDaysBetween, type IsoDate } from "./calendar.js";
import type { Cents } from "./money.js";

export type PayoutStripeStatus = "paid" | "pending" | "in_transit" | "canceled" | "failed";

export interface PayoutInput {
  id: string;
  amountCents: Cents;
  currency: string;
  arrivalDate: IsoDate;
  status: PayoutStripeStatus;
}

export interface DepositInput {
  id: string;
  amountCents: Cents; // money in, so > 0
  currency: string;
  postedDate: IsoDate;
  description: string;
}

export interface ExistingMatch {
  payoutId: string;
  transactionId: string;
}

export interface MatchInput {
  payouts: PayoutInput[];
  deposits: DepositInput[];
  /** Manual matches: kept as they are and never reconsidered (spec rule 5). */
  manualMatches?: ExistingMatch[];
  dismissedPayoutIds?: Iterable<string>;
  dismissedDepositIds?: Iterable<string>;
  today: IsoDate;
}

export const WINDOW_BEFORE = 1; // business days before arrival
export const WINDOW_AFTER = 4; // business days after arrival
export const STRIPE_LIKE = /stripe/i;
const MISMATCH_PCT = 5;
const MISMATCH_ABS_CENTS = 5_000;

export interface AutoMatch {
  payoutId: string;
  transactionId: string;
  rule: "exact_amount_in_window";
  score: number;
  businessDayDelta: number;
  stripeDescription: boolean;
}

export type PayoutStatus =
  | "matched"
  | "awaiting_deposit"
  | "missing_deposit"
  | "amount_mismatch"
  | "in_transit"
  | "failed"
  | "failed_but_deposited"
  | "dismissed";

export interface PayoutResult {
  payoutId: string;
  status: PayoutStatus;
  transactionId?: string;
  matchKind?: "auto" | "manual";
  /** For amount_mismatch: the closest deposit, and deposit minus payout. */
  candidateTransactionId?: string;
  differenceCents?: Cents;
}

export interface MatchOutput {
  autoMatches: AutoMatch[];
  payouts: PayoutResult[];
  unexpectedDepositIds: string[];
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function windowFor(arrivalDate: IsoDate): { from: IsoDate; to: IsoDate } {
  return { from: addBusinessDays(arrivalDate, -WINDOW_BEFORE), to: addBusinessDays(arrivalDate, WINDOW_AFTER) };
}

function inWindow(posted: IsoDate, arrival: IsoDate): boolean {
  const { from, to } = windowFor(arrival);
  return posted >= from && posted <= to;
}

export function scoreCandidate(payout: PayoutInput, deposit: DepositInput): { score: number; delta: number } {
  const delta = businessDaysBetween(payout.arrivalDate, deposit.postedDate);
  const score = 100 - 10 * Math.abs(delta) + (STRIPE_LIKE.test(deposit.description) ? 15 : 0);
  return { score, delta };
}

export function matchPayouts(input: MatchInput): MatchOutput {
  const manual = input.manualMatches ?? [];
  const dismissedPayouts = new Set(input.dismissedPayoutIds ?? []);
  const dismissedDeposits = new Set(input.dismissedDepositIds ?? []);
  const manualByPayout = new Map(manual.map((m) => [m.payoutId, m.transactionId]));
  const taken = new Set(manual.map((m) => m.transactionId));

  const payouts = [...input.payouts].sort((a, b) =>
    a.arrivalDate < b.arrivalDate ? -1 : a.arrivalDate > b.arrivalDate ? 1 : byId(a, b),
  );
  const deposits = [...input.deposits]
    .filter((d) => d.amountCents > 0 && !dismissedDeposits.has(d.id))
    .sort((a, b) => (a.postedDate < b.postedDate ? -1 : a.postedDate > b.postedDate ? 1 : byId(a, b)));

  // Index deposits by currency and amount so each payout only looks at exact-amount candidates.
  const byAmount = new Map<string, DepositInput[]>();
  for (const d of deposits) {
    const key = `${d.currency}:${d.amountCents}`;
    const list = byAmount.get(key);
    if (list) list.push(d);
    else byAmount.set(key, [d]);
  }

  const autoMatches: AutoMatch[] = [];
  const matchedPayout = new Map<string, { transactionId: string; kind: "auto" | "manual" }>();
  for (const [payoutId, transactionId] of manualByPayout)
    matchedPayout.set(payoutId, { transactionId, kind: "manual" });

  // Rules 1-3: exact amount in the window; best score, then earliest posted, then lowest id.
  for (const p of payouts) {
    if (matchedPayout.has(p.id) || dismissedPayouts.has(p.id)) continue;
    if (p.status !== "paid") continue;
    let best: { d: DepositInput; score: number; delta: number } | null = null;
    for (const d of byAmount.get(`${p.currency}:${p.amountCents}`) ?? []) {
      if (taken.has(d.id) || !inWindow(d.postedDate, p.arrivalDate)) continue;
      const { score, delta } = scoreCandidate(p, d);
      // Deposits are already sorted by date then id, so a strict ">" keeps the earliest on ties.
      if (!best || score > best.score) best = { d, score, delta };
    }
    if (best) {
      taken.add(best.d.id);
      matchedPayout.set(p.id, { transactionId: best.d.id, kind: "auto" });
      autoMatches.push({
        payoutId: p.id,
        transactionId: best.d.id,
        rule: "exact_amount_in_window",
        score: best.score,
        businessDayDelta: best.delta,
        stripeDescription: STRIPE_LIKE.test(best.d.description),
      });
    }
  }

  // Rule 4: exceptions. Mismatch candidates are Stripe-looking deposits left unmatched.
  const mismatchUsed = new Set<string>();
  const results: PayoutResult[] = [];
  for (const p of payouts) {
    const m = matchedPayout.get(p.id);
    if (dismissedPayouts.has(p.id) && !m) {
      results.push({ payoutId: p.id, status: "dismissed" });
      continue;
    }
    if (p.status === "failed" || p.status === "canceled") {
      results.push(
        m
          ? { payoutId: p.id, status: "failed_but_deposited", transactionId: m.transactionId, matchKind: m.kind }
          : { payoutId: p.id, status: "failed" },
      );
      continue;
    }
    if (m) {
      results.push({ payoutId: p.id, status: "matched", transactionId: m.transactionId, matchKind: m.kind });
      continue;
    }
    if (p.status === "pending" || p.status === "in_transit") {
      results.push({ payoutId: p.id, status: "in_transit" });
      continue;
    }
    const tolerance = Math.max(Math.trunc((Math.abs(p.amountCents) * MISMATCH_PCT) / 100), MISMATCH_ABS_CENTS);
    let closest: { d: DepositInput; diff: number } | null = null;
    for (const d of deposits) {
      if (taken.has(d.id) || mismatchUsed.has(d.id) || d.currency !== p.currency) continue;
      if (!STRIPE_LIKE.test(d.description) || !inWindow(d.postedDate, p.arrivalDate)) continue;
      const diff = d.amountCents - p.amountCents;
      if (Math.abs(diff) >= tolerance) continue;
      if (!closest || Math.abs(diff) < Math.abs(closest.diff)) closest = { d, diff };
    }
    if (closest) {
      mismatchUsed.add(closest.d.id);
      results.push({
        payoutId: p.id,
        status: "amount_mismatch",
        candidateTransactionId: closest.d.id,
        differenceCents: closest.diff,
      });
    } else if (businessDaysBetween(p.arrivalDate, input.today) > WINDOW_AFTER) {
      results.push({ payoutId: p.id, status: "missing_deposit" });
    } else {
      results.push({ payoutId: p.id, status: "awaiting_deposit" });
    }
  }

  const unexpectedDepositIds = deposits
    .filter((d) => STRIPE_LIKE.test(d.description) && !taken.has(d.id) && !mismatchUsed.has(d.id))
    .map((d) => d.id);

  return { autoMatches, payouts: results, unexpectedDepositIds };
}
