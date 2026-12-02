/**
 * Track G: live edits, presence and cursors over a real WebSocket on a real port (C11), with
 * company isolation (C9), publish-on-commit, a second api instance, and the listener's
 * reconnect after its Postgres connection is killed.
 *
 * Every wait has an explicit timeout. Nothing depends on row order or today's date: the demo
 * company's rows are picked by id from whatever the list returns.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { sha256 } from "../src/auth.js";
import { sessionCanSeeOrg } from "../src/db/queries/realtime.js";
import { publishChanges } from "../src/realtime/protocol.js";
import { createTestApp, createTestDb, sessionCookie, signIn, type TestDb } from "./helpers.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Msg = Record<string, any>;

const WAIT = 5_000;

class LiveClient {
  readonly messages: Msg[] = [];
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
  closed = false;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as Msg;
      this.messages.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(m)) return true;
        w.resolve(m);
        return false;
      });
    });
    ws.on("close", () => (this.closed = true));
  }

  /** The first message (already received or still to come) matching `pred`. */
  next(pred: (m: Msg) => boolean, what: string, ms = WAIT): Promise<Msg> {
    const seen = this.messages.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  send(m: Msg) {
    this.ws.send(JSON.stringify(m));
  }

  close() {
    this.ws.close();
  }
}

let t: TestDb;
let app: FastifyInstance;
let base: string;
let origin: string;
let orgA: string;
let orgB: string;
let ana: string; // owner of A
let bea: string; // invited to A
let bo: string; // owner of B
let outsider: string;
const clients: LiveClient[] = [];

/** Open a socket and resolve once it's open (with its hello), or reject with the HTTP status. */
function connect(
  cookie: string | null,
  org: string,
  opts: { origin?: string; url?: string } = {},
): Promise<LiveClient> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { origin: opts.origin ?? origin };
    if (cookie) headers.cookie = cookie;
    const ws = new WebSocket(`${opts.url ?? base}/api/orgs/${org}/live`, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("timed out connecting"));
    }, WAIT);
    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode, body })));
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    const client = new LiveClient(ws);
    clients.push(client);
    ws.on("open", () => {
      client
        .next((m) => m.t === "hello", "hello")
        .then(
          () => {
            clearTimeout(timer);
            resolve(client);
          },
          (e: unknown) => reject(e),
        );
    });
  });
}

async function refused(cookie: string | null, org: string, opts: { origin?: string } = {}) {
  try {
    await connect(cookie, org, opts);
  } catch (e) {
    return e as { status?: number; body?: string };
  }
  throw new Error("expected the upgrade to be refused");
}

/** Nothing matching `pred` arrives within `ms`. */
async function quiet(c: LiveClient, pred: (m: Msg) => boolean, ms = 400) {
  const from = c.messages.length;
  await new Promise((r) => setTimeout(r, ms));
  expect(c.messages.slice(from).filter(pred)).toEqual([]);
}

async function anyTransactions(cookie: string, org: string, n: number) {
  const r = await app.inject({
    method: "GET",
    url: `/api/orgs/${org}/transactions?limit=${n}`,
    headers: { cookie },
  });
  expect(r.statusCode).toBe(200);
  return r.json().items as { id: string; version: number; categoryId: string | null; note: string | null }[];
}

async function aCategory(cookie: string, org: string, not: string | null) {
  const r = await app.inject({ method: "GET", url: `/api/orgs/${org}/categories`, headers: { cookie } });
  return (r.json().categories as { id: string }[]).find((c) => c.id !== not)!.id;
}

/** A change event for this row (at this version, when given: tests reuse rows). */
const changeFor = (id: string, version?: number) => (m: Msg) =>
  m.t === "change" && m.rows.some((r: Msg) => r.id === id && (version === undefined || r.version === version));

