/**
 * Track H on the demo company: every month's report, recomputed independently from the
 * generator's output (BigInt sums over the raw rows, not the shared helpers), and the CSV of
 * the latest complete month read back to the cent. Months are picked from the demo's asOf,
 * never from a fixed date.
 */
import { generateDemo, type DemoData } from "@tally/demo";
import { addDays, CSV_HEADER, latestCompleteMonth, parseCents, parseCsv, shiftMonth } from "@tally/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverToday } from "../src/services/recon.js";
import { createTestApp, createTestDb, sessionCookie, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let cookie: string;
let orgId: string;
let demo: DemoData;
let months: string[];
const reports = new Map<string, Report>();

interface Flow {
  inCents: number;
  outCents: number;
  netCents: number;
  count: number;
}
interface Report {
  month: string;
  cash: {
    operating: Flow;
    transfers: Flow;
    all: Flow;
    uncategorized: Flow;
    byCategory: (Flow & { name: string; categoryId: string | null })[];
    byAccount: (Flow & { name: string })[];
  };
  stripe: {
    activity: Record<string, number>;
    payouts: {
      count: number;
      paidOutCents: number;
      depositedCents: number;
      statusCounts: Record<string, number>;
      exceptions: { stripePayoutId: string; status: string }[];
      notAddingUp: { stripePayoutId: string; differenceCents: number }[];
    };
    unexpectedDeposits: { id: string; amountCents: number }[];
  };
  checklist: { ready: boolean; items: { key: string; count: number }[] };
}

const big = (xs: number[]) => xs.reduce((a, b) => a + BigInt(b), 0n);
const inMonth = (d: string, m: string) => d.slice(0, 7) === m;

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  const asOf = serverToday(); // the route generates the demo as of the server's today
  const res = await app.inject({ method: "POST", url: "/api/demo" });
  expect(res.statusCode).toBe(201);
  if (serverToday() !== asOf) throw new Error("the date changed during the test; run it again");
  demo = generateDemo({ asOf });
  cookie = sessionCookie(res);
  orgId = res.json().orgId;

  const first = demo.transactions[0]!.postedDate.slice(0, 7);
  const last = addDays(asOf, -1).slice(0, 7);
  months = [];
  for (let m = first; m <= last; m = shiftMonth(m, 1)) months.push(m);
  expect(months.length).toBeGreaterThanOrEqual(18);
  for (const m of months) {
    const r = await app.inject({
      method: "GET",
      url: `/api/orgs/${orgId}/reports/month?month=${m}`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(200);
    reports.set(m, r.json());
  }
}, 180_000);

afterAll(async () => {
  await app?.close();
  await t?.drop();
});

describe("the demo's month reports", () => {
  it("defaults to the latest complete month before the demo's as-of date", async () => {
    const r = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/reports/month`, headers: { cookie } });
    expect(r.json().month).toBe(latestCompleteMonth(addDays(demo.asOf, -1)));
  });

  it("cash in, out and by category match a recomputation from the generated data", () => {
    const kind = new Map(demo.categories.map((c) => [c.key, c.kind]));
    const name = new Map(demo.categories.map((c) => [c.key, c.name]));
    const acctName = new Map(demo.accounts.map((a) => [a.key, a.name]));
    for (const m of months) {
      const rows = demo.transactions.filter((x) => inMonth(x.postedDate, m));
      const cash = reports.get(m)!.cash;
      const ops = rows.filter((x) => kind.get(x.categoryKey ?? "") !== "transfer").map((x) => x.amountCents);
      const xfer = rows.filter((x) => kind.get(x.categoryKey ?? "") === "transfer").map((x) => x.amountCents);
      expect([m, BigInt(cash.operating.inCents)]).toEqual([m, big(ops.filter((a) => a > 0))]);
      expect([m, BigInt(cash.operating.outCents)]).toEqual([m, big(ops.filter((a) => a < 0))]);
      expect([m, cash.operating.count]).toEqual([m, ops.length]);
      expect([m, BigInt(cash.transfers.netCents)]).toEqual([m, big(xfer)]);
      expect([m, BigInt(cash.all.netCents), cash.all.count]).toEqual([
        m,
        big(rows.map((x) => x.amountCents)),
        rows.length,
      ]);

      const unc = rows.filter((x) => x.categoryKey === null);
      expect([m, cash.uncategorized.count, BigInt(cash.uncategorized.netCents)]).toEqual([
        m,
        unc.length,
        big(unc.map((x) => x.amountCents)),
      ]);

      const wantCat = new Map<string, bigint>();
      for (const x of rows) {
        const n = x.categoryKey ? name.get(x.categoryKey)! : "Uncategorized";
        wantCat.set(n, (wantCat.get(n) ?? 0n) + BigInt(x.amountCents));
      }
      const gotCat = new Map(cash.byCategory.map((c) => [c.name, BigInt(c.netCents)]));
      expect(gotCat).toEqual(wantCat);

      const wantAcct = new Map<string, bigint>();
      for (const x of rows) {
        const n = acctName.get(x.accountKey)!;
        wantAcct.set(n, (wantAcct.get(n) ?? 0n) + BigInt(x.amountCents));
      }
      expect(new Map(cash.byAccount.map((a) => [a.name, BigInt(a.netCents)]))).toEqual(wantAcct);
    }
  });

  it("Stripe activity matches the generated balance transactions", () => {
    for (const m of months) {
      const lines = demo.balanceTxns.filter(
        (b) =>
          inMonth(b.createdDate, m) && b.reportingCategory !== "payout" && b.reportingCategory !== "payout_reversal",
      );
      const by = (cat: string) => big(lines.filter((b) => b.reportingCategory === cat).map((b) => b.amountCents));
      const a = reports.get(m)!.stripe.activity;
      expect([m, BigInt(a.chargesCents!)]).toEqual([m, by("charge")]);
      expect([m, BigInt(a.refundsCents!)]).toEqual([m, by("refund")]);
      expect([m, BigInt(a.disputesCents!)]).toEqual([m, by("dispute")]);
      expect([m, BigInt(a.feesCents!)]).toEqual([m, -big(lines.map((b) => b.feeCents))]);
      expect([m, BigInt(a.netCents!)]).toEqual([m, big(lines.map((b) => b.netCents))]);
      expect([m, a.count]).toEqual([m, lines.length]);
    }
  });

  it("payouts paid out per month match, and the deposits matched to them add up", async () => {
    const deposited = await t.db
      .selectFrom("matches as mt")
      .innerJoin("stripe_payouts as p", "p.id", "mt.payout_id")
      .innerJoin("transactions as x", "x.id", "mt.transaction_id")
      .select(["p.arrival_date", "x.amount_cents"])
      .where("mt.org_id", "=", orgId)
      .execute();
    for (const m of months) {
      const ps = demo.payouts.filter((p) => inMonth(p.arrivalDate, m));
      const s = reports.get(m)!.stripe.payouts;
      expect([m, s.count]).toEqual([m, ps.length]);
      expect([m, BigInt(s.paidOutCents)]).toEqual([
        m,
        big(ps.filter((p) => p.status === "paid").map((p) => p.amountCents)),
      ]);
      const dep = deposited.filter((d) => inMonth(d.arrival_date, m)).map((d) => Number(d.amount_cents));
      expect([m, BigInt(s.depositedCents)]).toEqual([m, big(dep)]);
      expect([m, Object.values(s.statusCounts).reduce((a, b) => a + b, 0)]).toEqual([m, ps.length]);
    }
  });

  it("the close checklists, across all months, list exactly the planted problems", () => {
    const { planted } = demo;
    const all = [...reports.values()];
    const exceptions = all.flatMap((r) => r.stripe.payouts.exceptions.map((e) => `${e.status}:${e.stripePayoutId}`));
    expect(exceptions.sort()).toEqual(
      [
        `missing_deposit:${planted.missingDepositPayout}`,
        `amount_mismatch:${planted.mismatchPayout}`,
        `failed:${planted.failedPayout}`,
      ].sort(),
    );
    const broken = all.flatMap((r) => r.stripe.payouts.notAddingUp);
    expect(broken.map((b) => [b.stripePayoutId, b.differenceCents])).toEqual([
      [planted.brokenPayout, planted.brokenDifferenceCents],
    ]);
    const unexpected = all.flatMap((r) => r.stripe.unexpectedDeposits);
    expect(unexpected.map((u) => u.amountCents)).toEqual([
      demo.transactions.find((x) => x.key === planted.unexpectedDeposit)!.amountCents,
    ]);

    for (const r of all) {
      const count = (k: string) => r.checklist.items.find((i) => i.key === k)!.count;
      expect(count("uncategorized")).toBe(r.cash.uncategorized.count);
      expect(count("payout_exceptions")).toBe(r.stripe.payouts.exceptions.length);
      expect(count("payouts_not_adding_up")).toBe(r.stripe.payouts.notAddingUp.length);
      expect(r.checklist.ready).toBe(false); // every demo month has uncategorized card purchases
    }
  });
});

describe("the demo's CSV", () => {
  it("round-trips the latest complete month to the cent, across several pages", async () => {
    const m = latestCompleteMonth(addDays(demo.asOf, -1));
    const r = await app.inject({
      method: "GET",
      url: `/api/orgs/${orgId}/reports/month.csv?month=${m}`,
      headers: { cookie },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-disposition"]).toBe(`attachment; filename="tally-transactions-${m}.csv"`);
    const rows = parseCsv(r.body);
    expect(rows[0]).toEqual(CSV_HEADER);
    const body = rows.slice(1);
    const want = demo.transactions.filter((x) => inMonth(x.postedDate, m));
    expect(want.length).toBeGreaterThan(1_000); // more than one CSV page
    expect(body).toHaveLength(want.length);
    expect(big(body.map((c) => parseCents(c[5]!)))).toBe(big(want.map((x) => x.amountCents)));
    const key = (date: string, desc: string, cents: number) => `${date}|${desc}|${cents}`;
    expect(body.map((c) => key(c[0]!, c[1]!, parseCents(c[5]!))).sort()).toEqual(
      want.map((x) => key(x.postedDate, x.description, x.amountCents)).sort(),
    );
    expect(reports.get(m)!.cash.all.count).toBe(body.length);
  });
});
