/**
 * Reconciliation helpers around matchPayouts: what a person may do by hand (spec rule 5),
 * which deposits to offer for a manual match, and how to explain a match in words (C5).
 * Pure functions, so the api only loads rows and writes results.
 */

import { addBusinessDays, businessDaysBetween, type IsoDate } from "./calendar.js";
import { STRIPE_LIKE, type DepositInput, type PayoutInput, type PayoutStatus } from "./matching.js";
import { formatCents, type Cents } from "./money.js";

export const PAYOUT_STATUSES: readonly PayoutStatus[] = [
  "matched",
  "awaiting_deposit",
  "missing_deposit",
  "amount_mismatch",
  "in_transit",
  "failed",
  "failed_but_deposited",
  "dismissed",
];

/** Statuses that need a person's attention, and so can be dismissed with a reason. */
export const EXCEPTION_STATUSES: readonly PayoutStatus[] = [
  "missing_deposit",
  "amount_mismatch",
  "failed",
  "failed_but_deposited",
];

export function isException(status: PayoutStatus): boolean {
  return EXCEPTION_STATUSES.includes(status);
}

/** Why a manual match is refused, or null when it's allowed. Amounts may differ, with a note. */
export function manualMatchProblem(
  payout: Pick<PayoutInput, "amountCents" | "currency">,
  deposit: Pick<DepositInput, "amountCents" | "currency">,
  note: string | null | undefined,
): string | null {
  if (deposit.amountCents <= 0) return "Only a deposit (money in) can be matched to a payout.";
  if (deposit.currency !== payout.currency)
    return `The deposit is in ${deposit.currency} and the payout in ${payout.currency}.`;
  const diff = deposit.amountCents - payout.amountCents;
  if (diff !== 0 && !note?.trim())
    return `The amounts differ by ${formatCents(diff, payout.currency)}, so a note explaining why is required.`;
  return null;
}

export interface ManualCandidate {
  transactionId: string;
  postedDate: IsoDate;
  amountCents: Cents;
  description: string;
  differenceCents: Cents; // deposit minus payout
  businessDayDelta: number; // posted minus arrival
  exactAmount: boolean;
  inAutoWindow: boolean; // inside the automatic matching window (-1..+4 business days)
  stripeDescription: boolean;
}

export const CANDIDATE_BEFORE = 5; // business days before arrival
export const CANDIDATE_AFTER = 10; // business days after arrival
export const CANDIDATE_LIMIT = 20;

/**
 * Deposits a person might match a payout to: unclaimed inflows in the same currency within a
 * wider window than automatic matching uses. Exact amounts first, then the smallest amount
 * difference, then the closest date, then the earliest posted, then the lowest id.
 */
export function manualCandidates(
  payout: PayoutInput,
  deposits: DepositInput[],
  takenIds: ReadonlySet<string>,
  limit = CANDIDATE_LIMIT,
): ManualCandidate[] {
  const from = addBusinessDays(payout.arrivalDate, -CANDIDATE_BEFORE);
  const to = addBusinessDays(payout.arrivalDate, CANDIDATE_AFTER);
  const out: ManualCandidate[] = [];
  for (const d of deposits) {
    if (d.amountCents <= 0 || d.currency !== payout.currency || takenIds.has(d.id)) continue;
    if (d.postedDate < from || d.postedDate > to) continue;
    const delta = businessDaysBetween(payout.arrivalDate, d.postedDate);
    out.push({
      transactionId: d.id,
      postedDate: d.postedDate,
      amountCents: d.amountCents,
      description: d.description,
      differenceCents: d.amountCents - payout.amountCents,
      businessDayDelta: delta,
      exactAmount: d.amountCents === payout.amountCents,
      inAutoWindow: delta >= -1 && delta <= 4,
      stripeDescription: STRIPE_LIKE.test(d.description),
    });
  }
  out.sort(
    (a, b) =>
      Number(b.exactAmount) - Number(a.exactAmount) ||
      Math.abs(a.differenceCents) - Math.abs(b.differenceCents) ||
      Math.abs(a.businessDayDelta) - Math.abs(b.businessDayDelta) ||
      (a.postedDate < b.postedDate ? -1 : a.postedDate > b.postedDate ? 1 : 0) ||
      (a.transactionId < b.transactionId ? -1 : a.transactionId > b.transactionId ? 1 : 0),
  );
  return out.slice(0, limit);
}

export interface MatchForExplanation {
  kind: "auto" | "manual";
  rule: string;
  score: number | null;
  businessDayDelta: number | null;
  note: string | null;
  depositDescription: string;
  differenceCents: Cents; // deposit minus payout
  currency: string;
}

function dayPhrase(delta: number): string {
  if (delta === 0) return "on the arrival date";
  const n = Math.abs(delta);
  return `${n} business day${n === 1 ? "" : "s"} ${delta > 0 ? "after" : "before"} the arrival date`;
}

/** One sentence saying why a payout and a deposit are matched (C5: every match is explainable). */
export function explainMatch(m: MatchForExplanation): string {
  const when = m.businessDayDelta === null ? "" : `, posted ${dayPhrase(m.businessDayDelta)}`;
  if (m.kind === "manual") {
    const amount =
      m.differenceCents === 0 ? "same amount" : `amount differs by ${formatCents(m.differenceCents, m.currency)}`;
    return `Matched by hand (${amount}${when})${m.note ? `: ${m.note}` : "."}`;
  }
  const stripe = STRIPE_LIKE.test(m.depositDescription) ? ", and the description mentions Stripe" : "";
  return `Exact amount${when}${stripe}. Score ${m.score ?? 0}.`;
}
