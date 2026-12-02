/**
 * Track F, end to end: load the demo company through POST /api/demo, then check that
 * GET /recurring reports exactly the planted price increases and duplicate, and the series
 * the demo's fixed bills and subscriptions make, with nothing from variable spending.
 * Dates come from the demo's as-of date, never from the calendar.
 */
import { addMonths, chargeCents, monthlyEquivalentCents, sumCents } from "@tally/shared";
import { generateDemo, type DemoData } from "@tally/demo";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverToday } from "../src/services/recon.js";
import type { RecurringList, SeriesView } from "../src/services/recurring.js";
import { createTestApp, createTestDb, sessionCookie, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let cookie: string;
let orgId: string;
let demo: DemoData;
let body: RecurringList;
let keyOf: Map<string, string>; // transaction id -> demo key
const timings: number[] = [];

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
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const r = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/recurring`, headers: { cookie } });
    timings.push(Math.round(performance.now() - start));
    expect(r.statusCode).toBe(200);
    body = r.json();
  }
  const rows = await t.db
    .selectFrom("transactions")
    .select(["id", "provider_txn_id"])
    .where("org_id", "=", orgId)
    .execute();
  keyOf = new Map(rows.map((r) => [r.id, r.provider_txn_id]));
}, 120_000);
afterAll(async () => {
  console.log("GET /recurring on the demo (ms, 3 runs):", timings);
  await app?.close();
  await t?.drop();
});

const label = (s: SeriesView) => (s.detail ? `${s.displayName} / ${s.detail}` : s.displayName);
const byName = (name: string) => body.series.filter((s) => s.displayName === name);

describe("recurring charges on the demo company", () => {
  it("finds the fixed bills and subscriptions, with their cadences, and nothing else", () => {
    expect(body.series.map((s) => [label(s), s.cadence]).sort()).toEqual(
      [
        ["Altura Green Coffee", "weekly"],
        ["Bayline Power & Light", "monthly"],
        ["Brewlog", "monthly"],
        ["Columnar Books", "monthly"],
        ["MONTHLY SERVICE FEE", "monthly"],
        ["Namecove", "yearly"],
        ["Paysheaf / PAYSHEAF PAYROLL", "biweekly"],
        ["Paysheaf / PAYSHEAF TAX IMPOUND", "biweekly"],
        ["RENT 2101 MISSION ST LLC", "monthly"],
        ["RENT DOGPATCH ROASTERY BLDG", "monthly"],
        ["RENT HAYES VALLEY PROPERTIES", "monthly"],
        ["RENT NOE COMMONS", "monthly"],
        ["RENT OCEAN AVE HOLDINGS", "monthly"],
        ["Stackcrate", "monthly"],
        ["Steamline Espresso", "monthly"],
        ["Valley Creamery", "weekly"],
      ].sort(),
    );
    // Card purchases (groceries, fuel, supplies) vary too much to be a series, and paying
    // the card bill is a transfer, not a charge.
    const variable = new Set(demo.transactions.filter((x) => x.accountKey === "card").map((x) => x.merchantName));
    for (const s of ["Brewlog", "Stackcrate", "Columnar Books", "Steamline Espresso", "Namecove", "Valley Creamery"])
      variable.delete(s);
    expect(body.series.filter((s) => variable.has(s.displayName))).toEqual([]);
    expect(body.series.some((s) => s.displayName === "TEAM CARD AUTOPAY")).toBe(false);
  });

  it("flags exactly the planted price increases, with the date of the first new charge", () => {
    const flagged = body.series
      .filter((s) => s.priceIncrease)
      .map((s) => ({ merchant: s.displayName, ...s.priceIncrease! }))
      .sort((a, b) => a.merchant.localeCompare(b.merchant));
    const expected = [...demo.planted.priceIncreases]
      .sort((a, b) => a.merchant.localeCompare(b.merchant))
      .map((p) => {
        const first = demo.transactions
          .filter((x) => x.merchantName === p.merchant && x.amountCents === -p.toCents)
          .reduce((a, b) => (b.postedDate < a.postedDate ? b : a));
        return { ...p, on: first.postedDate };
      });
    expect(flagged).toEqual(expected);
    const [brewlog] = byName("Brewlog");
    expect(brewlog!.typicalCents).toBe(9_900);
    expect(brewlog!.lastCents).toBe(9_900);
  });

  it("never flags a variable bill as a price increase", () => {
    for (const name of ["Bayline Power & Light", "Altura Green Coffee", "Valley Creamery", "Paysheaf"])
      for (const s of byName(name)) expect(s.priceIncrease, label(s)).toBeNull();
  });

  it("flags exactly the planted duplicate, next to the charge it repeats", () => {
    const flagged = body.series.flatMap((s) => s.duplicates.map((d) => ({ merchant: s.displayName, ...d })));
    expect(flagged).toHaveLength(1);
    const [d] = flagged;
    expect(d!.merchant).toBe(demo.planted.duplicateCharge.merchant);
    expect(keyOf.get(d!.transactionId)).toBe(demo.planted.duplicateCharge.transactionKey);
    const planted = demo.transactions.find((x) => x.key === demo.planted.duplicateCharge.transactionKey)!;
    expect(d!.date).toBe(planted.postedDate);
    expect(d!.chargeCents).toBe(chargeCents(planted.amountCents));
    const original = demo.transactions.find((x) => x.key === keyOf.get(d!.originalId))!;
    expect(original.merchantName).toBe("Steamline Espresso");
    expect(original.amountCents).toBe(planted.amountCents);
    expect(d!.originalDate).toBe(original.postedDate);

    const [steamline] = byName("Steamline Espresso");
    const marked = steamline!.charges.filter((c) => c.duplicateOf);
    expect(marked.map((c) => [c.id, c.duplicateOf])).toEqual([[d!.transactionId, d!.originalId]]);
  });

  it("lists every charge in each series, oldest first, with last and next dates", () => {
    for (const name of ["Brewlog", "Steamline Espresso", "Namecove", "Valley Creamery"]) {
      const [s] = byName(name);
      const charges = demo.transactions.filter((x) => x.merchantName === name);
      expect(s!.charges.map((c) => keyOf.get(c.id)).sort()).toEqual(charges.map((x) => x.key).sort());
      const dates = s!.charges.map((c) => c.date);
      expect(dates).toEqual([...dates].sort());
      const last = charges.reduce((a, b) => (b.postedDate > a.postedDate ? b : a)).postedDate;
      expect(s!.lastDate).toBe(last);
      expect(s!.charges.every((c) => c.amountCents < 0)).toBe(true);
    }
    const [brewlog] = byName("Brewlog");
    expect(brewlog!.nextExpected).toBe(addMonths(brewlog!.lastDate, 1));
    expect(brewlog!.nextExpected > demo.asOf).toBe(true);
  });

  it("totals the monthly cost of the active series, most expensive first", () => {
    expect(body.series.every((s) => !s.lapsed)).toBe(true);
    for (const s of body.series) expect(s.monthlyCents).toBe(monthlyEquivalentCents(s.typicalCents, s.cadence));
    expect(body.totals).toEqual([
      { currency: "USD", monthlyCents: sumCents(body.series.map((s) => s.monthlyCents)), series: body.series.length },
    ]);
    const monthly = body.series.map((s) => s.monthlyCents);
    expect(monthly).toEqual([...monthly].sort((a, b) => b - a));
    expect(byName("Namecove")[0]!.monthlyCents).toBe(2_492); // $299.00 a year
  });

  it("is 404 for someone outside the company (C9)", async () => {
    const outsider = await signIn(app, t, "outsider@example.com");
    const r = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/recurring`, headers: { cookie: outsider } });
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain("Brewlog");
  });
});
