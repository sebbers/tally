/**
 * Fake Plaid and Stripe HTTP APIs for tests. Responses are shaped like the real ones (extra
 * fields included, so the importers' parsing is exercised), with fictional names only.
 * No network: every request is answered here, and each call is recorded.
 */
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { setProviderFetch, type FetchInit, type FetchLike } from "../src/importers/http.js";
import type { TestDb } from "./helpers.js";

export const json = (status: number, body: unknown) => ({ status, json: async () => body });

/** A promise you can open from outside, with a time limit so a test can never hang. */
export function gate(ms = 10_000) {
  let open!: () => void;
  const p = new Promise<void>((resolve, reject) => {
    open = resolve;
    setTimeout(() => reject(new Error("gate timed out")), ms).unref();
  });
  return { promise: p, open };
}

// ---------------- Plaid ----------------

export const PLAID_ACCESS_TOKEN = "access-sandbox-5f1c2b9e-0d4a-4c8e-9a51-7e3b2c1d0f99";
export const PLAID_ITEM_ID = "item_Mp4qLkW9xZ3nR7tY";

export function plaidAccount(id: string, name: string, subtype = "checking") {
  return {
    account_id: id,
    balances: {
      available: 1200.5,
      current: 1210.5,
      iso_currency_code: "USD",
      limit: null,
      unofficial_currency_code: null,
    },
    mask: "0042",
    name,
    official_name: `${name} Account`,
    persistent_account_id: `persist_${id}`,
    subtype,
    type: subtype === "credit card" ? "credit" : "depository",
  };
}

export function plaidTxn(t: {
  id: string;
  amount: number;
  date?: string;
  name?: string;
  merchant?: string | null;
  account?: string;
  pending?: boolean;
  pendingId?: string | null;
}) {
  return {
    account_id: t.account ?? "acc_chk",
    account_owner: null,
    amount: t.amount,
    authorized_date: t.date ?? "2026-11-02",
    authorized_datetime: null,
    category: ["Shops"],
    category_id: "19000000",
    check_number: null,
    date: t.date ?? "2026-11-03",
    datetime: null,
    iso_currency_code: "USD",
    location: { address: null, city: null, country: null, lat: null, lon: null, postal_code: null, region: null },
    logo_url: null,
    merchant_entity_id: null,
    merchant_name: t.merchant === undefined ? "Bluebird Bakery Supply" : t.merchant,
    name: t.name ?? "BLUEBIRD BAKERY SUPPLY #1142",
    payment_channel: "in store",
    payment_meta: {},
    pending: t.pending ?? false,
    pending_transaction_id: t.pendingId ?? null,
    personal_finance_category: {
      primary: "GENERAL_MERCHANDISE",
      detailed: "GENERAL_MERCHANDISE_OTHER",
      confidence_level: "HIGH",
    },
    transaction_code: null,
    transaction_id: t.id,
    transaction_type: "place",
    unofficial_currency_code: null,
    website: null,
  };
}

export interface SyncPageSpec {
  added?: unknown[];
  modified?: unknown[];
  removed?: { transaction_id: string; account_id?: string }[];
  next: string;
  hasMore?: boolean;
}

type PlaidReply = SyncPageSpec | { errorCode: string; status?: number };

export class FakePlaid {
  calls: { path: string; body: Record<string, unknown> }[] = [];
  accounts = [plaidAccount("acc_chk", "Harbor Checking"), plaidAccount("acc_sav", "Harbor Savings", "savings")];
  /** Replies for /transactions/sync by request cursor ("" = none). A list is answered in order; the last one repeats. */
  sync = new Map<string, PlaidReply[]>();

  syncCursors = () =>
    this.calls.filter((c) => c.path === "/transactions/sync").map((c) => (c.body.cursor as string) ?? "");

