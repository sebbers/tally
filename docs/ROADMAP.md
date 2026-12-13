# Roadmap

Built by coding agents in phases. The foundation goes first, alone. After that, tracks that
don't share files can run in parallel, with a reviewer after every round.

## Phase 0: Foundation
- npm workspaces, TypeScript project references, ESLint, Prettier, Vitest, CI.
- `packages/shared`: money helpers (C1), the business-day calendar, zod schemas for every
  v1 route, and the pure reconciliation, payout-check and recurrence functions with tests.
- `packages/demo`: the deterministic demo generator (Juniper Coffee Roasters, 18 months,
  about 50,000 transactions, planted problems listed in `packages/demo/README.md`).
- `apps/api`: Fastify app, config, Kysely database with migrations for the full data
  model, health route, and stubs (501) for every other v1 route.
- `apps/web`: Vite + React shell with routing and the layout.
- Exit: `npm test` is green, migrations apply to an empty Postgres 17, and the demo
  generator's output reconciles to the expected planted exceptions.

## Phase 1: Core (parallel tracks)
| Track | Owns | Delivers |
|---|---|---|
| A. Auth and companies | `apps/api/src/routes/{auth,orgs,demo}.ts`, `apps/api/src/db/queries/{users,orgs}.ts` | Magic links, sessions, demo companies with 24 h expiry, invites, isolation tests (C9) |
| B. Importers | `apps/api/src/importers/` | Demo loader, Plaid sync (C2–C4), Stripe payouts and balance transactions (C3), encrypted secrets (C10) |
| C. Reconciliation API | `apps/api/src/routes/recon.ts`, `apps/api/src/db/queries/recon.ts` | Run matching, list payouts and exceptions, payout breakdown, manual match / unmatch / dismiss with audit (C5, C6, C8) |
| D. Transactions | `apps/api/src/routes/transactions.ts`, `apps/web/src/transactions/` | Keyset-paginated filtered list, edit and bulk edit with versions (C7, C8), the virtualized keyboard table (C12) |

## Phase 2: Product
| Track | Owns | Delivers |
|---|---|---|
| E. Reconcile UI | `apps/web/src/recon/` | Payout list, exception queue, match drawer that explains each match, payout breakdown |
| F. Recurring | `apps/api/src/routes/recurring.ts`, `apps/web/src/recurring/` | Series list, price-increase and duplicate flags, timeline per merchant |
| G. Realtime | `apps/api/src/realtime/`, `apps/web/src/realtime/` | Presence, selected-row cursors, live edits (C11) |
| H. Reports | `apps/api/src/routes/reports.ts`, `apps/web/src/reports/` | Month-end report and CSV export |

## Phase 3: Proof and deploy
- Playwright: demo → reconcile an exception → categorize in bulk → second browser sees it
  live; the C12 performance check.
- Fly.io deploy, a README with the live link and a short design write-up.
- Guided tour of the demo (`apps/web/src/tour/`): nine steps over the planted problems,
  found by `data-tour` attributes on the pages; a step whose element is missing is skipped.
