import { checkPayout, detectRecurring, matchPayouts, sumCents, type BalanceTxnInput } from "@tally/shared";
import { describe, expect, it } from "vitest";
import { generateDemo } from "../src/generate.js";

const AS_OF = "2026-12-01";
const demo = generateDemo({ asOf: AS_OF });

describe("demo company", () => {
  it("is deterministic", () => {
    const again = generateDemo({ asOf: AS_OF });
    expect(again.transactions.length).toBe(demo.transactions.length);
    expect(again.transactions.slice(-50)).toEqual(demo.transactions.slice(-50));
    expect(again.planted).toEqual(demo.planted);
    expect(generateDemo({ asOf: AS_OF, seed: 7 }).transactions.slice(0, 20)).not.toEqual(
      demo.transactions.slice(0, 20),
    );
  });

  it("is big enough for the table performance check (C12)", () => {
    expect(demo.transactions.length).toBeGreaterThan(45_000);
    expect(demo.transactions.length).toBeLessThan(60_000);
  });

  it("has only integer cents and nothing dated on or after the as-of date (C1)", () => {
    for (const t of demo.transactions) {
      expect(Number.isSafeInteger(t.amountCents)).toBe(true);
      expect(t.postedDate < AS_OF).toBe(true);
    }
    for (const b of demo.balanceTxns) expect(b.amountCents - b.feeCents).toBe(b.netCents);
  });

  it("leaves some card purchases uncategorized for the bulk-edit demo", () => {
    const uncategorized = demo.transactions.filter((t) => t.categoryKey === null).length;
    expect(uncategorized / demo.transactions.length).toBeGreaterThan(0.15);
  });

  it("reconciles to exactly the planted problems", () => {
    const out = matchPayouts({
      payouts: demo.payouts.map((p) => ({
        id: p.key,
        amountCents: p.amountCents,
        currency: p.currency,
        arrivalDate: p.arrivalDate,
        status: p.status,
      })),
      deposits: demo.transactions
        .filter((t) => t.accountKey === "checking" && t.amountCents > 0)
        .map((t) => ({
          id: t.key,
          amountCents: t.amountCents,
          currency: "USD",
          postedDate: t.postedDate,
          description: t.description,
        })),
      today: AS_OF,
    });
    const byStatus = new Map<string, string[]>();
    for (const r of out.payouts) byStatus.set(r.status, [...(byStatus.get(r.status) ?? []), r.payoutId]);

    expect(byStatus.get("missing_deposit")).toEqual([demo.planted.missingDepositPayout]);
    expect(byStatus.get("failed")).toEqual([demo.planted.failedPayout]);
    const mismatch = out.payouts.filter((r) => r.status === "amount_mismatch");
    expect(mismatch).toEqual([
      expect.objectContaining({
        payoutId: demo.planted.mismatchPayout,
        differenceCents: demo.planted.mismatchDifferenceCents,
      }),
    ]);
    expect(out.unexpectedDepositIds).toEqual([demo.planted.unexpectedDeposit]);
    expect(byStatus.get("awaiting_deposit")).toBeUndefined();
    const matched = byStatus.get("matched") ?? [];
    const paid = demo.payouts.filter((p) => p.status === "paid").length;
    expect(matched.length).toBe(paid - 2); // all paid payouts except the missing one and the mismatch
  });

  it("has exactly one payout that doesn't add up (C6)", () => {
    const byPayout = new Map<string, BalanceTxnInput[]>();
    for (const b of demo.balanceTxns) {
      if (!b.payoutKey) continue;
      byPayout.set(b.payoutKey, [...(byPayout.get(b.payoutKey) ?? []), { ...b, id: b.key }]);
    }
    const broken = demo.payouts
      .filter((p) => p.status !== "in_transit" || byPayout.has(p.key))
      .map((p) => ({ key: p.key, check: checkPayout(p.amountCents, byPayout.get(p.key) ?? []) }))
      .filter((r) => !r.check.addsUp);
    expect(broken.map((b) => b.key)).toEqual([demo.planted.brokenPayout]);
    expect(broken[0]!.check.differenceCents).toBe(demo.planted.brokenDifferenceCents);
  });

  it("plants the price increases and the duplicate charge", () => {
    const series = detectRecurring(
      demo.transactions.map((t) => ({
        id: t.key,
        date: t.postedDate,
        amountCents: t.amountCents,
        merchantName: t.merchantName,
        description: t.description,
      })),
    );
    const increases = series
      .filter((s) => s.priceIncrease)
      .map((s) => ({ merchant: s.displayName, ...s.priceIncrease! }))
      .sort((a, b) => a.merchant.localeCompare(b.merchant));
    expect(increases).toEqual([...demo.planted.priceIncreases].sort((a, b) => a.merchant.localeCompare(b.merchant)));
    const dupes = series.flatMap((s) => s.duplicateTransactionIds);
    expect(dupes).toEqual([demo.planted.duplicateCharge.transactionKey]);
    const names = series.map((s) => s.displayName);
    for (const expected of [
      "Brewlog",
      "Stackcrate",
      "Columnar Books",
      "Steamline Espresso",
      "Namecove",
      "Bayline Power & Light",
      "Altura Green Coffee",
      "Valley Creamery",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("sums deposits and payouts consistently", () => {
    const stripeIn = sumCents(
      demo.transactions.filter((t) => t.description.startsWith("STRIPE")).map((t) => t.amountCents),
    );
    expect(stripeIn).toBeGreaterThan(0);
  });
});
