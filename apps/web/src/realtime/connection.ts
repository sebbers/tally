/**
 * Track G: one WebSocket to one company (C11), outside React.
 *
 * - Reconnects with capped, jittered backoff. After a reconnect it tells listeners to
 *   `resync` (refetch), because events sent while it was away are gone.
 * - A watchdog closes a socket that has heard nothing (not even the server's heartbeat) for
 *   a minute: a laptop waking from sleep can hold a dead socket that never fires `close`.
 * - Close code 4401 means the session or membership ended: stop, don't retry.
 * - Cursor updates are throttled (trailing, latest wins).
 */
import type { ClientMessage, LiveMember, ServerMessage } from "./protocol";

export type LiveStatus = "connecting" | "open" | "offline" | "ended";

export interface LiveSnapshot {
  status: LiveStatus;
  you: string | null;
  members: LiveMember[];
}

/** What listeners get: server events, plus `resync` after a reconnect. */
export type LiveEvent = Extract<ServerMessage, { t: "change" }> | { t: "resync" };

const WATCHDOG_MS = 60_000;
const CURSOR_MS = 100;
const MIN_BACKOFF = 500;
const MAX_BACKOFF = 15_000;

export const EMPTY_SNAPSHOT: LiveSnapshot = { status: "offline", you: null, members: [] };

export function liveUrl(orgId: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/orgs/${encodeURIComponent(orgId)}/live`;
}

export class LiveConnection {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private everOpen = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private cursor: string | null = null;
  private sentCursor: string | null = null;
  private members = new Map<string, LiveMember>();
  private snapshot: LiveSnapshot = { ...EMPTY_SNAPSHOT, status: "connecting" };
  private readonly eventListeners = new Set<(e: LiveEvent) => void>();
  private readonly stateListeners = new Set<() => void>();

  constructor(private readonly url: string) {}

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    for (const t of [this.retryTimer, this.watchdog, this.cursorTimer]) if (t) clearTimeout(t);
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000, "bye");
  }

  getSnapshot = (): LiveSnapshot => this.snapshot;

  subscribeState = (fn: () => void) => {
    this.stateListeners.add(fn);
    return () => void this.stateListeners.delete(fn);
  };

  onEvent(fn: (e: LiveEvent) => void) {
    this.eventListeners.add(fn);
    return () => void this.eventListeners.delete(fn);
  }

  /** Share which row this tab has focused. Throttled; null clears it. */
  setCursor(rowId: string | null) {
    this.cursor = rowId;
    this.cursorTimer ??= setTimeout(() => {
      this.cursorTimer = null;
      this.flushCursor();
    }, CURSOR_MS);
  }

  private flushCursor() {
    if (this.cursor === this.sentCursor) return;
    if (this.sendMsg({ t: "cursor", rowId: this.cursor })) this.sentCursor = this.cursor;
  }

  private sendMsg(m: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }

  private open() {
    if (this.stopped) return;
    this.setState({ status: "connecting" });
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.kick();
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(e.data)) as ServerMessage;
      } catch {
        return;
      }
      this.handle(msg);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.watchdog) clearTimeout(this.watchdog);
      this.members.clear();
      if (e.code === 4401) {
        this.stopped = true;
        this.setState({ status: "ended", you: null, members: [] });
        return;
      }
      this.setState({ status: "offline", you: null, members: [] });
      this.scheduleRetry();
    };
    // onerror is always followed by onclose, which does the work.
  }

  private handle(msg: ServerMessage) {
    switch (msg.t) {
      case "hello": {
        const reconnected = this.everOpen;
        this.everOpen = true;
        this.attempt = 0;
        this.replaceMembers(msg.members, msg.you);
        // The server doesn't know our cursor yet.
        this.sentCursor = null;
        this.flushCursor();
        if (reconnected) this.emit({ t: "resync" });
        return;
      }
      case "resync":
        this.replaceMembers(msg.members, this.snapshot.you);
        this.emit({ t: "resync" });
        return;
      case "join":
        this.members.set(msg.member.conn, msg.member);
        return this.publishMembers();
      case "leave":
        if (this.members.delete(msg.conn)) this.publishMembers();
        return;
      case "cursor": {
        const m = this.members.get(msg.conn);
        if (m && m.rowId !== msg.rowId) {
          this.members.set(msg.conn, { ...m, rowId: msg.rowId });
          this.publishMembers();
        }
        return;
      }
      case "change":
        return this.emit(msg);
      case "hb":
        return;
    }
  }

  private replaceMembers(list: LiveMember[], you: string | null) {
    this.members = new Map(list.map((m) => [m.conn, m]));
    this.setState({ status: "open", you, members: [...this.members.values()] });
  }

  private publishMembers() {
    this.setState({ members: [...this.members.values()] });
  }

  private emit(e: LiveEvent) {
    for (const fn of this.eventListeners) {
      try {
        fn(e);
      } catch (err) {
        console.error("live event handler failed", err);
      }
    }
  }

  private setState(patch: Partial<LiveSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.stateListeners) fn();
  }

  private kick() {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      // Don't wait for a dead socket's close handshake: drop it and start over now.
      const ws = this.ws;
      this.ws = null;
      ws?.close(4000, "no heartbeat");
      this.members.clear();
      this.setState({ status: "offline", you: null, members: [] });
      this.scheduleRetry();
    }, WATCHDOG_MS);
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    const base = Math.min(MAX_BACKOFF, MIN_BACKOFF * 2 ** this.attempt);
    this.attempt++;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        this.open();
      },
      base / 2 + Math.random() * (base / 2),
    );
  }
}
