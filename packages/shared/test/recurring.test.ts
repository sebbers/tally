import { describe, expect, it } from "vitest";
import { addMonths } from "../src/calendar.js";
import { detectRecurring, merchantKey, type RecurringTxnInput } from "../src/recurring.js";

let n = 0;
const tx = (date: string, amountCents: number, description: string, merchantName?: string): RecurringTxnInput => ({
  id: `t${String(++n).padStart(4, "0")}`,
  date,
  amountCents,
  description,
  merchantName: merchantName ?? null,
});

function monthly(start: string, count: number, cents: number, desc: string): RecurringTxnInput[] {
  return Array.from({ length: count }, (_, i) => tx(addMonths(start, i), -cents, desc));
}

describe("merchantKey", () => {
  it("strips card noise, numbers and store ids", () => {
    expect(merchantKey(null, "POS DEBIT BREWLOG POS #4021 11/03")).toBe(merchantKey(null, "BREWLOG POS 9921"));
    expect(merchantKey("Cloudcrate", "anything")).toBe("cloudcrate");
  });
});

describe("detectRecurring", () => {
  it("finds a monthly subscription and predicts the next charge", () => {
    const [s] = detectRecurring(monthly("2026-01-05", 6, 8_900, "BREWLOG SUBSCRIPTION"));
    expect(s).toMatchObject({
      cadence: "monthly",
      typicalCents: 8_900,
      lastDate: "2026-06-05",
      nextExpected: "2026-07-05",
      priceIncrease: null,
    });
  });

  it("flags a price increase", () => {
    const txns = [
      ...monthly("2026-01-05", 5, 8_900, "BREWLOG SUBSCRIPTION"),
      ...monthly("2026-06-05", 2, 9_900, "BREWLOG SUBSCRIPTION"),
    ];
    const [s] = detectRecurring(txns);
    expect(s!.priceIncrease).toEqual({ fromCents: 8_900, toCents: 9_900 });
    expect(s!.typicalCents).toBe(9_900);
  });

  it("never flags a variable bill as a price increase", () => {
    const amounts = [41_200, 39_850, 44_100, 40_300, 42_900, 45_000];
    const txns = amounts.map((c, i) => tx(addMonths("2026-01-20", i), -c, "BAYLINE POWER & LIGHT"));
    const [s] = detectRecurring(txns);
    expect(s!.cadence).toBe("monthly");
    expect(s!.priceIncrease).toBeNull();
  });

  it("flags a duplicate charge in one cycle", () => {
    const txns = monthly("2026-01-10", 5, 4_500, "STEAMLINE ESPRESSO SVC");
    const dup = tx("2026-03-11", -4_500, "STEAMLINE ESPRESSO SVC");
    const [s] = detectRecurring([...txns, dup]);
    expect(s!.duplicateTransactionIds).toEqual([dup.id]);
  });

  it("tolerates one missed charge", () => {
    const txns = monthly("2026-01-05", 6, 1_500, "CLOUDCRATE").filter((_, i) => i !== 3);
    expect(detectRecurring(txns)[0]!.cadence).toBe("monthly");
  });

  it("finds weekly and yearly series", () => {
    const w = Array.from({ length: 6 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 2, 2 + i * 7)).toISOString().slice(0, 10);
      return tx(d, -32_000, "VALLEY CREAMERY");
    });
    expect(detectRecurring(w)[0]!.cadence).toBe("weekly");
    const y = [tx("2025-02-01", -29_900, "DOMAINWORKS"), tx("2026-02-03", -29_900, "DOMAINWORKS")];
    expect(detectRecurring(y)[0]!.cadence).toBe("yearly");
  });

  it("ignores irregular spending and income", () => {
    const random = [
      tx("2026-01-03", -1_200, "CORNER MARKET"),
      tx("2026-01-09", -5_600, "CORNER MARKET"),
      tx("2026-02-21", -900, "CORNER MARKET"),
    ];
    const income = monthly("2026-01-01", 6, -50_000, "RENT FROM SUBTENANT");
    expect(detectRecurring([...random, ...income])).toEqual([]);
  });
});