beforeAll(async () => {
  t = await createTestDb();
  app = await createTestApp(t);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  base = `ws://127.0.0.1:${addr.port}`;
  origin = app.config.APP_ORIGIN;

  const demoA = await app.inject({ method: "POST", url: "/api/demo" });
  ana = sessionCookie(demoA);
  orgA = demoA.json().orgId;
  const invite = await app.inject({ method: "POST", url: `/api/orgs/${orgA}/invites`, headers: { cookie: ana } });
  const token = new URL(invite.json().url as string).searchParams.get("token")!;
  const joined = await app.inject({
    method: "POST",
    url: "/api/invites/accept",
    payload: { token, displayName: "Bea Teammate" },
  });
  bea = sessionCookie(joined);

  const demoB = await app.inject({ method: "POST", url: "/api/demo" });
  bo = sessionCookie(demoB);
  orgB = demoB.json().orgId;
  outsider = await signIn(app, t, "outsider@example.com");
});

afterAll(async () => {
  for (const c of clients) c.ws.terminate();
  await app?.close();
  await t?.drop();
});

describe("who may connect", () => {
  it("refuses an outsider with the same 404 as a missing company", async () => {
    const e = await refused(outsider, orgA);
    expect(e.status).toBe(404);
    expect(e.body).not.toMatch(/demo|Bea|Teammate/i);
    const missing = await refused(outsider, "00000000-0000-0000-0000-000000000000");
    expect(missing.status).toBe(404);
    expect(missing.body).toBe(e.body);
  });

  it("refuses a visitor without a session, and a malformed company id", async () => {
    expect((await refused(null, orgA)).status).toBe(401);
    expect((await refused(ana, "not-a-uuid")).status).toBe(404);
  });

  it("refuses a member's cookie sent from another site", async () => {
    expect((await refused(ana, orgA, { origin: "https://evil.example" })).status).toBe(403);
  });

  it("re-checks a session: signed out, it can no longer see the company", async () => {
    const hash = (cookie: string) => sha256(cookie.split("=")[1]!);
    const invite = await app.inject({ method: "POST", url: `/api/orgs/${orgA}/invites`, headers: { cookie: ana } });
    const token = new URL(invite.json().url as string).searchParams.get("token")!;
    const guest = sessionCookie(await app.inject({ method: "POST", url: "/api/invites/accept", payload: { token } }));
    expect(await sessionCanSeeOrg(t.db, hash(guest), orgA)).toBe(true);
    expect(await sessionCanSeeOrg(t.db, hash(guest), orgB)).toBe(false);
    expect(await sessionCanSeeOrg(t.db, hash(outsider), orgA)).toBe(false);
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: guest } });
    expect(await sessionCanSeeOrg(t.db, hash(guest), orgA)).toBe(false);
  });

  it("answers a plain (non-upgrade) GET with 404, member or not", async () => {
    for (const cookie of [ana, outsider]) {
      const r = await app.inject({ method: "GET", url: `/api/orgs/${orgA}/live`, headers: { cookie } });
      expect(r.statusCode).toBe(404);
    }
  });
});

