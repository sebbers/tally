# Tally

Read `docs/SPEC.md` (what to build) and `docs/ROADMAP.md` (phases and file ownership).

Agents write all of the code here. Hold it to the spec's correctness requirements (C1–C12):
each one has a test, and concurrency tests use real parallel connections against real Postgres.

## Never

- Read, open, search or copy from any other project on this machine. Everything here is
  written from scratch.
- Use floats for money. Amounts are integer cents (`bigint` in SQL, safe integers in TS).
- Flip an amount's sign anywhere except the Plaid importer (C2).
- Put SQL in route handlers. Queries live in `apps/api/src/db/queries/`.
- Use an ORM. Queries go through Kysely.
- Put business logic (matching, recurrence, payout checks, money math) anywhere but the
  pure functions in `packages/shared`.
- Use real company names, logos or people in demo data.
- Run a test without a time limit.

## Honesty

The README and docs say the code was written by coding agents and checked by tests and
reviewer agents, with the user setting the scope and making the product decisions. Never
say the user hand-wrote it.
