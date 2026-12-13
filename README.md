# Tally

Know where a small business's money went, and that it all adds up.

**Live demo:** https://sebbers-tally.fly.dev (each visitor gets a private demo business with sample data; demos expire after 24 hours)

A nine-step guided tour starts on your first visit to the demo and walks through the planted problems; replay it any time from **Take the tour** in the sidebar.

Tally connects a bank account (Plaid) and a Stripe account, matches every Stripe payout to
the bank deposit it became, explains each payout line by line, finds recurring charges and
price increases, and lets a team categorize transactions together in real time.

> **Status: Phase 0 (foundation).** The reconciliation, payout-check and recurrence logic,
> the demo company and the database schema are built and tested. The API routes and the UI
> come next. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Why this exists

Built from scratch, based on problems I've solved at work. At Digital Anarchy I built the store and billing platform behind the company's online sales, taking payments through Stripe, PayPal and Braintree, and the admin dashboards and sales exports its operations and accounting teams use. That platform runs on Node.js, Express and MongoDB. Tally was a chance to go deeper on reconciliation and payout correctness on a different stack, Fastify, Kysely and PostgreSQL, with the database enforcing one match per deposit.

## What's hard about it

- **Matching payouts to deposits** without double-matching. Two payouts can share an amount,
  deposits post a day or two late, holidays shift everything, and people match by hand while
  the automatic matcher runs. The matcher is pure and deterministic, and the database enforces
  one-to-one with unique constraints. A test races two matches for one deposit against real
  Postgres.
- **Payouts that don't add up.** Every payout is checked: its charges, refunds, fees and
  disputes must add up to the deposit exactly, to the cent.
- **Money that never touches a float.** Amounts are integer cents end to end, `bigint` in
  Postgres. The database driver refuses any value that would lose a cent, and lint bans
  `parseFloat` and `toFixed`.
- **One sign convention.** Plaid reports money out as positive. Tally flips it once, in the
  importer, and nowhere else.

The full list of correctness requirements (C1–C12) is in [docs/SPEC.md](docs/SPEC.md).
Each one has a test.

## The demo company

Juniper Coffee Roasters, a fictional roaster: 18 months, about 49,000 transactions, daily
Stripe payouts, and planted problems for Tally to find: a missing deposit, a short deposit,
a failed payout, a stray deposit, a payout that doesn't add up, two price increases and a
duplicate charge. See [packages/demo/README.md](packages/demo/README.md).

## Layout

```
packages/shared   Money, business-day calendar, matching, payout checks, recurrence (pure, tested)
packages/demo     Deterministic demo-company generator
apps/api          Fastify + Kysely + Postgres 17
apps/web          React + Vite
```

## Develop

```console
docker compose up -d          # or any Postgres 17 on port 5434
npm install
npm test                      # unit tests, and API tests against throwaway databases
npm run dev:api               # http://127.0.0.1:8180
npm run dev:web               # http://localhost:5190
```

## How it's built

Written by coding agents (Claude Code) and checked by its test suite. Sebastian
Roeder set the scope and made the product decisions.
