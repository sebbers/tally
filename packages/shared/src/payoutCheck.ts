/**
 * Explain a Stripe payout and check that it adds up (C6).
 *
 * Every balance transaction swept into a payout has amount - fee = net. The nets of all of
 * them (except the payout's own "payout" entry) must add up to the payout amount exactly.
 */

import { sumCents, type Cents } from "./money.js";

export interface BalanceTxnInput {
  id: string;
  type: string; // Stripe's type: charge, payment, refund, adjustment, stripe_fee, ...
  reportingCategory: string; // Stripe's reporting_category: charge, refund, dispute, fee, ...
  amountCents: Cents;
  feeCents: Cents;
  netCents: Cents;
}

export type BreakdownLine = "charges" | "refunds" | "disputes" | "fees" | "adjustments" | "other";

export interface PayoutCheck {
  payoutAmountCents: Cents;
  sumNetCents: Cents;
  differenceCents: Cents; // sumNet - payout; 0 when it adds up
  addsUp: boolean;
  gross: Record<BreakdownLine, Cents>; // amounts before fees, by line
  feesCents: Cents; // all fees, as a negative number
  inconsistentTxnIds: string[]; // amount - fee != net
  count: number;
}

function lineFor(t: BalanceTxnInput): BreakdownLine {
  switch (t.reportingCategory) {
    case "charge":
      return "charges";
    case "refund":
    case "partial_capture_reversal":
      return "refunds";
    case "dispute":
    case "dispute_reversal":
      return "disputes";
    case "fee":
      return "fees";
    case "other_adjustment":
      return "adjustments";
    default:
      return "other";
  }
}

export function checkPayout(payoutAmountCents: Cents, txns: BalanceTxnInput[]): PayoutCheck {
  const swept = txns.filter((t) => t.reportingCategory !== "payout" && t.type !== "payout");
  const gross: Record<BreakdownLine, Cents> = {
    charges: 0,
    refunds: 0,
    disputes: 0,
    fees: 0,
    adjustments: 0,
    other: 0,
  };
  const inconsistent: string[] = [];
  for (const t of swept) {
    const line = lineFor(t);
    gross[line] = sumCents([gross[line], t.amountCents]);
    if (t.amountCents - t.feeCents !== t.netCents) inconsistent.push(t.id);
  }
  // Fees are positive in Stripe's `fee` field and reduce net; fee-type rows carry them in amount.
  const feesCents = sumCents([gross.fees, -sumCents(swept.map((t) => t.feeCents))]);
  const sumNetCents = sumCents(swept.map((t) => t.netCents));
  const differenceCents = sumNetCents - payoutAmountCents;
  return {
    payoutAmountCents,
    sumNetCents,
    differenceCents,
    addsUp: differenceCents === 0 && inconsistent.length === 0,
    gross,
    feesCents,
    inconsistentTxnIds: inconsistent.sort(),
    count: swept.length,
  };
}
