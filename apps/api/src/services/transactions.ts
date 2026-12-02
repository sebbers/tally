/**
 * Track D: transaction queries. Route handlers call these; no SQL lives in the routes.
 *
 * - The list is keyset-paginated on (posted_date desc, id desc), which the
 *   `transactions_list` index serves directly, so page 200 costs the same as page 1 (C12).
 * - Edits carry the version the client saw (C7). A stale version is a conflict that returns
 *   the current row; bulk edits lock every row first and change nothing unless all are current.
 * - Every change writes its audit rows in the same database transaction (C8).
 * - Every query is scoped by org_id (C9).
 * - Every change is announced to the company's open sockets (C11) by a NOTIFY queued in the
 *   same transaction, so it goes out on commit and never for a rolled-back change.
 */
import { sql, type ExpressionBuilder, type Selectable } from "kysely";
import { audit } from "../audit.js";
import type { Database } from "../db/database.js";
import type { DB, TransactionsTable } from "../db/types.js";
import { conflict, HttpError, notFound } from "../http.js";
import { publishChanges } from "../realtime/protocol.js";

export const MAX_PAGE = 200;
export const DEFAULT_PAGE = 100;
/** Counts stop here: past it the UI shows "10,000+". Keeps the count cheap on any filter. */
export const COUNT_CAP = 10_000;

export interface TransactionDto {
  id: string;
  accountId: string;
  postedDate: string;
  amountCents: number;
  currency: string;
  description: string;
  merchantName: string | null;
  categoryId: string | null;
  note: string | null;
  pending: boolean;
  version: number;
}

const COLUMNS = [
  "id",
  "account_id",
  "posted_date",
  "amount_cents",
  "currency",
  "description",
  "merchant_name",
  "category_id",
  "note",
  "pending",
  "version",
] as const;

type Row = Pick<Selectable<TransactionsTable>, (typeof COLUMNS)[number]>;

export function toDto(r: Row): TransactionDto {
  return {
    id: r.id,
    accountId: r.account_id,
    postedDate: r.posted_date,
    amountCents: r.amount_cents,
    currency: r.currency,
    description: r.description,
    merchantName: r.merchant_name,
    categoryId: r.category_id,
    note: r.note,
    pending: r.pending,
    version: r.version,
  };
}

// ---------------------------------------------------------------------------------------
// Cursor and search helpers

export interface Cursor {
  postedDate: string;
  id: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Opaque to clients: base64url of [postedDate, id] of the last row on the page. */
export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.postedDate, c.id])).toString("base64url");
}

