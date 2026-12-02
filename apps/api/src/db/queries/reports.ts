/**
 * Track H: queries for the month report, the CSV export and the audit trail. Each one is
 * scoped by org_id (C9). Sums happen in packages/shared (sumCents), not here.
 */
import { sql, type Kysely } from "kysely";
import type { DB } from "../types.js";

type Db = Kysely<DB>;

/** First and last posted dates of settled transactions, or nulls when there are none. */
export async function postedDateRange(db: Db, orgId: string): Promise<{ first: string | null; last: string | null }> {
  const row = await db
    .selectFrom("transactions")
    .select([
      sql<string | null>`min(posted_date)::text`.as("first"),
      sql<string | null>`max(posted_date)::text`.as("last"),
    ])
    .where("org_id", "=", orgId)
    .where("pending", "=", false)
    .executeTakeFirstOrThrow();
  return { first: row.first, last: row.last };
}

export interface MonthTxnRow {
  id: string;
  posted_date: string;
  amount_cents: number;
  currency: string;
  account_id: string;
  category_id: string | null;
}

/** Settled transactions posted in [from, to]. Pending rows aren't final, so they're left out. */
export function monthTransactions(db: Db, orgId: string, from: string, to: string): Promise<MonthTxnRow[]> {
  return db
    .selectFrom("transactions")
    .select([
      "id",
      "posted_date",
      "amount_cents",
      sql<string>`trim(currency)`.as("currency"),
      "account_id",
      "category_id",
    ])
    .where("org_id", "=", orgId)
    .where("pending", "=", false)
    .where("posted_date", ">=", from)
    .where("posted_date", "<=", to)
    .execute();
}

/** Pending transactions dated in [from, to], which the report leaves out. */
export async function countPending(db: Db, orgId: string, from: string, to: string): Promise<number> {
  const row = await db
    .selectFrom("transactions")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("pending", "=", true)
    .where("posted_date", ">=", from)
    .where("posted_date", "<=", to)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

export function listCategories(db: Db, orgId: string) {
  return db.selectFrom("categories").select(["id", "name", "kind"]).where("org_id", "=", orgId).execute();
}

export function listAccounts(db: Db, orgId: string) {
  return db
    .selectFrom("bank_accounts")
    .select(["id", "name", "mask", sql<string>`trim(currency)`.as("currency")])
    .where("org_id", "=", orgId)
    .execute();
}

export interface StripeLineRow {
  id: string;
  payout_id: string | null;
  type: string;
  reporting_category: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  currency: string;
}

const LINE_COLUMNS = [
  "id",
  "payout_id",
  "type",
  "reporting_category",
  "amount_cents",
  "fee_cents",
  "net_cents",
  sql<string>`trim(currency)`.as("currency"),
] as const;

/** Stripe balance transactions created in [from, to]. */
export function stripeLinesCreated(db: Db, orgId: string, from: string, to: string): Promise<StripeLineRow[]> {
  return db
    .selectFrom("stripe_balance_txns")
    .select(LINE_COLUMNS)
    .where("org_id", "=", orgId)
    .where("created_date", ">=", from)
    .where("created_date", "<=", to)
    .execute();
}

/** The balance transactions of these payouts. */
export async function stripeLinesForPayouts(db: Db, orgId: string, payoutIds: string[]): Promise<StripeLineRow[]> {
  if (payoutIds.length === 0) return [];
  return db
    .selectFrom("stripe_balance_txns")
    .select(LINE_COLUMNS)
    .where("org_id", "=", orgId)
    .where("payout_id", "in", payoutIds)
    .execute();
}

// ---------------------------------------------------------------------------------------
// CSV

export interface CsvRow {
  id: string;
  posted_date: string;
  description: string;
  merchant_name: string | null;
  account_name: string;
  account_mask: string | null;
  category_name: string | null;
  amount_cents: number;
  currency: string;
  note: string | null;
}

/**
 * One page of the month's settled transactions for the CSV, keyset-paginated on
 * (posted_date, id) so a large month streams in constant memory.
 */
export function csvPage(
  db: Db,
  orgId: string,
  from: string,
  to: string,
  after: { postedDate: string; id: string } | null,
  limit: number,
): Promise<CsvRow[]> {
  let q = db
    .selectFrom("transactions as t")
    .innerJoin("bank_accounts as a", (j) => j.onRef("a.id", "=", "t.account_id").onRef("a.org_id", "=", "t.org_id"))
    .leftJoin("categories as c", (j) => j.onRef("c.id", "=", "t.category_id").onRef("c.org_id", "=", "t.org_id"))
    .select([
      "t.id",
      "t.posted_date",
      "t.description",
      "t.merchant_name",
      "a.name as account_name",
      "a.mask as account_mask",
      "c.name as category_name",
      "t.amount_cents",
      sql<string>`trim(t.currency)`.as("currency"),
      "t.note",
    ])
    .where("t.org_id", "=", orgId)
    .where("t.pending", "=", false)
    .where("t.posted_date", ">=", from)
    .where("t.posted_date", "<=", to);
  if (after) q = q.where((eb) => eb(eb.refTuple("t.posted_date", "t.id"), ">", eb.tuple(after.postedDate, after.id)));
  return q.orderBy("t.posted_date").orderBy("t.id").limit(limit).execute();
}

// ---------------------------------------------------------------------------------------
// Audit trail

export async function transactionExists(db: Db, orgId: string, id: string): Promise<boolean> {
  const row = await db
    .selectFrom("transactions")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .executeTakeFirst();
  return !!row;
}

export async function payoutExists(db: Db, orgId: string, id: string): Promise<boolean> {
  const row = await db
    .selectFrom("stripe_payouts")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .executeTakeFirst();
  return !!row;
}

export interface AuditRow {
  id: number;
  at: Date;
  action: string;
  entity: string;
  entity_id: string;
  before: unknown;
  after: unknown;
  actor_id: string | null;
  actor_name: string | null;
}

/**
 * The audit rows for one object, newest first (ties by id, so the order is stable). With
 * `matchesOfTransaction`, also the payout match/unmatch rows that name this transaction;
 * the expression is the one indexed by audit_log_match_txn (0005_reports.sql).
 */
export function auditTrail(
  db: Db,
  orgId: string,
  entity: string,
  entityId: string,
  opts: { matchesOfTransaction: boolean; limit: number },
): Promise<AuditRow[]> {
  return db
    .selectFrom("audit_log as l")
    .leftJoin("users as u", "u.id", "l.actor_id")
    .select([
      "l.id",
      sql<Date>`l.at`.as("at"),
      "l.action",
      "l.entity",
      "l.entity_id",
      "l.before",
      "l.after",
      "l.actor_id",
      "u.display_name as actor_name",
    ])
    .where("l.org_id", "=", orgId)
    .where((eb) => {
      const own = eb.and([eb("l.entity", "=", entity), eb("l.entity_id", "=", entityId)]);
      if (!opts.matchesOfTransaction) return own;
      return eb.or([
        own,
        eb.and([
          eb("l.entity", "=", "payout"),
          eb(sql`coalesce(l.after ->> 'transactionId', l.before ->> 'transactionId')`, "=", entityId),
        ]),
      ]);
    })
    .orderBy("l.at", "desc")
    .orderBy("l.id", "desc")
    .limit(opts.limit)
    .execute();
}
