import { describe, expect, it } from "vitest";
import { MoneyError } from "../src/money.js";
import {
  centsToDecimal,
  closeChecklist,
  csvAmount,
  csvHeaderLine,
  csvText,
  csvTxnLine,
  isYearMonth,
  latestCompleteMonth,
  monthRange,
  parseCsv,
  shiftMonth,
  summarizeCash,
  summarizePayouts,
  summarizeStripeActivity,
  type ReportPayoutInput,
  type ReportTxn,
} from "../src/report.js";

describe("months", () => {
  it("knows month lengths, leap years included", () => {
    expect(monthRange("2024-02")).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(monthRange("2025-02")).toEqual({ from: "2025-02-01", to: "2025-02-28" });
    expect(monthRange("2026-12")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(monthRange("2026-04").to).toBe("2026-04-30");
  });

  it("validates and shifts", () => {
    expect(isYearMonth("2026-10")).toBe(true);
    expect(isYearMonth("2026-13")).toBe(false);
    expect(isYearMonth("2026-1")).toBe(false);
    expect(() => monthRange("2026-00")).toThrow();
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
  });

  it("picks the latest complete month", () => {
    expect(latestCompleteMonth("2026-11-30")).toBe("2026-11");
    expect(latestCompleteMonth("2026-11-29")).toBe("2026-10");
    expect(latestCompleteMonth("2026-01-15")).toBe("2025-12");
    expect(latestCompleteMonth("2024-02-29")).toBe("2024-02");
  });
});

const cats = [
  { id: "c-sales", name: "Sales", kind: "income" as const },
  { id: "c-rent", name: "Rent", kind: "expense" as const },
  { id: "c-xfer", name: "Card payment", kind: "transfer" as const },
];
const accts = [
  { id: "a-chk", name: "Checking", mask: "0001" },
  { id: "a-card", name: "Card", mask: "0002" },
];
const txn = (
  id: string,
  amountCents: number,
  categoryId: string | null,
  accountId = "a-chk",
  postedDate = "2026-10-15",
) => ({ id, postedDate, amountCents, currency: "USD", accountId, categoryId }) satisfies ReportTxn;

describe("summarizeCash", () => {
  const rows = [
    txn("1", 100_00, "c-sales"),
    txn("2", 250_00, "c-sales", "a-chk", "2026-10-01"),
    txn("3", -1_200_00, "c-rent", "a-chk", "2026-10-31"),
    txn("4", -300_00, "c-xfer"),
    txn("5", 300_00, "c-xfer", "a-card"),
    txn("6", -12_34, null, "a-card"),
    txn("7", 5_00, null, "a-card"),
    txn("8", -1, "c-deleted", "a-card"),
  ];
  const s = summarizeCash({ month: "2026-10", currency: "USD", transactions: rows, categories: cats, accounts: accts });

  it("splits operating cash from transfers between own accounts", () => {
    expect(s.operating).toEqual({ inCents: 355_00, outCents: -1_212_35, netCents: -857_35, count: 6 });
    expect(s.transfers).toEqual({ inCents: 300_00, outCents: -300_00, netCents: 0, count: 2 });
    expect(s.all.netCents).toBe(s.operating.netCents + s.transfers.netCents);
    expect(s.all.count).toBe(rows.length);
  });

  it("calls out uncategorized rows, unknown categories included", () => {
    expect(s.uncategorized).toEqual({ inCents: 5_00, outCents: -12_35, netCents: -7_35, count: 3 });
    const line = s.byCategory.find((c) => c.categoryId === null)!;
    expect(line.name).toBe("Uncategorized");
    expect(s.byCategory.map((c) => c.categoryId)).toEqual(["c-sales", "c-rent", "c-xfer", null]);
  });

  it("totals by account add up to the whole", () => {
    expect(s.byAccount.map((a) => a.accountId).sort()).toEqual(["a-card", "a-chk"]);
    expect(s.byAccount.reduce((n, a) => n + a.netCents, 0)).toBe(s.all.netCents);
    expect(s.byCategory.reduce((n, a) => n + a.netCents, 0)).toBe(s.all.netCents);
  });

  it("doesn't depend on input order", () => {
    const again = summarizeCash({
      month: "2026-10",
      currency: "USD",
      transactions: [...rows].reverse(),
      categories: [...cats].reverse(),
      accounts: accts,
    });
    expect(again).toEqual(s);
  });

  it("refuses another currency or a row outside the month", () => {
    const base = { month: "2026-10", currency: "USD", categories: cats, accounts: accts };
    expect(() => summarizeCash({ ...base, transactions: [{ ...txn("x", 1, null), currency: "EUR" }] })).toThrow(
      MoneyError,
    );
    expect(() => summarizeCash({ ...base, transactions: [txn("x", 1, null, "a-chk", "2026-11-01")] })).toThrow(
      /outside/,
    );
    expect(() => summarizeCash({ ...base, transactions: [txn("x", 1, null, "a-chk", "2026-09-30")] })).toThrow(
      /outside/,
    );
    expect(() => summarizeCash({ ...base, transactions: [txn("x", 0.5, null)] })).toThrow(MoneyError);
  });
});

describe("Stripe activity", () => {
  const line = (
    id: string,
    reportingCategory: string,
    amountCents: number,
    feeCents: number,
    type = reportingCategory,
  ) => ({
    id,
    type,
    reportingCategory,
    amountCents,
    feeCents,
    netCents: amountCents - feeCents,
    currency: "USD",
  });

  it("splits gross, refunds, disputes and fees, and the parts make the net", () => {
    const a = summarizeStripeActivity("USD", [
      line("ch1", "charge", 10_000, 320),
      line("ch2", "charge", 5_000, 175),
      line("re1", "refund", -5_000, 0),
      line("dp1", "dispute", -2_000, 1_500, "adjustment"),
      line("fe1", "fee", -99, 0, "stripe_fee"),
      line("po1", "payout", -9_000, 0),
      line("pf1", "payout_reversal", 4_000, 0, "payout_failure"),
    ]);
    expect(a.chargesCents).toBe(15_000);
    expect(a.refundsCents).toBe(-5_000);
    expect(a.disputesCents).toBe(-2_000);
    expect(a.feesCents).toBe(-(320 + 175 + 1_500 + 99));
    expect(a.count).toBe(5);
    expect(a.netCents).toBe(
      a.chargesCents + a.refundsCents + a.disputesCents + a.adjustmentsCents + a.otherCents + a.feesCents,
    );
  });

  it("refuses another currency", () => {
    expect(() => summarizeStripeActivity("USD", [{ ...line("x", "charge", 1, 0), currency: "EUR" }])).toThrow(
      MoneyError,
    );
  });
});

describe("payout summary", () => {
  const p = (over: Partial<ReportPayoutInput>): ReportPayoutInput => ({
    id: "p",
    stripePayoutId: "po_x",
    amountCents: 1_000,
    currency: "USD",
    arrivalDate: "2026-10-10",
    stripeStatus: "paid",
    status: "matched",
    depositCents: 1_000,
    differenceCents: 0,
    lines: [{ id: "l", type: "charge", reportingCategory: "charge", amountCents: 1_000, feeCents: 0, netCents: 1_000 }],
    ...over,
  });

  it("counts statuses, sums paid and deposited, lists exceptions and broken payouts", () => {
    const s = summarizePayouts("USD", [
      p({ id: "a" }),
      p({ id: "b", status: "missing_deposit", depositCents: null, differenceCents: null, arrivalDate: "2026-10-02" }),
      p({ id: "c", status: "amount_mismatch", depositCents: null, differenceCents: -1_240 }),
      p({ id: "d", stripeStatus: "failed", status: "failed", depositCents: null, differenceCents: null }),
      p({ id: "e", status: "dismissed", depositCents: null, differenceCents: null }),
      p({ id: "f", amountCents: 1_500, depositCents: 1_500 }), // lines only add up to 1,000
      p({ id: "g", lines: [] }),
    ]);
    expect(s.count).toBe(7);
    expect(s.statusCounts.matched).toBe(3);
    expect(s.paidOutCents).toBe(1_000 * 5 + 1_500); // all but the failed one
    expect(s.depositedCents).toBe(1_000 * 2 + 1_500);
    expect(s.exceptions.map((e) => e.id)).toEqual(["b", "c", "d"]);
    expect(s.exceptions.find((e) => e.id === "c")!.differenceCents).toBe(-1_240);
    expect(s.notAddingUp).toEqual([expect.objectContaining({ id: "f", differenceCents: -500 })]);
  });
});

describe("close checklist", () => {
  it("is ready only when every count is zero", () => {
    const zero = { uncategorizedCount: 0, payoutExceptions: 0, unexpectedDeposits: 0, payoutsNotAddingUp: 0 };
    expect(closeChecklist(zero).ready).toBe(true);
    const c = closeChecklist({ ...zero, uncategorizedCount: 3 });
    expect(c.ready).toBe(false);
    expect(c.items.find((i) => i.key === "uncategorized")).toMatchObject({ count: 3, ok: false });
  });
});

describe("CSV", () => {
  it("formats amounts from the digits", () => {
    expect(centsToDecimal(0)).toBe("0.00");
    expect(centsToDecimal(5)).toBe("0.05");
    expect(centsToDecimal(-5)).toBe("-0.05");
    expect(centsToDecimal(-123456)).toBe("-1234.56");
    expect(centsToDecimal(Number.MAX_SAFE_INTEGER)).toBe("90071992547409.91");
    expect(centsToDecimal(-Number.MAX_SAFE_INTEGER)).toBe("-90071992547409.91");
    expect(() => centsToDecimal(1.5)).toThrow(MoneyError);
  });

  it("leaves negative amounts as plain numbers", () => {
    expect(csvAmount(-1250)).toBe("-12.50");
    expect(csvAmount(1250)).toBe("12.50");
  });

  it("neutralizes formula injection in text cells", () => {
    expect(csvText('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(csvText("+1+1")).toBe("'+1+1");
    expect(csvText("-2+3+cmd|' /C calc'!A0")).toBe("'-2+3+cmd|' /C calc'!A0");
    expect(csvText("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvText("\t=1")).toBe("'\t=1");
    expect(csvText("\r=1")).toBe(`"'\r=1"`);
    expect(csvText("-12.50")).toBe("'-12.50"); // text that looks like a number is still text
    expect(csvText("a=b")).toBe("a=b");
    expect(csvText(null)).toBe("");
  });

  it("quotes per RFC 4180", () => {
    expect(csvText('say "hi", then\nleave')).toBe('"say ""hi"", then\nleave"');
    expect(csvText("plain")).toBe("plain");
  });

  it("round-trips through the parser", () => {
    const t = {
      postedDate: "2026-10-31",
      description: 'BEANS, "the good ones"\r\nline two',
      merchantName: "=evil()",
      accountName: "Checking (0001)",
      categoryName: null,
      amountCents: -1_234_567,
      currency: "USD",
      note: "  spaced  ",
    };
    const rows = parseCsv("﻿" + csvHeaderLine() + csvTxnLine(t));
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual([
      "2026-10-31",
      'BEANS, "the good ones"\r\nline two',
      "'=evil()",
      "Checking (0001)",
      "Uncategorized",
      "-12345.67",
      "USD",
      "  spaced  ",
    ]);
  });

  it("parser rejects malformed quoting", () => {
    expect(() => parseCsv('"abc')).toThrow();
    expect(() => parseCsv('"a"b')).toThrow();
    expect(parseCsv("a,b\r\nc,d")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(parseCsv("a,\r\n")).toEqual([["a", ""]]);
  });
});