describe("two people in one company", () => {
  let a: LiveClient;
  let b: LiveClient;
  let aConn: string;
  let bConn: string;

  beforeAll(async () => {
    a = await connect(ana, orgA);
    aConn = (await a.next((m) => m.t === "hello", "hello")).you;
    b = await connect(bea, orgA);
    const hello = await b.next((m) => m.t === "hello", "hello");
    bConn = hello.you;
    expect(hello.members.map((m: Msg) => m.conn).sort()).toEqual([aConn, bConn].sort());
  });

  it("each sees the other arrive, with name and color", async () => {
    const join = await a.next((m) => m.t === "join" && m.member.conn === bConn, "Bea's join");
    expect(join.member.name).toBe("Bea Teammate");
    expect(join.member.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("an edit reaches both, after commit, with the new version and the actor", async () => {
    const [tx] = await anyTransactions(ana, orgA, 5);
    const cat = await aCategory(ana, orgA, tx!.categoryId);
    const r = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgA}/transactions/${tx!.id}`,
      headers: { cookie: bea },
      payload: { version: tx!.version, categoryId: cat, note: "checked by Bea" },
    });
    expect(r.statusCode).toBe(200);
    for (const c of [a, b]) {
      const ev = await c.next(changeFor(tx!.id, tx!.version + 1), "the edit");
      expect(ev.topic).toBe("transactions");
      const row = ev.rows.find((x: Msg) => x.id === tx!.id);
      expect(row).toEqual({ id: tx!.id, version: tx!.version + 1, categoryId: cat, note: "checked by Bea" });
      expect(typeof ev.actorId).toBe("string");
    }
  });

  it("a stale edit (409) announces nothing", async () => {
    const [, tx] = await anyTransactions(ana, orgA, 5);
    const r = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgA}/transactions/${tx!.id}`,
      headers: { cookie: ana },
      payload: { version: tx!.version + 7, note: "stale" },
    });
    expect(r.statusCode).toBe(409);
    await quiet(a, changeFor(tx!.id));
  });

  it("a bulk categorize reaches the other person, every row", async () => {
    const rows = (await anyTransactions(ana, orgA, 40)).slice(10, 40);
    const cat = await aCategory(ana, orgA, null);
    const r = await app.inject({
      method: "POST",
      url: `/api/orgs/${orgA}/transactions/bulk`,
      headers: { cookie: ana },
      payload: { categoryId: cat, items: rows.map((x) => ({ id: x.id, version: x.version })) },
    });
    expect(r.statusCode).toBe(200);
    const changed = (r.json().transactions as Msg[]).filter(
      (x) => x.version > rows.find((y) => y.id === x.id)!.version,
    );
    for (const x of changed) {
      const ev = await b.next(changeFor(x.id, x.version), `bulk row ${x.id}`);
      expect(ev.rows.find((y: Msg) => y.id === x.id)).toMatchObject({ version: x.version, categoryId: cat });
    }
  });

  it("selected-row cursors go to the others, not back to the sender", async () => {
    const [tx] = await anyTransactions(ana, orgA, 1);
    a.send({ t: "cursor", rowId: tx!.id });
    const ev = await b.next((m) => m.t === "cursor" && m.conn === aConn && m.rowId === tx!.id, "Ana's cursor");
    expect(ev).toEqual({ t: "cursor", conn: aConn, rowId: tx!.id });
    await quiet(a, (m) => m.t === "cursor" && m.conn === aConn);
  });

  it("ignores malformed client messages without dropping the socket", async () => {
    a.send({ t: "cursor", rowId: "not-a-uuid" });
    a.send({ t: "nonsense" });
    a.ws.send("{not json");
    await quiet(b, (m) => m.t === "cursor" && m.rowId === "not-a-uuid", 300);
    expect(a.closed).toBe(false);
  });

  it("a company B member hears nothing from company A", async () => {
    const outsiderB = await connect(bo, orgB);
    // Activity in A: a join, a cursor, an edit.
    const extra = await connect(bea, orgA);
    const [tx] = await anyTransactions(ana, orgA, 3);
    a.send({ t: "cursor", rowId: tx!.id });
    const r = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgA}/transactions/${tx!.id}`,
      headers: { cookie: ana },
      payload: { version: tx!.version, note: `private note ${Date.now()}` },
    });
    expect(r.statusCode).toBe(200);
    await a.next(changeFor(tx!.id, tx!.version + 1), "A's edit in A");
    // Then a sentinel in B. NOTIFYs arrive in commit order on one listener connection, so if
    // A's edit were going to reach B's socket it would have arrived before this.
    const [txB] = await anyTransactions(bo, orgB, 1);
    const rb = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgB}/transactions/${txB!.id}`,
      headers: { cookie: bo },
      payload: { version: txB!.version, note: "sentinel" },
    });
    expect(rb.statusCode).toBe(200);
    await outsiderB.next(changeFor(txB!.id, txB!.version + 1), "B's sentinel");
    extra.close();
    await a.next((m) => m.t === "leave", "the extra tab leaving");

    const seen = JSON.stringify(outsiderB.messages);
    expect(seen).not.toContain(tx!.id);
    expect(seen).not.toContain(aConn);
    expect(seen).not.toContain("Bea");
    expect(outsiderB.messages.filter((m) => m.t === "join" || m.t === "cursor" || m.t === "leave")).toEqual([]);
    outsiderB.close();
  });

  it("leaving is announced", async () => {
    b.close();
    await a.next((m) => m.t === "leave" && m.conn === bConn, "Bea's leave");
  });
});

