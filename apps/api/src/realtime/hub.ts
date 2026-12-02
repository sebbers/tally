/**
 * Track G: the sockets connected to this api instance, and fan-out to them (C11).
 *
 * Channel design: one Postgres channel for everything, with the org id in each payload,
 * rather than a channel per org. A channel per org would mean LISTEN/UNLISTEN on the shared
 * listener connection as the first and last socket of each company comes and goes (racing
 * with NOTIFYs in flight), and re-LISTENing every one of them after a reconnect. With one
 * channel the listener is stateless; each instance discards payloads for orgs it has no
 * sockets for with a single map lookup. The cost, every instance parsing every company's
 * events, is small at this scale and can be revisited (e.g. hash orgs onto N channels).
 *
 * Isolation (C9): a payload is delivered only to sockets in `local.get(payload.o)`, and a
 * socket is put in that set only after the session's membership of that org was checked.
 *
 * Presence and cursors are ephemeral: never written to a table. They still have to reach
 * sockets on other instances, and Postgres is the only bus the instances share, so they ride
 * NOTIFY too (a NOTIFY is not persisted, and costs no table writes). To keep that cheap:
 * - cursors are coalesced per tick (latest row per connection wins), one NOTIFY per org per
 *   tick at most, and skipped entirely when no other instance has anyone in that org;
 * - local sockets get presence and cursors straight from memory, and each instance ignores
 *   the echo of its own ephemeral NOTIFYs (tagged with its instance id).
 * Remote presence is kept alive by a periodic roster announcement and expires if an
 * instance disappears without saying goodbye.
 *
 * Backpressure: a socket whose send buffer is over SOFT_LIMIT gets nothing more; it is marked
 * stale and, once its buffer drains, receives a single `resync` (refetch + full presence)
 * instead of the backlog. Over HARD_LIMIT it is terminated; the browser reconnects.
 */
import { randomBytes } from "node:crypto";
import {
  chunkPayloads,
  notifyMessage,
  toLive,
  type LiveMember,
  type Member,
  type NotifyMessage,
  type ServerMessage,
} from "./protocol.js";

export interface LiveSocket {
  readonly bufferedAmount: number;
  readonly readyState: number;
  send(data: string): void;
  ping(): void;
  terminate(): void;
  close(code?: number, reason?: string): void;
}

export interface Conn {
  id: string;
  orgId: string;
  userId: string;
  name: string;
  color: string;
  socket: LiveSocket;
  rowId: string | null;
  alive: boolean;
  stale: boolean;
  /** Re-check the session and membership; false closes the socket. */
  stillAllowed: () => Promise<boolean>;
}

interface RemoteEntry {
  member: Member;
  instance: string;
  seenAt: number;
}

export interface HubOptions {
  /** Send NOTIFY payloads (outside any transaction). */
  publish: (payloads: string[]) => Promise<void>;
  log: (msg: string, err?: unknown) => void;
  softLimit?: number;
  hardLimit?: number;
  cursorTickMs?: number;
  heartbeatMs?: number;
  announceMs?: number;
  remoteTtlMs?: number;
  /** Re-check sessions every this many heartbeats. */
  recheckEvery?: number;
}

const OPEN = 1;

export class Hub {
  readonly instance = randomBytes(6).toString("hex");
  private readonly local = new Map<string, Set<Conn>>();
  private readonly remote = new Map<string, Map<string, RemoteEntry>>();
  private readonly pendingCursors = new Map<string, Map<string, string | null>>();
  private cursorTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private beats = 0;
  private readonly softLimit: number;
  private readonly hardLimit: number;

  constructor(private readonly opts: HubOptions) {
    this.softLimit = opts.softLimit ?? 256 * 1024;
    this.hardLimit = opts.hardLimit ?? 4 * 1024 * 1024;
  }

