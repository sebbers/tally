/**
 * Track F: recurring charges. The handler calls the service; no SQL here. requireOrg makes a
 * non-member's request 404 (C9).
 */
import type { FastifyInstance } from "fastify";
import { requireOrg } from "../auth.js";
import { serverToday } from "../services/recon.js";
import { listRecurring } from "../services/recurring.js";

export async function recurringRoutes(app: FastifyInstance) {
  const { db } = app;
  app.get("/api/orgs/:orgId/recurring", { preHandler: requireOrg(db) }, async (req) => {
    return listRecurring(db, req.orgId!, serverToday());
  });
}
