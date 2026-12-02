/**
 * Stripe: payouts and the balance transactions each one swept (C3, C6).
 *
 * Stripe amounts are already integer cents with money in positive (C2), so nothing is
 * flipped or converted here; they are only checked to be safe integers (C1).
 *
 * Each sync lists payouts created since 90 days before the last sync (all of them the first
 * time), which picks up new payouts and status changes (in transit -> paid, paid -> failed).
 * Balance transactions are fetched per payout (`/v1/balance_transactions?payout=po_...`) for
 * payouts that are new, changed status, or have none stored yet. Everything is upserted.
 */
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import type { DB } from "../db/types.js";
import { markSyncSuccess } from "../db/queries/connections.js";
import { ProviderError, type FetchLike } from "./http.js";

const API = "https://api.stripe.com";
const STRIPE_VERSION = "2024-06-20";
const LOOKBACK_SECONDS = 90 * 86_400;
const MAX_PAGES = 10_000;
const CHUNK = 1_000;

/** Only test-mode keys (C10, and the demo's sandbox-only rule). Throws a message for a 400. */
export function checkStripeKey(key: string): { ok: true } | { ok: false; code: string; message: string } {
  if (/^(sk|rk)_live_/.test(key)) {
    return { ok: false, code: "live_key_refused", message: "Use a test-mode key (rk_test_… or sk_test_…)." };
  }
  if (!/^(sk|rk)_test_[A-Za-z0-9]{8,200}$/.test(key)) {
    return {
      ok: false,
      code: "invalid_key",
      message: "That isn't a Stripe test key. Use a restricted (rk_test_…) or secret (sk_test_…) key.",
    };
  }
  return { ok: true };
}

const cents = z.number().refine(Number.isSafeInteger, "must be integer cents");
const unixSeconds = z.number().int().nonnegative();

const payoutSchema = z.object({
  id: z.string().min(1),
  amount: cents,
  currency: z.string().regex(/^[a-zA-Z]{3}$/),
  created: unixSeconds,
  arrival_date: unixSeconds,
  status: z.enum(["paid", "pending", "in_transit", "canceled", "failed"]),
  failure_code: z.string().nullish(),
  failure_message: z.string().nullish(),
});
export type StripePayout = z.infer<typeof payoutSchema>;

const balanceTxnSchema = z.object({
  id: z.string().min(1),
  amount: cents,
  fee: cents,
  net: cents,
  currency: z.string().regex(/^[a-zA-Z]{3}$/),
  created: unixSeconds,
  type: z.string(),
  reporting_category: z.string(),
  description: z.string().nullish(),
});
export type StripeBalanceTxn = z.infer<typeof balanceTxnSchema>;

const accountSchema = z.object({
  id: z.string().min(1),
  settings: z.object({ dashboard: z.object({ display_name: z.string().nullish() }).nullish() }).nullish(),
  business_profile: z.object({ name: z.string().nullish() }).nullish(),
});

const list = <S extends z.ZodTypeAny>(item: S) => z.object({ data: z.array(item), has_more: z.boolean() });
const stripeErrorBody = z.object({ error: z.object({ type: z.string(), message: z.string().optional() }) });

export class StripeClient {
  constructor(
    private readonly key: string,
    private readonly fetchImpl: FetchLike,
  ) {}

