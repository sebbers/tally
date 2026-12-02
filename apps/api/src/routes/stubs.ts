/**
 * Every v1 route, registered up front so the contract exists before the tracks start.
 * A track registers the real handler in its own routes file; the stub then steps aside.
 */
import type { FastifyInstance } from "fastify";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

export const V1_ROUTES: [Method, string, string][] = [
  // Track A: auth and companies
  ["POST", "/api/auth/magic-link", "Send a sign-in link"],
  ["POST", "/api/auth/verify", "Exchange a sign-in token for a session"],
  ["POST", "/api/auth/logout", "End the session"],
  ["GET", "/api/me", "Current user and companies"],
  ["POST", "/api/demo", "Create a private demo company (24 h)"],
  ["POST", "/api/orgs", "Create a company"],
  ["POST", "/api/orgs/:orgId/invites", "Create an invite link"],
  ["POST", "/api/invites/accept", "Join a company from an invite"],
  // Track B: importers
  ["GET", "/api/orgs/:orgId/connections", "List connections (never secrets)"],
  ["POST", "/api/orgs/:orgId/connections/plaid/link-token", "Start Plaid Link"],
  ["POST", "/api/orgs/:orgId/connections/plaid/exchange", "Finish Plaid Link"],
  ["POST", "/api/orgs/:orgId/connections/stripe", "Connect Stripe with a restricted key"],
  ["POST", "/api/orgs/:orgId/connections/:connectionId/sync", "Import now"],
  // Track C: reconciliation
  ["POST", "/api/orgs/:orgId/recon/run", "Run automatic matching"],
  ["GET", "/api/orgs/:orgId/recon/payouts", "Payouts with status, and unexpected deposits"],
  ["GET", "/api/orgs/:orgId/recon/payouts/:payoutId", "One payout: match, breakdown, check"],
  ["POST", "/api/orgs/:orgId/recon/matches", "Match by hand"],
  ["DELETE", "/api/orgs/:orgId/recon/matches/:matchId", "Unmatch"],
  ["POST", "/api/orgs/:orgId/recon/dismissals", "Dismiss an exception"],
  // Track E: read-only, for the exception queue
  ["GET", "/api/orgs/:orgId/recon/checks", "Payouts whose lines don't add up"],
  // Track D: transactions
  ["GET", "/api/orgs/:orgId/categories", "Categories"],
  ["GET", "/api/orgs/:orgId/accounts", "Bank and card accounts"],
  ["GET", "/api/orgs/:orgId/transactions", "Filtered, keyset-paginated list"],
  ["PATCH", "/api/orgs/:orgId/transactions/:transactionId", "Edit category or note (versioned)"],
  ["POST", "/api/orgs/:orgId/transactions/bulk", "Bulk edit, all or nothing"],
  // Phase 2
  ["GET", "/api/orgs/:orgId/recurring", "Recurring series"],
  ["GET", "/api/orgs/:orgId/reports/month", "Month-end report"],
  ["GET", "/api/orgs/:orgId/reports/month.csv", "Month-end report as CSV"],
  ["GET", "/api/orgs/:orgId/audit", "Audit trail for an object"],
  // Track G: a WebSocket. Over plain HTTP a member gets 404 too; see test/realtime.test.ts.
  ["GET", "/api/orgs/:orgId/live", "Live updates, presence and cursors (WebSocket)"],
];

/** Register a 501 for every v1 route that no track has registered yet. Call it last. */
export function registerStubs(app: FastifyInstance): void {
  for (const [method, url, summary] of V1_ROUTES) {
    if (app.hasRoute({ method, url })) continue;
    app.route({
      method,
      url,
      handler: async (_req, reply) =>
        reply.code(501).send({ error: "not_implemented", message: `${method} ${url}: ${summary}` }),
    });
  }
}
