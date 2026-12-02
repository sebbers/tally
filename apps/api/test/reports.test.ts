/**
 * Track H on a small hand-built company: month boundaries, currencies, pending rows, the CSV
 * (round trip, RFC 4180 quoting, formula injection), the audit trail of an edited and
 * matched transaction, and company isolation (C9).
 */
import { parseCents, parseCsv, CSV_HEADER } from "@tally/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, createTestDb, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let cookie: string;
let outsider: string;
let orgId: string;
let otherOrgId: string;
let otherTxnId: string;
let catSales: string;
let catRent: string;
const ids: Record<string, string> = {};

interface Seed {
  key: string;
  account: "checking" | "card" | "euro";
  date: string;
  cents: number;
  description: string;
  merchant?: string | null;
  category?: "sales" | "rent" | "xfer" | null;
  note?: string | null;
  pending?: boolean;
}

// October 2026 is the month under test; the rows around it check the boundaries.
const SEEDS: Seed[] = [
  {
    key: "sep30",
    account: "checking",
    date: "2026-09-30",
    cents: 1_00,
    description: "LAST OF SEPTEMBER",
    category: "sales",
  },
  {
    key: "oct01",
    account: "checking",
    date: "2026-10-01",
    cents: 250_00,
    description: "FIRST OF OCTOBER",
    category: "sales",
  },
  { key: "rent", account: "checking", date: "2026-10-01", cents: -1_200_00, description: "RENT", category: "rent" },
  {
    key: "formula",
    account: "card",
    date: "2026-10-15",
    cents: -12_50,
    description: '=HYPERLINK("http://evil.example","click")',
    merchant: "+SUM(1,2)",
    note: "@me look",
  },
  {
    key: "minus",
    account: "card",
    date: "2026-10-15",
    cents: -7,
    description: "-2+3+cmd|' /C calc'!A0",
    merchant: 'Quote "Co", Ltd\nline 2',
    note: "-12.50",
  },
  {
    key: "xferOut",
    account: "checking",
    date: "2026-10-20",
    cents: -300_00,
    description: "CARD AUTOPAY",
    category: "xfer",
  },
  {
    key: "xferIn",
    account: "card",
    date: "2026-10-20",
    cents: 300_00,
    description: "PAYMENT THANK YOU",
    category: "xfer",
  },
  { key: "oct31", account: "card", date: "2026-10-31", cents: 99_99, description: "LAST OF OCTOBER", category: null },
  { key: "pending", account: "card", date: "2026-10-31", cents: -5_00, description: "PENDING", pending: true },
  { key: "euro", account: "euro", date: "2026-10-10", cents: -42_00, description: "BERLIN SUPPLIER", category: null },
  {
    key: "nov01",
    account: "checking",
    date: "2026-11-01",
    cents: 2_00,
    description: "FIRST OF NOVEMBER",
    category: "sales",
  },
];
const usdOct = SEEDS.filter((s) => s.date.startsWith("2026-10") && !s.pending && s.account !== "euro");

async function makeOrg(email: string, name: string) {
  const c = await signIn(app, t, email);
  const r = await app.inject({ method: "POST", url: "/api/orgs", headers: { cookie: c }, payload: { name } });
  return { cookie: c, orgId: r.json().orgId as string };
}

