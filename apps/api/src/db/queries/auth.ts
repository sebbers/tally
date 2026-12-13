/** Queries behind sign-in, the demo, companies and invites (routes/auth.ts). */
import { sql } from "kysely";
import type { Database } from "../database.js";

/** Store a login token's hash and queue its email, together. */
export async function createLoginToken(db: Database, email: string, tokenHash: Buffer, expiresAt: Date, link: string) {
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto("login_tokens")
      .values({ token_hash: tokenHash, email, expires_at: expiresAt, used_at: null })
      .execute();
    await tx
      .insertInto("outbox_emails")
      .values({ to_email: email, subject: "Your Tally sign-in link", body: link })
      .execute();
  });
}

/**
 * Redeem a login token and return the user id, creating the user on first sign-in.
 * Marking it used is one UPDATE, so a token works once even when two requests race.
 * Returns null for an unknown, expired or used token.
 */
export async function redeemLoginToken(db: Database, tokenHash: Buffer, color: string): Promise<string | null> {
  return db.transaction().execute(async (tx) => {
    const login = await tx
      .updateTable("login_tokens")
      .set({ used_at: new Date() })
      .where("token_hash", "=", tokenHash)
      .where("used_at", "is", null)
      .where("expires_at", ">", new Date())
      .returning("email")
      .executeTakeFirst();
    if (!login) return null;
    const existing = await tx.selectFrom("users").select("id").where("email", "=", login.email).executeTakeFirst();
    if (existing) return existing.id;
    const user = await tx
      .insertInto("users")
      .values({ email: login.email, display_name: login.email.split("@")[0]!.slice(0, 80), color })
      .returning("id")
      .executeTakeFirstOrThrow();
    return user.id;
  });
}

/** The user's companies, excluding expired demos. */
export async function listUserOrgs(db: Database, userId: string) {
  const rows = await db
    .selectFrom("memberships")
    .innerJoin("orgs", "orgs.id", "memberships.org_id")
    .select(["orgs.id", "orgs.name", "orgs.is_demo", "orgs.expires_at", "memberships.role"])
    .where("memberships.user_id", "=", userId)
    .where((eb) => eb.or([eb("orgs.expires_at", "is", null), eb("orgs.expires_at", ">", new Date())]))
    .orderBy("orgs.created_at", "desc")
    .execute();
  return rows.map((o) => ({ id: o.id, name: o.name, isDemo: o.is_demo, expiresAt: o.expires_at, role: o.role }));
}

/**
 * Create a company with its owner. With no existing user, an anonymous one is created.
 * Returns both ids.
 */
export async function createOrgWithOwner(
  db: Database,
  org: { name: string; isDemo: boolean; expiresAt: Date | null },
  owner: { userId: string } | { newUser: { displayName: string; color: string } },
): Promise<{ orgId: string; userId: string }> {
  return db.transaction().execute(async (tx) => {
    const o = await tx
      .insertInto("orgs")
      .values({ name: org.name, is_demo: org.isDemo, expires_at: org.expiresAt })
      .returning("id")
      .executeTakeFirstOrThrow();
    let userId: string;
    if ("userId" in owner) {
      userId = owner.userId;
    } else {
      const u = await tx
        .insertInto("users")
        .values({ email: null, display_name: owner.newUser.displayName, color: owner.newUser.color })
        .returning("id")
        .executeTakeFirstOrThrow();
      userId = u.id;
    }
    await tx.insertInto("memberships").values({ org_id: o.id, user_id: userId, role: "owner" }).execute();
    return { orgId: o.id, userId };
  });
}

export async function createInvite(db: Database, orgId: string, createdBy: string, tokenHash: Buffer, expiresAt: Date) {
  await db
    .insertInto("invites")
    .values({ token_hash: tokenHash, org_id: orgId, created_by: createdBy, expires_at: expiresAt })
    .execute();
}

/** A live invite's company, or null if the invite or its (demo) company has expired. */
export async function findLiveInvite(db: Database, tokenHash: Buffer) {
  const invite = await db
    .selectFrom("invites")
    .innerJoin("orgs", "orgs.id", "invites.org_id")
    .select(["invites.org_id", "orgs.expires_at"])
    .where("invites.token_hash", "=", tokenHash)
    .where("invites.expires_at", ">", new Date())
    .executeTakeFirst();
  if (!invite || (invite.expires_at && invite.expires_at < new Date())) return null;
  return { orgId: invite.org_id, orgExpires: invite.expires_at };
}

export async function createGuestUser(db: Database, displayName: string, color: string) {
  return db
    .insertInto("users")
    .values({ email: null, display_name: displayName, color })
    .returning(["id", "display_name", "color", "email"])
    .executeTakeFirstOrThrow();
}

export async function addMember(db: Database, orgId: string, userId: string) {
  await db
    .insertInto("memberships")
    .values({ org_id: orgId, user_id: userId, role: "member" })
    .onConflict((oc) => oc.columns(["org_id", "user_id"]).doNothing())
    .execute();
}

/** Delete expired demo companies, audit history included (see the audit_log trigger). */
export async function purgeExpiredDemos(db: Database): Promise<number> {
  return db.transaction().execute(async (tx) => {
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

/** Demo companies that haven't expired yet. */
export async function countLiveDemos(db: Database): Promise<number> {
  const row = await db
    .selectFrom("orgs")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("is_demo", "=", true)
    .where("expires_at", ">=", new Date())
    .executeTakeFirstOrThrow();
  return Number(row.n);
}
