# Tally: spec

Tally shows a small business where its money went and whether it all adds up. It connects a
bank account and a Stripe account, matches every Stripe payout to the bank deposit it became,
explains each payout line by line, finds recurring charges and price increases, and lets a
team categorize transactions together in real time.

The live demo opens a seeded company (a fictional coffee roaster, 18 months of history,
about 50,000 transactions, and a handful of planted problems) with no sign-up.

## Users and the main flows

1. **Try the demo.** One click creates a private copy of the demo company that lasts 24
   hours. An "Invite a teammate" link opens the same company in another browser as a
   second person, to show live collaboration.
2. **Sign in** with a magic link (email). Create a company, then connect accounts.
3. **Connect a bank** through Plaid Link (sandbox in the demo), and **connect Stripe**
   with a restricted read-only key (test mode in the demo).
4. **Reconcile.** The reconciliation page lists every payout with its status: matched,
   missing deposit, amount mismatch, failed, or in transit. It also lists deposits that
   look like Stripe deposits but match no payout. Each match shows why it matched. A person
   can match, unmatch or dismiss by hand, and every action is audited.
5. **Explain a payout.** For each payout, list its charges, refunds, fees, disputes and
   adjustments, and check that they add up to the payout amount.
6. **Transactions.** A table of every transaction. It is virtualized, keyboard-driven
   (j/k, x to select, c to categorize, / to filter), and supports bulk categorizing,
   notes, filters and search, with optimistic updates.
7. **Recurring.** Recurring charges grouped by merchant, with cadence, typical amount,
   next expected date, and flags for price increases and duplicate charges.
8. **Month-end report.** Cash in and out by category, Stripe gross vs net vs deposited,
   and the unreconciled items, with CSV export.
9. **Together.** Everyone in the company sees who else is there, which rows they have
   selected, and their edits as they happen.

## Correctness requirements

Each requirement has at least one test that fails if it's broken. Tests that involve
concurrency use real parallel connections against real Postgres.

- **C1. Money is integer cents.** Amounts are `bigint` cents in Postgres and integer
  numbers in TypeScript and JSON (checked to be safe integers). Never floats, never
  decimal strings. Every amount carries its currency, and amounts in different currencies
  are never added together.
- **C2. One sign convention.** Inside Tally a positive amount is money **in** and a
  negative amount is money **out**. Plaid reports outflows as positive, so the Plaid
  importer flips the sign, and that's the only place a sign is flipped. Stripe amounts are
  already money-in positive.
