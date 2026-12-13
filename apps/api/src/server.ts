import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/database.js";
import { purgeExpiredDemos } from "./db/queries/auth.js";
import { migrate } from "./db/migrate.js";

const config = loadConfig();
await migrate(config.DATABASE_URL, (m) => console.log(m));
const pool = createPool(config.DATABASE_URL);
const app = await buildApp({ config, pool });

// Expired demo companies go at start-up and hourly, not only when someone starts a new demo.
const purge = () =>
  purgeExpiredDemos(app.db).then(
    (n) => n > 0 && app.log.info({ purged: n }, "purged expired demos"),
    (err: unknown) => app.log.warn({ err }, "demo purge failed"),
  );
await purge();
const purgeTimer = setInterval(() => void purge(), 3_600_000);
purgeTimer.unref();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(purgeTimer);
    void app
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

await app.listen({ port: config.PORT, host: config.HOST });
