/**
 * Track C: the reconciliation read model and the manual actions (spec rule 5).
 *
 * Reads classify the stored matches with classifyPayouts (no matching on read), so what the
 * page shows is exactly what's in the database. Manual actions run in one transaction under
 * the org's shared reconciliation lock, write their audit row in it (C8), and rely on the
 * unique constraints for two people acting at once (C5).
 */
import {
  businessDaysBetween,
  checkPayout,
  classifyPayouts,
  explainMatch,
  isException,
  manualCandidates,
  manualMatchProblem,
  type DepositInput,
  type PayoutInput,
  type PayoutResult,
  type PayoutStatus,
} from "@tally/shared";
import { audit } from "../audit.js";
import type { AuthUser } from "../auth.js";
import type { Database } from "../db/database.js";
import {
  deleteMatches,
  deleteRejection,
  findMatch,
  findPayout,
  insertDismissal,
  insertMatch,
  insertRejection,
  listBalanceTxns,
  listDeposits,
  listDismissals,
  listMatches,
  listPayouts,
  matchesTouching,
  transactionsByIds,
  lockRecon,
  type DepositRow,
  type DismissalRow,
  type MatchRow,
  type PayoutRow,
} from "../db/queries/recon.js";
import { conflict, HttpError, notFound } from "../http.js";
import { matchAuditView } from "./reconcile.js";

type Db = Parameters<typeof listPayouts>[0];

export const serverToday = () => new Date().toISOString().slice(0, 10);

// ---- Response shapes ----

export interface DepositView {
  id: string;
  postedDate: string;
  amountCents: number;
  currency: string;
  description: string;
  accountId: string;
  accountName: string;
  pending: boolean;
}

export interface MatchView {
  id: string;
  kind: "auto" | "manual";
  rule: string;
  score: number | null;
  businessDayDelta: number | null;
  note: string | null;
  createdBy: string | null;
  createdAt: Date;
  differenceCents: number; // deposit minus payout
  explanation: string;
  deposit: DepositView;
}

export interface DismissalView {
  id: string;
  reason: string;
  createdBy: string | null;
  createdAt: Date;
}

export interface PayoutView {
  id: string;
  stripePayoutId: string;
  amountCents: number;
  currency: string;
  createdDate: string;
  arrivalDate: string;
  stripeStatus: PayoutRow["status"];
  status: PayoutStatus;
  match: MatchView | null;
  /** For amount_mismatch: the closest Stripe-looking deposit and the difference. */
  mismatch: { differenceCents: number; deposit: DepositView } | null;
  dismissal: DismissalView | null;
}

const depositView = (d: DepositRow): DepositView => ({
  id: d.id,
  postedDate: d.posted_date,
  amountCents: d.amount_cents,
  currency: d.currency,
  description: d.description,
  accountId: d.account_id,
  accountName: d.account_name,
  pending: d.pending,
});

const dismissalView = (d: DismissalRow): DismissalView => ({
  id: d.id,
  reason: d.reason,
  createdBy: d.created_by,
  createdAt: d.created_at,
});

const payoutInput = (p: PayoutRow): PayoutInput => ({
  id: p.id,
  amountCents: p.amount_cents,
  currency: p.currency,
  arrivalDate: p.arrival_date,
  status: p.status,
});

const depositInput = (d: DepositRow): DepositInput => ({
  id: d.id,
  amountCents: d.amount_cents,
  currency: d.currency,
  postedDate: d.posted_date,
  description: d.description,
});

// ---- The org's reconciliation state ----

interface ReconState {
  payouts: Map<string, PayoutRow>;
  deposits: DepositRow[];
  depositsById: Map<string, DepositRow>;
  matchByPayout: Map<string, MatchRow>;
  payoutDismissals: Map<string, DismissalRow>;
  depositDismissals: Map<string, DismissalRow>;
  results: PayoutResult[];
  unexpectedDepositIds: string[];
}