  fetch: FetchLike = async (url: string, init: FetchInit) => {
    const u = new URL(url);
    if (u.host !== "sandbox.plaid.com") throw new Error(`unexpected host ${u.host}`);
    const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
    this.calls.push({ path: u.pathname, body });
    if (body.client_id !== "test-client-id" || body.secret !== "test-plaid-secret") {
      return json(400, { error_type: "INVALID_INPUT", error_code: "INVALID_API_KEYS", error_message: "bad keys" });
    }
    switch (u.pathname) {
      case "/link/token/create":
        return json(200, {
          expiration: "2026-12-01T16:00:00Z",
          link_token: "link-sandbox-af1a0311-da53-4636-b754-dd15cc058176",
          request_id: "req1",
        });
      case "/item/public_token/exchange":
        if (body.public_token !== "public-sandbox-good") {
          return json(400, {
            error_type: "INVALID_INPUT",
            error_code: "INVALID_PUBLIC_TOKEN",
            error_message:
              "provided public token is in an invalid format. expected format: public-<environment>-<identifier>",
            request_id: "req2",
          });
        }
        return json(200, { access_token: PLAID_ACCESS_TOKEN, item_id: PLAID_ITEM_ID, request_id: "req2" });
      case "/accounts/get":
        return json(200, { accounts: this.accounts, item: { item_id: PLAID_ITEM_ID }, request_id: "req3" });
      case "/transactions/sync": {
        if (body.access_token !== PLAID_ACCESS_TOKEN) {
          return json(400, {
            error_type: "INVALID_INPUT",
            error_code: "INVALID_ACCESS_TOKEN",
            error_message: "bad token",
          });
        }
        const key = (body.cursor as string | undefined) ?? "";
        const queue = this.sync.get(key);
        if (!queue || queue.length === 0) throw new Error(`no fake reply for cursor ${JSON.stringify(key)}`);
        const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
        if ("errorCode" in reply) {
          return json(reply.status ?? 400, {
            error_type: "TRANSACTIONS_ERROR",
            error_code: reply.errorCode,
            error_message:
              "Underlying transaction data changed since last page was fetched. Please restart pagination from last update.",
            request_id: "req4",
          });
        }
        return json(200, {
          accounts: this.accounts,
          added: reply.added ?? [],
          modified: reply.modified ?? [],
          removed: (reply.removed ?? []).map((r) => ({
            account_id: r.account_id ?? "acc_chk",
            transaction_id: r.transaction_id,
          })),
          has_more: reply.hasMore ?? false,
          next_cursor: reply.next,
          transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
          request_id: "req5",
        });
      }
      default:
        throw new Error(`unexpected Plaid path ${u.pathname}`);
    }
  };
}

// ---------------- Stripe ----------------

export const STRIPE_TEST_KEY = "rk_test_51FakeKeyZq8XvN2pLm4Rt7Ws";
const DAY = 86_400;
const T0 = 1_793_404_800; // 2026-10-31T00:00:00Z

export function stripePayout(id: string, amount: number, status: string, dayOffset: number, failure?: string) {
  return {
    id,
    object: "payout",
    amount,
    application_fee: null,
    arrival_date: T0 + (dayOffset + 2) * DAY,
    automatic: true,
    balance_transaction: `txn_${id}`,
    created: T0 + dayOffset * DAY + 3600,
    currency: "usd",
    description: "STRIPE PAYOUT",
    destination: "ba_FakeBank001",
    failure_balance_transaction: failure ? `txn_fail_${id}` : null,
    failure_code: failure ?? null,
    failure_message: failure ? "The bank account has been closed." : null,
    livemode: false,
    metadata: {},
    method: "standard",
    reconciliation_status: "completed",
    source_type: "card",
    statement_descriptor: null,
    status,
    type: "bank_account",
  };
}

