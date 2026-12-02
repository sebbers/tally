/**
 * Plaid through the real routes and real Postgres, with a fake Plaid API:
 * Link, exchange, the cursor protocol (C4), sign and cents (C1, C2), idempotency, pending ->
 * posted and removals (C3), and failures.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeApp, createOrg, PLAID_ACCESS_TOKEN, PLAID_ITEM_ID, plaidTxn, type FakePlaid } from "./fakes.js";
import { createTestDb, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let plaid: FakePlaid;
let cookie: string;
let orgId: string;
let connectionId: string;

beforeAll(async () => {
  t = await createTestDb();
  const made = await createFakeApp(t);
  app = made.app;
  plaid = made.fakes.plaid;
  cookie = await signIn(app, t, "owner@example.com");
  orgId = await createOrg(app, cookie);
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

const post = (url: string, payload: unknown = {}) =>
  app.inject({ method: "POST", url: `/api/orgs/${orgId}${url}`, headers: { cookie }, payload: payload as object });
const sync = () => post(`/connections/${connectionId}/sync`);

const rows = () =>
  t.db
    .selectFrom("transactions")
    .select(["id", "provider_txn_id", "amount_cents", "pending", "version", "note", "description", "currency"])
    .where("org_id", "=", orgId)
    .orderBy("provider_txn_id")
    .execute();
const cursor = async () =>
  (await t.db.selectFrom("connections").select("cursor").where("id", "=", connectionId).executeTakeFirstOrThrow())
    .cursor;

describe("Plaid Link", () => {
  it("creates a link token", async () => {
    const r = await post("/connections/plaid/link-token");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      linkToken: "link-sandbox-af1a0311-da53-4636-b754-dd15cc058176",
      expiration: "2026-12-01T16:00:00Z",
    });
  });

  it("refuses a bad public token with 400, storing nothing", async () => {
    const r = await post("/connections/plaid/exchange", { publicToken: "public-sandbox-nope" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("plaid_rejected");
    expect(await t.db.selectFrom("connections").select("id").where("org_id", "=", orgId).execute()).toEqual([]);
  });

  it("exchanges the public token, stores the access token encrypted, and lists the accounts", async () => {
    const r = await post("/connections/plaid/exchange", {
      publicToken: "public-sandbox-good",
      institutionName: "Harbor Test Bank",
    });
    expect(r.statusCode).toBe(201);
    const { connection } = r.json();
    connectionId = connection.id;
    expect(connection).toMatchObject({ provider: "plaid", status: "active", displayName: "Harbor Test Bank" });
    expect(connection.accounts.map((a: { name: string }) => a.name)).toEqual([
      "Harbor Checking Account",
      "Harbor Savings Account",
    ]);
    expect(r.body).not.toContain(PLAID_ACCESS_TOKEN);
    expect(r.body).not.toContain(PLAID_ITEM_ID);

    const stored = await t.db
      .selectFrom("connections")
      .select("secret_enc")
      .where("id", "=", connectionId)
      .executeTakeFirstOrThrow();
    expect(stored.secret_enc!.toString("latin1")).not.toContain(PLAID_ACCESS_TOKEN);

    // Linking the same item again refreshes it rather than adding a second connection.
    const again = await post("/connections/plaid/exchange", { publicToken: "public-sandbox-good" });
    expect(again.statusCode).toBe(200);
    expect(again.json().connection.id).toBe(connectionId);
    expect(again.json().connection.displayName).toBe("Harbor Test Bank");
  });
});

describe("Plaid /transactions/sync", () => {
  it("pages to the end, flips the sign, converts to cents, and restarts on a mutation (C2, C4)", async () => {
    plaid.sync.set("", [
      {
        added: [
          plaidTxn({ id: "t1", amount: 12.5 }), // money out
          plaidTxn({ id: "t2", amount: -1000.1, name: "STRIPE TRANSFER", merchant: null }), // money in
        ],
        next: "c1",
        hasMore: true,
      },
    ]);
    plaid.sync.set("c1", [
      { errorCode: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" },
      {
        added: [plaidTxn({ id: "t3", amount: 0.1, pending: true, name: "CORNER CAFE" })],
        modified: [plaidTxn({ id: "t1", amount: 13 })],
        next: "c2",
      },
    ]);
    plaid.calls = [];
    const r = await sync();
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().summary).toMatchObject({ provider: "plaid", pages: 2, restarts: 1, upserted: 3, removed: 0 });
    // Restarted from the start cursor of the loop, not the failing page's.
    expect(plaid.syncCursors()).toEqual(["", "c1", "", "c1"]);
    expect((await rows()).map((x) => [x.provider_txn_id, x.amount_cents, x.pending, x.currency])).toEqual([
      ["t1", -1300, false, "USD"],
      ["t2", 100010, false, "USD"],
      ["t3", -10, true, "USD"],
    ]);
    expect(await cursor()).toBe("c2");
  });

  it("a re-sync with nothing new changes nothing", async () => {
    plaid.sync.set("c2", [{ next: "c2" }]);
    const before = await rows();
    const r = await sync();
    expect(r.statusCode).toBe(200);
    expect(await rows()).toEqual(before);
  });

  it("replaying the whole history from scratch neither duplicates nor bumps versions (C3)", async () => {
    const before = await rows();
    await t.db.updateTable("connections").set({ cursor: null }).where("id", "=", connectionId).execute();
    const r = await sync();
    expect(r.statusCode).toBe(200);
    expect(await rows()).toEqual(before);
    expect(await cursor()).toBe("c2");
  });

  it("a posted transaction replaces its pending one and keeps its note (C3)", async () => {
    const pending = (await rows()).find((x) => x.provider_txn_id === "t3")!;
    await t.db.updateTable("transactions").set({ note: "team coffee" }).where("id", "=", pending.id).execute();
    plaid.sync.set("c2", [
      {
        added: [plaidTxn({ id: "t4", amount: 0.12, pendingId: "t3", name: "CORNER CAFE" })],
        removed: [{ transaction_id: "t3" }, { transaction_id: "t2" }],
        next: "c3",
      },
    ]);
    const r = await sync();
    expect(r.statusCode).toBe(200);
    expect(r.json().summary).toMatchObject({ pendingPosted: 1, removed: 1 });
    const after = await rows();
    expect(after.map((x) => x.provider_txn_id)).toEqual(["t1", "t4"]);
    const posted = after.find((x) => x.provider_txn_id === "t4")!;
    expect(posted).toMatchObject({ id: pending.id, note: "team coffee", pending: false, amount_cents: -12 });
    expect(posted.version).toBeGreaterThan(pending.version);
  });

  it("a bad amount fails the sync, records the error, and keeps the old cursor and rows", async () => {
    const before = await rows();
    plaid.sync.set("c3", [{ added: [plaidTxn({ id: "t9", amount: 1e-7 })], next: "c4" }]);
    const r = await sync();
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ error: "sync_failed", providerCode: "bad_amount" });
    expect(await rows()).toEqual(before);
    expect(await cursor()).toBe("c3");

    const list = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/connections`, headers: { cookie } });
    const conn = list.json().connections[0];
    expect(conn.status).toBe("error");
    expect(conn.lastError).toMatch(/can't store exactly/);

    // Fixed upstream: the next sync clears the error.
    plaid.sync.set("c3", [{ added: [plaidTxn({ id: "t9", amount: 1 })], next: "c4" }]);
    expect((await sync()).statusCode).toBe(200);
    const fixed = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/connections`, headers: { cookie } });
    expect(fixed.json().connections[0]).toMatchObject({ status: "active", lastError: null });
  });

  it("gives up after repeated mutations instead of looping forever", async () => {
    plaid.sync.set("c4", [{ errorCode: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" }]);
    plaid.calls = [];
    const r = await sync();
    expect(r.statusCode).toBe(502);
    expect(r.json().providerCode).toBe("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION");
    expect(plaid.syncCursors().length).toBe(6); // first try + 5 restarts
    expect(await cursor()).toBe("c4");
  });

  it("audits the connect and every sync result, without secrets (C8, C10)", async () => {
    const log = await t.db
      .selectFrom("audit_log")
      .select(["action", "actor_id", "after"])
      .where("org_id", "=", orgId)
      .orderBy("id")
      .execute();
    const actions = log.map((l) => l.action);
    expect(actions[0]).toBe("connection.connected");
    expect(actions[1]).toBe("connection.reconnected");
    expect(actions).toContain("connection.synced");
    expect(actions).toContain("connection.sync_failed");
    expect(log.every((l) => l.actor_id)).toBe(true);
    expect(JSON.stringify(log)).not.toContain(PLAID_ACCESS_TOKEN);
  });
});
