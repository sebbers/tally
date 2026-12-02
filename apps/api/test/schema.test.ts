import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { createDb } from "../src/db/database.js";
import { createTestDb, seedBasics, type TestDb } from "./helpers.js";

let t: TestDb;
let ids: Awaited<ReturnType<typeof seedBasics>>;

beforeAll(async () => {
  t = await createTestDb();
  ids = await seedBasics(t.db);
});
afterAll(async () => {
  await t?.drop();
});

const txn = (provider_txn_id: string, amount_cents: number, posted_date = "2026-11-17") => ({
  org_id: ids.orgId,
  account_id: ids.accountId,
  provider_txn_id,
  posted_date,
  authorized_date: null,
  amount_cents,
  currency: "USD",
  description: "STRIPE TRANSFER",
  merchant_name: null,
  category_id: null,
  note: null,
});

async function payout(stripe_payout_id: string, amount_cents: number) {
  return t.db
    .insertInto("stripe_payouts")
    .values({
      org_id: ids.orgId,
      connection_id: ids.connectionId,
      stripe_payout_id,
      amount_cents,
      currency: "USD",
      created_date: "2026-11-16",
      arrival_date: "2026-11-17",
      status: "paid",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
}

describe("migrations", () => {
  it("are idempotent", async () => {
    expect(await migrate(t.url)).toEqual([]);
  });
});

describe("money and dates in the database (C1)", () => {
  it("round-trips bigint cents as safe integers and dates as ISO strings", async () => {
    const big = 9_007_199_254_740_000; // just under 2^53
    const row = await t.db
      .insertInto("transactions")
      .values(txn("c1-big", big))
      .returning(["amount_cents", "posted_date"])
      .executeTakeFirstOrThrow();
    expect(row.amount_cents).toBe(big);
    expect(row.posted_date).toBe("2026-11-17");
  });

  it("refuses to read a bigint that would lose cents", async () => {
    await t.db.insertInto("transactions").values(txn("c1-unsafe", 1)).execute();
    await sql`update transactions set amount_cents = 9007199254740993 where provider_txn_id = 'c1-unsafe'`.execute(
      t.db,
    );
    await expect(
      t.db.selectFrom("transactions").select("amount_cents").where("provider_txn_id", "=", "c1-unsafe").execute(),
    ).rejects.toThrow(/safe integer/);
    await t.db.deleteFrom("transactions").where("provider_txn_id", "=", "c1-unsafe").execute();
  });
});

describe("idempotent imports (C3)", () => {
  it("rejects a second row with the same provider id, and upserts instead", async () => {
    await t.db.insertInto("transactions").values(txn("plaid_abc", 500)).execute();
    await expect(t.db.insertInto("transactions").values(txn("plaid_abc", 500)).execute()).rejects.toThrow(
      /duplicate key/,
    );
    await t.db
      .insertInto("transactions")
      .values(txn("plaid_abc", 650))
      .onConflict((oc) => oc.columns(["org_id", "provider_txn_id"]).doUpdateSet({ amount_cents: 650 }))
      .execute();
    const rows = await t.db
      .selectFrom("transactions")
      .select("amount_cents")
      .where("provider_txn_id", "=", "plaid_abc")
      .execute();
    expect(rows).toEqual([{ amount_cents: 650 }]);
  });

  it("survives many concurrent upserts of the same rows", async () => {
    const work = Array.from({ length: 12 }, () =>
      t.db
        .insertInto("transactions")
        .values(Array.from({ length: 50 }, (_, i) => txn(`race_${i}`, 100 + i)))
        .onConflict((oc) => oc.columns(["org_id", "provider_txn_id"]).doNothing())
        .execute(),
    );
    await Promise.all(work);
    const { count } = await t.db
      .selectFrom("transactions")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("provider_txn_id", "like", "race_%")
      .executeTakeFirstOrThrow();
    expect(Number(count)).toBe(50);
  });
});

describe("one-to-one matches under concurrency (C5)", () => {
  it("lets exactly one of two simultaneous matches claim a deposit", async () => {
    const deposit = await t.db
      .insertInto("transactions")
      .values(txn("dep_race", 12_345))
      .returning("id")
      .executeTakeFirstOrThrow();
    const p1 = await payout("po_race_1", 12_345);
    const p2 = await payout("po_race_2", 12_345);
    const attempt = (payoutId: string) =>
      t.db
        .insertInto("matches")
        .values({
          org_id: ids.orgId,
          payout_id: payoutId,
          transaction_id: deposit.id,
          kind: "manual",
          rule: "manual",
          score: null,
          business_day_delta: null,
          note: null,
          created_by: null,
        })
        .execute();
    const results = await Promise.allSettled([attempt(p1.id), attempt(p2.id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("does not let one payout take two deposits", async () => {
    const p = await payout("po_two", 777);
    const d1 = await t.db
      .insertInto("transactions")
      .values(txn("dep_two_a", 777))
      .returning("id")
      .executeTakeFirstOrThrow();
    const d2 = await t.db
      .insertInto("transactions")
      .values(txn("dep_two_b", 777))
      .returning("id")
      .executeTakeFirstOrThrow();
    const values = (transaction_id: string) => ({
      org_id: ids.orgId,
      payout_id: p.id,
      transaction_id,
      kind: "auto" as const,
      rule: "exact_amount_in_window",
      score: 100,
      business_day_delta: 0,
      note: null,
      created_by: null,
    });
    await t.db.insertInto("matches").values(values(d1.id)).execute();
    await expect(t.db.insertInto("matches").values(values(d2.id)).execute()).rejects.toThrow(/duplicate key/);
  });
});

describe("append-only audit log (C8)", () => {
  it("refuses updates and deletes", async () => {
    const row = await t.db
      .insertInto("audit_log")
      .values({
        org_id: ids.orgId,
        actor_id: null,
        action: "categorize",
        entity: "transaction",
        entity_id: "x",
        before: null,
        after: JSON.stringify({ category: "dairy" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(
      t.db.updateTable("audit_log").set({ action: "tampered" }).where("id", "=", row.id).execute(),
    ).rejects.toThrow(/append-only/);
    await expect(t.db.deleteFrom("audit_log").where("id", "=", row.id).execute()).rejects.toThrow(/append-only/);
  });

  it("allows deleting a whole company's history only inside a purge", async () => {
    const org = await t.db
      .insertInto("orgs")
      .values({ name: "Expired demo", is_demo: true, expires_at: new Date() })
      .returning("id")
      .executeTakeFirstOrThrow();
    await t.db
      .insertInto("audit_log")
      .values({ org_id: org.id, actor_id: null, action: "x", entity: "x", entity_id: "x", before: null, after: null })
      .execute();
    await expect(t.db.deleteFrom("orgs").where("id", "=", org.id).execute()).rejects.toThrow(/append-only/);
    await t.db.transaction().execute(async (tx) => {
      await sql`set local tally.purging_org = 'on'`.execute(tx);
      await tx.deleteFrom("orgs").where("id", "=", org.id).execute();
    });
    const left = await t.db.selectFrom("audit_log").select("id").where("org_id", "=", org.id).execute();
    expect(left).toEqual([]);
  });
});

describe("pool", () => {
  it("a second Kysely over the same pool sees the same data", async () => {
    const other = createDb(t.pool);
    const n = await other.selectFrom("orgs").select("id").execute();
    expect(n.length).toBeGreaterThan(0);
  });
});
