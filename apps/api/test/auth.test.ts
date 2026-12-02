import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, createTestDb, sessionCookie, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

describe("magic-link sign-in", () => {
  it("signs in and creates the user once", async () => {
    const cookie = await signIn(app, t, "ana@example.com");
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe("ana@example.com");
    await signIn(app, t, "ANA@example.com"); // emails are case-insensitive
    const users = await t.db.selectFrom("users").select("id").where("email", "=", "ana@example.com").execute();
    expect(users).toHaveLength(1);
  });

  it("answers the same for any email and stores only a hash of the token", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/magic-link",
      payload: { email: "nobody@example.com" },
    });
    expect(r.statusCode).toBe(202);
    const mail = await t.db
      .selectFrom("outbox_emails")
      .select("body")
      .where("to_email", "=", "nobody@example.com")
      .executeTakeFirstOrThrow();
    const token = new URL(mail.body).searchParams.get("token")!;
    const stored = await t.db
      .selectFrom("login_tokens")
      .select("token_hash")
      .where("email", "=", "nobody@example.com")
      .executeTakeFirstOrThrow();
    expect(stored.token_hash.toString("base64url")).not.toBe(token);
  });

  it("redeems a token once, even when two requests race", async () => {
    await app.inject({ method: "POST", url: "/api/auth/magic-link", payload: { email: "race@example.com" } });
    const mail = await t.db
      .selectFrom("outbox_emails")
      .select("body")
      .where("to_email", "=", "race@example.com")
      .executeTakeFirstOrThrow();
    const token = new URL(mail.body).searchParams.get("token")!;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => app.inject({ method: "POST", url: "/api/auth/verify", payload: { token } })),
    );
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 400)).toHaveLength(4);
  });

  it("rejects bad input and missing sessions", async () => {
    expect(
      (await app.inject({ method: "POST", url: "/api/auth/magic-link", payload: { email: "nope" } })).statusCode,
    ).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/api/me", headers: { cookie: "tally_session=forged" } })).statusCode,
    ).toBe(401);
  });

  it("logs out", async () => {
    const cookie = await signIn(app, t, "bo@example.com");
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).statusCode).toBe(401);
  });
});

describe("demo company", () => {
  it("creates a private, populated demo company and a session", async () => {
    const started = Date.now();
    const r = await app.inject({ method: "POST", url: "/api/demo" });
    expect(r.statusCode).toBe(201);
    const cookie = sessionCookie(r);
    const { orgId } = r.json();
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    expect(me.json().orgs).toEqual([
      expect.objectContaining({ id: orgId, name: "Juniper Coffee Roasters", isDemo: true, role: "owner" }),
    ]);
    const { count } = await t.db
      .selectFrom("transactions")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    expect(Number(count)).toBeGreaterThan(40_000); // ~45k; varies a little with today's date
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("purges expired demos, history included", async () => {
    const r = await app.inject({ method: "POST", url: "/api/demo" });
    const { orgId } = r.json();
    await t.db
      .insertInto("audit_log")
      .values({ org_id: orgId, actor_id: null, action: "x", entity: "x", entity_id: "x", before: null, after: null })
      .execute();
    await t.db
      .updateTable("orgs")
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where("id", "=", orgId)
      .execute();
    await app.inject({ method: "POST", url: "/api/demo" }); // creating a demo purges expired ones
    expect(await t.db.selectFrom("orgs").select("id").where("id", "=", orgId).executeTakeFirst()).toBeUndefined();
    expect(
      await t.db.selectFrom("transactions").select("id").where("org_id", "=", orgId).executeTakeFirst(),
    ).toBeUndefined();
  });
});

describe("companies and invites", () => {
  it("lets a teammate join through an invite link, without an account", async () => {
    const owner = await signIn(app, t, "owner@example.com");
    const { orgId } = (
      await app.inject({
        method: "POST",
        url: "/api/orgs",
        headers: { cookie: owner },
        payload: { name: "Corner Bakery" },
      })
    ).json();
    const invite = await app.inject({ method: "POST", url: `/api/orgs/${orgId}/invites`, headers: { cookie: owner } });
    expect(invite.statusCode).toBe(201);
    const token = new URL(invite.json().url).searchParams.get("token")!;
    const join = await app.inject({
      method: "POST",
      url: "/api/invites/accept",
      payload: { token, displayName: "Sam" },
    });
    expect(join.statusCode).toBe(200);
    const guest = sessionCookie(join);
    const me = (await app.inject({ method: "GET", url: "/api/me", headers: { cookie: guest } })).json();
    expect(me.user.displayName).toBe("Sam");
    expect(me.orgs.map((o: { id: string }) => o.id)).toEqual([orgId]);
  });

  it("rejects a bad invite token", async () => {
    const r = await app.inject({ method: "POST", url: "/api/invites/accept", payload: { token: "x".repeat(40) } });
    expect(r.statusCode).toBe(400);
  });
});