  private async get<S extends z.ZodTypeAny>(path: string, params: Record<string, string>, schema: S) {
    const qs = new URLSearchParams(params).toString();
    let res;
    try {
      res = await this.fetchImpl(`${API}${path}${qs ? `?${qs}` : ""}`, {
        method: "GET",
        headers: { authorization: `Bearer ${this.key}`, "stripe-version": STRIPE_VERSION },
      });
    } catch {
      throw new ProviderError("stripe", 502, "unreachable", "Could not reach Stripe.");
    }
    const json: unknown = await res.json().catch(() => null);
    if (res.status !== 200) {
      const e = stripeErrorBody.safeParse(json);
      throw new ProviderError(
        "stripe",
        res.status,
        e.success ? e.data.error.type : `http_${res.status}`,
        (e.success && e.data.error.message) || `Stripe answered HTTP ${res.status}.`,
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderError("stripe", 502, "unexpected_response", `Unexpected response from Stripe ${path}.`);
    }
    return parsed.data as z.infer<S>;
  }

  private async listAll<S extends z.ZodTypeAny>(path: string, params: Record<string, string>, item: S) {
    const out: z.infer<S>[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new ProviderError("stripe", 502, "too_many_pages", "Stripe kept paging.");
      const res = await this.get(
        path,
        { ...params, limit: "100", ...(startingAfter ? { starting_after: startingAfter } : {}) },
        list(item),
      );
      out.push(...res.data);
      if (!res.has_more || res.data.length === 0) return out;
      startingAfter = (res.data[res.data.length - 1] as { id: string }).id;
    }
  }

  /** The one call that validates a key on connect. */
  async account() {
    const a = await this.get("/v1/account", {}, accountSchema);
    return { id: a.id, displayName: a.settings?.dashboard?.display_name || a.business_profile?.name || null };
  }

  payouts(createdSince?: number): Promise<StripePayout[]> {
    return this.listAll(
      "/v1/payouts",
      createdSince === undefined ? {} : { "created[gte]": String(createdSince) },
      payoutSchema,
    );
  }

  balanceTransactions(payoutId: string): Promise<StripeBalanceTxn[]> {
    return this.listAll("/v1/balance_transactions", { payout: payoutId }, balanceTxnSchema);
  }
}

const isoDay = (unix: number) => new Date(unix * 1000).toISOString().slice(0, 10);

export interface StripeSyncSummary {
  provider: "stripe";
  payouts: number;
  newPayouts: number;
  statusChanges: { payout: string; from: string; to: string }[];
  balanceTxns: number;
}

export async function syncStripe(
  db: Kysely<DB>,
  conn: { id: string; orgId: string; lastSyncedAt: Date | null },
  client: StripeClient,
  actorId: string | null,
): Promise<StripeSyncSummary> {
  const since = conn.lastSyncedAt ? Math.floor(conn.lastSyncedAt.getTime() / 1000) - LOOKBACK_SECONDS : undefined;
  const payouts = await client.payouts(since === undefined ? undefined : Math.max(0, since));

  const known = new Map<string, { status: string; txns: number }>();
  for (let i = 0; i < payouts.length; i += CHUNK) {
    const rows = await db
      .selectFrom("stripe_payouts as p")
      .select([
        "p.stripe_payout_id",
        "p.status",
        (eb) =>
          eb
            .selectFrom("stripe_balance_txns as b")
            .select(sql<number>`count(*)::int`.as("n"))
            .whereRef("b.payout_id", "=", "p.id")
            .as("txns"),
      ])
      .where("p.org_id", "=", conn.orgId)
      .where(
        "p.stripe_payout_id",
        "in",
        payouts.slice(i, i + CHUNK).map((p) => p.id),
      )
      .execute();
    for (const r of rows) known.set(r.stripe_payout_id, { status: r.status, txns: Number(r.txns ?? 0) });
  }

  const statusChanges: StripeSyncSummary["statusChanges"] = [];
  const txnsByPayout = new Map<string, StripeBalanceTxn[]>();
  for (const p of payouts) {
    const k = known.get(p.id);
    if (k && k.status !== p.status) statusChanges.push({ payout: p.id, from: k.status, to: p.status });
    if (!k || k.status !== p.status || k.txns === 0) txnsByPayout.set(p.id, await client.balanceTransactions(p.id));
  }

  return db.transaction().execute(async (tx) => {
    const payoutIds = new Map<string, string>();
    for (let i = 0; i < payouts.length; i += CHUNK) {
      const rows = await tx
        .insertInto("stripe_payouts")
        .values(
          payouts.slice(i, i + CHUNK).map((p) => ({
            org_id: conn.orgId,
            connection_id: conn.id,
            stripe_payout_id: p.id,
            amount_cents: p.amount,
            currency: p.currency.toUpperCase(),
            created_date: isoDay(p.created),
            arrival_date: isoDay(p.arrival_date),
            status: p.status,
            failure_code: p.failure_code ?? null,
            failure_message: p.failure_message ?? null,
          })),
        )
        .onConflict((oc) =>
          oc.columns(["org_id", "stripe_payout_id"]).doUpdateSet((eb) => ({
            amount_cents: eb.ref("excluded.amount_cents"),
            currency: eb.ref("excluded.currency"),
            arrival_date: eb.ref("excluded.arrival_date"),
            status: eb.ref("excluded.status"),
            failure_code: eb.ref("excluded.failure_code"),
            failure_message: eb.ref("excluded.failure_message"),
          })),
        )
        .returning(["id", "stripe_payout_id"])
        .execute();
      for (const r of rows) payoutIds.set(r.stripe_payout_id, r.id);
    }

    // One row per Stripe id, even if two payouts' lists both mention it (last one wins).
    const txns = new Map<string, { payoutId: string; t: StripeBalanceTxn }>();
    for (const [payout, list] of txnsByPayout) for (const t of list) txns.set(t.id, { payoutId: payout, t });
    const rows = [...txns.values()];
    for (let i = 0; i < rows.length; i += CHUNK) {
      await tx
        .insertInto("stripe_balance_txns")
        .values(
          rows.slice(i, i + CHUNK).map(({ payoutId, t }) => ({
            org_id: conn.orgId,
            connection_id: conn.id,
            stripe_txn_id: t.id,
            payout_id: payoutIds.get(payoutId)!,
            type: t.type,
            reporting_category: t.reporting_category,
            amount_cents: t.amount,
            fee_cents: t.fee,
            net_cents: t.net,
            currency: t.currency.toUpperCase(),
            created_date: isoDay(t.created),
            description: t.description ?? null,
          })),
        )
        .onConflict((oc) =>
          oc.columns(["org_id", "stripe_txn_id"]).doUpdateSet((eb) => ({
            payout_id: eb.ref("excluded.payout_id"),
            type: eb.ref("excluded.type"),
            reporting_category: eb.ref("excluded.reporting_category"),
            amount_cents: eb.ref("excluded.amount_cents"),
            fee_cents: eb.ref("excluded.fee_cents"),
            net_cents: eb.ref("excluded.net_cents"),
            currency: eb.ref("excluded.currency"),
            description: eb.ref("excluded.description"),
          })),
        )
        .execute();
    }

    const summary: StripeSyncSummary = {
      provider: "stripe",
      payouts: payouts.length,
      newPayouts: payouts.filter((p) => !known.has(p.id)).length,
      statusChanges,
      balanceTxns: rows.length,
    };
    await markSyncSuccess(tx, { orgId: conn.orgId, connectionId: conn.id, actorId, summary });
    return summary;
  });
}
