/**
 * Sessions and company access.
 *
 * A session is a random token in an HttpOnly cookie; only its SHA-256 is stored. Every
 * company-scoped route runs `requireOrg`, which returns 404 (never 403) for a company the
 * user isn't a member of, so ids can't be probed (C9).
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Database } from "./db/database.js";
import { HttpError, notFound, uuid } from "./http.js";

export const SESSION_COOKIE = "tally_session";
const SESSION_DAYS = 30;

export interface AuthUser {
  id: string;
  displayName: string;
  color: string;
  email: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthUser;
    orgId?: string;
  }
}

export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest();
export const newToken = () => randomBytes(32).toString("base64url");

export async function createSession(
  db: Database,
  reply: FastifyReply,
  userId: string,
  secure: boolean,
  days = SESSION_DAYS,
) {
  const token = newToken();
  const expires = new Date(Date.now() + days * 86_400_000);
  await db
    .insertInto("sessions")
    .values({ token_hash: sha256(token), user_id: userId, expires_at: expires })
    .execute();
  void reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    expires,
  });
}

export async function endSession(db: Database, req: FastifyRequest, reply: FastifyReply) {
  const token = req.cookies[SESSION_COOKIE];
  if (token) await db.deleteFrom("sessions").where("token_hash", "=", sha256(token)).execute();
  void reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

export async function loadUser(db: Database, req: FastifyRequest): Promise<AuthUser | null> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return null;
  const row = await db
    .selectFrom("sessions")
    .innerJoin("users", "users.id", "sessions.user_id")
    .select(["users.id", "users.display_name", "users.color", "users.email"])
    .where("sessions.token_hash", "=", sha256(token))
    .where("sessions.expires_at", ">", new Date())
    .executeTakeFirst();
  return row ? { id: row.id, displayName: row.display_name, color: row.color, email: row.email } : null;
}

/** preHandler: 401 without a valid session. */
export function requireUser(db: Database) {
  return async (req: FastifyRequest) => {
    const user = await loadUser(db, req);
    if (!user) throw new HttpError(401, "unauthenticated", "Sign in first.");
    req.user = user;
  };
}

/** preHandler for /api/orgs/:orgId/...: the user must be a member, and a demo must not be expired. */
export function requireOrg(db: Database) {
  const userCheck = requireUser(db);
  return async (req: FastifyRequest) => {
    await userCheck(req);
    const { orgId } = req.params as { orgId?: string };
    if (!orgId || !uuid.safeParse(orgId).success) throw notFound("Company not found.");
    const member = await db
      .selectFrom("memberships")
      .innerJoin("orgs", "orgs.id", "memberships.org_id")
      .select(["orgs.id", "orgs.expires_at"])
      .where("memberships.org_id", "=", orgId)
      .where("memberships.user_id", "=", req.user!.id)
      .executeTakeFirst();
    if (!member || (member.expires_at && member.expires_at < new Date())) throw notFound("Company not found.");
    req.orgId = orgId;
  };
}

const COLORS = ["#3b5bdb", "#e8590c", "#2b8a3e", "#ae3ec9", "#0c8599", "#c2255c", "#5f3dc4", "#e67700"];
export const pickColor = () => COLORS[randomBytes(1)[0]! % COLORS.length]!;
