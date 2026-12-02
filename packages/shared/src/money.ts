/**
 * Money is integer cents (C1). A positive amount is money in, negative is money out (C2).
 *
 * Nothing here divides a cent value by 100 to get a float; parsing and formatting work on
 * the digits, so no amount ever passes through a binary float.
 */

export type Cents = number;

export class MoneyError extends Error {}

export function assertCents(value: unknown, name = "amount"): asserts value is Cents {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new MoneyError(`${name} must be a whole number of cents, got ${String(value)}`);
  }
}

/** Parse "1,234.56", "-12.5", "$7" into cents. More than two decimal places is an error. */
export function parseCents(input: string): Cents {
  const s = input.trim().replace(/[$,\s]/g, "");
  const m = /^([+-])?(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new MoneyError(`not an amount: ${JSON.stringify(input)}`);
  const [, sign, whole, frac = ""] = m;
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) throw new MoneyError(`amount too large: ${input}`);
  return sign === "-" ? -cents : cents;
}

const SYMBOLS: Record<string, string> = { USD: "$", CAD: "CA$", EUR: "€", GBP: "£" };

/** Format cents as "$1,234.56" / "-$12.50". Exact: built from the digits, not a float. */
export function formatCents(cents: Cents, currency = "USD", opts: { sign?: boolean } = {}): string {
  assertCents(cents);
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.trunc(abs / 100); // integer division of a safe integer is exact
  const frac = String(abs % 100).padStart(2, "0");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const symbol = SYMBOLS[currency] ?? `${currency} `;
  const prefix = negative ? "-" : opts.sign && cents > 0 ? "+" : "";
  return `${prefix}${symbol}${grouped}.${frac}`;
}

/** Sum amounts of one currency, refusing to overflow the safe-integer range. */
export function sumCents(amounts: Iterable<Cents>): Cents {
  let total = 0;
  for (const a of amounts) {
    assertCents(a);
    total += a;
    if (!Number.isSafeInteger(total)) throw new MoneyError("sum overflows safe integer range");
  }
  return total;
}

export interface Money {
  amountCents: Cents;
  currency: string;
}

/** Add amounts that must share a currency (C1: currencies are never mixed). */
export function addMoney(items: Money[]): Money {
  if (items.length === 0) throw new MoneyError("nothing to add");
  const currency = items[0]!.currency;
  for (const m of items) {
    if (m.currency !== currency) throw new MoneyError(`cannot add ${m.currency} to ${currency}`);
  }
  return { amountCents: sumCents(items.map((m) => m.amountCents)), currency };
}

/** Round half away from zero: used for fees, e.g. 2.9% of 1,050 cents = 30.45 -> 30. */
export function roundHalfAwayFromZero(numerator: number, denominator: number): Cents {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0) {
    throw new MoneyError("roundHalfAwayFromZero takes safe integers and a positive denominator");
  }
  const sign = numerator < 0 ? -1 : 1;
  const n = Math.abs(numerator);
  const q = Math.trunc(n / denominator);
  const r = n - q * denominator;
  return sign * (r * 2 >= denominator ? q + 1 : q);
}
