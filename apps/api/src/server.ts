import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/database.js";
import { migrate } from "./db/migrate.js";

const config = loadConfig();
await migrate(config.DATABASE_URL, (m) => console.log(m));
const pool = createPool(config.DATABASE_URL);
const app = await buildApp({ config, pool });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}

await app.listen({ port: config.PORT, host: config.HOST });