async function loadState(db: Db, orgId: string, today: string): Promise<ReconState> {
  const payouts = await listPayouts(db, orgId);
  const deposits = await listDeposits(db, orgId);
  const matches = await listMatches(db, orgId);
  const dismissals = await listDismissals(db, orgId);

  const depositsById = new Map(deposits.map((d) => [d.id, d]));
  // A manual match may point at a transaction outside the candidate set (say, still pending).
  const missing = matches.map((m) => m.transaction_id).filter((id) => !depositsById.has(id));
  for (const d of await transactionsByIds(db, orgId, missing)) depositsById.set(d.id, d);

  const payoutDismissals = new Map<string, DismissalRow>();
  const depositDismissals = new Map<string, DismissalRow>();
  for (const d of dismissals) (d.entity === "payout" ? payoutDismissals : depositDismissals).set(d.entity_id, d);

  const out = classifyPayouts({
    payouts: payouts.map(payoutInput),
    deposits: deposits.map(depositInput),
    matches: matches.map((m) => ({ payoutId: m.payout_id, transactionId: m.transaction_id, kind: m.kind })),
    dismissedPayoutIds: payoutDismissals.keys(),
    dismissedDepositIds: depositDismissals.keys(),
    today,
  });
  return {
    payouts: new Map(payouts.map((p) => [p.id, p])),
    deposits,
    depositsById,
    matchByPayout: new Map(matches.map((m) => [m.payout_id, m])),
    payoutDismissals,
    depositDismissals,
    results: out.payouts,
    unexpectedDepositIds: out.unexpectedDepositIds,
  };
}

function matchView(m: MatchRow, payout: PayoutRow, deposit: DepositRow): MatchView {
  const differenceCents = deposit.amount_cents - payout.amount_cents;
  return {
    id: m.id,
    kind: m.kind,
    rule: m.rule,
    score: m.score,
    businessDayDelta: m.business_day_delta,
    note: m.note,
    createdBy: m.created_by,
    createdAt: m.created_at,
    differenceCents,
    explanation: explainMatch({
      kind: m.kind,
      rule: m.rule,
      score: m.score,
      businessDayDelta: m.business_day_delta,
      note: m.note,
      depositDescription: deposit.description,
      differenceCents,
      currency: payout.currency,
    }),
    deposit: depositView(deposit),
  };
}

function payoutView(s: ReconState, r: PayoutResult): PayoutView {
  const p = s.payouts.get(r.payoutId)!;
  const m = s.matchByPayout.get(p.id);
  const matchDeposit = m && s.depositsById.get(m.transaction_id);
  const mismatchDeposit = r.candidateTransactionId ? s.depositsById.get(r.candidateTransactionId) : undefined;
  const dismissal = s.payoutDismissals.get(p.id);
  return {
    id: p.id,
    stripePayoutId: p.stripe_payout_id,
    amountCents: p.amount_cents,
    currency: p.currency,
    createdDate: p.created_date,
    arrivalDate: p.arrival_date,
    stripeStatus: p.status,
    status: r.status,
    match: m && matchDeposit ? matchView(m, p, matchDeposit) : null,
    mismatch:
      mismatchDeposit && r.differenceCents !== undefined
        ? { differenceCents: r.differenceCents, deposit: depositView(mismatchDeposit) }
        : null,
    dismissal: dismissal ? dismissalView(dismissal) : null,
  };
}

// ---- Reads ----

export interface PayoutList {
  today: string;
  counts: Record<PayoutStatus, number>;
  payouts: PayoutView[];
  unexpectedDeposits: DepositView[];
  dismissedDeposits: (DepositView & { dismissal: DismissalView })[];
}

