import type { Kysely, Transaction } from "kysely";
import type { DB } from "./db/types.js";

export interface AuditEntry {
  orgId: string;
  actorId: string | null;
  action: string;
  entity: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
}

/**
 * Write audit rows (C8). Pass the same transaction as the change, so a change can't commit
 * without its audit row, or the other way round.
 */
export async function audit(tx: Transaction<DB> | Kysely<DB>, entries: AuditEntry | AuditEntry[]): Promise<void> {
  const list = Array.isArray(entries) ? entries : [entries];
  if (list.length === 0) return;
  await tx
    .insertInto("audit_log")
    .values(
      list.map((e) => ({
        org_id: e.orgId,
        actor_id: e.actorId,
        action: e.action,
        entity: e.entity,
        entity_id: e.entityId,
        before: e.before === undefined ? null : JSON.stringify(e.before),
        after: e.after === undefined ? null : JSON.stringify(e.after),
      })),
    )
    .execute();
}
