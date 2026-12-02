/**
 * Track C, end to end: load the demo company through POST /api/demo (which calls
 * reconcileOrg), then check the API reports exactly the planted problems and nothing else.
 */
import { generateDemo, type DemoData } from "@tally/demo";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverToday } from "../src/services/recon.js";
import { reconcileOrg } from "../src/services/reconcile.js";
import { createTestApp, createTestDb, sessionCookie, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let cookie: string;
let orgId: string;
let demo: DemoData;
let body: {
  counts: Record<string, number>;
  payouts: { id: string; stripePayoutId: string; status: string; mismatch: { differenceCents: number } | null }[];
  unexpectedDeposits: { id: string }[];
};
const timings: Record<string, number> = {};

async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const out = await fn();
  timings[name] = Math.round(performance.now() - start);
  return out;
}

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  // The route generates the demo as of the server's today; use the same date.
  const asOf = serverToday();
  const res = await app.inject({ method: "POST", url: "/api/demo" });
  expect(res.statusCode).toBe(201);
  if (serverToday() !== asOf) throw new Error("the date changed during the test; run it again");
  demo = generateDemo({ asOf });
  cookie = sessionCookie(res);
  orgId = res.json().orgId;
  const r = await timed("GET payouts", () =>
    app.inject({ method: "GET", url: `/api/orgs/${orgId}/recon/payouts`, headers: { cookie } }),
  );
  expect(r.statusCode).toBe(200);
  body = r.json();
}, 120_000);
afterAll(async () => {
  console.log("recon timings on the demo (ms):", timings);
  await app?.close();
  await t?.drop();
});

const keysWith = (status: string) =>
  body.payouts
    .filter((p) => p.status === status)
    .map((p) => p.stripePayoutId)
    .sort();

describe("reconciling the demo company", () => {
  it("reports exactly the planted problems, and nothing else", async () => {
    const { planted } = demo;
    expect(keysWith("missing_deposit")).toEqual([planted.missingDepositPayout]);
    expect(keysWith("failed")).toEqual([planted.failedPayout]);
    expect(keysWith("amount_mismatch")).toEqual([planted.mismatchPayout]);
    const mismatch = body.payouts.find((p) => p.status === "amount_mismatch")!;
    expect(mismatch.mismatch!.differenceCents).toBe(planted.mismatchDifferenceCents);

    const unexpected = await t.db
      .selectFrom("transactions")
      .select("provider_txn_id")
      .where(
        "id",
        "in",
        body.unexpectedDeposits.map((d) => d.id),
      )
      .execute();
    expect(unexpected.map((u) => u.provider_txn_id)).toEqual([planted.unexpectedDeposit]);

    const paid = demo.payouts.filter((p) => p.status === "paid").length;
    const inTransit = demo.payouts.filter((p) => p.status === "in_transit").length;
    expect(body.counts).toEqual({
      matched: paid - 2, // every paid payout but the missing one and the short one
      awaiting_deposit: 0,
      missing_deposit: 1,
      amount_mismatch: 1,
      in_transit: inTransit,
      failed: 1,
      failed_but_deposited: 0,
      dismissed: 0,
    });
    expect(body.payouts).toHaveLength(demo.payouts.length);
  });

  it("flags exactly the payout that doesn't add up (C6), and the one after the failure adds up", async () => {
    const byKey = new Map(body.payouts.map((p) => [p.stripePayoutId, p.id]));
    const broken = await timed("GET payout detail", () =>
      app.inject({
        method: "GET",
        url: `/api/orgs/${orgId}/recon/payouts/${byKey.get(demo.planted.brokenPayout)}`,
        headers: { cookie },
      }),
    );
    expect(broken.json().breakdown.check).toMatchObject({
      addsUp: false,
      differenceCents: demo.planted.brokenDifferenceCents,
    });
    // The payout that swept up the failed one's funds (a payout_failure line) still adds up.
    const sweeper = demo.balanceTxns.find((b) => b.type === "payout_failure" && b.payoutKey)!;
    const later = await app.inject({
      method: "GET",
      url: `/api/orgs/${orgId}/recon/payouts/${byKey.get(sweeper.payoutKey!)}`,
      headers: { cookie },
    });
    expect(later.json().breakdown.check.addsUp).toBe(true);
    expect(later.json().breakdown.lines.some((l: { type: string }) => l.type === "payout_failure")).toBe(true);
  });

  it("re-runs without changing anything, and a fresh run rebuilds the same matches", async () => {
    const before = await t.db
      .selectFrom("matches")
      .select(["id", "payout_id", "transaction_id"])
      .where("org_id", "=", orgId)
      .orderBy("payout_id")
      .execute();
    const rerun = await timed("reconcileOrg re-run (no changes)", () => reconcileOrg(t.db, orgId, demo.asOf));
    expect(rerun).toEqual({ created: 0, removed: 0, unchanged: before.length, skipped: 0 });

    await t.db.deleteFrom("matches").where("org_id", "=", orgId).execute();
    const fresh = await timed("reconcileOrg fresh run", () => reconcileOrg(t.db, orgId, demo.asOf));
    expect(fresh.created).toBe(before.length);
    const after = await t.db
      .selectFrom("matches")
      .select(["payout_id", "transaction_id"])
      .where("org_id", "=", orgId)
      .orderBy("payout_id")
      .execute();
    expect(after).toEqual(before.map(({ payout_id, transaction_id }) => ({ payout_id, transaction_id })));
  });

  it("is fast enough on ~2,000 payouts and ~50,000 transactions", () => {
    expect(timings["GET payouts"]).toBeLessThan(2_000);
    expect(timings["reconcileOrg fresh run"]).toBeLessThan(5_000);
  });
});
