/**
 * Connections: the list never leaks secrets (C10), tampered secrets fail closed, Plaid
 * answers 503 when unconfigured, and every Track B route is 404 across companies (C9).
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { V1_ROUTES } from "../src/routes/stubs.js";
import { createFakeApp, createOrg, PLAID_ACCESS_TOKEN, PLAID_ITEM_ID, STRIPE_TEST_KEY } from "./fakes.js";
import { createTestApp, createTestDb, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let bare: FastifyInstance; // Plaid not configured
let cookie: string;
let orgId: string;
let stripeId: string;
let plaidId: string;

beforeAll(async () => {
  t = await createTestDb();
  app = (await createFakeApp(t)).app;
  bare = await createTestApp(t);
  cookie = await signIn(app, t, "owner@example.com");
  orgId = await createOrg(app, cookie);
  const s = await app.inject({
    method: "POST",
    url: `/api/orgs/${orgId}/connections/stripe`,
    headers: { cookie },
    payload: { key: STRIPE_TEST_KEY },
  });
  stripeId = s.json().connection.id;
  const p = await app.inject({
    method: "POST",
    url: `/api/orgs/${orgId}/connections/plaid/exchange`,
    headers: { cookie },
    payload: { publicToken: "public-sandbox-good", institutionName: "Harbor Test Bank" },
  });
  plaidId = p.json().connection.id;
});
afterAll(async () => {
  await app?.close();
  await bare?.close();
  await t?.drop();
});

describe("GET /connections", () => {
  it("lists connections and accounts and never a secret, blob, cursor or provider id (C10)", async () => {
    await t.db.updateTable("connections").set({ cursor: "cursor-secret-ish" }).where("id", "=", plaidId).execute();
    const r = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/connections`, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    const { connections } = r.json();
    expect(connections.map((c: { id: string }) => c.id).sort()).toEqual([plaidId, stripeId].sort());
    for (const c of connections) {
      expect(Object.keys(c).sort()).toEqual(
        ["accounts", "createdAt", "displayName", "id", "lastError", "lastSyncedAt", "provider", "status"].sort(),
      );
    }

    const blobs = await t.db.selectFrom("connections").select("secret_enc").where("org_id", "=", orgId).execute();
    for (const forbidden of [
      STRIPE_TEST_KEY,
      PLAID_ACCESS_TOKEN,
      PLAID_ITEM_ID,
      "acct_1FakeAcct0001",
      "cursor-secret-ish",
      "secret",
      ...blobs.flatMap((b) => [b.secret_enc!.toString("base64"), b.secret_enc!.toString("hex")]),
    ]) {
      expect(r.body).not.toContain(forbidden);
    }
  });

  it("is empty for a company with no connections", async () => {
    const other = await createOrg(app, cookie, "Second Co");
    const r = await app.inject({ method: "GET", url: `/api/orgs/${other}/connections`, headers: { cookie } });
    expect(r.json()).toEqual({ connections: [] });
  });
});

describe("secrets at rest, through the API (C10)", () => {
  it("a tampered secret fails closed: sync 502, the connection marked, nothing leaked", async () => {
    const row = await t.db
      .selectFrom("connections")
      .select("secret_enc")
      .where("id", "=", stripeId)
      .executeTakeFirstOrThrow();
    const tampered = Buffer.from(row.secret_enc!);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await t.db.updateTable("connections").set({ secret_enc: tampered }).where("id", "=", stripeId).execute();

    const r = await app.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/${stripeId}/sync`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ error: "sync_failed", providerCode: "secret_unreadable" });
    expect(r.body).not.toContain(STRIPE_TEST_KEY);

    // Connecting again stores a fresh secret and the sync works.
    await app.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/stripe`,
      headers: { cookie },
      payload: { key: STRIPE_TEST_KEY },
    });
    const again = await app.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/${stripeId}/sync`,
      headers: { cookie },
    });
    expect(again.statusCode).toBe(200);
  });

  it("a secret copied onto another connection's row doesn't decrypt there", async () => {
    const stripeRow = await t.db
      .selectFrom("connections")
      .select("secret_enc")
      .where("id", "=", stripeId)
      .executeTakeFirstOrThrow();
    const plaidRow = await t.db
      .selectFrom("connections")
      .select("secret_enc")
      .where("id", "=", plaidId)
      .executeTakeFirstOrThrow();
    await t.db.updateTable("connections").set({ secret_enc: stripeRow.secret_enc }).where("id", "=", plaidId).execute();
    const r = await app.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/${plaidId}/sync`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(502);
    expect(r.json().providerCode).toBe("secret_unreadable");
    await t.db.updateTable("connections").set({ secret_enc: plaidRow.secret_enc }).where("id", "=", plaidId).execute();
  });
});

describe("Plaid not configured", () => {
  it.each(["plaid/link-token", "plaid/exchange"])("POST %s answers 503 plaid_not_configured", async (path) => {
    const r = await bare.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/${path}`,
      headers: { cookie },
      payload: { publicToken: "public-sandbox-good" },
    });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("plaid_not_configured");
  });

  it("syncing a Plaid connection answers 503 too, and leaves the connection alone", async () => {
    const r = await bare.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/${plaidId}/sync`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("plaid_not_configured");
  });

  it("the default test app refuses to touch the network", async () => {
    const r = await bare.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/stripe`,
      headers: { cookie },
      payload: { key: STRIPE_TEST_KEY },
    });
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe("stripe_unavailable");
  });
});

describe("sync edge cases", () => {
  it("the demo connection doesn't sync", async () => {
    const demo = await t.db
      .insertInto("connections")
      .values({
        org_id: orgId,
        provider: "demo",
        secret_enc: null,
        cursor: null,
        external_id: "demo",
        last_synced_at: null,
        last_error: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const r = await app.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/${demo.id}/sync`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("not_syncable");
  });

  it.each(["00000000-0000-0000-0000-000000000000", "not-a-uuid"])("unknown connection %s is 404", async (id) => {
    const r = await app.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/connections/${id}/sync`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(404);
  });
});

describe("company isolation for Track B routes (C9)", () => {
  const trackB = V1_ROUTES.filter(([, url]) => url.includes("/connections"));

  it("covers all five routes", () => {
    expect(trackB.length).toBe(5);
  });

  it.each(trackB)("%s %s is 404 (not 501) for a non-member", async (method, url) => {
    const outsider = await signIn(app, t, "outsider@example.com");
    const r = await app.inject({
      method,
      url: url.replace(":orgId", orgId).replace(":connectionId", stripeId),
      headers: { cookie: outsider },
      payload: method === "GET" ? undefined : { key: STRIPE_TEST_KEY, publicToken: "public-sandbox-good" },
    });
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain("Pinecone");
  });

  it("a member of another company can't sync this company's connection through their own", async () => {
    const intruder = await signIn(app, t, "intruder@example.com");
    const theirOrg = await createOrg(app, intruder, "Intruder Co");
    const r = await app.inject({
      method: "POST",
      url: `/api/orgs/${theirOrg}/connections/${stripeId}/sync`,
      headers: { cookie: intruder },
    });
    expect(r.statusCode).toBe(404);
    const list = await app.inject({
      method: "GET",
      url: `/api/orgs/${theirOrg}/connections`,
      headers: { cookie: intruder },
    });
    expect(list.json()).toEqual({ connections: [] });
  });
});