async function seed(org: string) {
  const conn = await t.db
    .insertInto("connections")
    .values({
      org_id: org,
      provider: "demo",
      secret_enc: null,
      cursor: null,
      external_id: "x",
      last_synced_at: null,
      last_error: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const acct = async (key: string, name: string, type: string, currency: string, mask: string) =>
    (
      await t.db
        .insertInto("bank_accounts")
        .values({
          org_id: org,
          connection_id: conn.id,
          provider_account_id: key,
          name,
          mask,
          type,
          currency,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  const accounts = {
    checking: await acct("chk", "Checking", "checking", "USD", "0001"),
    card: await acct("card", "Team card", "credit", "USD", "0002"),
    euro: await acct("eur", "Euro account", "checking", "EUR", "0003"),
  };
  const cat = async (name: string, kind: "income" | "expense" | "transfer") =>
    (
      await t.db
        .insertInto("categories")
        .values({ org_id: org, key: null, name, kind })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  const cats = {
    sales: await cat("Sales", "income"),
    rent: await cat("Rent", "expense"),
    xfer: await cat("Card payment", "transfer"),
  };
  const out: Record<string, string> = {};
  for (const s of SEEDS) {
    const row = await t.db
      .insertInto("transactions")
      .values({
        org_id: org,
        account_id: accounts[s.account],
        provider_txn_id: s.key,
        posted_date: s.date,
        authorized_date: null,
        amount_cents: s.cents,
        currency: s.account === "euro" ? "EUR" : "USD",
        description: s.description,
        merchant_name: s.merchant ?? null,
        category_id: s.category ? cats[s.category] : null,
        note: s.note ?? null,
        pending: s.pending ?? false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    out[s.key] = row.id;
  }
  return { connectionId: conn.id, accounts, cats, txns: out };
}

const get = (url: string, c = cookie) => app.inject({ method: "GET", url, headers: { cookie: c } });

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  const mine = await makeOrg("alice@example.com", "Alice Co");
  cookie = mine.cookie;
  orgId = mine.orgId;
  const s = await seed(orgId);
  Object.assign(ids, s.txns);
  catSales = s.cats.sales;
  catRent = s.cats.rent;

  const other = await makeOrg("mallory@example.com", "Other Co");
  outsider = other.cookie;
  otherOrgId = other.orgId;
  otherTxnId = (await seed(otherOrgId)).txns.oct01!;

  // A payout and a manual match/unmatch on "oct01", so its history has Track C's audits.
  const conn = await t.db.selectFrom("connections").select("id").where("org_id", "=", orgId).executeTakeFirstOrThrow();
  const payout = await t.db
    .insertInto("stripe_payouts")
    .values({
      org_id: orgId,
      connection_id: conn.id,
      stripe_payout_id: "po_test_1",
      amount_cents: 250_00,
      currency: "USD",
      created_date: "2026-09-29",
      arrival_date: "2026-09-30",
      status: "paid",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  ids.payout = payout.id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await t?.drop();
});

const sum = (xs: number[]) => xs.reduce((a, b) => a + BigInt(b), 0n);

describe("month report", () => {
  it("totals one calendar month, boundaries included, transfers apart", async () => {
    const r = await get(`/api/orgs/${orgId}/reports/month?month=2026-10`);
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.month).toBe("2026-10");
    expect(b.currency).toBe("USD");
    expect(b.currencies).toEqual(["EUR", "USD"]);
    expect(b.pendingExcluded).toBe(1);

    const ops = usdOct.filter((s) => s.category !== "xfer").map((s) => s.cents);
    expect(BigInt(b.cash.operating.inCents)).toBe(sum(ops.filter((c) => c > 0)));
    expect(BigInt(b.cash.operating.outCents)).toBe(sum(ops.filter((c) => c < 0)));
    expect(BigInt(b.cash.operating.netCents)).toBe(sum(ops));
    expect(b.cash.operating.count).toBe(ops.length);
    expect(b.cash.transfers).toEqual({ inCents: 300_00, outCents: -300_00, netCents: 0, count: 2 });
    expect(BigInt(b.cash.all.netCents)).toBe(sum(usdOct.map((s) => s.cents)));

    const unc = usdOct.filter((s) => !s.category);
    expect(b.cash.uncategorized.count).toBe(unc.length);
    expect(BigInt(b.cash.uncategorized.netCents)).toBe(sum(unc.map((s) => s.cents)));

    const byName = Object.fromEntries(
      b.cash.byCategory.map((c: { name: string; netCents: number }) => [c.name, c.netCents]),
    );
    expect(byName).toEqual({ Sales: 250_00, Rent: -1_200_00, "Card payment": 0, Uncategorized: -12_50 - 7 + 99_99 });
    const byAccount = Object.fromEntries(
      b.cash.byAccount.map((a: { name: string; count: number }) => [a.name, a.count]),
    );
    expect(byAccount).toEqual({ Checking: 3, "Team card": 4 });

    expect(b.balance).toBeNull();
    expect(b.balanceNote).toMatch(/balances/);
    expect(b.checklist.ready).toBe(false);
    expect(b.checklist.items.find((i: { key: string }) => i.key === "uncategorized").count).toBe(3);
  });

  it("puts the last and first days of a month in the right month", async () => {
    const sep = (await get(`/api/orgs/${orgId}/reports/month?month=2026-09`)).json();
    expect(sep.cash.all).toMatchObject({ netCents: 1_00, count: 1 });
    const nov = (await get(`/api/orgs/${orgId}/reports/month?month=2026-11`)).json();
    expect(nov.cash.all).toMatchObject({ netCents: 2_00, count: 1 });
    const empty = (await get(`/api/orgs/${orgId}/reports/month?month=2027-02`)).json();
    expect(empty.cash.all).toEqual({ inCents: 0, outCents: 0, netCents: 0, count: 0 });
    expect(empty.to).toBe("2027-02-28");
    expect(empty.checklist.ready).toBe(true);
  });

  it("reports one currency at a time, never adding them up (C1)", async () => {
    const eur = (await get(`/api/orgs/${orgId}/reports/month?month=2026-10&currency=EUR`)).json();
    expect(eur.currency).toBe("EUR");
    expect(eur.cash.all).toMatchObject({ netCents: -42_00, count: 1 });
  });

  it("defaults to the latest complete month of the data", async () => {
    // The last settled row is 2026-11-01, so November isn't complete yet.
    const b = (await get(`/api/orgs/${orgId}/reports/month`)).json();
    expect(b.month).toBe("2026-10");
    expect(b.data).toEqual({ first: "2026-09-30", last: "2026-11-01", latestCompleteMonth: "2026-10" });
  });

  it("rejects a malformed month or currency", async () => {
    for (const q of ["month=2026-13", "month=2026-1", "month=oct", "currency=usd"]) {
      expect((await get(`/api/orgs/${orgId}/reports/month?${q}`)).statusCode).toBe(400);
    }
    expect((await get(`/api/orgs/${orgId}/reports/month.csv`)).statusCode).toBe(400);
  });
});

describe("CSV export", () => {
  let res: Awaited<ReturnType<typeof get>>;
  let rows: string[][];
  beforeAll(async () => {
    res = await get(`/api/orgs/${orgId}/reports/month.csv?month=2026-10`);
    rows = parseCsv(res.body);
  });

  it("is an attachment with a dated filename", () => {
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="tally-transactions-2026-10.csv"');
    expect(res.body.startsWith("﻿")).toBe(true);
    expect(res.body.endsWith("\r\n")).toBe(true);
  });

  it("round-trips: every settled row of the month, amounts equal to the cent", () => {
    expect(rows[0]).toEqual(CSV_HEADER);
    const body = rows.slice(1);
    const expected = SEEDS.filter((s) => s.date.startsWith("2026-10") && !s.pending);
    expect(body).toHaveLength(expected.length);
    // Rows come out by (date, id); compare as sorted multisets so equal dates can't matter.
    const got = body.map((r) => `${r[0]}|${parseCents(r[5]!)}|${r[6]}`).sort();
    const want = expected.map((s) => `${s.date}|${s.cents}|${s.account === "euro" ? "EUR" : "USD"}`).sort();
    expect(got).toEqual(want);
    const dates = body.map((r) => r[0]!);
    expect([...dates].sort()).toEqual(dates);
  });

  it("neutralizes formula injection in text but keeps amounts numeric", () => {
    const byAmount = (a: string) => rows.find((r) => r[5] === a)!;
    const f = byAmount("-12.50");
    expect(f[1]).toBe(`'=HYPERLINK("http://evil.example","click")`);
    expect(f[2]).toBe("'+SUM(1,2)");
    expect(f[7]).toBe("'@me look");
    expect(Number(f[5])).toBe(-12.5); // still a number to a spreadsheet

    const m = byAmount("-0.07");
    expect(m[1]).toBe("'-2+3+cmd|' /C calc'!A0");
    expect(m[2]).toBe('Quote "Co", Ltd\nline 2');
    expect(m[7]).toBe("'-12.50"); // a note that looks like an amount stays text
    expect(m[3]).toBe("Team card (0002)");
    expect(m[4]).toBe("Uncategorized");

    // Every text cell that a spreadsheet would read as a formula has the apostrophe.
    for (const r of rows.slice(1))
      r.forEach((cell, i) => {
        if (i !== 5) expect(cell).not.toMatch(/^[=+\-@\t\r]/);
        else expect(cell).toMatch(/^-?\d+\.\d{2}$/);
      });
  });

  it("is empty but valid for a month with no rows", async () => {
    const r = await get(`/api/orgs/${orgId}/reports/month.csv?month=2027-02`);
    expect(parseCsv(r.body)).toEqual([CSV_HEADER]);
  });
});

describe("audit trail", () => {
  it("shows an edited and matched transaction's history, newest first, with the actor", async () => {
    const id = ids.oct01!;
    const patch = (payload: object) =>
      app.inject({ method: "PATCH", url: `/api/orgs/${orgId}/transactions/${id}`, headers: { cookie }, payload });
    expect((await patch({ version: 1, categoryId: catRent })).statusCode).toBe(200);
    expect((await patch({ version: 2, note: "really rent?" })).statusCode).toBe(200);
    expect((await patch({ version: 3, categoryId: catSales })).statusCode).toBe(200);

    const m = await app.inject({
      method: "POST",
      url: `/api/orgs/${orgId}/recon/matches`,
      headers: { cookie },
      payload: { payoutId: ids.payout, transactionId: id },
    });
    expect(m.statusCode).toBe(201);
    const del = await app.inject({
      method: "DELETE",
      url: `/api/orgs/${orgId}/recon/matches/${m.json().id}`,
      headers: { cookie },
    });
    expect(del.statusCode).toBe(204);

    const r = await get(`/api/orgs/${orgId}/audit?entity=transaction&entityId=${id}`);
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.truncated).toBe(false);
    const entries = b.entries as {
      id: number;
      at: string;
      action: string;
      entity: string;
      entityId: string;
      actor: { displayName: string } | null;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
    }[];
    expect(entries.map((e) => e.action)).toEqual([
      "unmatch",
      "match",
      "transaction.edit",
      "transaction.edit",
      "transaction.edit",
    ]);
    for (let i = 1; i < entries.length; i++) {
      const [a, b2] = [entries[i - 1]!, entries[i]!];
      expect(a.at > b2.at || (a.at === b2.at && a.id > b2.id)).toBe(true);
    }
    expect(new Set(entries.map((e) => e.actor?.displayName))).toEqual(new Set(["alice"]));
    const edits = entries.filter((e) => e.action === "transaction.edit").reverse();
    expect(edits[0]).toMatchObject({
      before: { categoryId: catSales, version: 1 },
      after: { categoryId: catRent, version: 2 },
    });
    expect(edits[1]).toMatchObject({ before: { note: null }, after: { note: "really rent?", version: 3 } });
    expect(edits[2]).toMatchObject({ before: { categoryId: catRent }, after: { categoryId: catSales, version: 4 } });
    const match = entries.find((e) => e.action === "match")!;
    expect(match).toMatchObject({ entity: "payout", entityId: ids.payout, after: { transactionId: id } });
    expect(entries.find((e) => e.action === "unmatch")).toMatchObject({ before: { transactionId: id } });

    // The payout's own trail has the match and unmatch, and not the transaction edits.
    const p = (await get(`/api/orgs/${orgId}/audit?entity=payout&entityId=${ids.payout}`)).json();
    expect(p.entries.map((e: { action: string }) => e.action).sort()).toEqual(["match", "unmatch"]);

    // Another transaction's trail stays empty.
    const other = (await get(`/api/orgs/${orgId}/audit?entity=transaction&entityId=${ids.rent}`)).json();
    expect(other.entries).toEqual([]);
  });

  it("finds match audits through the index", async () => {
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query("set local enable_seqscan = off");
      const plan = await client.query(
        `explain select id from audit_log where org_id = $1 and entity = 'payout'
           and coalesce(after ->> 'transactionId', before ->> 'transactionId') = $2`,
        [orgId, ids.oct01],
      );
      expect(plan.rows.map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n")).toContain("audit_log_match_txn");
      await client.query("rollback");
    } finally {
      client.release();
    }
  });

  it("rejects an unknown entity and 404s an unknown id", async () => {
    expect((await get(`/api/orgs/${orgId}/audit?entity=user&entityId=${ids.rent}`)).statusCode).toBe(400);
    expect((await get(`/api/orgs/${orgId}/audit?entity=transaction`)).statusCode).toBe(400);
    expect((await get(`/api/orgs/${orgId}/audit?entity=transaction&entityId=nope`)).statusCode).toBe(404);
    expect(
      (await get(`/api/orgs/${orgId}/audit?entity=payout&entityId=00000000-0000-0000-0000-000000000000`)).statusCode,
    ).toBe(404);
  });
});

describe("company isolation (C9)", () => {
  it("404s another company's report, CSV and audit trail", async () => {
    for (const url of [
      `/api/orgs/${orgId}/reports/month?month=2026-10`,
      `/api/orgs/${orgId}/reports/month.csv?month=2026-10`,
      `/api/orgs/${orgId}/audit?entity=transaction&entityId=${ids.oct01}`,
    ]) {
      const r = await get(url, outsider);
      expect(r.statusCode).toBe(404);
      expect(r.body).not.toContain("Alice Co");
      expect(r.body).not.toContain("OCTOBER");
    }
  });

  it("404s another company's transaction asked for through my own company", async () => {
    const r = await get(`/api/orgs/${orgId}/audit?entity=transaction&entityId=${otherTxnId}`);
    expect(r.statusCode).toBe(404);
  });

  it("never counts another company's rows", async () => {
    // Both companies were seeded alike; mine still shows only its own rows.
    const b = (await get(`/api/orgs/${orgId}/reports/month?month=2026-10`)).json();
    expect(b.cash.all.count).toBe(usdOct.length);
    const csv = parseCsv((await get(`/api/orgs/${orgId}/reports/month.csv?month=2026-10`)).body);
    expect(csv).toHaveLength(1 + SEEDS.filter((s) => s.date.startsWith("2026-10") && !s.pending).length);
  });
});
