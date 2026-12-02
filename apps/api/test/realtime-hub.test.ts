/**
 * Track G: the hub without sockets or Postgres. Fan-out stays inside one company (C9),
 * cursors coalesce, a slow socket is dropped to a single resync and then terminated, and
 * NOTIFY payloads stay under the cap.
 */
import { describe, expect, it } from "vitest";
import { Hub, type Conn, type LiveSocket } from "../src/realtime/hub.js";
import { chunkPayloads, type NotifyMessage } from "../src/realtime/protocol.js";
import { MAX_NOTIFY_BYTES } from "../src/db/queries/realtime.js";

const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ROW = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ROW2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

class FakeSocket implements LiveSocket {
  bufferedAmount = 0;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  terminated = false;
  closedWith: number | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  ping() {}
  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }
  close(code?: number) {
    this.closedWith ??= code ?? 1000; // like ws: closing twice keeps the first code
    this.readyState = 3;
  }
  of(t: string) {
    return this.sent.filter((m) => m.t === t);
  }
}

let n = 0;
function conn(orgId: string): Conn & { socket: FakeSocket } {
  return {
    id: `c${++n}`,
    orgId,
    userId: USER,
    name: `Person ${n}`,
    color: "#3b5bdb",
    socket: new FakeSocket(),
    rowId: null,
    alive: true,
    stale: false,
    stillAllowed: async () => true,
  };
}

function hub(published: string[][] = [], extra: Partial<ConstructorParameters<typeof Hub>[0]> = {}) {
  return new Hub({
    publish: async (p) => {
      published.push(p);
    },
    log: () => undefined,
    softLimit: 1000,
    hardLimit: 5000,
    cursorTickMs: 5,
    ...extra,
  });
}

