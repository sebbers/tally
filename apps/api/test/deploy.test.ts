/** One-service deploy: the API serves the built web app, and the live-demo cap holds. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let dist: string;

beforeAll(async () => {
  t = await createTestDb();
  dist = await mkdtemp(path.join(tmpdir(), "tally-dist-"));
  await mkdir(path.join(dist, "assets"));
  await writeFile(path.join(dist, "index.html"), "<!doctype html><title>Tally</title>");
  await writeFile(path.join(dist, "assets", "app-abc123.js"), "console.log(1)");
  app = await buildApp({
    config: loadConfig({ NODE_ENV: "test", DATABASE_URL: t.url, WEB_DIST_DIR: dist, MAX_LIVE_DEMOS: "1" }),
    pool: t.pool,
  });
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
  if (dist) await rm(dist, { recursive: true, force: true });
});

describe("web app serving", () => {
  it("serves index.html at / and for client-side routes", async () => {
    for (const url of ["/", "/transactions", "/recon?payout=1"]) {
      const r = await app.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(200);
      expect(r.body, url).toContain("<title>Tally</title>");
    }
  });

  it("caches fingerprinted assets for good", async () => {
    const r = await app.inject({ method: "GET", url: "/assets/app-abc123.js" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toContain("immutable");
  });

  it("keeps unknown API paths as JSON 404s", async () => {
    const r = await app.inject({ method: "GET", url: "/api/nope" });
    expect(r.statusCode).toBe(404);
    expect(r.json().error).toBe("not_found");
  });
});

describe("live demo cap", () => {
  it("refuses a new demo once MAX_LIVE_DEMOS are live", { timeout: 120_000 }, async () => {
    expect((await app.inject({ method: "POST", url: "/api/demo" })).statusCode).toBe(201);
    const r = await app.inject({ method: "POST", url: "/api/demo" });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("demo_full");
  });
});
