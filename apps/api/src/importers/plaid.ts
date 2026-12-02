/**
 * Plaid: Link, token exchange, and /transactions/sync (C2, C3, C4).
 *
 * Plaid reports money out as a positive amount. Tally's convention is positive = money in,
 * so `plaidAmountToCents` flips the sign. That function is the only place in Tally where a
 * sign is flipped (C2).
 *
 * Sync follows the cursor protocol: page until `has_more` is false. Pages are buffered and
 * written, together with the final cursor, in one database transaction. So the last
 * committed cursor is always the cursor the pagination loop started from, and on
 * TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION the loop restarts from it, as Plaid asks.
 */
import { parseCents, type Cents } from "@tally/shared";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import type { Config } from "../config.js";
import type { DB } from "../db/types.js";
import { markSyncSuccess, upsertBankAccounts, type BankAccountInput } from "../db/queries/connections.js";
import { ProviderError, type FetchLike } from "./http.js";

const CHUNK = 1_000;
const MAX_RESTARTS = 5;
const MAX_PAGES = 10_000;
export const MUTATION_DURING_PAGINATION = "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION";

/** Plaid amount (a JSON number, outflow positive) to Tally cents (inflow positive). */
export function plaidAmountToCents(amount: number): Cents {
  if (typeof amount !== "number" || !Number.isFinite(amount)) {
    throw new ProviderError("plaid", 502, "bad_amount", `Plaid sent an amount that isn't a number: ${String(amount)}`);
  }
  // Convert through the number's shortest string form ("12.5", "0.1"), never float math.
  // Exponent forms ("1e-7") and more than two decimals are refused rather than rounded.
  let cents: Cents;
  try {
    cents = parseCents(String(amount));
  } catch {
    throw new ProviderError("plaid", 502, "bad_amount", `Plaid sent an amount Tally can't store exactly: ${amount}`);
  }
  return cents === 0 ? 0 : -cents; // C2: the one sign flip. Avoid -0.
}

// ---- Response shapes (only the fields Tally reads) ----

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const plaidAccount = z.object({
  account_id: z.string().min(1),
  name: z.string(),
  official_name: z.string().nullish(),
  mask: z.string().nullish(),
  type: z.string(),
  subtype: z.string().nullish(),
  balances: z.object({ iso_currency_code: z.string().nullish() }).passthrough(),
});
export type PlaidAccount = z.infer<typeof plaidAccount>;

const plaidTxn = z.object({
  transaction_id: z.string().min(1),
  account_id: z.string().min(1),
  amount: z.number(),
  iso_currency_code: z.string().nullish(),
  unofficial_currency_code: z.string().nullish(),
  date: isoDate,
  authorized_date: isoDate.nullish(),
  name: z.string().nullish(),
  merchant_name: z.string().nullish(),
  pending: z.boolean(),
  pending_transaction_id: z.string().nullish(),
});
export type PlaidTxn = z.infer<typeof plaidTxn>;

const syncResponse = z.object({
  added: z.array(plaidTxn),
  modified: z.array(plaidTxn),
  removed: z.array(z.object({ transaction_id: z.string().min(1), account_id: z.string().nullish() })),
  next_cursor: z.string(),
  has_more: z.boolean(),
  accounts: z.array(plaidAccount).optional(),
});
export type PlaidSyncPage = z.infer<typeof syncResponse>;

const plaidErrorBody = z.object({ error_code: z.string(), error_message: z.string() }).passthrough();

// ---- Client ----

const BASE_URLS = { sandbox: "https://sandbox.plaid.com", production: "https://production.plaid.com" } as const;

export class PlaidClient {
  constructor(
    private readonly opts: {
      clientId: string;
      secret: string;
      env: keyof typeof BASE_URLS;
      fetch: FetchLike;
    },
  ) {}