/** Every payout with its status, newest arrival first, plus the unexpected deposits. */
export async function listPayoutStatuses(
  db: Database,
  orgId: string,
  today: string,
  statuses?: PayoutStatus[],
): Promise<PayoutList> {
  const s = await loadState(db, orgId, today);
  const counts = {
    matched: 0,
    awaiting_deposit: 0,
    missing_deposit: 0,
    amount_mismatch: 0,
    in_transit: 0,
    failed: 0,
    failed_but_deposited: 0,
    dismissed: 0,
  } satisfies Record<PayoutStatus, number>;
  for (const r of s.results) counts[r.status]++;
  const wanted = statuses && statuses.length > 0 ? new Set(statuses) : null;
  const payouts = s.results
    .filter((r) => !wanted || wanted.has(r.status))
    .reverse() // classifyPayouts returns arrival date, then id, ascending
    .map((r) => payoutView(s, r));

  const dismissedDeposits: PayoutList["dismissedDeposits"] = [];
  const dismissedRows = await transactionsByIds(db, orgId, [...s.depositDismissals.keys()]);
  for (const d of dismissedRows.sort((a, b) => (a.posted_date < b.posted_date ? 1 : -1)))
    dismissedDeposits.push({ ...depositView(d), dismissal: dismissalView(s.depositDismissals.get(d.id)!) });

  return {
    today,
    counts,
    payouts,
    unexpectedDeposits: s.unexpectedDepositIds.map((id) => depositView(s.depositsById.get(id)!)).reverse(),
    dismissedDeposits,
  };
}

export interface BreakdownLineView {
  id: string;
  stripeTxnId: string;
  type: string;
  reportingCategory: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
  createdDate: string;
  description: string | null;
}

export interface PayoutDetail extends PayoutView {
  candidates: (ReturnType<typeof manualCandidates>[number] & { accountName: string })[];
  breakdown: {
    lines: BreakdownLineView[];
    check: ReturnType<typeof checkPayout>;
  };
}

/** One payout: its match, deposits to match it by hand, and its line-by-line check (C6). */
export async function getPayoutDetail(
  db: Database,
  orgId: string,
  payoutId: string,
  today: string,
): Promise<PayoutDetail> {
  const s = await loadState(db, orgId, today);
  const r = s.results.find((x) => x.payoutId === payoutId);
  if (!r) throw notFound("Payout not found.");
  const p = s.payouts.get(payoutId)!;

  const taken = new Set([...s.matchByPayout.values()].map((m) => m.transaction_id));
  const candidates = manualCandidates(payoutInput(p), s.deposits.map(depositInput), taken).map((c) => ({
    ...c,
    accountName: s.depositsById.get(c.transactionId)!.account_name,
  }));

  const txns = await listBalanceTxns(db, orgId, payoutId);
  const check = checkPayout(
    p.amount_cents,
    txns.map((t) => ({
      id: t.id,
      type: t.type,
      reportingCategory: t.reporting_category,
      amountCents: t.amount_cents,
      feeCents: t.fee_cents,
      netCents: t.net_cents,
    })),
  );
  return {
    ...payoutView(s, r),
    candidates,
    breakdown: {
      lines: txns.map((t) => ({
        id: t.id,
        stripeTxnId: t.stripe_txn_id,
        type: t.type,
        reportingCategory: t.reporting_category,
        amountCents: t.amount_cents,
        feeCents: t.fee_cents,
        netCents: t.net_cents,
        currency: t.currency,
        createdDate: t.created_date,
        description: t.description,
      })),
      check,
    },
  };
}

// ---- Manual actions ----

function uniqueViolation(err: unknown): string | null {
  const e = err as { code?: string; constraint?: string };
  return e?.code === "23505" ? (e.constraint ?? "unique") : null;
}

