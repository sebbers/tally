/**
 * "Import now" for one connection.
 *
 * Two syncs of one connection never run at once (C3): the sync holds a session-level
 * Postgres advisory lock keyed on the connection id, on one pinned database connection, for
 * its whole run (provider calls included). A second sync that finds the lock taken answers
 * 409 sync_in_progress straight away rather than queueing behind a slow provider.
 *
 * The secret is decrypted here, under the lock, and handed only to the provider client.
 */
import { sql } from "kysely";
import type { Config } from "../config.js";
import { decryptSecret, secretAad, SecretError } from "../crypto.js";
import type { Database } from "../db/database.js";
import { loadConnectionForSync, markSyncFailure } from "../db/queries/connections.js";
import { HttpError, notFound } from "../http.js";
import { reconcileOrg } from "../services/reconcile.js";
import { providerFetch, ProviderError, redactSecrets } from "./http.js";
import { plaidClientFor, syncPlaid, type PlaidSyncSummary } from "./plaid.js";
import { StripeClient, syncStripe, type StripeSyncSummary } from "./stripe.js";

/** First key of the two-key advisory lock: a namespace for connection syncs. */
const SYNC_LOCK_NAMESPACE = 0x7a11_0001;

export type SyncSummary = PlaidSyncSummary | StripeSyncSummary;

export const plaidNotConfigured = () =>
  new HttpError(503, "plaid_not_configured", "Plaid isn't set up on this server (PLAID_CLIENT_ID, PLAID_SECRET).");

export async function syncConnection(args: {
  db: Database;
  config: Config;
  orgId: string;
  connectionId: string;
  actorId: string | null;
  today: string;
}): Promise<SyncSummary> {
  const { db, config, orgId, connectionId, actorId } = args;

  // Cheap checks before taking the lock.
  const head = await loadConnectionForSync(db, orgId, connectionId);
  if (!head) throw notFound("Connection not found.");
  if (head.provider === "demo") {
    throw new HttpError(400, "not_syncable", "The demo connection is loaded once and doesn't sync.");
  }
  const fetchImpl = providerFetch(config);
  const plaid = head.provider === "plaid" ? plaidClientFor(config, fetchImpl) : null;
  if (head.provider === "plaid" && !plaid) throw plaidNotConfigured();

  const summary = await db.connection().execute(async (pinned) => {
    const { rows } = await sql<{ locked: boolean }>`
      select pg_try_advisory_lock(${SYNC_LOCK_NAMESPACE}::int, hashtext(${connectionId})) as locked`.execute(pinned);
    if (!rows[0]?.locked) {
      throw new HttpError(409, "sync_in_progress", "This connection is already syncing. Try again in a moment.");
    }
    try {
      // Re-read under the lock: the cursor may have moved since the check above.
      const conn = await loadConnectionForSync(pinned, orgId, connectionId);
      if (!conn) throw notFound("Connection not found.");
      if (!conn.secret_enc || !conn.external_id) {
        throw new SecretError("connection has no stored secret");
      }
      const secret = decryptSecret(
        config.ENCRYPTION_KEY,
        conn.secret_enc,
        secretAad(orgId, conn.provider, conn.external_id),
      );
      if (conn.provider === "plaid") {
        return await syncPlaid(pinned, { id: conn.id, orgId, cursor: conn.cursor }, plaid!, secret, actorId);
      }
      return await syncStripe(
        pinned,
        { id: conn.id, orgId, lastSyncedAt: conn.last_synced_at },
        new StripeClient(secret, fetchImpl),
        actorId,
      );
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) throw err;
      const { code, message } = describeFailure(err);
      await markSyncFailure(pinned, { orgId, connectionId, actorId, code, message });
      if (err instanceof HttpError) throw err;
      if (err instanceof ProviderError || err instanceof SecretError) {
        throw new HttpError(502, "sync_failed", message, { providerCode: code });
      }
      throw err; // a bug: the app's error handler logs it and answers 500
    } finally {
      await sql`select pg_advisory_unlock(${SYNC_LOCK_NAMESPACE}::int, hashtext(${connectionId}))`.execute(pinned);
    }
  });

  await reconcileOrg(db, orgId, args.today);
  return summary;
}

function describeFailure(err: unknown): { code: string; message: string } {
  if (err instanceof ProviderError) return { code: err.code, message: err.message };
  if (err instanceof SecretError) {
    return { code: "secret_unreadable", message: "The stored credentials can't be read. Connect the account again." };
  }
  if (err instanceof HttpError) return { code: err.code, message: redactSecrets(err.message) };
  return { code: "internal_error", message: "The import failed." };
}
