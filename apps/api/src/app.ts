import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import type { Config } from "./config.js";
import { createDb, type Database } from "./db/database.js";
import { registerStubs } from "./routes/stubs.js";

declare module "fastify" {
  interface FastifyInstance {
    db: Database;
    config: Config;
  }
}

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
}

export async function buildApp({ config, pool }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      config.NODE_ENV === "test"
        ? false
        : { level: "info", redact: ["req.headers.cookie", "req.headers.authorization"] },
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 256 * 1024,
  });
  app.decorate("db", createDb(pool));
  app.decorate("config", config);
  await app.register(cookie);

  app.get("/healthz", async () => {
    await pool.query("select 1");
    return { status: "ok" };
  });

  registerStubs(app);

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) app.log.error(err);
    void reply.code(status).send({
      error: status >= 500 ? "internal_error" : "bad_request",
      message: status >= 500 ? "Something went wrong." : err.message,
    });
  });

  return app;
}
