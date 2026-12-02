import { describe, expect, it } from "vitest";
import { matchPayouts, type DepositInput, type PayoutInput } from "../src/matching.js";

const payout = (
  id: string,
  amountCents: number,
  arrivalDate: string,
  status: PayoutInput["status"] = "paid",
): PayoutInput => ({
  id,
  amountCents,
  currency: "USD",
  arrivalDate,
  status,
});
const deposit = (
  id: string,
  amountCents: number,
  postedDate: string,
  description = "STRIPE TRANSFER",
): DepositInput => ({
  id,
  amountCents,
  currency: "USD",
  postedDate,
  description,
});
const TODAY = "2026-12-01";

describe("matchPayouts (C5)", () => {
  it("matches the exact amount in the window and explains why", () => {
    const out = matchPayouts({
      payouts: [payout("po_1", 125_000, "2026-11-17")],
      deposits: [deposit("t1", 125_000, "2026-11-18")],
      today: TODAY,
    });
    expect(out.autoMatches).toEqual([
      {
        payoutId: "po_1",
        transactionId: "t1",
        rule: "exact_amount_in_window",
        score: 105,
        businessDayDelta: 1,
        stripeDescription: true,
      },
    ]);
    expect(out.payouts[0]).toMatchObject({ status: "matched", transactionId: "t1", matchKind: "auto" });
  });

  it("is one-to-one when two payouts share an amount", () => {
    const out = matchPayouts({
      payouts: [payout("po_a", 5_000, "2026-11-16"), payout("po_b", 5_000, "2026-11-17")],
      deposits: [deposit("t1", 5_000, "2026-11-16"), deposit("t2", 5_000, "2026-11-17")],
      today: TODAY,
    });
    const pairs = out.autoMatches.map((m) => `${m.payoutId}->${m.transactionId}`).sort();
    expect(pairs).toEqual(["po_a->t1", "po_b->t2"]);
  });

  it("gives the same answer whatever order the input is in", () => {
    const payouts = [
      payout("po_a", 5_000, "2026-11-16"),
      payout("po_b", 5_000, "2026-11-16"),
      payout("po_c", 7_000, "2026-11-18"),
    ];
    const deposits = [
      deposit("t3", 5_000, "2026-11-17"),
      deposit("t1", 5_000, "2026-11-16"),
      deposit("t2", 5_000, "2026-11-16", "ACH CREDIT"),
      deposit("t4", 7_000, "2026-11-19"),
    ];
    const a = matchPayouts({ payouts, deposits, today: TODAY });
    for (let i = 0; i < 20; i++) {
      const shuffled = {
        payouts: [...payouts].sort(() => Math.random() - 0.5),
        deposits: [...deposits].sort(() => Math.random() - 0.5),
        today: TODAY,
      };
      expect(matchPayouts(shuffled)).toEqual(a);
    }
  });

  it("prefers a closer date, then a Stripe description", () => {
    const out = matchPayouts({
      payouts: [payout("po_1", 9_900, "2026-11-17")],
      deposits: [
        deposit("far", 9_900, "2026-11-20"),
        deposit("plain", 9_900, "2026-11-17", "ACH DEPOSIT"),
        deposit("near", 9_900, "2026-11-17"),
      ],
      today: TODAY,
    });
    expect(out.autoMatches[0]!.transactionId).toBe("near");
  });

  it("ignores deposits outside the window and outflows", () => {
    const out = matchPayouts({
      payouts: [payout("po_1", 1_000, "2026-11-17")],
      deposits: [
        deposit("early", 1_000, "2026-11-13"),
        deposit("late", 1_000, "2026-11-24"),
        { ...deposit("neg", -1_000, "2026-11-17") },
      ],
      today: TODAY,
    });
    expect(out.autoMatches).toEqual([]);
    expect(out.payouts[0]!.status).toBe("missing_deposit");
  });

  it("keeps manual matches and never reuses their deposit", () => {
    const out = matchPayouts({
      payouts: [payout("po_1", 1_000, "2026-11-17"), payout("po_2", 1_000, "2026-11-17")],
      deposits: [deposit("t1", 1_000, "2026-11-17"), deposit("t2", 1_000, "2026-11-18")],
      manualMatches: [{ payoutId: "po_2", transactionId: "t1" }],
      today: TODAY,
    });
    expect(out.payouts.find((p) => p.payoutId === "po_2")).toMatchObject({
      status: "matched",
      transactionId: "t1",
      matchKind: "manual",
    });
    expect(out.autoMatches).toEqual([expect.objectContaining({ payoutId: "po_1", transactionId: "t2" })]);
  });

  it("reports an amount mismatch with the difference", () => {
    const out = matchPayouts({
      payouts: [payout("po_1", 250_000, "2026-11-17")],
      deposits: [deposit("t1", 248_760, "2026-11-17")],
      today: TODAY,
    });
    expect(out.payouts[0]).toEqual({
      payoutId: "po_1",
      status: "amount_mismatch",
      candidateTransactionId: "t1",
      differenceCents: -1_240,
    });
    expect(out.unexpectedDepositIds).toEqual([]);
  });

  it("separates awaiting, missing, in transit, failed and dismissed", () => {
    const out = matchPayouts({
      payouts: [
        payout("recent", 100, "2026-11-30"),
        payout("old", 200, "2026-11-02"),
        payout("transit", 300, "2026-12-02", "in_transit"),
        payout("failed", 400, "2026-11-10", "failed"),
        payout("failed_dep", 500, "2026-11-10", "failed"),
        payout("dismissed", 600, "2026-11-02"),
      ],
      deposits: [deposit("t5", 500, "2026-11-10")],
      manualMatches: [{ payoutId: "failed_dep", transactionId: "t5" }],
      dismissedPayoutIds: ["dismissed"],
      today: TODAY,
    });
    const status = Object.fromEntries(out.payouts.map((p) => [p.payoutId, p.status]));
    expect(status).toEqual({
      old: "missing_deposit",
      dismissed: "dismissed",
      failed: "failed",
      failed_dep: "failed_but_deposited",
      recent: "awaiting_deposit",
      transit: "in_transit",
    });
  });

  it("lists Stripe-looking deposits with no payout, unless dismissed", () => {
    const out = matchPayouts({
      payouts: [],
      deposits: [
        deposit("t1", 1_000, "2026-11-17"),
        deposit("t2", 2_000, "2026-11-17", "PAYROLL"),
        deposit("t3", 3_000, "2026-11-18"),
      ],
      dismissedDepositIds: ["t3"],
      today: TODAY,
    });
    expect(out.unexpectedDepositIds).toEqual(["t1"]);
  });

  it("never matches across currencies", () => {
    const out = matchPayouts({
      payouts: [payout("po_1", 1_000, "2026-11-17")],
      deposits: [{ ...deposit("t1", 1_000, "2026-11-17"), currency: "CAD" }],
      today: TODAY,
    });
    expect(out.autoMatches).toEqual([]);
  });
});
