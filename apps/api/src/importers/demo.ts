/**
 * Load the generated demo company into an org: one transaction, bulk inserts.
 * Demo amounts are already money-in positive (C2), so nothing is flipped here.
 */
import type { DemoData } from "@tally/demo";
import { sql } from "kysely";
import type { Database } from "../db/database.js";

const CHUNK = 2_000;

async function chunked<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>) {
  for (let i = 0; i < rows.length; i += CHUNK) await insert(rows.slice(i, i + CHUNK));
}

export async function loadDemo(db: Database, orgId: string, demo: DemoData): Promise<{ transactions: number }> {
  const loaded = await db.transaction().execute(async (tx) => {
    const conn = await tx
      .insertInto("connections")
      .values({
        org_id: orgId,
        provider: "demo",
        secret_enc: null,
        cursor: null,
        external_id: "juniper",
        last_synced_at: new Date(),
        last_error: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const accountIds = new Map<string, string>();
    for (const a of demo.accounts) {
      const row = await tx
        .insertInto("bank_accounts")
        .values({
          org_id: orgId,
          connection_id: conn.id,
          provider_account_id: `demo_${a.key}`,
          name: a.name,
          mask: a.mask,
          type: a.type,
          currency: a.currency,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      accountIds.set(a.key, row.id);
    }

    const categoryIds = new Map<string, string>();
    const cats = await tx
      .insertInto("categories")
      .values(demo.categories.map((c) => ({ org_id: orgId, key: c.key, name: c.name, kind: c.kind })))
      .returning(["id", "key"])
      .execute();
    for (const c of cats) categoryIds.set(c.key!, c.id);

    await chunked(demo.transactions, (chunk) =>
      tx
        .insertInto("transactions")
        .values(
          chunk.map((t) => ({
            org_id: orgId,
            account_id: accountIds.get(t.accountKey)!,
            provider_txn_id: t.key,
            posted_date: t.postedDate,
            authorized_date: null,
            amount_cents: t.amountCents,
            currency: "USD",
            description: t.description,
            merchant_name: t.merchantName,
            category_id: t.categoryKey ? categoryIds.get(t.categoryKey)! : null,
            note: null,
          })),
        )
        .execute(),
    );

    const payoutIds = new Map<string, string>();
    await chunked(demo.payouts, async (chunk) => {
      const rows = await tx
        .insertInto("stripe_payouts")
        .values(
          chunk.map((p) => ({
            org_id: orgId,
            connection_id: conn.id,
            stripe_payout_id: p.key,
            amount_cents: p.amountCents,
            currency: p.currency,
            created_date: p.createdDate,
            arrival_date: p.arrivalDate,
            status: p.status,
          })),
        )
        .returning(["id", "stripe_payout_id"])
        .execute();
      for (const r of rows) payoutIds.set(r.stripe_payout_id, r.id);
    });

    await chunked(demo.balanceTxns, (chunk) =>
      tx
        .insertInto("stripe_balance_txns")
        .values(
          chunk.map((b) => ({
            org_id: orgId,
            connection_id: conn.id,
            stripe_txn_id: b.key,
            payout_id: b.payoutKey ? payoutIds.get(b.payoutKey)! : null,
            type: b.type,
            reporting_category: b.reportingCategory,
            amount_cents: b.amountCents,
            fee_cents: b.feeCents,
            net_cents: b.netCents,
            currency: "USD",
            created_date: b.createdDate,
            description: b.description,
          })),
        )
        .execute(),
    );

    return { transactions: demo.transactions.length };
  });
  // ~50k fresh rows and no statistics yet: without this, the first queries a visitor makes
  // get plans built on guesses. Runs after commit so it sees the rows.
  await sql`analyze transactions, stripe_payouts, stripe_balance_txns`.execute(db);
  return loaded;
}
