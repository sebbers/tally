/**
 * Track H: the month-end report, its CSV export, and the audit trail for one object.
 * Handlers validate input and call services; no SQL here. Every route runs requireOrg, so a
 * non-member gets 404 (C9).
 */
import { isYearMonth } from "@tally/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireOrg } from "../auth.js";
import { notFound, parse, uuid } from "../http.js";
import { serverToday } from "../services/recon.js";
import { AUDIT_ENTITIES, auditFor, defaultMonth, monthCsv, monthReport } from "../services/reports.js";

const month = z.string().refine(isYearMonth, "expected YYYY-MM");

const reportQuery = z.object({
  month: month.optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, "expected a 3-letter currency code")
    .optional(),
});

const csvQuery = z.object({ month });

const auditQuery = z.object({
  entity: z.enum(AUDIT_ENTITIES),
  entityId: z.string(),
});

export async function reportsRoutes(app: FastifyInstance) {
  const { db } = app;
  const guard = { preHandler: requireOrg(db) };

  app.get("/api/orgs/:orgId/reports/month", guard, async (req) => {
    const q = parse(reportQuery, req.query);
    const today = serverToday();
    const m = q.month ?? (await defaultMonth(db, req.orgId!, today));
    return monthReport(db, req.orgId!, m, today, q.currency);
  });

  app.get("/api/orgs/:orgId/reports/month.csv", guard, async (req, reply) => {
    const q = parse(csvQuery, req.query);
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="tally-transactions-${q.month}.csv"`)
      .header("cache-control", "private, no-store")
      .send(monthCsv(db, req.orgId!, q.month));
  });

  app.get("/api/orgs/:orgId/audit", guard, async (req) => {
    const q = parse(auditQuery, req.query);
    // An id that isn't a uuid can't name anything here: 404, like any other unknown id.
    if (!uuid.safeParse(q.entityId).success) throw notFound("Not found.");
    return auditFor(db, req.orgId!, q.entity, q.entityId);
  });
}
