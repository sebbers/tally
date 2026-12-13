# Deploying the public demo (Fly.io + Neon)

One service on Fly.io serves the web app and the API from the same origin
(`apps/api/src/static.ts`, on when `WEB_DIST_DIR` is set). The database is a Neon Postgres
database. Visitors press "Try the demo company" and get their own private copy of Juniper Coffee
Roasters for 24 hours. No Plaid or Stripe keys are needed for the demo.

Nothing here has been deployed. The image was built and run locally (see "What was checked");
the Fly and Neon steps are for the owner to run.

## What gets deployed

| Piece | Where | Notes |
|---|---|---|
| `Dockerfile` | Fly builds it | Node 22 (Alpine). Builds the web app with Vite, installs runtime dependencies only, runs as `node`. About 340 MB. |
| `fly.toml` | Fly | One `shared-cpu-1x` machine with 512 MB in `sjc`. Stops when idle, starts on the next request. Health check `GET /healthz`. |
| Database | Neon | One database. Direct (non-pooled) connection string, TLS required. |

The server runs the TypeScript sources with `tsx` (the workspace packages export `.ts` files),
so `tsx` is a runtime dependency of `apps/api`. Migrations run when the server starts; they take
an advisory lock, so two starting machines don't race.

## Steps

1. **Database.** In the Neon console create a database (a new project, or a second database
   in an existing project) in US West. Copy the connection string with **connection pooling
   off** (no `-pooler` in the host): realtime editing holds a `LISTEN` connection and the
   migrator takes a session advisory lock, and neither works through a transaction pooler.
   Use `sslmode=verify-full`.

2. **Create the Fly app without deploying**, from the repository root:

   ```sh
   fly launch --no-deploy --copy-config --name sebbers-tally --region sjc
   ```

   Decline any offer to add Postgres or Redis. If you pick another name, change `app` and
   `APP_ORIGIN` in `fly.toml`.

3. **Secrets.** Never in `fly.toml` or the repository.

   ```sh
   fly secrets set DATABASE_URL='postgresql://USER:PASSWORD@ep-xxxx.us-west-2.aws.neon.tech/neondb?sslmode=verify-full'
   fly secrets set ENCRYPTION_KEY="$(openssl rand -base64 32)"
   ```

   `ENCRYPTION_KEY` encrypts Plaid and Stripe secrets at rest (C10). The server refuses to
   start in production without a real one.

4. **Deploy one machine:**

   ```sh
   fly deploy --ha=false
   ```

5. **Check it.**

   ```sh
   curl https://sebbers-tally.fly.dev/healthz     # {"status":"ok"}
   fly status
   fly logs
   ```

   Open the site, start the demo, open Reconcile and an exception, categorize a few
   transactions, and open the same company in a second browser to see live edits.

6. Put the URL on the README's "Live demo" line.

## Settings

Set in `fly.toml`: `NODE_ENV=production` (secure cookies), `HOST`/`PORT`, `APP_ORIGIN`
(invite links), `WEB_DIST_DIR`, `TRUST_PROXY=true` (Fly terminates TLS) and
`MAX_LIVE_DEMOS=20`.

Secrets: `DATABASE_URL`, `ENCRYPTION_KEY`. Optional: `PLAID_CLIENT_ID`, `PLAID_SECRET` (without
them the Plaid routes answer 503 and the demo is unaffected).

## Storage

A demo company is about 26 MB in Postgres (about 49,000 transactions plus indexes; measured
locally). Expired demos (24 hours) are deleted when the server starts, every hour while it runs, and
whenever someone starts a new one. The machine stops when idle, so an expired demo can sit until
the next visit wakes it.
`MAX_LIVE_DEMOS` caps how many are alive at once; past it, visitors see "The demo is full right
now". At 20 the database stays near 550 MB (the schema adds about 10 MB). Check Neon's current free-plan storage cap and set
the number to fit under it.

## Cost

Prices change; check [Fly's pricing](https://fly.io/docs/about/pricing/) and
[Neon's pricing](https://neon.com/pricing).

- **Fly:** one `shared-cpu-1x` machine with 512 MB, billed per second while running, plus a
  small charge for the stopped machine's root filesystem. With auto-stop and light traffic,
  roughly $0–3 a month; about $3–4 a month if it never stopped.
- **Neon:** the free plan, if the demo fits its storage cap. The database suspends when idle.

## Tearing it down

```sh
fly apps destroy sebbers-tally
```

Then delete the Neon database and remove the "Live demo" line from the README.

## What was checked

Locally, against a throwaway database:

- `docker build` succeeds. The container runs as `node` with a read-only root filesystem,
  512 MB and one CPU, migrates an empty database and answers `/healthz`.
- `/` and client-side routes such as `/transactions` return the web app; fingerprinted assets
  are cached as immutable; unknown `/api` paths stay JSON 404s.
- `POST /api/demo` creates a demo in about 3 seconds; transactions, payouts and the month
  report answer for it; with `MAX_LIVE_DEMOS=2` the third demo gets 503 `demo_full`.

Not checked, because nothing was deployed: `fly.toml` against Fly, a real Neon connection,
WebSockets through Fly's proxy, and cold-start time on Fly.
