/**
 * Track B: bank and Stripe connections, and "import now". See docs/ROADMAP.md.
 * Responses never include a secret, an encrypted blob, a cursor or a provider token (C10).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireOrg } from "../auth.js";
import { listConnections } from "../db/queries/connections.js";
import { notFound, parse, uuid } from "../http.js";
import { connectPlaid, connectStripe, createPlaidLinkToken } from "../importers/connect.js";
import { syncConnection } from "../importers/sync.js";

const today = () => new Date().toISOString().slice(0, 10);

export async function connectionsRoutes(app: FastifyInstance) {
  const { db, config } = app;
  const preHandler = requireOrg(db);

  app.get("/api/orgs/:orgId/connections", { preHandler }, async (req) => ({
    connections: await listConnections(db, req.orgId!),
  }));

  app.post("/api/orgs/:orgId/connections/plaid/link-token", { preHandler }, async (req) =>
    createPlaidLinkToken(config, req.user!.id),
  );

  app.post("/api/orgs/:orgId/connections/plaid/exchange", { preHandler }, async (req, reply) => {
    const body = parse(
      z.object({
        publicToken: z.string().min(1).max(300),
        institutionName: z.string().trim().min(1).max(120).nullish(),
      }),
      req.body,
    );
    const { connection, created } = await connectPlaid(db, config, {
      orgId: req.orgId!,
      actorId: req.user!.id,
      publicToken: body.publicToken,
      institutionName: body.institutionName ?? null,
    });
    return reply.code(created ? 201 : 200).send({ connection });
  });

  app.post("/api/orgs/:orgId/connections/stripe", { preHandler }, async (req, reply) => {
    const { key } = parse(z.object({ key: z.string().trim().min(1).max(300) }), req.body);
    const { connection, created } = await connectStripe(db, config, {
      orgId: req.orgId!,
      actorId: req.user!.id,
      key,
    });
    return reply.code(created ? 201 : 200).send({ connection });
  });

  app.post("/api/orgs/:orgId/connections/:connectionId/sync", { preHandler }, async (req) => {
    const { connectionId } = req.params as { connectionId: string };
    if (!uuid.safeParse(connectionId).success) throw notFound("Connection not found.");
    const summary = await syncConnection({
      db,
      config,
      orgId: req.orgId!,
      connectionId,
      actorId: req.user!.id,
      today: today(),
    });
    return { status: "synced", summary };
  });
}