describe("publish on commit", () => {
  it("delivers only after the transaction commits, and never for a rollback", async () => {
    const a = await connect(ana, orgA);
    const held = "11111111-1111-4111-8111-111111111111";
    const rolledBack = "22222222-2222-4222-8222-222222222222";
    const sentinel = "33333333-3333-4333-8333-333333333333";

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holding = t.db.transaction().execute(async (tx) => {
      await publishChanges(tx, orgA, "transactions", null, [{ id: held, version: 2 }]);
      await gate;
    });
    await quiet(a, changeFor(held), 500);
    release();
    await holding;
    await a.next(changeFor(held), "the held change after commit");

    await expect(
      t.db.transaction().execute(async (tx) => {
        await publishChanges(tx, orgA, "transactions", null, [{ id: rolledBack, version: 2 }]);
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    await publishChanges(t.db, orgA, "transactions", null, [{ id: sentinel, version: 2 }]);
    await a.next(changeFor(sentinel), "the sentinel");
    expect(a.messages.filter(changeFor(rolledBack))).toEqual([]);
    a.close();
  });

  it("splits a large change across NOTIFYs under the 8000-byte cap", async () => {
    const a = await connect(ana, orgA);
    const rows = Array.from({ length: 300 }, (_, i) => ({
      id: `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`,
      version: 2,
      categoryId: null,
      note: "é".repeat(400),
    }));
    await publishChanges(t.db, orgA, "transactions", null, rows);
    for (const r of rows) await a.next(changeFor(r.id), `row ${r.id}`);
    a.close();
  });
});

describe("a second api instance", () => {
  let app2: FastifyInstance | undefined;
  afterAll(async () => {
    await app2?.close();
  });

  it("shares presence, cursors and edits across instances", async () => {
    const one = await connect(ana, orgA);
    const oneConn = (await one.next((m) => m.t === "hello", "hello")).you;

    // Instance 2 starts after Ana joined on instance 1, so it can only learn of her from
    // instance 1's answer to its roster request.
    app2 = await createTestApp(t);
    await app2.listen({ port: 0, host: "127.0.0.1" });
    const addr = app2.server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    const two = await connect(bea, orgA, { url: `ws://127.0.0.1:${addr.port}` });
    const twoHello = await two.next((m) => m.t === "hello", "hello");
    const twoConn = twoHello.you;
    expect(twoHello.members.map((m: Msg) => m.conn)).toEqual([twoConn]);

    await one.next((m) => m.t === "join" && m.member.conn === twoConn, "join from instance 2");
    const ana1 = await two.next((m) => m.t === "join" && m.member.conn === oneConn, "roster reply from instance 1");
    expect(ana1.member.userId).toBeTruthy();

    const [tx] = await anyTransactions(ana, orgA, 2);
    two.send({ t: "cursor", rowId: tx!.id });
    await one.next((m) => m.t === "cursor" && m.conn === twoConn && m.rowId === tx!.id, "cursor across instances");

    const r = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgA}/transactions/${tx!.id}`,
      headers: { cookie: ana },
      payload: { version: tx!.version, note: "from instance 1" },
    });
    expect(r.statusCode).toBe(200);
    await two.next(changeFor(tx!.id, tx!.version + 1), "edit made on instance 1, seen on instance 2");

    two.close();
    await one.next((m) => m.t === "leave" && m.conn === twoConn, "leave across instances");
    one.close();
  });
});

describe("listener reconnect", () => {
  it("reconnects after its connection is terminated, resyncs sockets, and keeps delivering", async () => {
    const a = await connect(ana, orgA);
    const killed = await t.pool.query(
      `select pg_terminate_backend(pid) as ok from pg_stat_activity
        where application_name = 'tally-live' and datname = current_database()`,
    );
    expect(killed.rowCount).toBeGreaterThan(0);
    const resync = await a.next((m) => m.t === "resync", "resync after the listener came back", 15_000);
    expect(Array.isArray(resync.members)).toBe(true);

    const [tx] = await anyTransactions(ana, orgA, 1);
    const r = await app.inject({
      method: "PATCH",
      url: `/api/orgs/${orgA}/transactions/${tx!.id}`,
      headers: { cookie: ana },
      payload: { version: tx!.version, note: `after reconnect ${tx!.version}` },
    });
    expect(r.statusCode).toBe(200);
    await a.next(changeFor(tx!.id, tx!.version + 1), "an edit after the reconnect");
    a.close();
  });
});
