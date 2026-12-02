/**
 * Track D: the transaction list (filters, keyset pagination), versioned edits (C7), bulk
 * all-or-nothing (C7), audit rows (C8) and company isolation (C9).
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, toPrefixQuery } from "../src/services/transactions.js";
import { createTestApp, createTestDb, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let cookie: string;
let otherCookie: string;
let orgId: string;
let otherOrgId: string;
let accountA: string;
let accountB: string;
let catCoffee: string;
let catRent: string;
let otherCat: string;
let otherTxn: string;

interface Txn {
  id: string;
  accountId: string;
  postedDate: string;
  amountCents: number;
  description: string;
  merchantName: string | null;
  categoryId: string | null;
  note: string | null;
  version: number;
}

const TOTAL = 230;

async function makeOrg(email: string, name: string) {
  const c = await signIn(app, t, email);
  const r = await app.inject({ method: "POST", url: "/api/orgs", headers: { cookie: c }, payload: { name } });
  const id = r.json().orgId as string;
  const conn = await t.db
    .insertInto("connections")
    .values({
      org_id: id,
      provider: "demo",
      secret_enc: null,
      cursor: null,
      external_id: "x",
      last_synced_at: null,
      last_error: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const accounts = await t.db
    .insertInto("bank_accounts")
    .values(
      ["Checking", "Card"].map((n, i) => ({
        org_id: id,
        connection_id: conn.id,
        provider_account_id: `acct_${i}`,
        name: n,
        mask: `000${i}`,
        type: i ? "credit" : "checking",
        currency: "USD",
      })),
    )
    .returning("id")
    .execute();
  const cats = await t.db
    .insertInto("categories")
    .values([
      { org_id: id, key: "coffee", name: "Coffee beans", kind: "expense" },
      { org_id: id, key: "rent", name: "Rent", kind: "expense" },
    ])
    .returning("id")
    .execute();
  return { cookie: c, orgId: id, accounts: accounts.map((a) => a.id), cats: cats.map((x) => x.id) };
}

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  const a = await makeOrg("ana@example.com", "Alpha Co");
  cookie = a.cookie;
  orgId = a.orgId;
  [accountA, accountB] = a.accounts as [string, string];
  [catCoffee, catRent] = a.cats as [string, string];
  const b = await makeOrg("bo@example.com", "Beta Co");
  otherCookie = b.cookie;
  otherOrgId = b.orgId;
  otherCat = b.cats[0]!;

  // 230 rows over 10 dates, so 23 share each date: pages must break inside a date cleanly.
  const rows = Array.from({ length: TOTAL }, (_, i) => {
    const day = String(1 + (i % 10)).padStart(2, "0");
    const out = i % 3 !== 0;
    return {
      org_id: orgId,
      account_id: i % 2 ? accountB : accountA,
      provider_txn_id: `t${i}`,
      posted_date: `2026-03-${day}`,
      authorized_date: null,
      amount_cents: (out ? -1 : 1) * (100 + i * 10),
      currency: "USD",
      description: i % 5 === 0 ? `BLUE BOTTLE ROASTERS #${i}` : `Card purchase ${i}`,
      merchant_name: i % 7 === 0 ? "Fernhill Dairy" : null,
      category_id: i % 4 === 0 ? catCoffee : i % 4 === 1 ? catRent : null,
      note: null,
    };
  });
  await t.db.insertInto("transactions").values(rows).execute();
  const o = await t.db
    .insertInto("transactions")
    .values({
      org_id: otherOrgId,
      account_id: b.accounts[0]!,
      provider_txn_id: "secret",
      posted_date: "2026-03-05",
      authorized_date: null,
      amount_cents: -999,
      currency: "USD",
      description: "BLUE BOTTLE other company",
      merchant_name: null,
      category_id: null,
      note: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  otherTxn = o.id;
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

async function list(query: Record<string, string | number> = {}, c = cookie, org = orgId) {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)])).toString();
  return app.inject({
    method: "GET",
    url: `/api/orgs/${org}/transactions${qs ? `?${qs}` : ""}`,
    headers: { cookie: c },
  });
}

async function listAll(query: Record<string, string | number> = {}): Promise<Txn[]> {
  const all: Txn[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const r = await list({ ...query, ...(cursor ? { cursor } : {}) });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    all.push(...body.items);
    cursor = body.nextCursor;
    if (!cursor) return all;
  }
  throw new Error("pagination did not end");
}

async function dbRow(id: string) {
  return t.db.selectFrom("transactions").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

describe("categories and accounts", () => {
  it("lists only this company's categories and accounts", async () => {
    const r = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/categories`, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(
      r
        .json()
        .categories.map((c: { id: string }) => c.id)
        .sort(),
    ).toEqual([catCoffee, catRent].sort());
    const a = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/accounts`, headers: { cookie } });
    expect(a.json().accounts.map((x: { name: string }) => x.name)).toEqual(["Card", "Checking"]);
  });
});

describe("list and pagination", () => {
  it("pages through every row once, in (date desc, id desc) order, across equal dates", async () => {
    const all = await listAll({ limit: 7 });
    expect(all).toHaveLength(TOTAL);
    expect(new Set(all.map((x) => x.id)).size).toBe(TOTAL);
    const sorted = [...all].sort((x, y) =>
      x.postedDate === y.postedDate ? (x.id < y.id ? 1 : -1) : x.postedDate < y.postedDate ? 1 : -1,
    );
    expect(all.map((x) => x.id)).toEqual(sorted.map((x) => x.id));
    expect(all.every((x) => Number.isSafeInteger(x.amountCents))).toBe(true);
  });

  it("stays stable when rows are inserted ahead of the cursor", async () => {
    const first = (await list({ limit: 50 })).json();
    // A new row on the newest date lands before the cursor; it must not shift page 2.
    const added = await t.db
      .insertInto("transactions")
      .values({
        org_id: orgId,
        account_id: accountA,
        provider_txn_id: "late",
        posted_date: "2026-03-10",
        authorized_date: null,
        amount_cents: -1,
        currency: "USD",
        description: "late arrival",
        merchant_name: null,
        category_id: null,
        note: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const second = (await list({ limit: 50, cursor: first.nextCursor })).json();
    const before = await listAll({ limit: 100 });
    await t.db.deleteFrom("transactions").where("id", "=", added.id).execute();
    const expected = before.filter((x) => x.id !== added.id).slice(50, 100);
    expect(second.items.map((x: Txn) => x.id)).toEqual(expected.map((x) => x.id));
  });

  it("returns a total on the first page only, and caps the limit at 200", async () => {
    const r = (await list({ limit: 1000 })).json();
    expect(r.items).toHaveLength(200);
    expect(r.total).toEqual({ count: TOTAL, capped: false });
    expect((await list({ cursor: r.nextCursor })).json().total).toBeNull();
  });

  it("rejects a forged cursor and bad filters with 400", async () => {
    expect((await list({ cursor: "nope" })).statusCode).toBe(400);
    expect((await list({ cursor: encodeCursor({ postedDate: "2026-02-30", id: "x" }) })).statusCode).toBe(400);
    expect((await list({ min: "12.50" })).statusCode).toBe(400);
    expect((await list({ from: "2026-02-30" })).statusCode).toBe(400);
    expect((await list({ direction: "sideways" })).statusCode).toBe(400);
    expect((await list({ bogus: 1 })).statusCode).toBe(400);
  });

  it("encodes cursors opaquely and round-trips them", () => {
    const c = { postedDate: "2026-03-01", id: "0b0a6f3e-2b7e-4a51-9a51-111111111111" };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });
});

describe("filters", () => {
  it("filters by account", async () => {
    const rows = await listAll({ account: accountB });
    expect(rows).toHaveLength(TOTAL / 2);
    expect(rows.every((x) => x.accountId === accountB)).toBe(true);
  });

  it("filters by category and by uncategorized", async () => {
    const coffee = await listAll({ category: catCoffee });
    expect(coffee.length).toBe(Math.ceil(TOTAL / 4));
    expect(coffee.every((x) => x.categoryId === catCoffee)).toBe(true);
    const none = await listAll({ category: "uncategorized" });
    expect(none.length).toBe(TOTAL - coffee.length - Math.ceil((TOTAL - 1) / 4));
    expect(none.every((x) => x.categoryId === null)).toBe(true);
  });

  it("filters by date range, inclusive", async () => {
    const rows = await listAll({ from: "2026-03-03", to: "2026-03-04" });
    expect(rows).toHaveLength(46);
    expect(rows.every((x) => x.postedDate >= "2026-03-03" && x.postedDate <= "2026-03-04")).toBe(true);
  });

  it("filters by direction and by the size of the amount", async () => {
    const ins = await listAll({ direction: "in" });
    expect(ins.length).toBe(Math.ceil(TOTAL / 3));
    expect(ins.every((x) => x.amountCents > 0)).toBe(true);
    const outs = await listAll({ direction: "out", min: 1000, max: 1500 });
    expect(outs.length).toBeGreaterThan(0);
    expect(outs.every((x) => x.amountCents <= -1000 && x.amountCents >= -1500)).toBe(true);
    const both = await listAll({ min: 1000, max: 1500 });
    expect(both.some((x) => x.amountCents > 0)).toBe(true);
  });

  it("searches description and merchant by word prefix, never across companies", async () => {
    const blue = await listAll({ q: "blue bott" });
    expect(blue).toHaveLength(TOTAL / 5);
    expect(blue.every((x) => x.description.startsWith("BLUE BOTTLE"))).toBe(true);
    const fern = await listAll({ q: "fernhill" });
    expect(fern).toHaveLength(Math.ceil(TOTAL / 7));
    expect(fern.every((x) => x.merchantName === "Fernhill Dairy")).toBe(true);
    // tsquery syntax in the input is just text
    expect((await list({ q: "blue & !(:*" })).statusCode).toBe(200);
    expect((await list({ q: "&&&" })).json().items).toHaveLength(Math.min(100, TOTAL));
  });

  it("combines filters", async () => {
    const rows = await listAll({ q: "card", account: accountA, direction: "out", category: "uncategorized" });
    expect(rows.length).toBeGreaterThan(0);
    for (const x of rows) {
      expect(x.description.startsWith("Card")).toBe(true);
      expect(x.accountId).toBe(accountA);
      expect(x.amountCents).toBeLessThan(0);
      expect(x.categoryId).toBeNull();
    }
  });

  it("builds safe prefix queries", () => {
    expect(toPrefixQuery("Blue  BOTTLE!")).toBe("blue:* & bottle:*");
    expect(toPrefixQuery("a:* | b")).toBe("a:* & b:*");
    expect(toPrefixQuery("!!")).toBeNull();
  });
});

describe("editing one transaction (C7, C8)", () => {
  async function patch(id: string, payload: unknown, c = cookie, org = orgId) {
    return app.inject({
      method: "PATCH",
      url: `/api/orgs/${org}/transactions/${id}`,
      headers: { cookie: c },
      payload: payload as object,
    });
  }

  it("sets category and note, bumps the version, and audits before and after", async () => {
    const [row] = (await list({ category: "uncategorized", limit: 1 })).json().items as Txn[];
    const auditsFor = () =>
      t.db.selectFrom("audit_log").selectAll().where("entity_id", "=", row!.id).orderBy("id").execute();
    const before = (await auditsFor()).length;
    const r = await patch(row!.id, { version: row!.version, categoryId: catRent, note: "  March rent  " });
    expect(r.statusCode).toBe(200);
    expect(r.json().transaction).toMatchObject({ categoryId: catRent, note: "March rent", version: row!.version + 1 });
    const audits = (await auditsFor()).slice(before);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      org_id: orgId,
      action: "transaction.edit",
      entity: "transaction",
      before: { categoryId: null, note: null, version: row!.version },
      after: { categoryId: catRent, note: "March rent", version: row!.version + 1 },
    });
    expect(audits[0]!.actor_id).toBeTruthy();

    // Clearing the note: a blank note is null.
    const r2 = await patch(row!.id, { version: row!.version + 1, note: "" });
    expect(r2.json().transaction).toMatchObject({ note: null, categoryId: catRent, version: row!.version + 2 });
  });

  it("answers a stale version with 409 and the current row, and changes nothing", async () => {
    const [row] = (await list({ limit: 1 })).json().items as Txn[];
    const ok = await patch(row!.id, { version: row!.version, note: "first" });
    expect(ok.statusCode).toBe(200);
    const stale = await patch(row!.id, { version: row!.version, note: "second" });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().current).toMatchObject({ id: row!.id, note: "first", version: row!.version + 1 });
    expect((await dbRow(row!.id)).note).toBe("first");
  });

  it("lets exactly one of two simultaneous edits of the same version win", async () => {
    const [row] = (await list({ limit: 1, direction: "in" })).json().items as Txn[];
    // Count only what this race adds: earlier tests may have edited the same row (rows that
    // share a date are ordered by random UUID, so which row comes first varies per run).
    const auditCount = async () =>
      (await t.db.selectFrom("audit_log").select("id").where("entity_id", "=", row!.id).execute()).length;
    const before = await auditCount();
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((n) => patch(row!.id, { version: row!.version, note: `writer ${n}` })),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409]);
    expect(await auditCount()).toBe(before + 1);
    expect((await dbRow(row!.id)).version).toBe(row!.version + 1);
  });

  it("does not bump the version or audit when nothing changes", async () => {
    const [row] = (await list({ category: catCoffee, limit: 1 })).json().items as Txn[];
    const auditCount = async () =>
      (await t.db.selectFrom("audit_log").select("id").where("entity_id", "=", row!.id).execute()).length;
    const before = await auditCount();
    const r = await patch(row!.id, { version: row!.version, categoryId: catCoffee });
    expect(r.json().transaction.version).toBe(row!.version);
    expect(await auditCount()).toBe(before);
  });

  it("validates the body", async () => {
    const [row] = (await list({ limit: 1 })).json().items as Txn[];
    expect((await patch(row!.id, { version: row!.version })).statusCode).toBe(400);
    expect((await patch(row!.id, { categoryId: catRent })).statusCode).toBe(400);
    expect((await patch(row!.id, { version: row!.version, note: "x".repeat(501) })).statusCode).toBe(400);
    expect((await patch(row!.id, { version: row!.version, amountCents: 1 })).statusCode).toBe(400);
    // another company's category is not a category here
    expect((await patch(row!.id, { version: row!.version, categoryId: otherCat })).statusCode).toBe(400);
  });
});

describe("bulk categorize (C7, C8)", () => {
  async function bulk(payload: unknown, c = cookie, org = orgId) {
    return app.inject({
      method: "POST",
      url: `/api/orgs/${org}/transactions/bulk`,
      headers: { cookie: c },
      payload: payload as object,
    });
  }

  it("categorizes every row, bumps versions and writes one audit row each", async () => {
    const rows = (await list({ category: "uncategorized", direction: "out", limit: 5 })).json().items as Txn[];
    const r = await bulk({ categoryId: catCoffee, items: rows.map((x) => ({ id: x.id, version: x.version })) });
    expect(r.statusCode).toBe(200);
    const out = r.json().transactions as Txn[];
    expect(out.map((x) => x.id)).toEqual(rows.map((x) => x.id));
    for (const [i, x] of out.entries()) {
      expect(x.categoryId).toBe(catCoffee);
      expect(x.version).toBe(rows[i]!.version + 1);
    }
    const audits = await t.db
      .selectFrom("audit_log")
      .selectAll()
      .where(
        "entity_id",
        "in",
        rows.map((x) => x.id),
      )
      .where("action", "=", "transaction.bulk_categorize")
      .execute();
    expect(audits).toHaveLength(rows.length);
    expect(audits[0]!.before).toMatchObject({ categoryId: null });
    expect(audits[0]!.after).toMatchObject({ categoryId: catCoffee });
  });

  it("changes nothing when one version is stale, and lists it", async () => {
    const rows = (await list({ category: "uncategorized", direction: "in", limit: 4 })).json().items as Txn[];
    const items = rows.map((x) => ({ id: x.id, version: x.version }));
    items[2] = { id: items[2]!.id, version: items[2]!.version + 5 };
    const auditBefore = await t.db.selectFrom("audit_log").select("id").execute();
    const r = await bulk({ categoryId: catRent, items });
    expect(r.statusCode).toBe(409);
    expect(r.json().stale.map((x: Txn) => x.id)).toEqual([rows[2]!.id]);
    expect(r.json().missing).toEqual([]);
    for (const x of rows) {
      const d = await dbRow(x.id);
      expect(d.category_id).toBeNull();
      expect(d.version).toBe(x.version);
    }
    expect(await t.db.selectFrom("audit_log").select("id").execute()).toHaveLength(auditBefore.length);
  });

  it("changes nothing when an id belongs to another company, and lists it as missing", async () => {
    const rows = (await list({ category: "uncategorized", limit: 3 })).json().items as Txn[];
    const items = [...rows.map((x) => ({ id: x.id, version: x.version })), { id: otherTxn, version: 1 }];
    const r = await bulk({ categoryId: catRent, items });
    expect(r.statusCode).toBe(409);
    expect(r.json().missing).toEqual([otherTxn]);
    expect(r.json().stale).toEqual([]);
    for (const x of rows) expect((await dbRow(x.id)).category_id).toBeNull();
    expect((await dbRow(otherTxn)).category_id).toBeNull();
    expect(r.body).not.toContain("other company");
  });

  it("serializes overlapping bulk edits: one wins, the other gets 409", async () => {
    const rows = (await list({ category: "uncategorized", limit: 20 })).json().items as Txn[];
    const items = rows.map((x) => ({ id: x.id, version: x.version }));
    const [a, b] = await Promise.all([
      bulk({ categoryId: catRent, items }),
      bulk({ categoryId: catCoffee, items: [...items].reverse() }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const winner = a.statusCode === 200 ? catRent : catCoffee;
    for (const x of rows) {
      const d = await dbRow(x.id);
      expect(d.category_id).toBe(winner);
      expect(d.version).toBe(x.version + 1);
    }
  });

  it("validates the body", async () => {
    const [row] = (await list({ limit: 1 })).json().items as Txn[];
    expect((await bulk({ categoryId: catRent, items: [] })).statusCode).toBe(400);
    expect(
      (
        await bulk({
          categoryId: catRent,
          items: [
            { id: row!.id, version: 1 },
            { id: row!.id, version: 1 },
          ],
        })
      ).statusCode,
    ).toBe(400);
    expect((await bulk({ categoryId: otherCat, items: [{ id: row!.id, version: row!.version }] })).statusCode).toBe(
      400,
    );
  });
});

describe("company isolation (C9)", () => {
  it("never lists another company's rows", async () => {
    const all = await listAll();
    expect(all.some((x) => x.id === otherTxn)).toBe(false);
    const theirs = (await list({}, otherCookie, otherOrgId)).json().items as Txn[];
    expect(theirs.map((x) => x.id)).toEqual([otherTxn]);
  });

  it("404s another company's transaction, even through your own company's URL", async () => {
    const r = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgId}/transactions/${otherTxn}`,
      headers: { cookie },
      payload: { version: 1, note: "mine now" },
    });
    expect(r.statusCode).toBe(404);
    expect((await dbRow(otherTxn)).note).toBeNull();
    const bad = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgId}/transactions/not-a-uuid`,
      headers: { cookie },
      payload: { version: 1, note: "x" },
    });
    expect(bad.statusCode).toBe(404);
  });

  it("404s every Track D route for a non-member", async () => {
    const urls: [string, string][] = [
      ["GET", `/api/orgs/${otherOrgId}/categories`],
      ["GET", `/api/orgs/${otherOrgId}/accounts`],
      ["GET", `/api/orgs/${otherOrgId}/transactions`],
      ["PATCH", `/api/orgs/${otherOrgId}/transactions/${otherTxn}`],
      ["POST", `/api/orgs/${otherOrgId}/transactions/bulk`],
    ];
    for (const [method, url] of urls) {
      const r = await app.inject({
        method: method as "GET",
        url,
        headers: { cookie },
        payload: method === "GET" ? undefined : { version: 1, note: "x" },
      });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
      expect(r.body).not.toContain("Beta Co");
    }
  });

  it("401s without a session", async () => {
    const r = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/transactions` });
    expect(r.statusCode).toBe(401);
  });
});
