/**
 * Track C: every reconciliation query. Each one is scoped by org_id (C9).
 */
import { sql, type Kysely, type Transaction } from "kysely";
import type { DB } from "../types.js";

type Db = Kysely<DB> | Transaction<DB>;

/** Account types whose inflows can be a Stripe payout landing (demo "checking", Plaid "depository"). */
export const DEPOSIT_ACCOUNT_TYPES = ["checking", "savings", "depository"];

// Advisory-lock namespace for reconciliation, so it can't collide with other locks.
const RECON_LOCK = 0x7ec0;

/**
 * Per-company reconciliation lock, held to the end of the transaction. A run takes it
 * exclusively; manual match, unmatch and dismiss take it shared, so they never interleave
 * with a run but don't queue behind each other (unique constraints settle those, C5).
 */
export async function lockRecon(tx: Transaction<DB>, orgId: string, mode: "exclusive" | "shared"): Promise<void> {
  if (mode === "exclusive") await sql`select pg_advisory_xact_lock(${RECON_LOCK}, hashtext(${orgId}))`.execute(tx);
  else await sql`select pg_advisory_xact_lock_shared(${RECON_LOCK}, hashtext(${orgId}))`.execute(tx);
}

export interface PayoutRow {
  id: string;
  stripe_payout_id: string;
  amount_cents: number;
  currency: string;
  created_date: string;
  arrival_date: string;
  status: "paid" | "pending" | "in_transit" | "canceled" | "failed";
}

const PAYOUT_COLUMNS = [
  "id",
  "stripe_payout_id",
  "amount_cents",
  "currency",
  "created_date",
  "arrival_date",
  "status",
] as const;

export function listPayouts(db: Db, orgId: string): Promise<PayoutRow[]> {
  return db.selectFrom("stripe_payouts").select(PAYOUT_COLUMNS).where("org_id", "=", orgId).execute();
}

export function findPayout(db: Db, orgId: string, payoutId: string): Promise<PayoutRow | undefined> {
  return db
    .selectFrom("stripe_payouts")
    .select(PAYOUT_COLUMNS)
    .where("org_id", "=", orgId)
    .where("id", "=", payoutId)
    .executeTakeFirst();
}

export interface DepositRow {
  id: string;
  posted_date: string;
  amount_cents: number;
  currency: string;
  description: string;
  account_id: string;
  account_name: string;
  pending: boolean;
}

function depositQuery(db: Db, orgId: string) {
  return db
    .selectFrom("transactions as t")
    .innerJoin("bank_accounts as a", (j) => j.onRef("a.id", "=", "t.account_id").onRef("a.org_id", "=", "t.org_id"))
    .select([
      "t.id",
      "t.posted_date",
      "t.amount_cents",
      sql<string>`trim(t.currency)`.as("currency"),
      "t.description",
      "t.account_id",
      "a.name as account_name",
      "t.pending",
    ])
    .where("t.org_id", "=", orgId);
}

/** Candidate deposits: posted inflows on bank (not card) accounts. */
export function listDeposits(db: Db, orgId: string): Promise<DepositRow[]> {
  return depositQuery(db, orgId)
    .where("t.amount_cents", ">", 0)
    .where("t.pending", "=", false)
    .where("a.type", "in", DEPOSIT_ACCOUNT_TYPES)
    .execute();
}

/** Any transactions of the company by id, whatever their account or sign. */
export function transactionsByIds(db: Db, orgId: string, ids: string[]): Promise<DepositRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return depositQuery(db, orgId).where("t.id", "in", ids).execute();
}

// Generated<Timestamp> columns select as the ColumnType wrapper; node-postgres gives a Date.
const createdAt = sql<Date>`created_at`.as("created_at");

export interface MatchRow {
  id: string;
  payout_id: string;
  transaction_id: string;
  kind: "auto" | "manual";
  rule: string;
  score: number | null;
  business_day_delta: number | null;
  note: string | null;
  created_by: string | null;
  created_at: Date;
}

const MATCH_COLUMNS = [
  "id",
  "payout_id",
  "transaction_id",
  "kind",
  "rule",
  "score",
  "business_day_delta",
  "note",
  "created_by",
  createdAt,
] as const;

export function listMatches(db: Db, orgId: string): Promise<MatchRow[]> {
  return db.selectFrom("matches").select(MATCH_COLUMNS).where("org_id", "=", orgId).execute();
}

export function findMatch(db: Db, orgId: string, matchId: string): Promise<MatchRow | undefined> {
  return db
    .selectFrom("matches")
    .select(MATCH_COLUMNS)
    .where("org_id", "=", orgId)
    .where("id", "=", matchId)
    .executeTakeFirst();
}

/** Matches that already hold this payout or this deposit. */
export function matchesTouching(db: Db, orgId: string, payoutId: string, transactionId: string): Promise<MatchRow[]> {
  return db
    .selectFrom("matches")
    .select(MATCH_COLUMNS)
    .where("org_id", "=", orgId)
    .where((eb) => eb.or([eb("payout_id", "=", payoutId), eb("transaction_id", "=", transactionId)]))
    .execute();
}

