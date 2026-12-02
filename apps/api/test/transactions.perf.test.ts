/**
 * C12 on the server: with the demo company loaded (~45k transactions), the first page and a
 * filtered text search answer well under 150 ms, and the planner uses the indexes for them.
 *
 * The ceiling asserted here is generous (shared test machine, other suites running at once);
 * the measured medians are printed so a regression is visible long before it fails.
 */
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, createTestDb, sessionCookie, type TestDb } from "./helpers.js";

const CEILING_MS = 150;
const RUNS = 15;
/** Timings, not money: one decimal place without toFixed (which the lint reserves for cents). */
const fmtMs = (ms: number) => String(Math.round(ms * 10) / 10);
const DEEP_PAGE = (org: string) =>
  `select * from transactions where org_id = '${org}' and (posted_date, id) < ('2025-12-01', 'ffffffff-ffff-ffff-ffff-ffffffffffff') order by posted_date desc, id desc limit 101`;
const SEARCH = "to_tsvector('simple', description || ' ' || coalesce(merchant_name, ''))";

let t: TestDb;
let app: FastifyInstance;
let cookie: string;
let orgId: string;

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  const r = await app.inject({ method: "POST", url: "/api/demo" });
  expect(r.statusCode).toBe(201);
  cookie = sessionCookie(r);
  orgId = r.json().orgId;
  // A second demo company, so every query has to pick its own company's rows out of ~90k.
  await app.inject({ method: "POST", url: "/api/demo" });
}, 120_000);
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

async function median(url: string): Promise<{ ms: number; body: { items: unknown[]; total: unknown } }> {
  const times: number[] = [];
  let body: { items: unknown[]; total: unknown } = { items: [], total: null };
  for (let i = 0; i < RUNS; i++) {
    const started = performance.now();
    const r = await app.inject({ method: "GET", url, headers: { cookie } });
    times.push(performance.now() - started);
    expect(r.statusCode).toBe(200);
    body = r.json();
  }
  times.sort((a, b) => a - b);
  return { ms: times[Math.floor(RUNS / 2)]!, body };
}

async function explain(query: string): Promise<string> {
  const { rows } = await sql<{ "QUERY PLAN": string }>`explain (analyze, buffers off) ${sql.raw(query)}`.execute(t.db);
  return rows.map((r) => r["QUERY PLAN"]).join("\n");
}

// CI runs this file on its own (TALLY_PERF_ONLY) so other test files don't compete for the
// runner's two cores while it measures; the main test step skips it (SKIP_PERF).
describe.skipIf(process.env.SKIP_PERF === "1")("transaction list speed (C12)", () => {
  it("serves the unfiltered first page fast", async () => {
    const { ms, body } = await median(`/api/orgs/${orgId}/transactions?limit=100`);
    console.log(`[C12] first page, 100 rows + capped count: median ${fmtMs(ms)} ms`);
    expect(body.items).toHaveLength(100);
    expect(body.total).toEqual({ count: 10_000, capped: true });
    expect(ms).toBeLessThan(CEILING_MS);
  });

  it("serves a deep page as fast as the first (keyset, no offset)", async () => {
    let url = `/api/orgs/${orgId}/transactions?limit=200`;
    let cursor = "";
    for (let i = 0; i < 100; i++) {
      const r = await app.inject({
        method: "GET",
        url: `${url}${cursor ? `&cursor=${cursor}` : ""}`,
        headers: { cookie },
      });
      cursor = r.json().nextCursor;
    }
    url = `${url}&cursor=${cursor}`;
    const { ms } = await median(url);
    console.log(`[C12] page 101 (rows 20,000+): median ${fmtMs(ms)} ms`);
    expect(ms).toBeLessThan(CEILING_MS);
  });

  it("serves a text search fast", async () => {
    const { ms, body } = await median(`/api/orgs/${orgId}/transactions?q=steamline`);
    console.log(`[C12] search "steamline": median ${fmtMs(ms)} ms, ${body.items.length} rows`);
    expect(body.items.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(CEILING_MS);
  });

  it.each([
    ["market", "a common word"],
    ["c", "a one-letter prefix (the worst case while typing)"],
    ["market&direction=out&category=uncategorized&min=2000", "a common word with filters"],
    ["harbor&from=2026-01-01&to=2026-03-31", "a word in a date range"],
  ])("serves a search for %s (%s) fast", async (query) => {
    const { ms, body } = await median(`/api/orgs/${orgId}/transactions?q=${query}`);
    console.log(
      `[C12] search ${query}: median ${fmtMs(ms)} ms, ${body.items.length} rows, total ${JSON.stringify(body.total)}`,
    );
    expect(body.items.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(CEILING_MS);
  });

  it("uses the keyset index for pages and the GIN index for search", async () => {
    const page = await explain(
      `select * from transactions where org_id = '${orgId}' order by posted_date desc, id desc limit 101`,
    );
    console.log(`[C12] first page plan:\n${page}`);
    expect(page).toContain("Index Scan using transactions_list");

    // The cursor's row comparison must be an index condition, not a filter over skipped rows.
    // (Right after the demo load, before autovacuum analyzes it, the planner may choose a
    // bitmap scan of the same index; after ANALYZE it walks the index in order, see below.)
    const deep = await explain(DEEP_PAGE(orgId));
    console.log(`[C12] cursor page plan:\n${deep}`);
    expect(deep).toMatch(/Index Cond: .*ROW\(posted_date, id\) </);
    expect(deep).toContain("transactions_list");

    const search = await explain(
      `select * from transactions where org_id = '${orgId}' and ${SEARCH} @@ to_tsquery('simple', 'steamline:*') order by posted_date desc, id desc limit 101`,
    );
    console.log(`[C12] search plan:\n${search}`);
    expect(search).toContain("transactions_search");
  });

  it("stays fast once the planner has real statistics", async () => {
    await sql`analyze transactions`.execute(t.db);
    for (const q of ["", "q=steamline", "q=market", "q=c", "q=market&direction=out&category=uncategorized&min=2000"]) {
      const { ms } = await median(`/api/orgs/${orgId}/transactions?${q}`);
      console.log(`[C12] after ANALYZE, ${q || "first page"}: median ${fmtMs(ms)} ms`);
      expect(ms).toBeLessThan(CEILING_MS);
    }
    const common = await explain(
      `select * from transactions where org_id = '${orgId}' and ${SEARCH} @@ to_tsquery('simple', 'market:*') order by posted_date desc, id desc limit 101`,
    );
    console.log(`[C12] common-word search plan after ANALYZE:\n${common}`);
    expect(common).not.toMatch(/Seq Scan on transactions/);
    const deep = await explain(DEEP_PAGE(orgId));
    console.log(`[C12] cursor page plan after ANALYZE:\n${deep}`);
    expect(deep).toContain("Index Scan using transactions_list");
  });
});
