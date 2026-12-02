/**
 * Track F: the queries behind recurring charges. Each one is scoped by org_id (C9).
 */
import { sql, type Kysely, type Transaction } from "kysely";
import type { DB } from "../types.js";

type Db = Kysely<DB> | Transaction<DB>;

export interface OutflowRow {
  id: string;
  account_id: string;
  posted_date: string;
  amount_cents: number;
  currency: string;
  description: string;
  merchant_name: string | null;
}

/**
 * Every posted outflow, except those categorized as a transfer (paying the card bill from
 * checking isn't a charge; the card purchases it pays for are already counted). Pending rows
 * are left out: their dates and amounts can still change, and a pending row next to its
 * posted twin would look like a duplicate.
 */
export function listOutflows(db: Db, orgId: string): Promise<OutflowRow[]> {
  return db
    .selectFrom("transactions as t")
    .leftJoin("categories as c", (j) => j.onRef("c.id", "=", "t.category_id").onRef("c.org_id", "=", "t.org_id"))
    .select([
      "t.id",
      "t.account_id",
      "t.posted_date",
      "t.amount_cents",
      sql<string>`trim(t.currency)`.as("currency"),
      "t.description",
      "t.merchant_name",
    ])
    .where("t.org_id", "=", orgId)
    .where("t.amount_cents", "<", 0)
    .where("t.pending", "=", false)
    .where((eb) => eb.or([eb("c.kind", "is", null), eb("c.kind", "!=", "transfer")]))
    .execute();
}

export function listAccountNames(db: Db, orgId: string): Promise<{ id: string; name: string }[]> {
  return db.selectFrom("bank_accounts").select(["id", "name"]).where("org_id", "=", orgId).execute();
}