  start() {
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.opts.heartbeatMs ?? 25_000);
    this.announceTimer = setInterval(() => this.announceAll(), this.opts.announceMs ?? 20_000);
    this.heartbeatTimer.unref();
    this.announceTimer.unref();
  }

  /** Say goodbye to the other instances and close every socket. */
  async stop() {
    for (const t of [this.cursorTimer, this.heartbeatTimer, this.announceTimer]) if (t) clearTimeout(t);
    const leaves: string[] = [];
    for (const [orgId, conns] of this.local) {
      const ids = [...conns].map((c) => c.id);
      leaves.push(...chunkPayloads(ids, (c): NotifyMessage => ({ k: "leave", i: this.instance, o: orgId, c })));
      for (const c of conns) c.socket.close(1001, "server shutting down");
    }
    this.local.clear();
    await this.opts.publish(leaves).catch((err) => this.opts.log("realtime: goodbye failed", err));
  }

  /** Counts for tests and logs. */
  stats() {
    let sockets = 0;
    for (const s of this.local.values()) sockets += s.size;
    return { orgs: this.local.size, sockets };
  }

  // ---------------------------------------------------------------------------------------
  // Local sockets

  add(conn: Conn) {
    let set = this.local.get(conn.orgId);
    if (!set) this.local.set(conn.orgId, (set = new Set()));
    set.add(conn);
    this.send(conn, { t: "hello", you: conn.id, members: this.members(conn.orgId) });
    this.toOrg(conn.orgId, { t: "join", member: toLive(this.asMember(conn)) }, conn);
    this.publish([{ k: "roster", i: this.instance, o: conn.orgId, ms: [this.asMember(conn)], ask: true }]);
  }

  remove(conn: Conn) {
    const set = this.local.get(conn.orgId);
    if (!set?.delete(conn)) return;
    if (set.size === 0) this.local.delete(conn.orgId);
    this.pendingCursors.get(conn.orgId)?.delete(conn.id);
    this.toOrg(conn.orgId, { t: "leave", conn: conn.id });
    this.publish([{ k: "leave", i: this.instance, o: conn.orgId, c: [conn.id] }]);
  }

  /** A browser moved its cursor. Coalesced: only the latest row per tick goes out. */
  cursor(conn: Conn, rowId: string | null) {
    if (conn.rowId === rowId) return;
    conn.rowId = rowId;
    let m = this.pendingCursors.get(conn.orgId);
    if (!m) this.pendingCursors.set(conn.orgId, (m = new Map()));
    m.set(conn.id, rowId);
    this.cursorTimer ??= setTimeout(() => this.flushCursors(), this.opts.cursorTickMs ?? 100);
  }

  pong(conn: Conn) {
    conn.alive = true;
  }

  private flushCursors() {
    this.cursorTimer = null;
    const out: string[] = [];
    for (const [orgId, m] of this.pendingCursors) {
      const set = this.local.get(orgId);
      for (const [connId, rowId] of m) {
        const from = set && [...set].find((c) => c.id === connId);
        this.toOrg(orgId, { t: "cursor", conn: connId, rowId }, from || undefined);
      }
      // Nobody elsewhere is looking at this company: no need to tell the other instances.
      if (this.remote.get(orgId)?.size) {
        out.push(...chunkPayloads([...m], (cs): NotifyMessage => ({ k: "cursor", i: this.instance, o: orgId, cs })));
      }
    }
    this.pendingCursors.clear();
    this.publishRaw(out);
  }

  // ---------------------------------------------------------------------------------------
  // From Postgres

  /** A NOTIFY payload arrived on the shared channel. */
  onNotify(payload: string) {
    let msg: NotifyMessage;
    try {
      const parsed = notifyMessage.safeParse(JSON.parse(payload));
      if (!parsed.success) return this.opts.log("realtime: ignored a malformed NOTIFY payload");
      msg = parsed.data;
    } catch {
      return this.opts.log("realtime: ignored a NOTIFY payload that isn't JSON");
    }
    if (msg.k === "change") {
      this.toOrg(msg.o, { t: "change", topic: msg.topic, actorId: msg.actor, rows: msg.rows });
      return;
    }
    if (msg.i === this.instance) return; // our own echo; local sockets already have it
    const remote = this.remote.get(msg.o) ?? new Map<string, RemoteEntry>();
    if (msg.k === "roster") {
      const now = Date.now();
      for (const m of msg.ms) {
        const known = remote.get(m.c);
        remote.set(m.c, { member: m, instance: msg.i, seenAt: now });
        if (!known) this.toOrg(msg.o, { t: "join", member: toLive(m) });
        else if (known.member.r !== m.r) this.toOrg(msg.o, { t: "cursor", conn: m.c, rowId: m.r });
      }
      if (remote.size) this.remote.set(msg.o, remote);
      // Someone new asked who's here: answer if we have anyone in that company.
      if (msg.ask && this.local.get(msg.o)?.size) this.announce(msg.o);
    } else if (msg.k === "leave") {
      for (const c of msg.c) if (remote.delete(c)) this.toOrg(msg.o, { t: "leave", conn: c });
      if (remote.size === 0) this.remote.delete(msg.o);
    } else if (msg.k === "cursor") {
      for (const [c, r] of msg.cs) {
        const e = remote.get(c);
        if (e) e.member = { ...e.member, r };
        this.toOrg(msg.o, { t: "cursor", conn: c, rowId: r });
      }
    }
  }

  /** The listener (re)connected. After a drop, NOTIFYs may have been missed. */
  onListenerConnect(reconnected: boolean) {
    if (reconnected) {
      for (const conns of this.local.values()) for (const c of conns) c.stale = true;
      this.flushStale();
    }
    // Ask the other instances who's here, for every company we serve.
    for (const orgId of this.local.keys()) this.announce(orgId, true);
  }

  // ---------------------------------------------------------------------------------------
  // Timers

  private heartbeat() {
    this.beats++;
    const recheck = this.beats % (this.opts.recheckEvery ?? 2) === 0;
    for (const conns of this.local.values()) {
      for (const c of [...conns]) {
        if (!c.alive) {
          c.socket.terminate(); // the close handler calls remove()
          continue;
        }
        c.alive = false;
        try {
          c.socket.ping();
        } catch {
          // closing; the close handler cleans up
        }
        this.send(c, { t: "hb" });
        if (recheck) {
          void c.stillAllowed().then(
            (ok) => {
              if (!ok) c.socket.close(4401, "session ended");
            },
            (err) => this.opts.log("realtime: session re-check failed", err),
          );
        }
      }
    }
    this.flushStale();
  }

  private announceAll() {
    for (const orgId of this.local.keys()) this.announce(orgId);
    // Forget people on instances that stopped announcing (crashed without a goodbye).
    const cutoff = Date.now() - (this.opts.remoteTtlMs ?? 60_000);
    for (const [orgId, remote] of this.remote) {
      for (const [c, e] of remote) {
        if (e.seenAt < cutoff) {
          remote.delete(c);
          this.toOrg(orgId, { t: "leave", conn: c });
        }
      }
      if (remote.size === 0) this.remote.delete(orgId);
    }
  }

  private announce(orgId: string, ask = false) {
    const ms = [...(this.local.get(orgId) ?? [])].map((c) => this.asMember(c));
    if (ms.length === 0) return;
    this.publishRaw(
      chunkPayloads(ms, (slice): NotifyMessage => ({ k: "roster", i: this.instance, o: orgId, ms: slice, ask })),
    );
  }

  // ---------------------------------------------------------------------------------------
  // Sending

  private members(orgId: string): LiveMember[] {
    const out = [...(this.local.get(orgId) ?? [])].map((c) => toLive(this.asMember(c)));
    for (const e of this.remote.get(orgId)?.values() ?? []) out.push(toLive(e.member));
    return out;
  }

  private asMember(c: Conn): Member {
    return { c: c.id, u: c.userId, n: c.name, col: c.color, r: c.rowId };
  }

  private toOrg(orgId: string, msg: ServerMessage, except?: Conn) {
    const set = this.local.get(orgId);
    if (!set) return;
    const data = JSON.stringify(msg);
    for (const c of set) if (c !== except) this.sendRaw(c, data);
  }

  private send(c: Conn, msg: ServerMessage) {
    this.sendRaw(c, JSON.stringify(msg));
  }

  private sendRaw(c: Conn, data: string) {
    if (c.socket.readyState !== OPEN) return;
    const buffered = c.socket.bufferedAmount;
    if (buffered > this.hardLimit) {
      this.opts.log(`realtime: terminating a socket with ${buffered} bytes unsent`);
      c.socket.terminate();
      return;
    }
    if (buffered > this.softLimit || c.stale) {
      // Drop it. Once the buffer drains, one resync replaces everything we skipped.
      c.stale = true;
      if (buffered <= this.softLimit) this.sendResync(c);
      return;
    }
    c.socket.send(data);
  }

  private sendResync(c: Conn) {
    c.stale = false;
    c.socket.send(JSON.stringify({ t: "resync", members: this.members(c.orgId) } satisfies ServerMessage));
  }

  /** Stale sockets whose buffers have drained get their resync now, not at the next event. */
  private flushStale() {
    for (const conns of this.local.values()) {
      for (const c of conns) {
        if (c.stale && c.socket.readyState === OPEN && c.socket.bufferedAmount <= this.softLimit) this.sendResync(c);
      }
    }
  }

  private publish(msgs: NotifyMessage[]) {
    this.publishRaw(msgs.map((m) => JSON.stringify(m)));
  }

  private publishRaw(payloads: string[]) {
    if (payloads.length === 0) return;
    this.opts.publish(payloads).catch((err) => this.opts.log("realtime: NOTIFY failed", err));
  }
}
