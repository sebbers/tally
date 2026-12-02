/**
 * Track A: sign-in, the demo, companies and invites.
 */
import { generateDemo } from "@tally/demo";
import { sql } from "kysely";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createSession, endSession, loadUser, newToken, pickColor, requireOrg, requireUser, sha256 } from "../auth.js";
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
    await db.transaction().execute(async (tx) => {
      await tx
        .insertInto("login_tokens")
        .values({
          token_hash: sha256(token),
          email,
          expires_at: new Date(Date.now() + LOGIN_MINUTES * 60_000),
          used_at: null,
        })
        .execute();
      // Dev and tests read the outbox; production sends it (Phase 3).
      await tx
        .insertInto("outbox_emails")
        .values({
          to_email: email,
          subject: "Your Tally sign-in link",
          body: `${config.APP_ORIGIN}/signin?token=${token}`,
        })
        .execute();
    });
    // Same answer whether or not the email has an account.
    return reply.code(202).send({ status: "sent" });
  });

  app.post("/api/auth/verify", async (req, reply) => {
    const { token } = parse(z.object({ token: z.string().min(20).max(100) }), req.body);
    const userId = await db.transaction().execute(async (tx) => {
      // Mark used atomically: a token can be redeemed once, even by two requests at once.
      const login = await tx
        .updateTable("login_tokens")
        .set({ used_at: new Date() })
        .where("token_hash", "=", sha256(token))
        .where("used_at", "is", null)
        .where("expires_at", ">", new Date())
        .returning("email")
        .executeTakeFirst();
      if (!login) throw new HttpError(400, "invalid_token", "That sign-in link has expired or was already used.");
      const existing = await tx.selectFrom("users").select("id").where("email", "=", login.email).executeTakeFirst();
      if (existing) return existing.id;
      const user = await tx
        .insertInto("users")
        .values({ email: login.email, display_name: login.email.split("@")[0]!.slice(0, 80), color: pickColor() })
        .returning("id")
        .executeTakeFirstOrThrow();
      return user.id;
    });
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
    const orgs = await db
      .selectFrom("memberships")
      .innerJoin("orgs", "orgs.id", "memberships.org_id")
      .select(["orgs.id", "orgs.name", "orgs.is_demo", "orgs.expires_at", "memberships.role"])
      .where("memberships.user_id", "=", user.id)
      .where((eb) => eb.or([eb("orgs.expires_at", "is", null), eb("orgs.expires_at", ">", new Date())]))
      .orderBy("orgs.created_at", "desc")
      .execute();
    return {
      user,
      orgs: orgs.map((o) => ({ id: o.id, name: o.name, isDemo: o.is_demo, expiresAt: o.expires_at, role: o.role })),
    };
  });

  app.post("/api/demo", async (req, reply) => {
    await purgeExpiredDemos(app);
    const demo = generateDemo({ asOf: today() });
    const { orgId, userId } = await db.transaction().execute(async (tx) => {
      const org = await tx
        .insertInto("orgs")
        .values({ name: demo.companyName, is_demo: true, expires_at: new Date(Date.now() + DEMO_HOURS * 3_600_000) })
        .returning("id")
        .executeTakeFirstOrThrow();
      // Reuse the visitor's user if they already have a session; otherwise an anonymous one.
      const current = await loadUser(tx, req);
      let userId: string;
      if (current) {
        userId = current.id;
      } else {
        const created = await tx
          .insertInto("users")
          .values({ email: null, display_name: "You", color: pickColor() })
          .returning("id")
          .executeTakeFirstOrThrow();
        userId = created.id;
      }
      await tx.insertInto("memberships").values({ org_id: org.id, user_id: userId, role: "owner" }).execute();
      return { orgId: org.id, userId };
    });
    await loadDemo(db, orgId, demo);
    await reconcileOrg(db, orgId, demo.asOf);
    if (!(await loadUser(db, req))) await createSession(db, reply, userId, secure, 1);
    return reply.code(201).send({ orgId });
  });

  app.post("/api/orgs", { preHandler: requireUser(db) }, async (req, reply) => {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(120) }), req.body);
    const org = await db.transaction().execute(async (tx) => {
      const o = await tx
        .insertInto("orgs")
        .values({ name, expires_at: null })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tx.insertInto("memberships").values({ org_id: o.id, user_id: req.user!.id, role: "owner" }).execute();
      return o;
    });
    return reply.code(201).send({ orgId: org.id });
  });

  app.post("/api/orgs/:orgId/invites", { preHandler: requireOrg(db) }, async (req, reply) => {
    const token = newToken();
    await db
      .insertInto("invites")
      .values({
        token_hash: sha256(token),
        org_id: req.orgId!,
        created_by: req.user!.id,
        expires_at: new Date(Date.now() + INVITE_DAYS * 86_400_000),
      })
      .execute();
    return reply.code(201).send({ url: `${config.APP_ORIGIN}/join?token=${token}` });
  });

  // Joining doesn't require an account: a visitor without a session becomes a guest user,
  // which is how a demo shows two people editing together.
  app.post("/api/invites/accept", async (req, reply) => {
    const { token, displayName } = parse(
      z.object({ token: z.string().min(20).max(100), displayName: z.string().trim().min(1).max(80).optional() }),
      req.body,
    );
    const invite = await db
      .selectFrom("invites")
      .innerJoin("orgs", "orgs.id", "invites.org_id")
      .select(["invites.org_id", "orgs.expires_at"])
      .where("invites.token_hash", "=", sha256(token))
      .where("invites.expires_at", ">", new Date())
      .executeTakeFirst();
    if (!invite || (invite.expires_at && invite.expires_at < new Date())) {
      throw new HttpError(400, "invalid_invite", "That invite has expired.");
    }
    let user = await loadUser(db, req);
    if (!user) {
      const created = await db
        .insertInto("users")
        .values({ email: null, display_name: displayName ?? "Teammate", color: pickColor() })
        .returning(["id", "display_name", "color", "email"])
        .executeTakeFirstOrThrow();
      user = { id: created.id, displayName: created.display_name, color: created.color, email: null };
      await createSession(db, reply, user.id, secure, invite.expires_at ? 1 : 30);
    }
    await db
      .insertInto("memberships")
      .values({ org_id: invite.org_id, user_id: user.id, role: "member" })
      .onConflict((oc) => oc.columns(["org_id", "user_id"]).doNothing())
      .execute();
    return { orgId: invite.org_id };
  });
}

/** Delete expired demo companies, audit history included (see the audit_log trigger). */
export async function purgeExpiredDemos(app: FastifyInstance): Promise<number> {
  return app.db.transaction().execute(async (tx) => {
    await sql`set local tally.purging_org = 'on'`.execute(tx);
    const gone = await tx
      .deleteFrom("orgs")
      .where("is_demo", "=", true)
      .where("expires_at", "<", new Date())
      .returning("id")
      .execute();
    return gone.length;
  });
}
