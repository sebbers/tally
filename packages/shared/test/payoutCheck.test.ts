import { describe, expect, it } from "vitest";
import { checkPayout, type BalanceTxnInput } from "../src/payoutCheck.js";

const charge = (id: string, amount: number, fee: number): BalanceTxnInput => ({
  id,
  type: "charge",
  reportingCategory: "charge",
  amountCents: amount,
  feeCents: fee,
  netCents: amount - fee,
});

describe("checkPayout (C6)", () => {
  const txns: BalanceTxnInput[] = [
    charge("ch1", 10_000, 320),
    charge("ch2", 5_000, 175),
    { id: "re1", type: "refund", reportingCategory: "refund", amountCents: -2_000, feeCents: 0, netCents: -2_000 },
    {
      id: "dp1",
      type: "adjustment",
      reportingCategory: "dispute",
      amountCents: -1_500,
      feeCents: 1_500,
      netCents: -3_000,
    },
    { id: "po", type: "payout", reportingCategory: "payout", amountCents: -9_505, feeCents: 0, netCents: -9_505 },
  ];

  it("adds up when the nets equal the payout", () => {
    const c = checkPayout(9_505, txns);
    expect(c).toMatchObject({ sumNetCents: 9_505, differenceCents: 0, addsUp: true, count: 4 });
    expect(c.gross).toMatchObject({ charges: 15_000, refunds: -2_000, disputes: -1_500 });
    expect(c.feesCents).toBe(-1_995);
  });

  it("flags a payout that is off by a single cent, without rounding it away", () => {
    const c = checkPayout(9_506, txns);
    expect(c.addsUp).toBe(false);
    expect(c.differenceCents).toBe(-1);
  });

  it("flags a balance transaction whose amount - fee != net", () => {
    const bad = [...txns.slice(0, 4), { ...charge("ch3", 1_000, 59), netCents: 940 }];
    const c = checkPayout(9_505 + 940, bad);
    expect(c.differenceCents).toBe(0);
    expect(c.inconsistentTxnIds).toEqual(["ch3"]);
    expect(c.addsUp).toBe(false);
  });
});
