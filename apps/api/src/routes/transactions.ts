/**
 * Track D owns this file. See docs/ROADMAP.md.
 *
 * Categories, accounts, the transaction list, and versioned single and bulk edits. Handlers
 * only validate and call src/services/transactions.ts.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireOrg } from "../auth.js";
import { notFound, parse, uuid } from "../http.js";
import {
  bulkCategorize,
  decodeCursor,
  DEFAULT_PAGE,
  editTransaction,
  listAccounts,
  listCategories,
  listTransactions,
  MAX_PAGE,
} from "../services/transactions.js";

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, "not a real date");

/** Whole cents from a query string: digits only, never a decimal (C1). */
const centsParam = z
  .string()
  .regex(/^\d{1,15}$/, "expected whole cents, e.g. 1250")
  .transform(Number)
  .refine(Number.isSafeInteger, "too large");

const listQuery = z
  .object({
    account: uuid.optional(),
    category: z.union([z.literal("uncategorized"), uuid]).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    min: centsParam.optional(),
    max: centsParam.optional(),
    direction: z.enum(["in", "out"]).optional(),
    q: z.string().max(100).optional(),
    cursor: z.string().max(200).optional(),
    limit: z
      .string()
      .regex(/^\d{1,4}$/, "expected a whole number")
      .transform(Number)
      .refine((n) => n >= 1, "must be at least 1")
      .optional(),
  })
  .strict();

const versionField = z.number().int().positive();

/** Blank notes are stored as null. */
const noteField = z
  .string()
  .max(500)
  .nullable()
  .transform((n) => {
    const t = n?.trim();
    return t ? t : null;
  });

const editBody = z
  .object({
    version: versionField,
    categoryId: uuid.nullable().optional(),
    note: noteField.optional(),
  })
  .strict()
  .refine((b) => b.categoryId !== undefined || b.note !== undefined, "change categoryId or note");

const bulkBody = z
  .object({
    categoryId: uuid.nullable(),
    items: z
      .array(z.object({ id: uuid, version: versionField }).strict())
      .min(1)
      .max(1000)
      .refine((items) => new Set(items.map((i) => i.id)).size === items.length, "ids must be unique"),
  })
  .strict();

export async function transactionsRoutes(app: FastifyInstance) {
  const { db } = app;
  const guard = { preHandler: requireOrg(db) };

  app.get("/api/orgs/:orgId/categories", guard, async (req) => ({
    categories: await listCategories(db, req.orgId!),
  }));

  // Not in the v1 route list (stubs.ts) yet: the filters bar needs account names.
  app.get("/api/orgs/:orgId/accounts", guard, async (req) => ({
    accounts: await listAccounts(db, req.orgId!),
  }));

  app.get("/api/orgs/:orgId/transactions", guard, async (req) => {
    const q = parse(listQuery, req.query);
    const limit = Math.min(q.limit ?? DEFAULT_PAGE, MAX_PAGE);
    return listTransactions(
      db,
      req.orgId!,
      {
        accountId: q.account,
        category: q.category,
        from: q.from,
        to: q.to,
        minAbsCents: q.min,
        maxAbsCents: q.max,
        direction: q.direction,
        q: q.q,
      },
      { cursor: q.cursor ? decodeCursor(q.cursor) : undefined, limit },
    );
  });

  app.patch("/api/orgs/:orgId/transactions/:transactionId", guard, async (req) => {
    const { transactionId } = req.params as { transactionId: string };
    // A malformed id can't exist in this company: the same 404 as any other missing row (C9).
    if (!uuid.safeParse(transactionId).success) throw notFound("Transaction not found.");
    const body = parse(editBody, req.body);
    return { transaction: await editTransaction(db, req.orgId!, req.user!.id, transactionId, body) };
  });

  app.post("/api/orgs/:orgId/transactions/bulk", guard, async (req) => {
    const body = parse(bulkBody, req.body);
    return { transactions: await bulkCategorize(db, req.orgId!, req.user!.id, body.categoryId, body.items) };
  });
}
