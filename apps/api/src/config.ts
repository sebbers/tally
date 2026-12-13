import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().url().default("postgres://localhost:5434/tally"),
  PORT: z.coerce.number().int().positive().default(8180),
  HOST: z.string().default("127.0.0.1"),
  APP_ORIGIN: z.string().url().default("http://localhost:5190"),
  /** 32 bytes, base64. Encrypts Plaid and Stripe secrets at rest (C10). */
  ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "ENCRYPTION_KEY must be 32 bytes, base64-encoded")
    .default(Buffer.alloc(32, 7).toString("base64")),
  /** Plaid (optional). Without both keys the Plaid routes answer 503 plaid_not_configured. */
  PLAID_CLIENT_ID: z
    .string()
    .optional()
    .transform((v) => v || undefined),
  PLAID_SECRET: z
    .string()
    .optional()
    .transform((v) => v || undefined),
  PLAID_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // z.coerce.boolean() would read the string "false" as true, so parse it explicitly.
  TRUST_PROXY: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** The built web app (apps/web/dist). When set, the API also serves it, for a one-service deploy. */
  WEB_DIST_DIR: z
    .string()
    .optional()
    .transform((v) => v || undefined),
  /** Most demo companies alive at once (0 = no limit). One demo is about 25 MB of Postgres. */
  MAX_LIVE_DEMOS: z.coerce.number().int().min(0).default(0),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = schema.parse(env);
  if (config.NODE_ENV === "production" && config.ENCRYPTION_KEY === Buffer.alloc(32, 7).toString("base64")) {
    throw new Error("Set a real ENCRYPTION_KEY in production");
  }
  return config;
}
