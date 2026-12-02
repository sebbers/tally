import { describe, expect, it } from "vitest";
import { classifyPayouts, matchPayouts, type DepositInput, type PayoutInput } from "../src/matching.js";
import { explainMatch, isException, manualCandidates, manualMatchProblem } from "../src/recon.js";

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

describe("matchPayouts with rejected pairs", () => {
  it("never re-pairs what a person unmatched, but still matches each side elsewhere", () => {
    const payouts = [payout("po_1", 5_000, "2026-11-16")];
    const deposits = [deposit("t1", 5_000, "2026-11-16"), deposit("t2", 5_000, "2026-11-17")];
    const before = matchPayouts({ payouts, deposits, today: TODAY });
    expect(before.autoMatches.map((m) => m.transactionId)).toEqual(["t1"]);
    const after = matchPayouts({
      payouts,
      deposits,
      rejectedPairs: [{ payoutId: "po_1", transactionId: "t1" }],
      today: TODAY,
    });
    expect(after.autoMatches.map((m) => m.transactionId)).toEqual(["t2"]);
    // t1 is a Stripe-looking deposit no payout explains now.
    expect(after.unexpectedDepositIds).toEqual(["t1"]);
  });
});

describe("classifyPayouts", () => {
  const payouts = [
    payout("po_ok", 10_000, "2026-10-01"),
    payout("po_missing", 20_000, "2026-10-01"),
    payout("po_failed", 30_000, "2026-10-01", "failed"),
    payout("po_transit", 40_000, "2026-11-30", "in_transit"),
  ];
  const deposits = [deposit("t_ok", 10_000, "2026-10-01"), deposit("t_dep", 30_000, "2026-10-02")];

  it("reads statuses from stored matches without matching again", () => {
    const out = classifyPayouts({
      payouts,
      deposits,
      matches: [{ payoutId: "po_ok", transactionId: "t_ok", kind: "auto" }],
      today: TODAY,
    });
    const status = Object.fromEntries(out.payouts.map((p) => [p.payoutId, p.status]));
    expect(status).toEqual({
      po_ok: "matched",
      po_missing: "missing_deposit",
      po_failed: "failed",
      po_transit: "in_transit",
    });
    // t_dep would be an exact match for nothing paid; it's Stripe-looking and unclaimed.
    expect(out.unexpectedDepositIds).toEqual(["t_dep"]);
  });

  it("agrees with matchPayouts when given matchPayouts' own matches", () => {
    const matched = matchPayouts({ payouts, deposits, today: TODAY });
    const again = classifyPayouts({
      payouts,
      deposits,
      matches: matched.autoMatches.map((m) => ({ ...m, kind: "auto" as const })),
      today: TODAY,
    });
    expect(again).toEqual({ payouts: matched.payouts, unexpectedDepositIds: matched.unexpectedDepositIds });
  });

  it("flags a failed payout that was deposited, and lets a dismissal settle it", () => {
    const matches = [{ payoutId: "po_failed", transactionId: "t_dep", kind: "manual" as const }];
    const flagged = classifyPayouts({ payouts, deposits, matches, today: TODAY });
    expect(flagged.payouts.find((p) => p.payoutId === "po_failed")).toMatchObject({
      status: "failed_but_deposited",
      transactionId: "t_dep",
    });
    const dismissed = classifyPayouts({ payouts, deposits, matches, dismissedPayoutIds: ["po_failed"], today: TODAY });
    expect(dismissed.payouts.find((p) => p.payoutId === "po_failed")).toMatchObject({
      status: "dismissed",
      transactionId: "t_dep",
    });
  });

  it("keeps a matched payout matched even if it was dismissed earlier", () => {
    const out = classifyPayouts({
      payouts,
      deposits,
      matches: [{ payoutId: "po_ok", transactionId: "t_ok", kind: "manual" }],
      dismissedPayoutIds: ["po_ok", "po_missing"],
      dismissedDepositIds: ["t_dep"],
      today: TODAY,
    });
    const status = Object.fromEntries(out.payouts.map((p) => [p.payoutId, p.status]));
    expect(status.po_ok).toBe("matched");
    expect(status.po_missing).toBe("dismissed");
    expect(out.unexpectedDepositIds).toEqual([]);
  });

  it("marks the exceptions", () => {
    expect(
      ["missing_deposit", "amount_mismatch", "failed", "failed_but_deposited"].every((s) => isException(s as never)),
    ).toBe(true);
    expect(["matched", "in_transit", "awaiting_deposit", "dismissed"].some((s) => isException(s as never))).toBe(false);
  });
});