export interface NewMatch {
  payout_id: string;
  transaction_id: string;
  kind: "auto" | "manual";
  rule: string;
  score: number | null;
  business_day_delta: number | null;
  note: string | null;
  created_by: string | null;
}

/**
 * Insert matches, skipping any whose payout or deposit someone else claimed meanwhile (C5).
 * Returns the rows actually inserted.
 */
export async function insertMatchesSkippingClaimed(
  tx: Transaction<DB>,
  orgId: string,
  rows: NewMatch[],
): Promise<MatchRow[]> {
  const out: MatchRow[] = [];
  for (let i = 0; i < rows.length; i += 1_000) {
    const chunk = rows.slice(i, i + 1_000).map((r) => ({ ...r, org_id: orgId }));
    out.push(
      ...(await tx
        .insertInto("matches")
        .values(chunk)
        .onConflict((oc) => oc.doNothing())
        .returning(MATCH_COLUMNS)
        .execute()),
    );
  }
  return out;
}

/** Insert one match; a unique violation (C5) propagates to the caller. */
export function insertMatch(tx: Transaction<DB>, orgId: string, row: NewMatch): Promise<MatchRow> {
  return tx
    .insertInto("matches")
    .values({ ...row, org_id: orgId })
    .returning(MATCH_COLUMNS)
    .executeTakeFirstOrThrow();
}

export async function deleteMatches(tx: Transaction<DB>, orgId: string, ids: string[]): Promise<MatchRow[]> {
  if (ids.length === 0) return [];
  return tx.deleteFrom("matches").where("org_id", "=", orgId).where("id", "in", ids).returning(MATCH_COLUMNS).execute();
}

export interface DismissalRow {
  id: string;
  entity: "payout" | "transaction";
  entity_id: string;
  reason: string;
  created_by: string | null;
  created_at: Date;
}

const DISMISSAL_COLUMNS = ["id", "entity", "entity_id", "reason", "created_by", createdAt] as const;

export function listDismissals(db: Db, orgId: string): Promise<DismissalRow[]> {
  return db.selectFrom("dismissals").select(DISMISSAL_COLUMNS).where("org_id", "=", orgId).execute();
}

export function insertDismissal(
  tx: Transaction<DB>,
  orgId: string,
  row: { entity: "payout" | "transaction"; entity_id: string; reason: string; created_by: string },
): Promise<DismissalRow> {
  return tx
    .insertInto("dismissals")
    .values({ ...row, org_id: orgId })
    .returning(DISMISSAL_COLUMNS)
    .executeTakeFirstOrThrow();
}

export interface RejectionRow {
  payout_id: string;
  transaction_id: string;
}

export function listRejections(db: Db, orgId: string): Promise<RejectionRow[]> {
  return db
    .selectFrom("match_rejections")
    .select(["payout_id", "transaction_id"])
    .where("org_id", "=", orgId)
    .execute();
}

export async function insertRejection(
  tx: Transaction<DB>,
  orgId: string,
  payoutId: string,
  transactionId: string,
  userId: string,
): Promise<void> {
  await tx
    .insertInto("match_rejections")
    .values({ org_id: orgId, payout_id: payoutId, transaction_id: transactionId, created_by: userId })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

export async function deleteRejection(
  tx: Transaction<DB>,
  orgId: string,
  payoutId: string,
  transactionId: string,
): Promise<void> {
  await tx
    .deleteFrom("match_rejections")
    .where("org_id", "=", orgId)
    .where("payout_id", "=", payoutId)
    .where("transaction_id", "=", transactionId)
    .execute();
}

export interface BalanceTxnRow {
  id: string;
  stripe_txn_id: string;
  type: string;
  reporting_category: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  currency: string;
  created_date: string;
  description: string | null;
}

export function listBalanceTxns(db: Db, orgId: string, payoutId: string): Promise<BalanceTxnRow[]> {
  return db
    .selectFrom("stripe_balance_txns")
    .select([
      "id",
      "stripe_txn_id",
      "type",
      "reporting_category",
      "amount_cents",
      "fee_cents",
      "net_cents",
      sql<string>`trim(currency)`.as("currency"),
      "created_date",
      "description",
    ])
    .where("org_id", "=", orgId)
    .where("payout_id", "=", payoutId)
    .orderBy("created_date")
    .orderBy("stripe_txn_id")
    .execute();
}

export interface SweptTxnRow {
  payout_id: string;
  id: string;
  type: string;
  reporting_category: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
}

/** Track E: every balance transaction that belongs to a payout, for checking them all at once (C6). */
export function listSweptTxns(db: Db, orgId: string): Promise<SweptTxnRow[]> {
  return db
    .selectFrom("stripe_balance_txns")
    .select(["payout_id", "id", "type", "reporting_category", "amount_cents", "fee_cents", "net_cents"])
    .where("org_id", "=", orgId)
    .where("payout_id", "is not", null)
    .orderBy("payout_id")
    .orderBy("id")
    .execute() as Promise<SweptTxnRow[]>;
}