const change = (o: string, id = ROW): string =>
  JSON.stringify({
    k: "change",
    o,
    topic: "transactions",
    actor: null,
    rows: [{ id, version: 2 }],
  } satisfies NotifyMessage);

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("realtime hub", () => {
  it("delivers a company's events only to that company's sockets", () => {
    const h = hub();
    const a = conn(ORG_A);
    const b = conn(ORG_B);
    h.add(a);
    h.add(b);
    h.onNotify(change(ORG_A));
    expect(a.socket.of("change")).toHaveLength(1);
    expect(b.socket.of("change")).toHaveLength(0);
    // Presence too: B never heard of A's socket.
    expect(JSON.stringify(b.socket.sent)).not.toContain(a.id);
  });

  it("ignores its own presence echo and malformed payloads", () => {
    const published: string[][] = [];
    const h = hub(published);
    const a = conn(ORG_A);
    h.add(a);
    const before = a.socket.sent.length;
    for (const p of published.flat()) h.onNotify(p); // our own roster announcement
    h.onNotify("{not json");
    h.onNotify(JSON.stringify({ k: "change", o: "not-a-uuid", rows: [] }));
    expect(a.socket.sent.length).toBe(before);
  });

  it("coalesces cursors to the latest per tick and skips NOTIFY when nobody is elsewhere", async () => {
    const published: string[][] = [];
    const h = hub(published);
    const a = conn(ORG_A);
    const b = conn(ORG_A);
    h.add(a);
    h.add(b);
    published.length = 0;
    h.cursor(a, ROW);
    h.cursor(a, ROW2);
    h.cursor(a, ROW);
    await tick();
    expect(b.socket.of("cursor")).toEqual([{ t: "cursor", conn: a.id, rowId: ROW }]);
    expect(a.socket.of("cursor")).toEqual([]);
    expect(published).toEqual([]);

    // Once another instance has someone here, cursors go out over NOTIFY, one per tick.
    h.onNotify(
      JSON.stringify({
        k: "roster",
        i: "other",
        o: ORG_A,
        ms: [{ c: "remote1", u: USER, n: "Far away", col: "#000000", r: null }],
      } satisfies NotifyMessage),
    );
    expect(a.socket.of("join").map((m) => (m.member as { conn: string }).conn)).toContain("remote1");
    h.cursor(a, ROW2);
    h.cursor(b, ROW);
    await tick();
    const cursorPayloads = published.flat().map((p) => JSON.parse(p) as NotifyMessage);
    expect(cursorPayloads).toHaveLength(1);
    expect(cursorPayloads[0]).toMatchObject({
      k: "cursor",
      o: ORG_A,
      cs: [
        [a.id, ROW2],
        [b.id, ROW],
      ],
    });
  });

  it("drops events for a slow socket, then sends one resync, and terminates a stuck one", () => {
    const h = hub();
    const a = conn(ORG_A);
    h.add(a);
    a.socket.sent = [];
    a.socket.bufferedAmount = 2000; // over the soft limit
    h.onNotify(change(ORG_A, ROW));
    h.onNotify(change(ORG_A, ROW2));
    expect(a.socket.sent).toEqual([]);
    expect(a.stale).toBe(true);

    a.socket.bufferedAmount = 0; // drained
    h.onNotify(change(ORG_A, ROW));
    expect(a.socket.sent.map((m) => m.t)).toEqual(["resync"]);
    h.onNotify(change(ORG_A, ROW2));
    expect(a.socket.sent.map((m) => m.t)).toEqual(["resync", "change"]);

    a.socket.bufferedAmount = 6000; // over the hard limit
    h.onNotify(change(ORG_A));
    expect(a.socket.terminated).toBe(true);
  });

  it("forgets a remote person on leave, and tells local sockets", () => {
    const h = hub();
    const a = conn(ORG_A);
    h.add(a);
    const roster: NotifyMessage = {
      k: "roster",
      i: "other",
      o: ORG_A,
      ms: [{ c: "r1", u: USER, n: "Far", col: "#000000", r: null }],
    };
    h.onNotify(JSON.stringify(roster));
    h.onNotify(JSON.stringify(roster)); // a periodic re-announcement is not a second join
    expect(a.socket.of("join")).toHaveLength(1);
    h.onNotify(JSON.stringify({ k: "leave", i: "other", o: ORG_A, c: ["r1"] } satisfies NotifyMessage));
    expect(a.socket.of("leave")).toEqual([{ t: "leave", conn: "r1" }]);
    const b = conn(ORG_A);
    h.add(b);
    const hello = b.socket.of("hello")[0] as { members: { conn: string }[] };
    expect(hello.members.map((m) => m.conn).sort()).toEqual([a.id, b.id].sort());
  });
});

describe("heartbeats", () => {
  it("terminates a socket that stopped answering pings, and closes one whose session ended", async () => {
    const h = hub([], { heartbeatMs: 10, recheckEvery: 1 });
    const silent = conn(ORG_A);
    const revoked = { ...conn(ORG_A), stillAllowed: async () => false };
    const fine = conn(ORG_A);
    for (const c of [silent, revoked, fine]) h.add(c);
    h.start();
    const answer = setInterval(() => {
      h.pong(fine);
      h.pong(revoked);
    }, 3);
    try {
      await tick(60);
    } finally {
      clearInterval(answer);
      await h.stop();
    }
    expect(silent.socket.terminated).toBe(true);
    expect(revoked.socket.closedWith).toBe(4401);
    expect(fine.socket.terminated).toBe(false);
    expect(fine.socket.closedWith).toBe(1001); // only by stop()
    expect(fine.socket.of("hb").length).toBeGreaterThan(0);
  });
});

describe("chunkPayloads", () => {
  it("keeps every NOTIFY under the cap and loses nothing", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      id: `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`,
      version: i + 1,
      categoryId: ROW,
      note: i % 3 ? null : "ü".repeat(i % 500),
    }));
    const payloads = chunkPayloads(rows, (slice) => ({ k: "change", o: ORG_A, topic: "t", actor: null, rows: slice }));
    expect(payloads.length).toBeGreaterThan(1);
    for (const p of payloads) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(MAX_NOTIFY_BYTES);
    const back = payloads.flatMap((p) => (JSON.parse(p) as { rows: { id: string }[] }).rows.map((r) => r.id));
    expect(back).toEqual(rows.map((r) => r.id));
  });
});
