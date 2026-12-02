/**
 * Track G: the SQL behind realtime (C11). NOTIFY is how changes reach every api instance;
 * the socket handling lives in src/realtime/.
 */
import { sql, type Kysely, type Transaction } from "kysely";
import type { Database } from "../database.js";
import type { DB } from "../types.js";

/** The one channel every instance LISTENs on. Payloads carry the org id; see realtime/hub.ts. */
export const LIVE_CHANNEL = "tally_live";

/**
 * Postgres refuses NOTIFY payloads of 8000 bytes or more. Stay well under it so a payload
 * never fails a transaction at commit time.
 */
export const MAX_NOTIFY_BYTES = 7000;

/** Queue NOTIFYs. Inside a transaction they're delivered on commit, and never on rollback. */
export async function notifyLive(db: Kysely<DB> | Transaction<DB>, payloads: string[]): Promise<void> {
  if (payloads.length === 0) return;
  for (const p of payloads) {
    if (Buffer.byteLength(p) > MAX_NOTIFY_BYTES) throw new Error(`NOTIFY payload too large (${Buffer.byteLength(p)})`);
  }
  await sql`select pg_notify(${LIVE_CHANNEL}, p) from unnest(${payloads}::text[]) as p`.execute(db);
}

/** Is this session still live, and its user still a member of this (unexpired) company? */
export async function sessionCanSeeOrg(db: Database, tokenHash: Buffer, orgId: string): Promise<boolean> {
  const row = await db
    .selectFrom("sessions")
    .innerJoin("memberships", "memberships.user_id", "sessions.user_id")
    .innerJoin("orgs", "orgs.id", "memberships.org_id")
    .select("orgs.id")
    .where("sessions.token_hash", "=", tokenHash)
    .where("sessions.expires_at", ">", new Date())
    .where("memberships.org_id", "=", orgId)
    .where((eb) => eb.or([eb("orgs.expires_at", "is", null), eb("orgs.expires_at", ">", new Date())]))
    .executeTakeFirst();
  return !!row;
}
