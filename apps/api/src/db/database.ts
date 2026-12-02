import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import type { DB } from "./types.js";

// bigint (int8) arrives from node-postgres as a string. Money is bigint cents (C1), so parse
// it to a number, but refuse anything outside the safe-integer range rather than lose cents.
pg.types.setTypeParser(pg.types.builtins.INT8, (value: string) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`bigint ${value} is outside the safe integer range`);
  return n;
});
// Calendar dates stay ISO strings ("2026-11-17"). A Date object would shift with the time zone.
pg.types.setTypeParser(pg.types.builtins.DATE, (value: string) => value);

export type Database = Kysely<DB>;

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max });
}

export function createDb(pool: pg.Pool): Database {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}
