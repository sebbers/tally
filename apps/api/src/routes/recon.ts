/**
 * Track C: reconciliation routes. Handlers validate input and call services; no SQL here.
 * Every route runs requireOrg, so a non-member gets 404 (C9), and every id in the URL or body
 * is looked up within the org, so another company's id is 404 too.
 */
import { PAYOUT_STATUSES, type PayoutStatus } from "@tally/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireOrg } from "../auth.js";
import { notFound, parse, uuid } from "../http.js";
import {
  createDismissal,
  createManualMatch,
  deleteMatch,
  getPayoutDetail,
  listPayoutStatuses,
  serverToday,
} from "../services/recon.js";
import { reconcileOrg } from "../services/reconcile.js";

const statusList = z
  .string()
  .optional()
  .transform((s) =>
    s
      ? s
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      : [],
  )
  .pipe(z.array(z.enum(PAYOUT_STATUSES as [PayoutStatus, ...PayoutStatus[]])));

const matchBody = z.object({
  payoutId: uuid,
  transactionId: uuid,
  note: z.string().trim().max(500).nullish(),
});

const dismissalBody = z.object({
  entity: z.enum(["payout", "transaction"]),
  entityId: uuid,
  reason: z.string().trim().min(1, "A reason is required.").max(300),
});

/** An id from the URL: not a uuid means it can't exist, so 404 rather than 400. */
function idParam(req: { params: unknown }, name: string, what: string): string {
  const value = (req.params as Record<string, string | undefined>)[name];
  if (!uuid.safeParse(value).success) throw notFound(`${what} not found.`);
  return value!;
}

export async function reconRoutes(app: FastifyInstance) {
  const { db } = app;
  const guard = { preHandler: requireOrg(db) };

  app.post("/api/orgs/:orgId/recon/run", guard, async (req) => {
    return reconcileOrg(db, req.orgId!, serverToday(), req.user!.id);
  });

  app.get("/api/orgs/:orgId/recon/payouts", guard, async (req) => {
    const { status } = parse(z.object({ status: statusList }), req.query);
    return listPayoutStatuses(db, req.orgId!, serverToday(), status);
  });

  app.get("/api/orgs/:orgId/recon/payouts/:payoutId", guard, async (req) => {
    const payoutId = idParam(req, "payoutId", "Payout");
    return getPayoutDetail(db, req.orgId!, payoutId, serverToday());
  });

  app.post("/api/orgs/:orgId/recon/matches", guard, async (req, reply) => {
    const body = parse(matchBody, req.body);
    const match = await createManualMatch(db, req.orgId!, req.user!, body);
    return reply.code(201).send(match);
  });

  app.delete("/api/orgs/:orgId/recon/matches/:matchId", guard, async (req, reply) => {
    const matchId = idParam(req, "matchId", "Match");
    await deleteMatch(db, req.orgId!, req.user!, matchId);
    return reply.code(204).send();
  });

  app.post("/api/orgs/:orgId/recon/dismissals", guard, async (req, reply) => {
    const body = parse(dismissalBody, req.body);
    const dismissal = await createDismissal(db, req.orgId!, req.user!, body, serverToday());
    return reply.code(201).send(dismissal);
  });
}
