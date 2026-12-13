/**
 * Track A: sign-in, the demo, companies and invites. Queries live in db/queries/auth.ts.
 */
import { generateDemo } from "@tally/demo";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createSession, endSession, loadUser, newToken, pickColor, requireOrg, requireUser, sha256 } from "../auth.js";
import {
  addMember,
  countLiveDemos,
  createGuestUser,
  createInvite,
  createLoginToken,
  createOrgWithOwner,
  findLiveInvite,
  listUserOrgs,
  purgeExpiredDemos,
  redeemLoginToken,
} from "../db/queries/auth.js";
import { HttpError, parse } from "../http.js";
import { loadDemo } from "../importers/demo.js";
import { reconcileOrg } from "../services/reconcile.js";

const LOGIN_MINUTES = 15;
const DEMO_HOURS = 24;
const INVITE_DAYS = 7;

const today = () => new Date().toISOString().slice(0, 10);

export async function authRoutes(app: FastifyInstance) {
  const { db, config } = app;
  const secure = config.NODE_ENV === "production";

  app.post("/api/auth/magic-link", async (req, reply) => {
    const { email } = parse(z.object({ email: z.string().email().max(200) }), req.body);
    const token = newToken();
    // Dev and tests read the outbox; production sends it (Phase 3).
    await createLoginToken(
      db,
      email,
      sha256(token),
      new Date(Date.now() + LOGIN_MINUTES * 60_000),
      `${config.APP_ORIGIN}/signin?token=${token}`,
    );
    // Same answer whether or not the email has an account.
    return reply.code(202).send({ status: "sent" });
  });

  app.post("/api/auth/verify", async (req, reply) => {
    const { token } = parse(z.object({ token: z.string().min(20).max(100) }), req.body);
    const userId = await redeemLoginToken(db, sha256(token), pickColor());
    if (!userId) throw new HttpError(400, "invalid_token", "That sign-in link has expired or was already used.");
    await createSession(db, reply, userId, secure);
    return { status: "signed_in" };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    await endSession(db, req, reply);
    return { status: "signed_out" };
  });

  app.get("/api/me", async (req) => {
    const user = await loadUser(db, req);
    if (!user) throw new HttpError(401, "unauthenticated", "Sign in first.");
    return { user, orgs: await listUserOrgs(db, user.id) };
  });

  app.post("/api/demo", async (req, reply) => {
    await purgeExpiredDemos(db);
    // Each demo is tens of megabytes; a hosted database has a storage cap.
    if (config.MAX_LIVE_DEMOS > 0 && (await countLiveDemos(db)) >= config.MAX_LIVE_DEMOS) {
      throw new HttpError(503, "demo_full", "The demo is full right now. Try again in a little while.");
    }
    const demo = generateDemo({ asOf: today() });
    // Reuse the visitor's user if they already have a session; otherwise an anonymous one.
    const current = await loadUser(db, req);
    const { orgId, userId } = await createOrgWithOwner(
      db,
      { name: demo.companyName, isDemo: true, expiresAt: new Date(Date.now() + DEMO_HOURS * 3_600_000) },
      current ? { userId: current.id } : { newUser: { displayName: "You", color: pickColor() } },
    );
    await loadDemo(db, orgId, demo);
    await reconcileOrg(db, orgId, demo.asOf);
    if (!current) await createSession(db, reply, userId, secure, 1);
    return reply.code(201).send({ orgId });
  });

  app.post("/api/orgs", { preHandler: requireUser(db) }, async (req, reply) => {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(120) }), req.body);
    const { orgId } = await createOrgWithOwner(db, { name, isDemo: false, expiresAt: null }, { userId: req.user!.id });
    return reply.code(201).send({ orgId });
  });

  app.post("/api/orgs/:orgId/invites", { preHandler: requireOrg(db) }, async (req, reply) => {
    const token = newToken();
    await createInvite(db, req.orgId!, req.user!.id, sha256(token), new Date(Date.now() + INVITE_DAYS * 86_400_000));
    return reply.code(201).send({ url: `${config.APP_ORIGIN}/join?token=${token}` });
  });

  // Joining doesn't require an account: a visitor without a session becomes a guest user,
  // which is how a demo shows two people editing together.
  app.post("/api/invites/accept", async (req, reply) => {
    const { token, displayName } = parse(
      z.object({ token: z.string().min(20).max(100), displayName: z.string().trim().min(1).max(80).optional() }),
      req.body,
    );
    const invite = await findLiveInvite(db, sha256(token));
    if (!invite) throw new HttpError(400, "invalid_invite", "That invite has expired.");
    let user = await loadUser(db, req);
    if (!user) {
      const created = await createGuestUser(db, displayName ?? "Teammate", pickColor());
      user = { id: created.id, displayName: created.display_name, color: created.color, email: null };
      await createSession(db, reply, user.id, secure, invite.orgExpires ? 1 : 30);
    }
    await addMember(db, invite.orgId, user.id);
    return { orgId: invite.orgId };
  });
}