export function stripeBt(
  id: string,
  type: string,
  amount: number,
  fee: number,
  reportingCategory = type,
  dayOffset = 0,
) {
  return {
    id,
    object: "balance_transaction",
    amount,
    available_on: T0 + (dayOffset + 2) * DAY,
    created: T0 + dayOffset * DAY,
    currency: "usd",
    description: type === "charge" ? "Order from Pinecone Pottery" : null,
    exchange_rate: null,
    fee,
    fee_details: fee
      ? [{ amount: fee, application: null, currency: "usd", description: "Stripe processing fees", type: "stripe_fee" }]
      : [],
    net: amount - fee,
    reporting_category: reportingCategory,
    source: `src_${id}`,
    status: "available",
    type,
  };
}

export class FakeStripe {
  calls: string[] = [];
  account = {
    id: "acct_1FakeAcct0001",
    object: "account",
    business_profile: { name: "Pinecone Pottery Studio" },
    settings: { dashboard: { display_name: "Pinecone Pottery" } },
    charges_enabled: true,
  };
  payouts: ReturnType<typeof stripePayout>[] = [];
  balanceTxns = new Map<string, ReturnType<typeof stripeBt>[]>();
  pageSize = 2;
  /** If set, every request waits for it (to hold a sync open). */
  hold?: Promise<void>;
  /** Called on every request, before waiting on `hold`. */
  onRequest?: () => void;

  fetch: FetchLike = async (url: string, init: FetchInit) => {
    const u = new URL(url);
    if (u.host !== "api.stripe.com") throw new Error(`unexpected host ${u.host}`);
    this.calls.push(`${u.pathname}${u.search}`);
    this.onRequest?.();
    if (this.hold) await this.hold;
    const key = init.headers.authorization?.replace(/^Bearer /, "");
    if (key !== STRIPE_TEST_KEY) {
      return json(401, {
        error: {
          message: `Invalid API Key provided: ${key?.slice(0, 8)}****${key?.slice(-4)}`,
          type: "invalid_request_error",
        },
      });
    }
    const page = <T extends { id: string }>(all: T[]) => {
      const after = u.searchParams.get("starting_after");
      const start = after ? all.findIndex((x) => x.id === after) + 1 : 0;
      const data = all.slice(start, start + this.pageSize);
      return json(200, { object: "list", data, has_more: start + this.pageSize < all.length, url: u.pathname });
    };
    switch (u.pathname) {
      case "/v1/account":
        return json(200, this.account);
      case "/v1/payouts": {
        const gte = u.searchParams.get("created[gte]");
        return page(this.payouts.filter((p) => !gte || p.created >= Number(gte)));
      }
      case "/v1/balance_transactions":
        return page(this.balanceTxns.get(u.searchParams.get("payout") ?? "") ?? []);
      default:
        throw new Error(`unexpected Stripe path ${u.pathname}`);
    }
  };
}

// ---------------- App ----------------

export interface ProviderFakes {
  plaid: FakePlaid;
  stripe: FakeStripe;
}

/** A test app whose provider HTTP goes to the fakes. `plaid: false` leaves Plaid unconfigured. */
export async function createFakeApp(
  t: TestDb,
  opts: { plaid?: boolean } = {},
): Promise<{ app: FastifyInstance; fakes: ProviderFakes }> {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: t.url,
    ...(opts.plaid === false ? {} : { PLAID_CLIENT_ID: "test-client-id", PLAID_SECRET: "test-plaid-secret" }),
  });
  const fakes = { plaid: new FakePlaid(), stripe: new FakeStripe() };
  setProviderFetch(config, (url, init) =>
    new URL(url).host === "api.stripe.com" ? fakes.stripe.fetch(url, init) : fakes.plaid.fetch(url, init),
  );
  return { app: await buildApp({ config, pool: t.pool }), fakes };
}

export async function createOrg(app: FastifyInstance, cookie: string, name = "Fern Street Books"): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/orgs", headers: { cookie }, payload: { name } });
  if (r.statusCode !== 201) throw new Error(`create org: ${r.statusCode} ${r.body}`);
  return r.json().orgId as string;
}
