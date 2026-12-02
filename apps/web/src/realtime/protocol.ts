/**
 * Track G: the WebSocket messages, as the browser sees them. Mirrors ServerMessage and
 * ClientMessage in apps/api/src/realtime/protocol.ts; change both together.
 */

export interface LiveMember {
  /** One per open tab. The same person in two tabs is two members with one userId. */
  conn: string;
  userId: string;
  name: string;
  color: string;
  /** The row this tab has focused, if any. */
  rowId: string | null;
}

/** Ids, versions and the editable fields: never the whole row. */
export interface RowChange {
  id: string;
  version: number;
  categoryId?: string | null;
  note?: string | null;
}

export type ServerMessage =
  | { t: "hello"; you: string; members: LiveMember[] }
  | { t: "join"; member: LiveMember }
  | { t: "leave"; conn: string }
  | { t: "cursor"; conn: string; rowId: string | null }
  | { t: "change"; topic: string; actorId: string | null; rows: RowChange[] }
  | { t: "resync"; members: LiveMember[] }
  | { t: "hb" };

export type ClientMessage = { t: "cursor"; rowId: string | null };
