/** Pure parts of the importers: secrets (C10), Plaid amounts and sign (C1, C2), page folding (C3). */
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, secretAad, SecretError } from "../src/crypto.js";
import { ProviderError, redactSecrets } from "../src/importers/http.js";
import { planPages, plaidAmountToCents, type PlaidSyncPage } from "../src/importers/plaid.js";
import { checkStripeKey } from "../src/importers/stripe.js";
import { plaidTxn } from "./fakes.js";

const KEY = Buffer.alloc(32, 9).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 8).toString("base64");
const AAD = secretAad("org-1", "stripe", "acct_1");

describe("secrets at rest (C10)", () => {
  it("round-trips, with a fresh IV every time", () => {
    const a = encryptSecret(KEY, "rk_test_abc123456", AAD);
    const b = encryptSecret(KEY, "rk_test_abc123456", AAD);
    expect(decryptSecret(KEY, a, AAD)).toBe("rk_test_abc123456");
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(1, 13).equals(b.subarray(1, 13))).toBe(false); // IVs differ
    expect(a.length).toBe(1 + 12 + 16 + "rk_test_abc123456".length);
    expect(a.toString("latin1")).not.toContain("abc123456");
  });

  it.each([
    ["ciphertext", 30],
    ["iv", 2],
    ["auth tag", 20],
  ])("fails when the %s is tampered with", (_part, offset) => {
    const blob = encryptSecret(KEY, "access-sandbox-123", AAD);
    blob[offset] = blob[offset]! ^ 0x01;
    expect(() => decryptSecret(KEY, blob, AAD)).toThrow(SecretError);
  });

  it("fails with the wrong key, or on another connection's row (associated data)", () => {
    const blob = encryptSecret(KEY, "access-sandbox-123", AAD);
    expect(() => decryptSecret(OTHER_KEY, blob, AAD)).toThrow(SecretError);
    expect(() => decryptSecret(KEY, blob, secretAad("org-2", "stripe", "acct_1"))).toThrow(SecretError);
  });

  it("fails on a truncated or unversioned blob", () => {
    const blob = encryptSecret(KEY, "x", AAD);
    expect(() => decryptSecret(KEY, blob.subarray(0, 20), AAD)).toThrow(SecretError);
    const v0 = Buffer.from(blob);
    v0[0] = 0;
    expect(() => decryptSecret(KEY, v0, AAD)).toThrow(SecretError);
  });
});

describe("Plaid amounts: cents and the one sign flip (C1, C2)", () => {
  it.each([
    [12.5, -1250],
    [0.1, -10],
    [0.01, -1],
    [-0.1, 10],
    [100, -10000],
    [-250, 25000],
    [1234567.89, -123456789],
    [-1234567.89, 123456789],
    [19.99, -1999],
    [0.29, -29], // 0.29 * 100 is 28.999999999999996 in float math
    [1.005, null], // three decimals: refused, never rounded
  ])("%s -> %s", (plaid, cents) => {
    if (cents === null) expect(() => plaidAmountToCents(plaid)).toThrow(ProviderError);
    else expect(plaidAmountToCents(plaid)).toBe(cents);
  });

  it("parses amounts the way JSON delivers them", () => {
    const { amount } = JSON.parse('{"amount": 12.50}') as { amount: number };
    expect(plaidAmountToCents(amount)).toBe(-1250);
  });

  it("never returns -0", () => {
    expect(Object.is(plaidAmountToCents(0), 0)).toBe(true);
    expect(Object.is(plaidAmountToCents(-0), 0)).toBe(true);
  });

  it.each([1e-7, 5e-324, 0.30000000000000004, 12.345, 1e21, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses %s rather than round it",
    (v) => {
      expect(() => plaidAmountToCents(v)).toThrow(ProviderError);
    },
  );
});

const page = (p: Partial<PlaidSyncPage>): PlaidSyncPage => ({
  added: [],
  modified: [],
  removed: [],
  next_cursor: "c",
  has_more: false,
  ...p,
});

describe("folding sync pages (C3)", () => {
  it("keeps each transaction's latest state, and drops one removed later in the run", () => {
    const plan = planPages([
      page({ added: [plaidTxn({ id: "a", amount: 10 }), plaidTxn({ id: "b", amount: 5 })] }),
      page({ modified: [plaidTxn({ id: "a", amount: 11 })], removed: [{ transaction_id: "b" }] }),
      page({ removed: [{ transaction_id: "z" }] }),
    ]);
    expect(plan.upserts.map((t) => [t.providerTxnId, t.amountCents])).toEqual([["a", -1100]]);
    expect(plan.removedIds.sort()).toEqual(["b", "z"]);
  });

  it("a transaction removed then added again is kept", () => {
    const plan = planPages([
      page({ removed: [{ transaction_id: "a" }] }),
      page({ added: [plaidTxn({ id: "a", amount: -3 })] }),
    ]);
    expect(plan.upserts.map((t) => [t.providerTxnId, t.amountCents])).toEqual([["a", 300]]);
    expect(plan.removedIds).toEqual([]);
  });

  it("refuses a transaction without an ISO currency", () => {
    const t = { ...plaidTxn({ id: "a", amount: 1 }), iso_currency_code: null, unofficial_currency_code: "BTC" };
    expect(() => planPages([page({ added: [t] })])).toThrow(/currency/);
  });
});

describe("Stripe keys", () => {
  it.each(["sk_live_abcdefgh1234", "rk_live_abcdefgh1234"])("refuses live key %s", (k) => {
    expect(checkStripeKey(k)).toMatchObject({ ok: false, code: "live_key_refused" });
  });
  it.each(["pk_test_abcdefgh1234", "sk_test_", "whsec_abcdefgh1234", "rk_test_abc def"])("refuses %s", (k) => {
    expect(checkStripeKey(k)).toMatchObject({ ok: false, code: "invalid_key" });
  });
  it.each(["rk_test_51FakeKey0001", "sk_test_51FakeKey0001"])("accepts %s", (k) => {
    expect(checkStripeKey(k)).toEqual({ ok: true });
  });

  it("redacts keys and tokens from provider messages", () => {
    expect(redactSecrets("Invalid API Key provided: sk_test_****1234")).toBe(
      "Invalid API Key provided: sk_test_[redacted]",
    );
    expect(redactSecrets("token access-sandbox-5f1c-2b9e is bad")).toBe("token access-sandbox-[redacted] is bad");
  });
});
