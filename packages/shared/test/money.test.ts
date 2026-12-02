import { describe, expect, it } from "vitest";
import {
  MoneyError,
  addMoney,
  assertCents,
  formatCents,
  parseCents,
  roundHalfAwayFromZero,
  sumCents,
} from "../src/money.js";

describe("money (C1)", () => {
  it("parses amounts to integer cents", () => {
    expect(parseCents("12.34")).toBe(1234);
    expect(parseCents("$1,234.5")).toBe(123450);
    expect(parseCents("-0.07")).toBe(-7);
    expect(parseCents("7")).toBe(700);
  });

  it("rejects fractions of a cent and junk", () => {
    expect(() => parseCents("1.005")).toThrow(MoneyError);
    expect(() => parseCents("abc")).toThrow(MoneyError);
    expect(() => parseCents("")).toThrow(MoneyError);
  });

  it("formats exactly, with grouping and sign", () => {
    expect(formatCents(123456789)).toBe("$1,234,567.89");
    expect(formatCents(-5)).toBe("-$0.05");
    expect(formatCents(100, "USD", { sign: true })).toBe("+$1.00");
    expect(formatCents(0)).toBe("$0.00");
    expect(formatCents(250, "JPY")).toBe("JPY 2.50");
  });

  it("round-trips every cent value without float drift", () => {
    for (let c = -100_000; c <= 100_000; c += 7) {
      expect(parseCents(formatCents(c).replace("$", ""))).toBe(c);
    }
  });

  it("refuses floats and unsafe integers", () => {
    expect(() => assertCents(0.1)).toThrow(MoneyError);
    expect(() => assertCents(2 ** 53)).toThrow(MoneyError);
    expect(() => sumCents([Number.MAX_SAFE_INTEGER, 1])).toThrow(MoneyError);
  });

  it("never mixes currencies", () => {
    expect(
      addMoney([
        { amountCents: 1, currency: "USD" },
        { amountCents: 2, currency: "USD" },
      ]),
    ).toEqual({
      amountCents: 3,
      currency: "USD",
    });
    expect(() =>
      addMoney([
        { amountCents: 1, currency: "USD" },
        { amountCents: 1, currency: "EUR" },
      ]),
    ).toThrow(/cannot add EUR to USD/);
  });

  it("rounds half away from zero on integers", () => {
    expect(roundHalfAwayFromZero(3045, 100)).toBe(30); // 30.45
    expect(roundHalfAwayFromZero(3050, 100)).toBe(31); // 30.50
    expect(roundHalfAwayFromZero(-3050, 100)).toBe(-31);
  });
});