  private async post<S extends z.ZodTypeAny>(path: string, body: object, schema: S): Promise<z.infer<S>> {
    let res;
    try {
      res = await this.opts.fetch(`${BASE_URLS[this.opts.env]}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "plaid-version": "2020-09-14" },
        body: JSON.stringify({ client_id: this.opts.clientId, secret: this.opts.secret, ...body }),
      });
    } catch {
      throw new ProviderError("plaid", 502, "unreachable", "Could not reach Plaid.");
    }
    const json: unknown = await res.json().catch(() => null);
    if (res.status !== 200) {
      const e = plaidErrorBody.safeParse(json);
      throw e.success
        ? new ProviderError("plaid", res.status, e.data.error_code, e.data.error_message)
        : new ProviderError("plaid", res.status, `http_${res.status}`, `Plaid answered HTTP ${res.status}.`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderError("plaid", 502, "unexpected_response", `Unexpected response from Plaid ${path}.`);
    }
    return parsed.data;
  }

  linkTokenCreate(clientUserId: string) {
    return this.post(
      "/link/token/create",
      {
        client_name: "Tally",
        user: { client_user_id: clientUserId },
        products: ["transactions"],
        transactions: { days_requested: 730 },
        country_codes: ["US"],
        language: "en",
      },
      z.object({ link_token: z.string(), expiration: z.string() }),
    );
  }

  exchangePublicToken(publicToken: string) {
    return this.post(
      "/item/public_token/exchange",
      { public_token: publicToken },
      z.object({ access_token: z.string().min(1), item_id: z.string().min(1) }),
    );
  }

  accountsGet(accessToken: string) {
    return this.post("/accounts/get", { access_token: accessToken }, z.object({ accounts: z.array(plaidAccount) }));
  }

  transactionsSync(accessToken: string, cursor: string | null) {
    return this.post(
      "/transactions/sync",
      { access_token: accessToken, count: 500, ...(cursor ? { cursor } : {}) },
      syncResponse,
    );
  }
}

/** A client for the configured Plaid environment, or null when Plaid keys aren't set. */
export function plaidClientFor(config: Config, fetchImpl: FetchLike): PlaidClient | null {
  if (!config.PLAID_CLIENT_ID || !config.PLAID_SECRET) return null;
  return new PlaidClient({
    clientId: config.PLAID_CLIENT_ID,
    secret: config.PLAID_SECRET,
    env: config.PLAID_ENV,
    fetch: fetchImpl,
  });
}

export function toBankAccount(a: PlaidAccount): BankAccountInput {
  const currency = a.balances.iso_currency_code;
  if (!currency || !/^[A-Za-z]{3}$/.test(currency)) {
    throw new ProviderError("plaid", 502, "unsupported_currency", `Account ${a.name} has no ISO currency code.`);
  }
  return {
    providerAccountId: a.account_id,
    name: (a.official_name || a.name).slice(0, 200),
    mask: a.mask ?? null,
    type: a.subtype ?? a.type,
    currency: currency.toUpperCase(),
  };
}

// ---- Applying pages ----

export interface PlannedTxn {
  providerTxnId: string;
  providerAccountId: string;
  pendingTransactionId: string | null;
  postedDate: string;
  authorizedDate: string | null;
  amountCents: Cents;
  currency: string;
  description: string;
  merchantName: string | null;
  pending: boolean;
}

export interface SyncPlan {
  upserts: PlannedTxn[];
  removedIds: string[];
  accounts: PlaidAccount[];
}

/**
 * Fold a pagination run into its net effect, in page order: a transaction added on one page
 * and modified on a later one is written once, with its latest state; one removed after it
 * was added is not written at all. Pure; converts every amount (and fails on a bad one)
 * before anything touches the database.
 */
export function planPages(pages: PlaidSyncPage[]): SyncPlan {
  const latest = new Map<string, PlannedTxn>();
  const removed = new Set<string>();
  const accounts = new Map<string, PlaidAccount>();
  for (const page of pages) {
    for (const a of page.accounts ?? []) accounts.set(a.account_id, a);
    for (const t of [...page.added, ...page.modified]) {
      const currency = t.iso_currency_code;
      if (!currency || !/^[A-Za-z]{3}$/.test(currency)) {
        throw new ProviderError(
          "plaid",
          502,
          "unsupported_currency",
          `Transaction ${t.transaction_id} has no ISO currency code.`,
        );
      }
      removed.delete(t.transaction_id);
      latest.set(t.transaction_id, {
        providerTxnId: t.transaction_id,
        providerAccountId: t.account_id,
        pendingTransactionId: t.pending_transaction_id ?? null,
        postedDate: t.date,
        authorizedDate: t.authorized_date ?? null,
        amountCents: plaidAmountToCents(t.amount),
        currency: currency.toUpperCase(),
        description: (t.name || t.merchant_name || "(no description)").slice(0, 500),
        merchantName: t.merchant_name ?? null,
        pending: t.pending,
      });
    }
    for (const r of page.removed) {
      latest.delete(r.transaction_id);
      removed.add(r.transaction_id);
    }
  }
  return { upserts: [...latest.values()], removedIds: [...removed], accounts: [...accounts.values()] };
}

export interface PlaidSyncSummary {
  provider: "plaid";
  pages: number;
  restarts: number;
  upserted: number;
  removed: number;
  pendingPosted: number;
}

export interface SyncTarget {
  id: string;
  orgId: string;
  cursor: string | null;
}

/**
 * Run /transactions/sync for one connection and store the result. The caller holds the
 * connection's advisory lock and has decrypted the access token.
 */
export async function syncPlaid(
  db: Kysely<DB>,
  conn: SyncTarget,
  client: PlaidClient,
  accessToken: string,
  actorId: string | null,
): Promise<PlaidSyncSummary> {
  const start = conn.cursor;
  let restarts = 0;
  let pages: PlaidSyncPage[] = [];
  for (;;) {
    pages = [];
    let cursor = start;
    try {
      let page: PlaidSyncPage;
      do {
        if (pages.length >= MAX_PAGES) throw new ProviderError("plaid", 502, "too_many_pages", "Plaid kept paging.");
        page = await client.transactionsSync(accessToken, cursor);
        pages.push(page);
        cursor = page.next_cursor;
      } while (page.has_more);
      break;
    } catch (err) {
      if (err instanceof ProviderError && err.code === MUTATION_DURING_PAGINATION && restarts < MAX_RESTARTS) {
        restarts += 1; // C4: start over from the last committed cursor
        continue;
      }
      throw err;
    }
  }

  const plan = planPages(pages);
  const nextCursor = pages[pages.length - 1]!.next_cursor;

  return db.transaction().execute(async (tx) => {
    if (plan.accounts.length > 0) {
      await upsertBankAccounts(tx, conn.orgId, conn.id, plan.accounts.map(toBankAccount));
    }
    const accountRows = await tx
      .selectFrom("bank_accounts")
      .select(["id", "provider_account_id"])
      .where("org_id", "=", conn.orgId)
      .where("connection_id", "=", conn.id)
      .execute();
    const accountIds = new Map(accountRows.map((a) => [a.provider_account_id, a.id]));
    for (const t of plan.upserts) {
      if (!accountIds.has(t.providerAccountId)) {
        throw new ProviderError("plaid", 502, "unknown_account", `Transaction for an unknown account.`);
      }
    }

    // C3: a pending transaction that posts is replaced by the posted one. Rename the pending
    // row in place, so its category, note, match and history stay with it.
    let pendingPosted = 0;
    const posting = plan.upserts.filter((t) => t.pendingTransactionId && !t.pending);
    for (let i = 0; i < posting.length; i += CHUNK) {
      const chunk = posting.slice(i, i + CHUNK);
      const ids = [...chunk.map((t) => t.providerTxnId), ...chunk.map((t) => t.pendingTransactionId!)];
      const existing = new Set(
        (
          await tx
            .selectFrom("transactions")
            .select("provider_txn_id")
            .where("org_id", "=", conn.orgId)
            .where("provider_txn_id", "in", ids)
            .execute()
        ).map((r) => r.provider_txn_id),
      );
      for (const t of chunk) {
        if (existing.has(t.providerTxnId) || !existing.has(t.pendingTransactionId!)) continue;
        await tx
          .updateTable("transactions")
          .set({ provider_txn_id: t.providerTxnId, version: sql`version + 1`, updated_at: sql`now()` })
          .where("org_id", "=", conn.orgId)
          .where("provider_txn_id", "=", t.pendingTransactionId!)
          .execute();
        pendingPosted += 1;
      }
    }

    // C3: upsert on (org_id, provider_txn_id). A row is only touched (and its version bumped)
    // when something Plaid owns actually changed, so a re-sync is a no-op.
    for (let i = 0; i < plan.upserts.length; i += CHUNK) {
      await tx
        .insertInto("transactions")
        .values(
          plan.upserts.slice(i, i + CHUNK).map((t) => ({
            org_id: conn.orgId,
            account_id: accountIds.get(t.providerAccountId)!,
            provider_txn_id: t.providerTxnId,
            posted_date: t.postedDate,
            authorized_date: t.authorizedDate,
            amount_cents: t.amountCents,
            currency: t.currency,
            description: t.description,
            merchant_name: t.merchantName,
            category_id: null,
            note: null,
            pending: t.pending,
          })),
        )
        .onConflict((oc) =>
          oc
            .columns(["org_id", "provider_txn_id"])
            .doUpdateSet((eb) => ({
              account_id: eb.ref("excluded.account_id"),
              posted_date: eb.ref("excluded.posted_date"),
              authorized_date: eb.ref("excluded.authorized_date"),
              amount_cents: eb.ref("excluded.amount_cents"),
              currency: eb.ref("excluded.currency"),
              description: eb.ref("excluded.description"),
              merchant_name: eb.ref("excluded.merchant_name"),
              pending: eb.ref("excluded.pending"),
              version: sql`transactions.version + 1`,
              updated_at: sql`now()`,
            }))
            .where(
              sql<boolean>`(transactions.account_id, transactions.posted_date, transactions.authorized_date,
                transactions.amount_cents, transactions.currency, transactions.description,
                transactions.merchant_name, transactions.pending)
              is distinct from (excluded.account_id, excluded.posted_date, excluded.authorized_date,
                excluded.amount_cents, excluded.currency, excluded.description,
                excluded.merchant_name, excluded.pending)`,
            ),
        )
        .execute();
    }

    // C3: Plaid's removed transactions are deleted (only this connection's).
    let removed = 0;
    for (let i = 0; i < plan.removedIds.length; i += CHUNK) {
      const res = await tx
        .deleteFrom("transactions")
        .where("org_id", "=", conn.orgId)
        .where("provider_txn_id", "in", plan.removedIds.slice(i, i + CHUNK))
        .where("account_id", "in", (eb) =>
          eb.selectFrom("bank_accounts").select("id").where("connection_id", "=", conn.id),
        )
        .executeTakeFirst();
      removed += Number(res.numDeletedRows);
    }

    const summary: PlaidSyncSummary = {
      provider: "plaid",
      pages: pages.length,
      restarts,
      upserted: plan.upserts.length,
      removed,
      pendingPosted,
    };
    // C4: the new cursor commits in the same transaction as the rows it covers.
    await markSyncSuccess(tx, {
      orgId: conn.orgId,
      connectionId: conn.id,
      actorId,
      expectedCursor: start,
      cursor: nextCursor,
      summary,
    });
    return summary;
  });
}
