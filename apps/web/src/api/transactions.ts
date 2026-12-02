/**
 * Track D: the transactions API, as the web app uses it. Amounts are integer cents (C1).
 */

export interface Transaction {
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

export interface Category {
  id: string;
  key: string | null;
  name: string;
  kind: "income" | "expense" | "transfer";
}

export interface Account {
  id: string;
  name: string;
  mask: string | null;
  type: string;
  currency: string;
}

export interface TransactionPage {
  items: Transaction[];
  nextCursor: string | null;
  total: { count: number; capped: boolean } | null;
}

/** What the filters bar sends. Amounts are cents, bounds on the size of the amount. */
export interface TransactionFilters {
  q?: string;
  account?: string;
  category?: string; // a category id or "uncategorized"
  direction?: "in" | "out";
  from?: string;
  to?: string;
  min?: number;
  max?: number;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: Record<string, unknown>,
  ) {
    super(typeof body.message === "string" ? body.message : `HTTP ${status}`);
  }
}

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(res.status, json);
  return json as T;
}

export const PAGE_SIZE = 200;

export function fetchTransactions(
  orgId: string,
  filters: TransactionFilters,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<TransactionPage> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v !== undefined && v !== "") params.set(k, String(v));
  }
  params.set("limit", String(PAGE_SIZE));
  if (cursor) params.set("cursor", cursor);
  return request("GET", `/api/orgs/${orgId}/transactions?${params}`, undefined, signal);
}

export async function fetchCategories(orgId: string): Promise<Category[]> {
  return (await request<{ categories: Category[] }>("GET", `/api/orgs/${orgId}/categories`)).categories;
}

export async function fetchAccounts(orgId: string): Promise<Account[]> {
  return (await request<{ accounts: Account[] }>("GET", `/api/orgs/${orgId}/accounts`)).accounts;
}

export interface EditBody {
  version: number;
  categoryId?: string | null;
  note?: string | null;
}

export async function patchTransaction(orgId: string, id: string, body: EditBody): Promise<Transaction> {
  return (await request<{ transaction: Transaction }>("PATCH", `/api/orgs/${orgId}/transactions/${id}`, body))
    .transaction;
}

export async function bulkCategorize(
  orgId: string,
  categoryId: string | null,
  items: { id: string; version: number }[],
): Promise<Transaction[]> {
  return (
    await request<{ transactions: Transaction[] }>("POST", `/api/orgs/${orgId}/transactions/bulk`, {
      categoryId,
      items,
    })
  ).transactions;
}

/** A 409 from PATCH carries `current`; one from bulk carries `stale` rows and `missing` ids. */
export function conflictRows(err: unknown): { current: Transaction[]; missing: string[] } | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const current = err.body.current ? [err.body.current as Transaction] : ((err.body.stale as Transaction[]) ?? []);
  return { current, missing: (err.body.missing as string[]) ?? [] };
}
