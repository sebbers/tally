/**
 * Track G owns apps/api/src/realtime/. The WebSocket endpoint (C11). See docs/ROADMAP.md.
 *
 * GET /api/orgs/:orgId/live upgrades to a WebSocket for one company. The upgrade request
 * runs the same `requireOrg` check as every other company route, so a non-member gets the
 * same 404 as for a company that doesn't exist (C9), before any socket exists. The Origin
 * must be APP_ORIGIN, so another site can't open a socket with the visitor's cookie.
 * Sessions and membership are re-checked every minute or so while the socket is open.
 */
import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { requireOrg, SESSION_COOKIE, sha256 } from "../auth.js";
import { notifyLive, sessionCanSeeOrg } from "../db/queries/realtime.js";
import { HttpError } from "../http.js";
import { Hub, type Conn } from "./hub.js";
import { PgListener } from "./listener.js";
import { clientMessage, LIVE_CHANNEL } from "./protocol.js";

export { publishChanges } from "./protocol.js";

/** Client messages: a sustained burst beyond this closes the socket. Cursors are throttled in the browser. */
const MSG_BURST = 40;
const MSG_PER_SEC = 20;

export async function realtimeRoutes(app: FastifyInstance) {
  const { db, config } = app;
  const log = (msg: string, err?: unknown) => (err ? app.log.warn({ err }, msg) : app.log.info(msg));

  const hub = new Hub({ publish: (payloads) => notifyLive(db, payloads), log });
  const listener = new PgListener({
    url: config.DATABASE_URL,
    channel: LIVE_CHANNEL,
    onNotify: (p) => hub.onNotify(p),
    onConnect: (reconnected) => hub.onListenerConnect(reconnected),
    log,
  });

  app.addHook("onReady", async () => {
    hub.start();
    await listener.start();
  });
  app.addHook("onClose", async () => {
    await hub.stop();
    await listener.stop();
  });

  await app.register(websocket, { options: { maxPayload: 4096 } });

  const checkOrigin = async (req: FastifyRequest) => {
    if (req.ws && req.headers.origin !== config.APP_ORIGIN)
      throw new HttpError(403, "forbidden", "Origin not allowed.");
  };

  app.get("/api/orgs/:orgId/live", { websocket: true, preHandler: [requireOrg(db), checkOrigin] }, (socket, req) => {
    const user = req.user!;
    const orgId = req.orgId!;
    const tokenHash = sha256(req.cookies[SESSION_COOKIE] ?? "");
    const conn: Conn = {
      id: randomBytes(6).toString("base64url"),
      orgId,
      userId: user.id,
      name: user.displayName,
      color: user.color,
      socket,
      rowId: null,
      alive: true,
      stale: false,
      stillAllowed: () => sessionCanSeeOrg(db, tokenHash, orgId),
    };

    let tokens = MSG_BURST;
    let refilled = Date.now();
    socket.on("message", (data, isBinary) => {
      const now = Date.now();
      tokens = Math.min(MSG_BURST, tokens + ((now - refilled) / 1000) * MSG_PER_SEC);
      refilled = now;
      if (--tokens < 0) return socket.close(1008, "too many messages");
      if (isBinary) return;
      let parsed;
      try {
        parsed = clientMessage.safeParse(JSON.parse(String(data)));
      } catch {
        return;
      }
      if (parsed.success && parsed.data.t === "cursor") hub.cursor(conn, parsed.data.rowId);
    });
    socket.on("pong", () => hub.pong(conn));
    socket.on("close", () => hub.remove(conn));
    hub.add(conn);
  });
}
