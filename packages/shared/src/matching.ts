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
  /** Pairs a person unmatched by hand: automatic matching never pairs them again. */
  rejectedPairs?: ExistingMatch[];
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

/** A match already decided (stored), for classifying payouts without matching again. */
export interface FixedMatch extends ExistingMatch {
  kind: "auto" | "manual";
}

export interface ClassifyInput {
  payouts: PayoutInput[];
  deposits: DepositInput[];
  matches: FixedMatch[];
  dismissedPayoutIds?: Iterable<string>;
  dismissedDepositIds?: Iterable<string>;
  today: IsoDate;
}

export interface ClassifyOutput {
  payouts: PayoutResult[];
  unexpectedDepositIds: string[];
}

const pairKey = (payoutId: string, transactionId: string) => `${payoutId}\u0000${transactionId}`;

function sortPayouts(payouts: PayoutInput[]): PayoutInput[] {
  return [...payouts].sort((a, b) =>
    a.arrivalDate < b.arrivalDate ? -1 : a.arrivalDate > b.arrivalDate ? 1 : byId(a, b),
  );
}

function sortDeposits(deposits: DepositInput[], dismissed: Set<string>): DepositInput[] {
  return deposits
    .filter((d) => d.amountCents > 0 && !dismissed.has(d.id))
    .sort((a, b) => (a.postedDate < b.postedDate ? -1 : a.postedDate > b.postedDate ? 1 : byId(a, b)));
}

export function matchPayouts(input: MatchInput): MatchOutput {
  const manual = input.manualMatches ?? [];
  const dismissedPayouts = new Set(input.dismissedPayoutIds ?? []);
  const dismissedDeposits = new Set(input.dismissedDepositIds ?? []);
  const rejected = new Set((input.rejectedPairs ?? []).map((r) => pairKey(r.payoutId, r.transactionId)));
  const manualPayouts = new Set(manual.map((m) => m.payoutId));
  const taken = new Set(manual.map((m) => m.transactionId));

  const payouts = sortPayouts(input.payouts);
  const deposits = sortDeposits(input.deposits, dismissedDeposits);

  // Index deposits by currency and amount so each payout only looks at exact-amount candidates.
  const byAmount = new Map<string, DepositInput[]>();
  for (const d of deposits) {
    const key = `${d.currency}:${d.amountCents}`;
    const list = byAmount.get(key);
    if (list) list.push(d);
    else byAmount.set(key, [d]);
  }

  // Rules 1-3: exact amount in the window; best score, then earliest posted, then lowest id.
  const autoMatches: AutoMatch[] = [];
  for (const p of payouts) {
    if (manualPayouts.has(p.id) || dismissedPayouts.has(p.id)) continue;
    if (p.status !== "paid") continue;
    let best: { d: DepositInput; score: number; delta: number } | null = null;
    for (const d of byAmount.get(`${p.currency}:${p.amountCents}`) ?? []) {
      if (taken.has(d.id) || !inWindow(d.postedDate, p.arrivalDate)) continue;
      if (rejected.has(pairKey(p.id, d.id))) continue;
      const { score, delta } = scoreCandidate(p, d);
      // Deposits are already sorted by date then id, so a strict ">" keeps the earliest on ties.
      if (!best || score > best.score) best = { d, score, delta };
    }
    if (best) {
      taken.add(best.d.id);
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

  const classified = classifyPayouts({
    payouts: input.payouts,
    deposits: input.deposits,
    matches: [
      ...manual.map((m) => ({ ...m, kind: "manual" as const })),
      ...autoMatches.map((m) => ({ payoutId: m.payoutId, transactionId: m.transactionId, kind: "auto" as const })),
    ],
    dismissedPayoutIds: dismissedPayouts,
    dismissedDepositIds: dismissedDeposits,
    today: input.today,
  });
  return { autoMatches, ...classified };
}

/**
 * Rule 4: the status of every payout, given matches that are already decided. Used after
 * matching, and on its own to read the stored state without matching again.
 */
export function classifyPayouts(input: ClassifyInput): ClassifyOutput {
  const dismissedPayouts = new Set(input.dismissedPayoutIds ?? []);
  const dismissedDeposits = new Set(input.dismissedDepositIds ?? []);
  const matchedPayout = new Map<string, { transactionId: string; kind: "auto" | "manual" }>();
  for (const m of input.matches) matchedPayout.set(m.payoutId, { transactionId: m.transactionId, kind: m.kind });
  const taken = new Set(input.matches.map((m) => m.transactionId));
  const payouts = sortPayouts(input.payouts);
  const deposits = sortDeposits(input.deposits, dismissedDeposits);

  // Mismatch candidates are Stripe-looking deposits left unmatched.
  const mismatchUsed = new Set<string>();
  const results: PayoutResult[] = [];
  for (const p of payouts) {
    const m = matchedPayout.get(p.id);
    const failed = p.status === "failed" || p.status === "canceled";
    // A dismissal settles an exception: an unmatched payout, or a failed one that was deposited.
    if (dismissedPayouts.has(p.id) && (!m || failed)) {
      results.push(
        m
          ? { payoutId: p.id, status: "dismissed", transactionId: m.transactionId, matchKind: m.kind }
          : { payoutId: p.id, status: "dismissed" },
      );
      continue;
    }
    if (failed) {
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

  return { payouts: results, unexpectedDepositIds };
}