- **C3. Imports are idempotent.** Running any import again, or two at once, never
  duplicates a row. Provider IDs are unique per company and writes are upserts. Plaid
  `removed` transactions are deleted. When a pending transaction posts, the posted row
  replaces the pending one (Plaid's `pending_transaction_id`) and keeps its category,
  note and match. Two syncs of one connection at the same time are serialized with an
  advisory lock.
- **C4. Plaid sync follows the cursor protocol.** Page through `/transactions/sync` until
  `has_more` is false, and commit the new cursor in the same database transaction as the
  page's rows. If Plaid reports a mutation during pagination, restart from the cursor of
  the last committed page.
- **C5. Matching is one-to-one, deterministic and explainable.** A payout matches at most
  one deposit and a deposit at most one payout. Unique constraints enforce this, so two
  people matching at once can't break it. The same inputs always give the same matches,
  and every match records its rule, score and date difference.
- **C6. Payouts add up.** The net amounts of a payout's balance transactions add up to the
  payout amount exactly. If they don't, the payout is flagged and nothing is rounded away.
- **C7. No silent overwrites.** Edits to a transaction carry its `version`. A stale
  version gets HTTP 409 and the client refetches. Bulk edits are all-or-nothing.
- **C8. Everything is audited.** Every categorization, note, match, unmatch and dismissal
  writes an append-only audit row with the actor, before and after, in the same database
  transaction as the change.
- **C9. Companies are isolated.** Every query is scoped by company. Asking for another
  company's object returns 404, and a test tries each route across companies.
- **C10. Secrets are encrypted.** Plaid access tokens and Stripe keys are encrypted at rest
  (AES-256-GCM, key from the environment), never logged, and never sent to the browser.
- **C11. Live edits converge.** Changes are broadcast over WebSocket after the database
  commits, with the row's new version. Clients ignore events older than what they already
  have, so every open browser ends up showing the same data.
- **C12. The table stays fast.** With 50,000 transactions, the first page renders in under
  1 s, scrolling stays smooth, and filtering returns in under 150 ms on the server. This is
  checked in a Playwright test against the seeded demo.

## Reconciliation rules

Each Stripe payout (status `paid`) is matched to a bank deposit:

1. **Candidates** are unmatched inflows in the company's bank accounts with the same
   currency and the exact amount, posted from 1 business day before `arrival_date` to 4
   business days after it.
2. **Score.** The smaller the date difference the better, plus a bonus when the
   description looks like a Stripe deposit (`/stripe/i`). Ties go to the earliest posted
   date, then the lowest id, so the result is the same every time.
3. **Assignment.** Payouts are processed in `arrival_date`, then id, order, and each takes
   its best remaining candidate (greedy, stable).
4. **Exceptions.**
   - *Missing deposit*: paid, more than 4 business days past arrival, and no match.
   - *Amount mismatch*: no exact match, but an unmatched Stripe-looking deposit within the
     window differs by less than 5% or $50. The difference is shown.
   - *Failed or canceled*: no deposit expected. If a deposit was already matched, a
     reversal is expected.
   - *Unexpected deposit*: a Stripe-looking inflow with no payout.
   - *In transit*: not yet due.
5. **Manual.** Match (any payout to any deposit, with a required note when amounts
   differ), unmatch, and dismiss an exception with a reason. Automatic matching never
   undoes manual work.

Business days skip weekends and the Federal Reserve's bank holidays, computed from the Fed's
rules (a Sunday holiday moves to Monday; a Saturday holiday is not moved).

## Recurring charges

Group outflows by merchant key: Plaid's `merchant_name` when present, otherwise the
description lowercased with digits, store numbers, card suffixes and date fragments
removed. A group is recurring when it has at least 3 charges (2 for yearly) whose
intervals fit one cadence (weekly 7±2 days, every two weeks 14±3, monthly 30±5,
quarterly 91±10, yearly 365±20) and whose amounts are stable (each within 35% of the
median, which allows for bills like utilities). For each series show cadence, typical amount (median), last amount, next
expected date, a **price increase** flag (the earlier charges were a fixed price, all within
2% of each other, and the last charge is at least 2% and $1 above it, so variable bills
such as utilities are never flagged), and a **possible duplicate** flag (two charges in one cycle
within 3 days of each other).

## Architecture

```
apps/web      React + Vite + TypeScript. TanStack Query, TanStack Virtual, React Router.
apps/api      Fastify + TypeScript. Kysely over node-postgres (typed SQL, no ORM).
              zod schemas validate every request and response. WebSocket via @fastify/websocket.
packages/shared   zod schemas and types shared by api and web, money helpers,
                  business-day calendar, matching and recurrence logic (pure functions).
packages/demo     The deterministic demo-company generator.
```

- **Pure core.** Matching, payout breakdown checks, recurrence detection and money helpers
  are pure functions in `packages/shared`, tested without a database. The api loads rows,
  calls them and writes the results.
- **Database.** Postgres 17. Migrations are plain SQL files run in order by a small
  migration runner. The schema enforces C3 and C5 with unique constraints.
- **Auth.** Magic-link email (an outbox table in dev and tests, Resend in production).
  HttpOnly session cookie. Demo companies are created anonymously and expire after 24 h.
- **Sync.** Imports run inside the request that starts them, under a per-connection
  advisory lock. Background scheduling comes later, if ever.
- **Realtime.** One WebSocket per open tab, subscribed to the company. The server
  publishes after commit, through Postgres `LISTEN/NOTIFY`, so it works with more than one
  api instance.

## Data model (summary)

`orgs`, `users`, `memberships`, `sessions`, `login_tokens`, `invites`, `connections`
(provider, encrypted secret, cursor), `bank_accounts`, `transactions` (signed
`amount_cents`, `version`, category, note, pending), `categories`, `stripe_payouts`,
`stripe_balance_txns`, `matches` (unique payout, unique transaction), `dismissals`,
`recurring_series`, `audit_log`. All tables except `users` carry `org_id`.

## Out of scope for v1

Accounting exports (QuickBooks, Xero), multiple currencies in one report, forecasting,
bill pay, mobile layouts beyond "usable", and any real (non-sandbox) bank connection in the
public demo.
