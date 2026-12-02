/**
 * Track C: reconciliation API. Small hand-built fixtures, so every status is deliberate.
 * Dates are relative to the server's today, which is what the routes use.
 */
import { addBusinessDays } from "@tally/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverToday } from "../src/services/recon.js";
import { createTestApp, createTestDb, signIn, type TestDb } from "./helpers.js";

let t: TestDb;
let app: FastifyInstance;
let owner: string;
let orgId: string;
let ownerId: string;
let other: string;
let otherOrg: string;

const today = serverToday();
const bd = (n: number) => addBusinessDays(today, n);

async function createOrg(cookie: string, name: string): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/orgs", headers: { cookie }, payload: { name } });
  expect(r.statusCode).toBe(201);
  return r.json().orgId;
}

async function seedOrg(org: string) {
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
  const acct = (type: string, key: string) =>
    t.db
      .insertInto("bank_accounts")
      .values({
        org_id: org,
        connection_id: conn.id,
        provider_account_id: key,
        name: key,
        mask: "0001",
        type,
        currency: "USD",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  const checking = await acct("checking", "checking");
  const card = await acct("credit", "card");
  const payout = async (
    key: string,
    amount: number,
    arrival: string,
    status: "paid" | "failed" | "in_transit" = "paid",
  ) =>
    (
      await t.db
        .insertInto("stripe_payouts")
        .values({
          org_id: org,
          connection_id: conn.id,
          stripe_payout_id: key,
          amount_cents: amount,
          currency: "USD",
          created_date: addBusinessDays(arrival, -2),
          arrival_date: arrival,
          status,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  const txn = async (key: string, amount: number, posted: string, description: string, account = checking.id) =>
    (
      await t.db
        .insertInto("transactions")
        .values({
          org_id: org,
          account_id: account,
          provider_txn_id: key,
          posted_date: posted,
          authorized_date: null,
          amount_cents: amount,
          currency: "USD",
          description,
          merchant_name: null,
          category_id: null,
          note: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  const balance = async (payoutId: string, key: string, category: string, amount: number, fee: number) =>
    t.db
      .insertInto("stripe_balance_txns")
      .values({
        org_id: org,
        connection_id: conn.id,
        stripe_txn_id: key,
        payout_id: payoutId,
        type: category,
        reporting_category: category,
        amount_cents: amount,
        fee_cents: fee,
        net_cents: amount - fee,
        currency: "USD",
        created_date: bd(-40),
        description: null,
      })
      .execute();
  return { payout, txn, balance, card: card.id };
}

const ids: Record<string, string> = {};

const run = () => app.inject({ method: "POST", url: `/api/orgs/${orgId}/recon/run`, headers: { cookie: owner } });
const list = async (query = "") => {
  const r = await app.inject({
    method: "GET",
    url: `/api/orgs/${orgId}/recon/payouts${query}`,
    headers: { cookie: owner },
  });
  expect(r.statusCode).toBe(200);
  return r.json();
};
const statusOf = async () => {
  const body = await list();
  return Object.fromEntries(body.payouts.map((p: { id: string; status: string }) => [p.id, p.status]));
};
const detail = async (payoutId: string) => {
  const r = await app.inject({
    method: "GET",
    url: `/api/orgs/${orgId}/recon/payouts/${payoutId}`,
    headers: { cookie: owner },
  });
  expect(r.statusCode).toBe(200);
  return r.json();
};
const match = (payoutId: string, transactionId: string, note?: string, cookie = owner, org = orgId) =>
  app.inject({
    method: "POST",
    url: `/api/orgs/${org}/recon/matches`,
    headers: { cookie },
    payload: { payoutId, transactionId, ...(note ? { note } : {}) },
  });
const unmatch = (matchId: string, org = orgId) =>
  app.inject({ method: "DELETE", url: `/api/orgs/${org}/recon/matches/${matchId}`, headers: { cookie: owner } });
const dismiss = (entity: string, entityId: string, reason?: string, org = orgId) =>
  app.inject({
    method: "POST",
    url: `/api/orgs/${org}/recon/dismissals`,
    headers: { cookie: owner },
    payload: { entity, entityId, ...(reason !== undefined ? { reason } : {}) },
  });
const auditRows = (action: string) =>
  t.db
    .selectFrom("audit_log")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("action", "=", action)
    .orderBy("id")
    .execute();

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  owner = await signIn(app, t, "owner@example.com");
  ownerId = (
    await t.db.selectFrom("users").select("id").where("email", "=", "owner@example.com").executeTakeFirstOrThrow()
  ).id;
  orgId = await createOrg(owner, "Owner Co");
  other = await signIn(app, t, "other@example.com");
  otherOrg = await createOrg(other, "Other Co");

  const a = await seedOrg(orgId);
  ids.p1 = await a.payout("po_1", 10_000, bd(-20));
  ids.t1 = await a.txn("t1", 10_000, bd(-20), "STRIPE TRANSFER ST-1");
  ids.p2 = await a.payout("po_2", 20_000, bd(-15));
  ids.t2 = await a.txn("t2", 20_000, bd(-14), "STRIPE TRANSFER ST-2");
  ids.t2b = await a.txn("t2b", 20_000, bd(-13), "ACH CREDIT");
  ids.p3 = await a.payout("po_3", 30_000, bd(-30));
  ids.p4 = await a.payout("po_4", 40_000, bd(-25), "failed");
  ids.p5 = await a.payout("po_5", 50_000, bd(1), "in_transit");
  ids.tUnexp = await a.txn("t_unexp", 7_777, bd(-10), "STRIPE TRANSFER OLD ACCOUNT");
  ids.tFree = await a.txn("t_free", 29_900, bd(-29), "ACH CREDIT");
  ids.tOut = await a.txn("t_out", -1_000, bd(-20), "COFFEE BEANS");
  ids.tCard = await a.txn("t_card", 7_000, bd(-9), "STRIPE REFUND", a.card); // card inflows aren't deposits
  // p2 adds up exactly; p1's export is missing a line.
  await a.balance(ids.p2, "b_2a", "charge", 21_000, 700);
  await a.balance(ids.p2, "b_2b", "refund", -300, 0);
  await a.balance(ids.p1, "b_1a", "charge", 9_000, 300);

  const b = await seedOrg(otherOrg);
  ids.otherPayout = await b.payout("po_other", 10_000, bd(-20));
  ids.otherTxn = await b.txn("t_other", 10_000, bd(-20), "STRIPE TRANSFER");
});
afterAll(async () => {
  await app?.close();
  await t?.drop();
});

describe("reconciliation API", () => {
  it("runs matching, and running again changes nothing", async () => {
    const first = await run();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ created: 2, removed: 0, unchanged: 0, skipped: 0 });
    const again = await run();
    expect(again.json()).toEqual({ created: 0, removed: 0, unchanged: 2, skipped: 0 });
    const audits = await auditRows("match");
    expect(audits).toHaveLength(2);
    expect(audits.every((a) => a.actor_id === ownerId && a.entity === "payout")).toBe(true);
    expect(audits.map((a) => (a.after as { transactionId: string }).transactionId).sort()).toEqual(
      [ids.t1, ids.t2].sort(),
    );
  });

  it("lists every payout with its status, and the unexpected deposits", async () => {
    const body = await list();
    const status = Object.fromEntries(body.payouts.map((p: { id: string; status: string }) => [p.id, p.status]));
    expect(status).toEqual({
      [ids.p1!]: "matched",
      [ids.p2!]: "matched",
      [ids.p3!]: "missing_deposit",
      [ids.p4!]: "failed",
      [ids.p5!]: "in_transit",
    });
    expect(body.counts).toMatchObject({ matched: 2, missing_deposit: 1, failed: 1, in_transit: 1, amount_mismatch: 0 });
    expect(body.unexpectedDeposits.map((d: { id: string }) => d.id)).toEqual([ids.tUnexp]);
    const p2 = body.payouts.find((p: { id: string }) => p.id === ids.p2);
    expect(p2.match).toMatchObject({
      kind: "auto",
      rule: "exact_amount_in_window",
      score: 105,
      businessDayDelta: 1,
      differenceCents: 0,
      deposit: { id: ids.t2, amountCents: 20_000 },
    });
    expect(p2.match.explanation).toMatch(/Exact amount, posted 1 business day after/);
    // Newest arrival first.
    expect(body.payouts[0].id).toBe(ids.p5);
  });

  it("filters by status, and rejects an unknown one", async () => {
    const body = await list("?status=missing_deposit,failed");
    expect(body.payouts.map((p: { id: string }) => p.id).sort()).toEqual([ids.p3, ids.p4].sort());
    const bad = await app.inject({
      method: "GET",
      url: `/api/orgs/${orgId}/recon/payouts?status=lost`,
      headers: { cookie: owner },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("lists every payout that doesn't add up, and only those (C6)", async () => {
    const r = await app.inject({ method: "GET", url: `/api/orgs/${orgId}/recon/checks`, headers: { cookie: owner } });
    expect(r.statusCode).toBe(200);
    // p2 adds up; p3, p4 and p5 have no lines, so there's nothing to check.
    expect(r.json()).toEqual({
      problems: [{ payoutId: ids.p1, sumNetCents: 8_700, differenceCents: -1_300, inconsistentCount: 0 }],
    });
    const foreign = await app.inject({
      method: "GET",
      url: `/api/orgs/${otherOrg}/recon/checks`,
      headers: { cookie: owner },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it("explains one payout: match, candidates, and the add-up check (C6)", async () => {
    const p2 = await detail(ids.p2!);
    expect(p2.status).toBe("matched");
    expect(p2.breakdown.check).toMatchObject({ addsUp: true, sumNetCents: 20_000, differenceCents: 0, count: 2 });
    expect(p2.breakdown.lines.map((l: { stripeTxnId: string }) => l.stripeTxnId)).toEqual(["b_2a", "b_2b"]);
    expect(p2.candidates[0]).toMatchObject({ transactionId: ids.t2b, exactAmount: true, businessDayDelta: 2 });

    const p1 = await detail(ids.p1!);
    expect(p1.breakdown.check).toMatchObject({ addsUp: false, sumNetCents: 8_700, differenceCents: -1_300 });

    const p3 = await detail(ids.p3!);
    expect(p3.status).toBe("missing_deposit");
    expect(p3.match).toBeNull();
    expect(p3.candidates.map((c: { transactionId: string }) => c.transactionId)).toContain(ids.tFree);
    expect(p3.candidates.map((c: { transactionId: string }) => c.transactionId)).not.toContain(ids.tOut);
  });

  it("unmatches, and a re-run doesn't pair the same two again", async () => {
    const p2 = await detail(ids.p2!);
    const r = await unmatch(p2.match.id);
    expect(r.statusCode).toBe(204);
    expect(await unmatch(p2.match.id).then((x) => x.statusCode)).toBe(404);
    const audits = await auditRows("unmatch");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_id: ownerId, entity_id: ids.p2 });
    expect(audits[0]!.before).toMatchObject({ matchId: p2.match.id, transactionId: ids.t2 });

    expect((await run()).json()).toMatchObject({ created: 1, removed: 0 });
    const after = await detail(ids.p2!);
    expect(after.match.deposit.id).toBe(ids.t2b); // the other exact-amount deposit
    // The rejected Stripe deposit is now one no payout explains.
    expect((await list()).unexpectedDeposits.map((d: { id: string }) => d.id).sort()).toEqual(
      [ids.t2, ids.tUnexp].sort(),
    );
  });

  it("matches by hand, requires a note when amounts differ, and a re-run keeps it", async () => {
    const noNote = await match(ids.p3!, ids.tFree!);
    expect(noNote.statusCode).toBe(400);
    expect(noNote.json().message).toBe("The amounts differ by -$1.00, so a note explaining why is required.");
    expect((await match(ids.p3!, ids.tOut!, "x")).statusCode).toBe(400); // money out isn't a deposit

    const r = await match(ids.p3!, ids.tFree!, "Bank kept a $1 wire fee");
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({
      kind: "manual",
      rule: "manual",
      note: "Bank kept a $1 wire fee",
      differenceCents: -100,
      businessDayDelta: 1,
      createdBy: ownerId,
    });
    expect(r.json().explanation).toBe(
      "Matched by hand (amount differs by -$1.00, posted 1 business day after the arrival date): Bank kept a $1 wire fee",
    );
    const audit = (await auditRows("match")).at(-1)!;
    expect(audit).toMatchObject({ actor_id: ownerId, entity: "payout", entity_id: ids.p3 });
    expect(audit.after).toMatchObject({ kind: "manual", transactionId: ids.tFree });

    expect((await run()).json()).toEqual({ created: 0, removed: 0, unchanged: 2, skipped: 0 });
    const p3 = await detail(ids.p3!);
    expect(p3).toMatchObject({ status: "matched", match: { kind: "manual", deposit: { id: ids.tFree } } });
  });

  it("refuses a second match for either side with a clear 409 (C5)", async () => {
    const payoutTaken = await match(ids.p3!, ids.tUnexp!, "x");
    expect(payoutTaken.statusCode).toBe(409);
    expect(payoutTaken.json().message).toBe("This payout is already matched to a deposit. Unmatch it first.");
    const depositTaken = await match(ids.p4!, ids.t1!, "x");
    expect(depositTaken.statusCode).toBe(409);
    expect(depositTaken.json().message).toBe("This deposit is already matched to another payout. Unmatch it first.");
  });

  it("lets exactly one of two simultaneous manual matches claim a deposit (C5)", async () => {
    const conn = await t.db
      .selectFrom("connections")
      .select("id")
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    const acct = await t.db
      .selectFrom("bank_accounts")
      .select("id")
      .where("org_id", "=", orgId)
      .where("type", "=", "checking")
      .executeTakeFirstOrThrow();
    for (let round = 0; round < 5; round++) {
      const [pa, pb] = await t.db
        .insertInto("stripe_payouts")
        .values(
          ["a", "b"].map((x) => ({
            org_id: orgId,
            connection_id: conn.id,
            stripe_payout_id: `po_race_${round}_${x}`,
            amount_cents: 99_000 + round,
            currency: "USD",
            created_date: bd(-62),
            arrival_date: bd(-60),
            status: "failed" as const, // never auto-matched, so only the race decides
          })),
        )
        .returning("id")
        .execute();
      const deposit = await t.db
        .insertInto("transactions")
        .values({
          org_id: orgId,
          account_id: acct.id,
          provider_txn_id: `t_race_${round}`,
          posted_date: bd(-60),
          authorized_date: null,
          amount_cents: 99_000 + round,
          currency: "USD",
          description: "ACH CREDIT",
          merchant_name: null,
          category_id: null,
          note: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const results = await Promise.all([match(pa!.id, deposit.id), match(pb!.id, deposit.id)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      const loser = results.find((r) => r.statusCode === 409)!;
      expect(loser.json().message).toMatch(/deposit .*matched/);
      const rows = await t.db
        .selectFrom("matches")
        .select("payout_id")
        .where("transaction_id", "=", deposit.id)
        .execute();
      expect(rows).toHaveLength(1);
    }
  });

  it("dismisses an exception with a required reason, and only an exception", async () => {
    expect((await dismiss("payout", ids.p4!)).statusCode).toBe(400);
    expect((await dismiss("payout", ids.p4!, "   ")).statusCode).toBe(400);
    const r = await dismiss("payout", ids.p4!, "Stripe re-sent the funds in a later payout");
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ reason: "Stripe re-sent the funds in a later payout", createdBy: ownerId });
    const again = await dismiss("payout", ids.p4!, "again");
    expect(again.statusCode).toBe(409);
    const matched = await dismiss("payout", ids.p1!, "looks fine");
    expect(matched.statusCode).toBe(409);
    expect(matched.json().message).toMatch(/matched, which isn't an exception/);
    expect((await dismiss("transaction", ids.tFree!, "not unexpected")).statusCode).toBe(409);
    expect((await dismiss("transaction", ids.tUnexp!, "Old Stripe account, closed in 2024")).statusCode).toBe(201);

    const body = await list();
    const p4 = body.payouts.find((p: { id: string }) => p.id === ids.p4);
    expect(p4).toMatchObject({
      status: "dismissed",
      dismissal: { reason: "Stripe re-sent the funds in a later payout" },
    });
    expect(body.unexpectedDeposits.map((d: { id: string }) => d.id)).toEqual([ids.t2]);
    expect(body.dismissedDeposits).toEqual([
      expect.objectContaining({
        id: ids.tUnexp,
        dismissal: expect.objectContaining({ reason: "Old Stripe account, closed in 2024" }),
      }),
    ]);
    const audits = await auditRows("dismiss");
    expect(audits.map((a) => [a.entity, a.entity_id, a.actor_id])).toEqual([
      ["payout", ids.p4, ownerId],
      ["transaction", ids.tUnexp, ownerId],
    ]);
    // A run leaves dismissals alone.
    expect((await run()).json()).toMatchObject({ created: 0, removed: 0 });
    expect((await statusOf())[ids.p4!]).toBe("dismissed");
  });

  it("serializes simultaneous runs: no errors, no duplicates", async () => {
    const del = await t.db
      .deleteFrom("matches")
      .where("org_id", "=", orgId)
      .where("kind", "=", "auto")
      .returning("id")
      .execute();
    expect(del.length).toBeGreaterThan(0);
    const results = await Promise.all([run(), run(), run()]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const created = results.map((r) => r.json().created as number);
    expect(created.reduce((a, b) => a + b, 0)).toBe(del.length);
    expect(created.filter((c) => c > 0)).toHaveLength(1);
  });

  it("answers 404 for another company's ids (C9)", async () => {
    const otherMatch = await match(ids.otherPayout!, ids.otherTxn!, undefined, other, otherOrg);
    expect(otherMatch.statusCode).toBe(201);
    const matchId = otherMatch.json().id as string;

    const get = await app.inject({
      method: "GET",
      url: `/api/orgs/${orgId}/recon/payouts/${ids.otherPayout}`,
      headers: { cookie: owner },
    });
    expect(get.statusCode).toBe(404);
    expect((await match(ids.otherPayout!, ids.tUnexp!, "x")).statusCode).toBe(404);
    expect((await match(ids.p5!, ids.otherTxn!, "x")).statusCode).toBe(404);
    expect((await unmatch(matchId)).statusCode).toBe(404);
    expect((await dismiss("payout", ids.otherPayout!, "x")).statusCode).toBe(404);
    expect((await dismiss("transaction", ids.otherTxn!, "x")).statusCode).toBe(404);
    // The other company's match is untouched, and its owner can't see ours either.
    expect(await t.db.selectFrom("matches").select("id").where("id", "=", matchId).executeTakeFirst()).toBeDefined();
    const theirs = await app.inject({
      method: "GET",
      url: `/api/orgs/${orgId}/recon/payouts`,
      headers: { cookie: other },
    });
    expect(theirs.statusCode).toBe(404);
    expect((await unmatch("not-a-uuid")).statusCode).toBe(404);
  });
});
