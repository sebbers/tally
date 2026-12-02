/**
 * C9: every company-scoped route, called by someone who isn't a member, answers 404 and
 * leaks nothing. Stubs (501) are allowed until their track lands; once a route is built it
 * must answer 404 here, so this test tightens by itself as the tracks merge.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { V1_ROUTES } from "../src/routes/stubs.js";
import { createTestApp, createTestDb, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let victimOrg: string;
let outsider: string;

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  const owner = await signIn(app, t, "victim@example.com");
  victimOrg = (
    await app.inject({ method: "POST", url: "/api/orgs", headers: { cookie: owner }, payload: { name: "Victim Co" } })
  ).json().orgId;
  outsider = await signIn(app, t, "outsider@example.com");
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

describe("company isolation (C9)", () => {
  const scoped = V1_ROUTES.filter(([, url]) => url.includes(":orgId"));

  it.each(scoped)("%s %s is 404 for a non-member", async (method, url) => {
    const concrete = url.replace(":orgId", victimOrg).replace(/:(\w+)/g, "00000000-0000-0000-0000-000000000000");
    const r = await app.inject({
      method,
      url: concrete,
      headers: { cookie: outsider },
      payload: method === "GET" ? undefined : {},
    });
    if (r.statusCode === 501) return; // not built yet
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain("Victim Co");
  });

  it("is 404 for a malformed company id too", async () => {
    const r = await app.inject({ method: "POST", url: "/api/orgs/not-a-uuid/invites", headers: { cookie: outsider } });
    expect(r.statusCode).toBe(404);
  });
});
