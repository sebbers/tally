/**
 * Stripe through the real routes and real Postgres, with a fake Stripe API: key checks,
 * payouts and their balance transactions, status changes, idempotent re-syncs (C3),
 * concurrent syncs under the advisory lock, and the reconcile hand-off.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { reconcileOrg } from "../src/services/reconcile.js";
import { createFakeApp, createOrg, gate, STRIPE_TEST_KEY, stripeBt, stripePayout, type FakeStripe } from "./fakes.js";
import { createTestDb, signIn, type TestDb } from "./helpers.js";

// Track C owns reconcileOrg; here we only check that a successful sync calls it.
vi.mock("../src/services/reconcile.js", () => ({ reconcileOrg: vi.fn(async () => {}) }));

let t: TestDb;
let app: FastifyInstance;
let stripe: FakeStripe;
let cookie: string;
let orgId: string;
let connectionId: string;

beforeAll(async () => {
  t = await createTestDb();
  const made = await createFakeApp(t);
  app = made.app;
  stripe = made.fakes.stripe;
  cookie = await signIn(app, t, "owner@example.com");
  orgId = await createOrg(app, cookie);

  stripe.payouts = [
    stripePayout("po_A", 9_710, "paid", 0),
    stripePayout("po_B", 4_850, "in_transit", 5),
    stripePayout("po_C", 2_000, "failed", 6, "account_closed"),
  ];
  stripe.balanceTxns.set("po_A", [
    stripeBt("txn_A1", "charge", 5_000, 175),
    stripeBt("txn_A2", "charge", 6_000, 204),
    stripeBt("txn_A3", "refund", -900, 0),
    stripeBt("txn_A4", "adjustment", -11, 0, "other_adjustment"),
    stripeBt("txn_A0", "payout", -9_710, 0),
  ]);
  stripe.balanceTxns.set("po_B", [stripeBt("txn_B1", "charge", 5_000, 150, "charge", 5)]);
  stripe.balanceTxns.set("po_C", [stripeBt("txn_C1", "charge", 2_000, 0, "charge", 6)]);
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

const post = (url: string, payload: unknown = {}) =>
  app.inject({ method: "POST", url: `/api/orgs/${orgId}${url}`, headers: { cookie }, payload: payload as object });
const sync = () => post(`/connections/${connectionId}/sync`);

const payouts = () =>
  t.db
    .selectFrom("stripe_payouts")
    .select(["stripe_payout_id", "amount_cents", "currency", "status", "created_date", "arrival_date", "failure_code"])
    .where("org_id", "=", orgId)
    .orderBy("stripe_payout_id")
    .execute();
const balanceTxns = () =>
  t.db
    .selectFrom("stripe_balance_txns as b")
    .innerJoin("stripe_payouts as p", "p.id", "b.payout_id")
    .select(["b.stripe_txn_id", "p.stripe_payout_id", "b.amount_cents", "b.fee_cents", "b.net_cents", "b.type"])
    .where("b.org_id", "=", orgId)
    .orderBy("b.stripe_txn_id")
    .execute();

describe("connect Stripe", () => {
  it.each(["sk_live_51RealLiveKey000", "rk_live_51RealLiveKey000"])(
    "refuses live key %s with 400 and never calls Stripe",
    async (key) => {
      stripe.calls = [];
      const r = await post("/connections/stripe", { key });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe("live_key_refused");
      expect(r.body).not.toContain(key);
      expect(stripe.calls).toEqual([]);
    },
  );

  it("refuses a publishable key", async () => {
    const r = await post("/connections/stripe", { key: "pk_test_51Publishable000" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("invalid_key");
  });

  it("refuses a test key Stripe rejects, without echoing it", async () => {
    const key = "rk_test_51WrongKeyAbCdEf99";
    const r = await post("/connections/stripe", { key });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("stripe_rejected");
    expect(r.body).not.toContain(key);
    expect(r.body).not.toContain("Ef99");
  });

  it("validates the key with one call and stores it encrypted", async () => {
    stripe.calls = [];
    const r = await post("/connections/stripe", { key: STRIPE_TEST_KEY });
    expect(r.statusCode).toBe(201);
    expect(stripe.calls).toEqual(["/v1/account"]);
    connectionId = r.json().connection.id;
    expect(r.json().connection).toMatchObject({
      provider: "stripe",
      status: "active",
      displayName: "Pinecone Pottery",
    });
    expect(r.body).not.toContain(STRIPE_TEST_KEY);
    const row = await t.db
      .selectFrom("connections")
      .select(["secret_enc", "external_id"])
      .where("id", "=", connectionId)
      .executeTakeFirstOrThrow();
    expect(row.external_id).toBe("acct_1FakeAcct0001");
    expect(row.secret_enc!.toString("latin1")).not.toContain(STRIPE_TEST_KEY);
  });
});

describe("Stripe sync", () => {
  it("imports payouts and each payout's balance transactions, amounts untouched (C2)", async () => {
    vi.mocked(reconcileOrg).mockClear();
    const r = await sync();
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().summary).toEqual({
      provider: "stripe",
      payouts: 3,
      newPayouts: 3,
      statusChanges: [],
      balanceTxns: 7,
    });
    expect(await payouts()).toEqual([
      {
        stripe_payout_id: "po_A",
        amount_cents: 9710,
        currency: "USD",
        status: "paid",
        created_date: "2026-10-31",
        arrival_date: "2026-11-02",
        failure_code: null,
      },
      {
        stripe_payout_id: "po_B",
        amount_cents: 4850,
        currency: "USD",
        status: "in_transit",
        created_date: "2026-11-05",
        arrival_date: "2026-11-07",
        failure_code: null,
      },
      {
        stripe_payout_id: "po_C",
        amount_cents: 2000,
        currency: "USD",
        status: "failed",
        created_date: "2026-11-06",
        arrival_date: "2026-11-08",
        failure_code: "account_closed",
      },
    ]);
    const bts = await balanceTxns();
    expect(bts.map((b) => [b.stripe_txn_id, b.stripe_payout_id, b.amount_cents, b.fee_cents, b.net_cents])).toEqual([
      ["txn_A0", "po_A", -9710, 0, -9710],
      ["txn_A1", "po_A", 5000, 175, 4825],
      ["txn_A2", "po_A", 6000, 204, 5796],
      ["txn_A3", "po_A", -900, 0, -900],
      ["txn_A4", "po_A", -11, 0, -11],
      ["txn_B1", "po_B", 5000, 150, 4850],
      ["txn_C1", "po_C", 2000, 0, 2000],
    ]);
    // The swept nets add up to the payout (C6 is checked by track C; the data must allow it).
    const swept = bts.filter((b) => b.stripe_payout_id === "po_A" && b.type !== "payout");
    expect(swept.reduce((s, b) => s + b.net_cents, 0)).toBe(9710);

    const today = new Date().toISOString().slice(0, 10);
    expect(vi.mocked(reconcileOrg)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reconcileOrg).mock.calls[0]!.slice(1)).toEqual([orgId, today]);
  });

  it("re-syncing duplicates nothing and only refetches what changed (C3)", async () => {
    const [p0, b0] = [await payouts(), await balanceTxns()];
    stripe.calls = [];
    const r = await sync();
    expect(r.statusCode).toBe(200);
    expect(r.json().summary).toMatchObject({ payouts: 3, newPayouts: 0, statusChanges: [], balanceTxns: 0 });
    expect(await payouts()).toEqual(p0);
    expect(await balanceTxns()).toEqual(b0);
    expect(stripe.calls.every((c) => c.startsWith("/v1/payouts?"))).toBe(true);
    expect(stripe.calls[0]).toContain("created%5Bgte%5D="); // looks back from the last sync
  });

  it("picks up status changes and new payouts", async () => {
    stripe.payouts[1] = stripePayout("po_B", 4_850, "paid", 5);
    stripe.payouts.push(stripePayout("po_D", 1_234, "pending", 9));
    stripe.balanceTxns.set("po_D", [stripeBt("txn_D1", "charge", 1_300, 66, "charge", 9)]);
    stripe.calls = [];
    const r = await sync();
    expect(r.statusCode).toBe(200);
    expect(r.json().summary).toMatchObject({
      payouts: 4,
      newPayouts: 1,
      statusChanges: [{ payout: "po_B", from: "in_transit", to: "paid" }],
      balanceTxns: 2,
    });
    const fetched = stripe.calls.filter((c) => c.startsWith("/v1/balance_transactions"));
    expect(fetched).toEqual([
      "/v1/balance_transactions?payout=po_B&limit=100",
      "/v1/balance_transactions?payout=po_D&limit=100",
    ]);
    expect((await payouts()).map((p) => [p.stripe_payout_id, p.status])).toEqual([
      ["po_A", "paid"],
      ["po_B", "paid"],
      ["po_C", "failed"],
      ["po_D", "pending"],
    ]);
    expect((await balanceTxns()).length).toBe(8);
  });

  it("refuses non-integer amounts from Stripe (C1)", async () => {
    stripe.payouts.push({ ...stripePayout("po_E", 1, "pending", 10), amount: 12.5 });
    const r = await sync();
    expect(r.statusCode).toBe(502);
    expect(r.json().providerCode).toBe("unexpected_response");
    stripe.payouts.pop();
    expect((await sync()).statusCode).toBe(200);
  });
});

describe("concurrent syncs of one connection", () => {
  it("are serialized: a second sync while one runs gets 409, and nothing is duplicated", async () => {
    const counts = async () => [(await payouts()).length, (await balanceTxns()).length];
    const before = await counts();
    const hold = gate();
    const entered = gate();
    stripe.hold = hold.promise;
    stripe.onRequest = () => entered.open();
    try {
      const first = sync();
      await entered.promise; // the first sync holds the lock and is waiting on Stripe
      const second = await sync();
      expect(second.statusCode).toBe(409);
      expect(second.json().error).toBe("sync_in_progress");
      hold.open();
      expect((await first).statusCode).toBe(200);
    } finally {
      stripe.hold = undefined;
      stripe.onRequest = undefined;
    }
    // The lock was released: the next sync runs.
    expect((await sync()).statusCode).toBe(200);
    expect(await counts()).toEqual(before);
  });

  it("many at once: each one either syncs or gets 409, and the rows stay the same", async () => {
    const counts = async () => [(await payouts()).length, (await balanceTxns()).length];
    const before = await counts();
    const results = await Promise.all(Array.from({ length: 8 }, () => sync()));
    const codes = results.map((r) => r.statusCode);
    expect(codes.every((c) => c === 200 || c === 409)).toBe(true);
    expect(codes).toContain(200);
    expect(await counts()).toEqual(before);
  });
});
