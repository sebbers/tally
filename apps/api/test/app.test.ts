import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { V1_ROUTES } from "../src/routes/stubs.js";
import { createTestDb, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;

beforeAll(async () => {
  t = await createTestDb();
  app = await buildApp({ config: loadConfig({ NODE_ENV: "test", DATABASE_URL: t.url }), pool: t.pool });
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

describe("app", () => {
  it("is healthy", async () => {
    const r = await app.inject({ method: "GET", url: "/healthz" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ status: "ok" });
  });

  it("registers every v1 route (built, or a 501 stub)", async () => {
    for (const [method, url] of V1_ROUTES) {
      const concrete = url.replace(/:(\w+)/g, "00000000-0000-0000-0000-000000000000");
      const r = await app.inject({ method, url: concrete });
      // A built route answers whatever it answers without a session; a stub answers 501.
      // What must never happen is Fastify's own "Route ... not found".
      expect(r.statusCode === 404 && String(r.json().message).startsWith("Route "), `${method} ${url}`).toBe(false);
    }
  });

  it("answers unknown routes with 404", async () => {
    expect((await app.inject({ method: "GET", url: "/api/nope" })).statusCode).toBe(404);
  });
});

describe("config", () => {
  it("parses TRUST_PROXY strictly", () => {
    expect(loadConfig({ TRUST_PROXY: "false" }).TRUST_PROXY).toBe(false);
    expect(loadConfig({ TRUST_PROXY: "true" }).TRUST_PROXY).toBe(true);
    expect(() => loadConfig({ TRUST_PROXY: "yes" })).toThrow();
  });

  it("refuses the development encryption key in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/ENCRYPTION_KEY/);
  });
});
