/**
 * Track B: connection queries. Every query is scoped by org (C9). Only `loadConnectionForSync`
 * selects `secret_enc`, and only the importers call it (C10).
 */
import { sql, type Kysely, type Transaction } from "kysely";
import { audit } from "../../audit.js";
import { HttpError } from "../../http.js";
import type { DB } from "../types.js";

type Db = Kysely<DB> | Transaction<DB>;
type Provider = "plaid" | "stripe";

export interface ConnectionView {
  id: string;
  provider: "plaid" | "stripe" | "demo";
  status: "active" | "error" | "disconnected";
  displayName: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  createdAt: string;
  accounts: { id: string; name: string; mask: string | null; type: string; currency: string }[];
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** Connections and their accounts, with no secret, cursor or provider id in sight. */
export async function listConnections(db: Db, orgId: string, connectionId?: string): Promise<ConnectionView[]> {
  let q = db
    .selectFrom("connections")
    .select(["id", "provider", "status", "display_name", "last_synced_at", "last_error", "created_at"])
    .where("org_id", "=", orgId);
  if (connectionId) q = q.where("id", "=", connectionId);
  const conns = await q.orderBy("created_at").orderBy("id").execute();
  if (conns.length === 0) return [];
  const accounts = await db
    .selectFrom("bank_accounts")
    .select(["id", "connection_id", "name", "mask", "type", "currency"])
    .where("org_id", "=", orgId)
    .where(
      "connection_id",
      "in",
      conns.map((c) => c.id),
    )
    .orderBy("name")
    .orderBy("id")
    .execute();
  return conns.map((c) => ({
    id: c.id,
    provider: c.provider,
    status: c.status,
    displayName: c.display_name,
    lastSyncedAt: iso(c.last_synced_at),
    lastError: c.last_error,
    // Generated<Timestamp> selects as the ColumnType wrapper in types.ts; it is a Date at runtime.
    createdAt: iso(c.created_at as unknown as Date)!,
    accounts: accounts
      .filter((a) => a.connection_id === c.id)
      .map((a) => ({ id: a.id, name: a.name, mask: a.mask, type: a.type, currency: a.currency })),
  }));
}

export async function getConnection(db: Db, orgId: string, connectionId: string): Promise<ConnectionView | null> {
  return (await listConnections(db, orgId, connectionId))[0] ?? null;
}

/** For the importers only: includes the encrypted secret. */
export async function loadConnectionForSync(db: Db, orgId: string, connectionId: string) {
  return db
    .selectFrom("connections")
    .select(["id", "org_id", "provider", "secret_enc", "cursor", "external_id", "last_synced_at"])
    .where("org_id", "=", orgId)
    .where("id", "=", connectionId)
    .executeTakeFirst();
}

/**
 * Create a connection, or refresh the secret of the same provider account connected again
 * (unique on org, provider, external id). Returns its id and whether it is new.
 */
export async function upsertConnection(
  tx: Db,
  c: { orgId: string; provider: Provider; externalId: string; displayName: string | null; secretEnc: Buffer },
): Promise<{ id: string; created: boolean }> {
  const row = await tx
    .insertInto("connections")
    .values({
      org_id: c.orgId,
      provider: c.provider,
      secret_enc: c.secretEnc,
      cursor: null,
      external_id: c.externalId,
      display_name: c.displayName,
      last_synced_at: null,
      last_error: null,
    })
    .onConflict((oc) =>
      oc.columns(["org_id", "provider", "external_id"]).doUpdateSet((eb) => ({
        secret_enc: eb.ref("excluded.secret_enc"),
        display_name: sql`coalesce(excluded.display_name, connections.display_name)`,
        status: "active",
        last_error: null,
      })),
    )
    .returning(["id", sql<boolean>`(xmax = 0)`.as("created")])
    .executeTakeFirstOrThrow();
  return { id: row.id, created: row.created };
}

export interface BankAccountInput {
  providerAccountId: string;
  name: string;
  mask: string | null;
  type: string;
  currency: string;
}

export async function upsertBankAccounts(tx: Db, orgId: string, connectionId: string, accounts: BankAccountInput[]) {
  if (accounts.length === 0) return;
  await tx
    .insertInto("bank_accounts")
    .values(
      accounts.map((a) => ({
        org_id: orgId,
        connection_id: connectionId,
        provider_account_id: a.providerAccountId,
        name: a.name,
        mask: a.mask,
        type: a.type,
        currency: a.currency,
      })),
    )
    .onConflict((oc) =>
      oc.columns(["org_id", "provider_account_id"]).doUpdateSet((eb) => ({
        name: eb.ref("excluded.name"),
        mask: eb.ref("excluded.mask"),
        type: eb.ref("excluded.type"),
      })),
    )
    .execute();
}

/**
 * Inside the import's transaction: store the new cursor (if any), clear the error, and audit
 * the result. `expectedCursor` guards against a cursor moved by anyone else.
 */
export async function markSyncSuccess(
  tx: Transaction<DB>,
  s: {
    orgId: string;
    connectionId: string;
    actorId: string | null;
    expectedCursor?: string | null;
    cursor?: string;
    summary: object;
  },
) {
  let q = tx
    .updateTable("connections")
    .set({
      status: "active",
      last_error: null,
      last_synced_at: new Date(),
      ...(s.cursor !== undefined ? { cursor: s.cursor } : {}),
    })
    .where("org_id", "=", s.orgId)
    .where("id", "=", s.connectionId);
  if (s.expectedCursor !== undefined) {
    q = q.where(sql<boolean>`${sql.ref("connections.cursor")} is not distinct from ${s.expectedCursor}`);
  }
  const res = await q.executeTakeFirst();
  if (Number(res.numUpdatedRows) !== 1) {
    throw new HttpError(409, "sync_conflict", "The connection changed during the sync. Try again.");
  }
  await audit(tx, {
    orgId: s.orgId,
    actorId: s.actorId,
    action: "connection.synced",
    entity: "connection",
    entityId: s.connectionId,
    after: s.summary,
  });
}

/** After a failed sync: mark the connection and audit the failure. `message` is redacted. */
export async function markSyncFailure(
  db: Kysely<DB>,
  s: { orgId: string; connectionId: string; actorId: string | null; code: string; message: string },
) {
  await db.transaction().execute(async (tx) => {
    await tx
      .updateTable("connections")
      .set({ status: "error", last_error: s.message.slice(0, 500) })
      .where("org_id", "=", s.orgId)
      .where("id", "=", s.connectionId)
      .execute();
    await audit(tx, {
      orgId: s.orgId,
      actorId: s.actorId,
      action: "connection.sync_failed",
      entity: "connection",
      entityId: s.connectionId,
      after: { code: s.code, message: s.message },
    });
  });
}