describe("manualMatchProblem", () => {
  const p = payout("po", 10_000, "2026-11-02");
  it("allows the same amount without a note", () => {
    expect(manualMatchProblem(p, deposit("t", 10_000, "2026-11-02"), undefined)).toBeNull();
  });
  it("requires a note when the amounts differ, and names the difference", () => {
    expect(manualMatchProblem(p, deposit("t", 9_876, "2026-11-02"), "  ")).toBe(
      "The amounts differ by -$1.24, so a note explaining why is required.",
    );
    expect(manualMatchProblem(p, deposit("t", 9_876, "2026-11-02"), "bank fee")).toBeNull();
  });
  it("refuses outflows and other currencies", () => {
    expect(manualMatchProblem(p, deposit("t", -10_000, "2026-11-02"), "x")).toMatch(/money in/);
    expect(manualMatchProblem(p, { ...deposit("t", 10_000, "2026-11-02"), currency: "EUR" }, "x")).toMatch(/EUR/);
  });
});

describe("manualCandidates", () => {
  const p = payout("po", 10_000, "2026-11-16"); // a Monday
  it("ranks exact amounts first, then the closest amount, then the closest date, deterministically", () => {
    const deposits = [
      deposit("t_far_date", 10_000, "2026-11-25"),
      deposit("t_close_amt", 10_100, "2026-11-16"),
      deposit("t_exact", 10_000, "2026-11-17"),
      deposit("t_taken", 10_000, "2026-11-16"),
      deposit("t_out", -10_000, "2026-11-16"),
      deposit("t_too_late", 10_000, "2026-12-15"),
      deposit("t_eur", 10_000, "2026-11-16"),
    ].map((d) => (d.id === "t_eur" ? { ...d, currency: "EUR" } : d));
    const out = manualCandidates(p, deposits, new Set(["t_taken"]));
    expect(out.map((c) => c.transactionId)).toEqual(["t_exact", "t_far_date", "t_close_amt"]);
    expect(out[0]).toMatchObject({ exactAmount: true, inAutoWindow: true, businessDayDelta: 1, differenceCents: 0 });
    expect(out[1]).toMatchObject({ inAutoWindow: false, businessDayDelta: 7 });
    expect(out[2]).toMatchObject({ exactAmount: false, differenceCents: 100 });
    expect(manualCandidates(p, [...deposits].reverse(), new Set(["t_taken"]))).toEqual(out);
  });
  it("respects the limit", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      deposit(`t${String(i).padStart(2, "0")}`, 10_000 + i, "2026-11-16"),
    );
    expect(manualCandidates(p, many, new Set(), 5).map((c) => c.transactionId)).toEqual([
      "t00",
      "t01",
      "t02",
      "t03",
      "t04",
    ]);
  });
});

describe("explainMatch", () => {
  it("explains an automatic match", () => {
    expect(
      explainMatch({
        kind: "auto",
        rule: "exact_amount_in_window",
        score: 105,
        businessDayDelta: 1,
        note: null,
        depositDescription: "STRIPE TRANSFER",
        differenceCents: 0,
        currency: "USD",
      }),
    ).toBe(
      "Exact amount, posted 1 business day after the arrival date, and the description mentions Stripe. Score 105.",
    );
  });
  it("explains a manual match with its note", () => {
    expect(
      explainMatch({
        kind: "manual",
        rule: "manual",
        score: null,
        businessDayDelta: -2,
        note: "bank took a fee",
        depositDescription: "ACH CREDIT",
        differenceCents: -1_240,
        currency: "USD",
      }),
    ).toBe(
      "Matched by hand (amount differs by -$12.40, posted 2 business days before the arrival date): bank took a fee",
    );
  });
});
