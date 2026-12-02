/**
 * Track G: what travels where (C11).
 *
 * Two wires:
 * - NOTIFY payloads between api instances, on one Postgres channel (`tally_live`), each
 *   carrying its org id. Data changes are NOTIFYed by the writing transaction itself, so
 *   they are delivered only if it commits. Presence and cursors are NOTIFYed by the instance
 *   that owns the socket, tagged with that instance's id so it can skip its own echo.
 * - JSON messages between an instance and a browser socket (`ServerMessage`, `ClientMessage`).
 *   apps/web/src/realtime/protocol.ts mirrors these types; change both together.
 *
 * Payloads carry ids and versions, never whole rows: NOTIFY caps at 8000 bytes, and the
 * browser already has the rows (it patches them, or refetches on `resync`).
 */
import { z } from "zod";
import { LIVE_CHANNEL, MAX_NOTIFY_BYTES, notifyLive } from "../db/queries/realtime.js";
import type { Kysely, Transaction } from "kysely";
import type { DB } from "../db/types.js";

export { LIVE_CHANNEL };

const uuid = z.string().uuid();

/** One changed row: enough to patch a cached row or decide it's stale. */
export const rowChange = z.object({
  id: uuid,
  version: z.number().int().positive(),
  categoryId: uuid.nullable().optional(),
  note: z.string().nullable().optional(),
});
export type RowChange = z.infer<typeof rowChange>;

/** A person on a socket, as others see them. `c` is the connection id (one per tab). */
export const member = z.object({
  c: z.string().min(1).max(40),
  u: uuid,
  n: z.string().max(120),
  col: z.string().max(20),
  r: uuid.nullable(),
});
export type Member = z.infer<typeof member>;

export const notifyMessage = z.discriminatedUnion("k", [
  z.object({
    k: z.literal("change"),
    o: uuid,
    topic: z.string().max(40),
    actor: uuid.nullable(),
    rows: z.array(rowChange),
  }),
  z.object({ k: z.literal("roster"), i: z.string(), o: uuid, ms: z.array(member), ask: z.boolean().optional() }),
  z.object({ k: z.literal("leave"), i: z.string(), o: uuid, c: z.array(z.string()) }),
  z.object({ k: z.literal("cursor"), i: z.string(), o: uuid, cs: z.array(z.tuple([z.string(), uuid.nullable()])) }),
]);
export type NotifyMessage = z.infer<typeof notifyMessage>;

/** Browser-facing presence entry. */
export interface LiveMember {
  conn: string;
  userId: string;
  name: string;
  color: string;
  rowId: string | null;
}

export type ServerMessage =
  | { t: "hello"; you: string; members: LiveMember[] }
  | { t: "join"; member: LiveMember }
  | { t: "leave"; conn: string }
  | { t: "cursor"; conn: string; rowId: string | null }
  | { t: "change"; topic: string; actorId: string | null; rows: RowChange[] }
  /** Events may have been missed: refetch, and replace the presence list with `members`. */
  | { t: "resync"; members: LiveMember[] }
  | { t: "hb" };

export const clientMessage = z.discriminatedUnion("t", [z.object({ t: z.literal("cursor"), rowId: uuid.nullable() })]);
export type ClientMessage = z.infer<typeof clientMessage>;

export const toLive = (m: Member): LiveMember => ({ conn: m.c, userId: m.u, name: m.n, color: m.col, rowId: m.r });

/**
 * Split items into as few JSON payloads as fit under the NOTIFY cap. `wrap` builds the
 * message around a slice of the items.
 */
export function chunkPayloads<T>(items: T[], wrap: (slice: T[]) => unknown, max = MAX_NOTIFY_BYTES): string[] {
  const out: string[] = [];
  let slice: T[] = [];
  for (const item of items) {
    const next = [...slice, item];
    if (slice.length && Buffer.byteLength(JSON.stringify(wrap(next))) > max) {
      out.push(JSON.stringify(wrap(slice)));
      slice = [item];
    } else slice = next;
  }
  if (slice.length) out.push(JSON.stringify(wrap(slice)));
  return out;
}

/**
 * Announce changed rows to everyone in the company. Call it inside the transaction that made
 * the change: Postgres delivers NOTIFY on commit, so a rolled-back change announces nothing.
 * Other tracks can publish their own topics the same way; browsers pick them up with
 * `useLiveInvalidate(topic, queryKey)`.
 */
export async function publishChanges(
  tx: Kysely<DB> | Transaction<DB>,
  orgId: string,
  topic: string,
  actorId: string | null,
  rows: RowChange[],
): Promise<void> {
  if (rows.length === 0) return;
  await notifyLive(
    tx,
    chunkPayloads(rows, (slice): NotifyMessage => ({ k: "change", o: orgId, topic, actor: actorId, rows: slice })),
  );
}