/** Match a payout to a deposit by hand. 409 if either side is already matched (C5). */
export async function createManualMatch(
  db: Database,
  orgId: string,
  user: AuthUser,
  input: { payoutId: string; transactionId: string; note?: string | null },
): Promise<MatchView> {
  const note = input.note?.trim() || null;
  return db.transaction().execute(async (tx) => {
    await lockRecon(tx, orgId, "shared");
    const payout = await findPayout(tx, orgId, input.payoutId);
    if (!payout) throw notFound("Payout not found.");
    const [deposit] = await transactionsByIds(tx, orgId, [input.transactionId]);
    if (!deposit) throw notFound("Transaction not found.");
    const problem = manualMatchProblem(
      { amountCents: payout.amount_cents, currency: payout.currency },
      { amountCents: deposit.amount_cents, currency: deposit.currency },
      note,
    );
    if (problem) throw new HttpError(400, "invalid_match", problem);

    for (const m of await matchesTouching(tx, orgId, payout.id, deposit.id)) {
      throw m.payout_id === payout.id
        ? conflict("This payout is already matched to a deposit. Unmatch it first.", { matchId: m.id })
        : conflict("This deposit is already matched to another payout. Unmatch it first.", { matchId: m.id });
    }

    let row: MatchRow;
    try {
      row = await insertMatch(tx, orgId, {
        payout_id: payout.id,
        transaction_id: deposit.id,
        kind: "manual",
        rule: "manual",
        score: null,
        business_day_delta: businessDaysBetween(payout.arrival_date, deposit.posted_date), // as auto matches record it (C5)
        note,
        created_by: user.id,
      });
    } catch (err) {
      const constraint = uniqueViolation(err);
      if (!constraint) throw err;
      // Someone else matched one side at the same moment; the unique constraint kept C5.
      throw conflict(
        constraint.includes("payout")
          ? "This payout was just matched by someone else."
          : "This deposit was just matched to another payout by someone else.",
      );
    }
    await deleteRejection(tx, orgId, payout.id, deposit.id);
    await audit(tx, {
      orgId,
      actorId: user.id,
      action: "match",
      entity: "payout",
      entityId: payout.id,
      after: matchAuditView(row),
    });
    return matchView(row, payout, deposit);
  });
}

/** Unmatch. The pair is remembered so automatic matching never pairs it again. */
export async function deleteMatch(db: Database, orgId: string, user: AuthUser, matchId: string): Promise<void> {
  await db.transaction().execute(async (tx) => {
    await lockRecon(tx, orgId, "shared");
    const match = await findMatch(tx, orgId, matchId);
    if (!match) throw notFound("Match not found.");
    const [removed] = await deleteMatches(tx, orgId, [match.id]);
    if (!removed) throw notFound("Match not found."); // removed by someone else meanwhile
    await insertRejection(tx, orgId, removed.payout_id, removed.transaction_id, user.id);
    await audit(tx, {
      orgId,
      actorId: user.id,
      action: "unmatch",
      entity: "payout",
      entityId: removed.payout_id,
      before: matchAuditView(removed),
    });
  });
}

/** Dismiss an exception (a payout needing attention, or an unexpected deposit) with a reason. */
export async function createDismissal(
  db: Database,
  orgId: string,
  user: AuthUser,
  input: { entity: "payout" | "transaction"; entityId: string; reason: string },
  today: string,
): Promise<DismissalView> {
  return db.transaction().execute(async (tx) => {
    await lockRecon(tx, orgId, "shared");
    const s = await loadState(tx, orgId, today);
    if (input.entity === "payout") {
      const r = s.results.find((x) => x.payoutId === input.entityId);
      if (!r) throw notFound("Payout not found.");
      if (s.payoutDismissals.has(input.entityId)) throw conflict("This payout is already dismissed.");
      if (!isException(r.status))
        throw conflict(`This payout is ${r.status.replaceAll("_", " ")}, which isn't an exception to dismiss.`, {
          status: r.status,
        });
    } else {
      const [t] = await transactionsByIds(tx, orgId, [input.entityId]);
      if (!t) throw notFound("Transaction not found.");
      if (s.depositDismissals.has(input.entityId)) throw conflict("This deposit is already dismissed.");
      if (!s.unexpectedDepositIds.includes(input.entityId))
        throw conflict("Only an unexpected deposit (one no payout explains) can be dismissed.");
    }
    let row: DismissalRow;
    try {
      row = await insertDismissal(tx, orgId, {
        entity: input.entity,
        entity_id: input.entityId,
        reason: input.reason,
        created_by: user.id,
      });
    } catch (err) {
      if (uniqueViolation(err)) throw conflict("This was just dismissed by someone else.");
      throw err;
    }
    await audit(tx, {
      orgId,
      actorId: user.id,
      action: "dismiss",
      entity: input.entity,
      entityId: input.entityId,
      after: { dismissalId: row.id, reason: row.reason },
    });
    return dismissalView(row);
  });
}
