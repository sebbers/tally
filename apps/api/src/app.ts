import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import type { Config } from "./config.js";
import { createDb, type Database } from "./db/database.js";
import { HttpError, sendError } from "./http.js";
import { authRoutes } from "./routes/auth.js";
import { connectionsRoutes } from "./routes/connections.js";
import { realtimeRoutes } from "./realtime/plugin.js";
import { reconRoutes } from "./routes/recon.js";
import { recurringRoutes } from "./routes/recurring.js";
import { reportsRoutes } from "./routes/reports.js";
import { registerStubs } from "./routes/stubs.js";
import { registerWebApp } from "./static.js";
import { transactionsRoutes } from "./routes/transactions.js";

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

  // Set before the route plugins register, so they inherit it.
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    if (err instanceof HttpError) return sendError(reply, err);
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) app.log.error(err);
    void reply.code(status).send({
      error: status >= 500 ? "internal_error" : "bad_request",
      message: status >= 500 ? "Something went wrong." : err.message,
    });
  });

  // Each track registers its routes in its own file; stubs cover whatever isn't built yet.
  await app.register(authRoutes);
  await app.register(connectionsRoutes);
  await app.register(reconRoutes);
  await app.register(transactionsRoutes);
  await app.register(recurringRoutes);
  await app.register(reportsRoutes);
  await app.register(realtimeRoutes);
  await app.after();
  registerStubs(app);
  if (config.WEB_DIST_DIR) await registerWebApp(app, config.WEB_DIST_DIR);

  return app;
}