export function decodeCursor(value: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      DATE_RE.test(parsed[0]) &&
      UUID_RE.test(parsed[1])
    ) {
      return { postedDate: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw new HttpError(400, "invalid_request", "cursor: not a cursor from this list");
}

/**
 * Turn free text into a prefix-matching tsquery for the `transactions_search` GIN index:
 * "blue bot" -> "blue:* & bot:*". Only letters and digits survive, so user input can never
 * be tsquery syntax. Returns null when nothing searchable is left.
 */
export function toPrefixQuery(text: string): string | null {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const unique = [...new Set(words)].slice(0, 8);
  return unique.length ? unique.map((w) => `${w}:*`).join(" & ") : null;
}

// ---------------------------------------------------------------------------------------
// Reads

export interface ListFilters {
  accountId?: string;
  /** A category id, or "uncategorized". */
  category?: string;
  from?: string;
  to?: string;
  /** Bounds on the size of the amount, whichever direction it went. */
  minAbsCents?: number;
  maxAbsCents?: number;
  direction?: "in" | "out";
  q?: string;
}

export interface ListResult {
  items: TransactionDto[];
  nextCursor: string | null;
  /** Only on the first page. `capped` means there are at least `count` matches. */
  total: { count: number; capped: boolean } | null;
}

function applyFilters(f: ListFilters, tsq: string | null) {
  return (eb: ExpressionBuilder<DB, "transactions">) => {
    const conds = [];
    if (f.accountId) conds.push(eb("account_id", "=", f.accountId));
    if (f.category === "uncategorized") conds.push(eb("category_id", "is", null));
    else if (f.category) conds.push(eb("category_id", "=", f.category));
    if (f.from) conds.push(eb("posted_date", ">=", f.from));
    if (f.to) conds.push(eb("posted_date", "<=", f.to));
    if (f.direction === "in") conds.push(eb("amount_cents", ">", 0));
    if (f.direction === "out") conds.push(eb("amount_cents", "<", 0));
    if (f.minAbsCents !== undefined) conds.push(eb(sql`abs(amount_cents)`, ">=", f.minAbsCents));
    if (f.maxAbsCents !== undefined) conds.push(eb(sql`abs(amount_cents)`, "<=", f.maxAbsCents));
    // Must stay identical to the transactions_search index expression, or the index is skipped.
    if (tsq) {
      conds.push(
        sql<boolean>`to_tsvector('simple', description || ' ' || coalesce(merchant_name, '')) @@ to_tsquery('simple', ${tsq})`,
      );
    }
    return eb.and(conds);
  };
}

export async function listTransactions(
  db: Database,
  orgId: string,
  filters: ListFilters,
  opts: { cursor?: Cursor; limit: number },
): Promise<ListResult> {
  const tsq = filters.q ? toPrefixQuery(filters.q) : null;
  const where = applyFilters(filters, tsq);

  let page = db.selectFrom("transactions").select(COLUMNS).where("org_id", "=", orgId).where(where);
  if (opts.cursor) {
    const c = opts.cursor;
    page = page.where((eb) => eb(eb.refTuple("posted_date", "id"), "<", eb.tuple(c.postedDate, c.id)));
  }
  const rowsPromise = page
    .orderBy("posted_date", "desc")
    .orderBy("id", "desc")
    .limit(opts.limit + 1)
    .execute();

  // Count only on the first page, and stop counting at COUNT_CAP so a broad filter can't
  // turn into a full scan of a large company.
  const countPromise = opts.cursor
    ? Promise.resolve(null)
    : db
        .selectFrom(
          db
            .selectFrom("transactions")
            .select(sql`1`.as("one"))
            .where("org_id", "=", orgId)
            .where(where)
            .limit(COUNT_CAP + 1)
            .as("capped"),
        )
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();

  const [rows, counted] = await Promise.all([rowsPromise, countPromise]);
  const more = rows.length > opts.limit;
  const items = (more ? rows.slice(0, opts.limit) : rows).map(toDto);
  const last = items[items.length - 1];
  let total: ListResult["total"] = null;
  if (counted) {
    const n = Number(counted.n);
    total = n > COUNT_CAP ? { count: COUNT_CAP, capped: true } : { count: n, capped: false };
  }
  return {
    items,
    nextCursor: more && last ? encodeCursor({ postedDate: last.postedDate, id: last.id }) : null,
    total,
  };
}

export async function listCategories(db: Database, orgId: string) {
  const rows = await db
    .selectFrom("categories")
    .select(["id", "key", "name", "kind"])
    .where("org_id", "=", orgId)
    .orderBy("kind")
    .orderBy("name")
    .execute();
  return rows;
}

export async function listAccounts(db: Database, orgId: string) {
  return db
    .selectFrom("bank_accounts")
    .select(["id", "name", "mask", "type", "currency"])
    .where("org_id", "=", orgId)
    .orderBy("name")
    .execute();
}

// ---------------------------------------------------------------------------------------
// Writes

/** What a live update carries: ids, version and the editable fields, never the whole row. */
const liveRow = (r: Row) => ({ id: r.id, version: r.version, categoryId: r.category_id, note: r.note });

async function assertCategory(db: Database, orgId: string, categoryId: string | null | undefined) {
  if (!categoryId) return;
  const found = await db
    .selectFrom("categories")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", categoryId)
    .executeTakeFirst();
  if (!found) throw new HttpError(400, "invalid_request", "categoryId: no such category in this company");
}

export interface EditInput {
  version: number;
  categoryId?: string | null;
  note?: string | null;
}

/** Edit one transaction's category and/or note. Returns the row as it now stands. */
export async function editTransaction(
  db: Database,
  orgId: string,
  actorId: string,
  transactionId: string,
  input: EditInput,
): Promise<TransactionDto> {
  await assertCategory(db, orgId, input.categoryId);
  return db.transaction().execute(async (tx) => {
    const current = await tx
      .selectFrom("transactions")
      .select(COLUMNS)
      .where("org_id", "=", orgId)
      .where("id", "=", transactionId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw notFound("Transaction not found.");
    if (current.version !== input.version) {
      throw conflict("Someone else changed this transaction. Here is the current version.", {
        current: toDto(current),
      });
    }
    const set: { category_id?: string | null; note?: string | null } = {};
    if (input.categoryId !== undefined && input.categoryId !== current.category_id) set.category_id = input.categoryId;
    if (input.note !== undefined && input.note !== current.note) set.note = input.note;
    // Nothing actually changes: no new version and nothing to audit.
    if (Object.keys(set).length === 0) return toDto(current);

    const updated = await tx
      .updateTable("transactions")
      .set({ ...set, version: sql`version + 1`, updated_at: sql`now()` })
      .where("org_id", "=", orgId)
      .where("id", "=", transactionId)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    await audit(tx, {
      orgId,
      actorId,
      action: "transaction.edit",
      entity: "transaction",
      entityId: transactionId,
      before: { categoryId: current.category_id, note: current.note, version: current.version },
      after: { categoryId: updated.category_id, note: updated.note, version: updated.version },
    });
    await publishChanges(tx, orgId, "transactions", actorId, [liveRow(updated)]);
    return toDto(updated);
  });
}

export interface BulkItem {
  id: string;
  version: number;
}

/**
 * Set one category on many transactions, all or nothing. Rows are locked in id order (so
 * two overlapping bulk edits can't deadlock), then checked: if any id isn't in this company
 * or any version is stale, nothing changes and the conflict lists them.
 */
export async function bulkCategorize(
  db: Database,
  orgId: string,
  actorId: string,
  categoryId: string | null,
  items: BulkItem[],
): Promise<TransactionDto[]> {
  await assertCategory(db, orgId, categoryId);
  const ids = items.map((i) => i.id);
  return db.transaction().execute(async (tx) => {
    const rows = await tx
      .selectFrom("transactions")
      .select(COLUMNS)
      .where("org_id", "=", orgId)
      .where("id", "in", ids)
      .orderBy("id")
      .forUpdate()
      .execute();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const missing = ids.filter((id) => !byId.has(id));
    const stale = items.filter((i) => byId.has(i.id) && byId.get(i.id)!.version !== i.version);
    if (missing.length || stale.length) {
      throw conflict("Some transactions changed or don't exist. Nothing was changed.", {
        missing,
        stale: stale.map((i) => toDto(byId.get(i.id)!)),
      });
    }
    const toChange = rows.filter((r) => r.category_id !== categoryId).map((r) => r.id);
    if (toChange.length === 0) return ids.map((id) => toDto(byId.get(id)!));

    const updated = await tx
      .updateTable("transactions")
      .set({ category_id: categoryId, version: sql`version + 1`, updated_at: sql`now()` })
      .where("org_id", "=", orgId)
      .where("id", "in", toChange)
      .returning(COLUMNS)
      .execute();
    await audit(
      tx,
      updated.map((u) => {
        const before = byId.get(u.id)!;
        return {
          orgId,
          actorId,
          action: "transaction.bulk_categorize",
          entity: "transaction",
          entityId: u.id,
          before: { categoryId: before.category_id, version: before.version },
          after: { categoryId: u.category_id, version: u.version },
        };
      }),
    );
    await publishChanges(tx, orgId, "transactions", actorId, updated.map(liveRow));
    for (const u of updated) byId.set(u.id, u);
    return ids.map((id) => toDto(byId.get(id)!));
  });
}
