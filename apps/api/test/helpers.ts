import { randomBytes } from "node:crypto";
import pg from "pg";
import { createDb, createPool, type Database } from "../src/db/database.js";
import { migrate } from "../src/db/migrate.js";

/** Admin connection used to create and drop the per-file test databases. */
export const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://localhost:5434/postgres";

export interface TestDb {
  url: string;
  pool: pg.Pool;
  db: Database;
  drop: () => Promise<void>;
}

/** A fresh, migrated database for one test file. */
export async function createTestDb(): Promise<TestDb> {
  const name = `tally_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  await migrate(url.toString());
  const pool = createPool(url.toString(), 20);
  return {
    url: url.toString(),
    pool,
    db: createDb(pool),
    drop: async () => {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}

/** Minimal org + connection + account + payout + deposit, for constraint tests. */
export async function seedBasics(db: Database) {
  const org = await db
    .insertInto("orgs")
    .values({ name: "Test Co", expires_at: null })
    .returning("id")
    .executeTakeFirstOrThrow();
  const conn = await db
    .insertInto("connections")
    .values({
      org_id: org.id,
      provider: "demo",
      secret_enc: null,
      cursor: null,
      external_id: "demo",
      last_synced_at: null,
      last_error: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("bank_accounts")
    .values({
      org_id: org.id,
      connection_id: conn.id,
      provider_account_id: "acct_1",
      name: "Checking",
      mask: "0001",
      type: "checking",
      currency: "USD",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { orgId: org.id, connectionId: conn.id, accountId: account.id };
}

import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

export async function createTestApp(t: TestDb): Promise<FastifyInstance> {
  return buildApp({ config: loadConfig({ NODE_ENV: "test", DATABASE_URL: t.url }), pool: t.pool });
}

/** The session cookie from a response, as a request header value. */
export function sessionCookie(res: LightMyRequestResponse): string {
  const c = res.cookies.find((x) => x.name === "tally_session");
  if (!c) throw new Error(`no session cookie (HTTP ${res.statusCode}: ${res.body})`);
  return `tally_session=${c.value}`;
}

/** Sign in through the real magic-link flow, reading the link from the outbox. */
export async function signIn(app: FastifyInstance, t: TestDb, email: string): Promise<string> {
  await app.inject({ method: "POST", url: "/api/auth/magic-link", payload: { email } });
  const mail = await t.db
    .selectFrom("outbox_emails")
    .select("body")
    .where("to_email", "=", email)
    .orderBy("id", "desc")
    .executeTakeFirstOrThrow();
  const token = new URL(mail.body).searchParams.get("token")!;
  const res = await app.inject({ method: "POST", url: "/api/auth/verify", payload: { token } });
  return sessionCookie(res);
}
