/**
 * Track C. Runs automatic matching for an org and stores the results.
 * Called after imports (including the demo load) and by POST /recon/run.
 *
 * - One transaction, under the org's exclusive reconciliation lock, so two runs never
 *   interleave and a manual match/unmatch/dismiss never lands halfway through one.
 * - Manual matches are inputs, never outputs: a run never removes or changes them.
 * - Auto matches no longer chosen are deleted, new ones inserted, unchanged ones left alone,
 *   so running again with the same data changes nothing (idempotent, C5).
 * - Every insert and delete writes an audit row in the same transaction (C8).
 */
import { matchPayouts, type AutoMatch } from "@tally/shared";
import { audit, type AuditEntry } from "../audit.js";
import type { Database } from "../db/database.js";
import {
  deleteMatches,
  insertMatchesSkippingClaimed,
  listDeposits,
  listDismissals,
  listMatches,
  listPayouts,
  listRejections,
  lockRecon,
  type MatchRow,
} from "../db/queries/recon.js";

export interface ReconcileResult {
  created: number;
  removed: number;
  unchanged: number;
  /** Auto matches skipped because their payout or deposit was claimed meanwhile (C5). */
  skipped: number;
}

const sameAuto = (row: MatchRow, m: AutoMatch) =>
  row.transaction_id === m.transactionId &&
  row.rule === m.rule &&
  row.score === m.score &&
  row.business_day_delta === m.businessDayDelta;

/**
 * Resolves to counts; callers that only await it (typed Promise<void>) keep working.
 * actorId: who asked for the run (null for automatic runs after an import), for the audit log.
 */
export async function reconcileOrg(
  db: Database,
  orgId: string,
  today: string,
  actorId: string | null = null,
): Promise<ReconcileResult> {
  return db.transaction().execute(async (tx) => {
    await lockRecon(tx, orgId, "exclusive");
    const payouts = await listPayouts(tx, orgId);
    const deposits = await listDeposits(tx, orgId);
    const matches = await listMatches(tx, orgId);
    const dismissals = await listDismissals(tx, orgId);
    const rejections = await listRejections(tx, orgId);

    const out = matchPayouts({
      payouts: payouts.map((p) => ({
        id: p.id,
        amountCents: p.amount_cents,
        currency: p.currency,
        arrivalDate: p.arrival_date,
        status: p.status,
      })),
      deposits: deposits.map((d) => ({
        id: d.id,
        amountCents: d.amount_cents,
        currency: d.currency,
        postedDate: d.posted_date,
        description: d.description,
      })),
      manualMatches: matches
        .filter((m) => m.kind === "manual")
        .map((m) => ({ payoutId: m.payout_id, transactionId: m.transaction_id })),
      rejectedPairs: rejections.map((r) => ({ payoutId: r.payout_id, transactionId: r.transaction_id })),
      dismissedPayoutIds: dismissals.filter((d) => d.entity === "payout").map((d) => d.entity_id),
      dismissedDepositIds: dismissals.filter((d) => d.entity === "transaction").map((d) => d.entity_id),
      today,
    });

    const wanted = new Map(out.autoMatches.map((m) => [m.payoutId, m]));
    const existingAuto = matches.filter((m) => m.kind === "auto");
    const stale: MatchRow[] = [];
    const kept = new Set<string>();
    for (const row of existingAuto) {
      const m = wanted.get(row.payout_id);
      if (m && sameAuto(row, m)) kept.add(row.payout_id);
      else stale.push(row);
    }
    const toInsert = out.autoMatches.filter((m) => !kept.has(m.payoutId));

    // Delete first, so a deposit moving from one payout to another doesn't trip C5.
    const removed = await deleteMatches(
      tx,
      orgId,
      stale.map((r) => r.id),
    );
    const created = await insertMatchesSkippingClaimed(
      tx,
      orgId,
      toInsert.map((m) => ({
        payout_id: m.payoutId,
        transaction_id: m.transactionId,
        kind: "auto",
        rule: m.rule,
        score: m.score,
        business_day_delta: m.businessDayDelta,
        note: null,
        created_by: null,
      })),
    );

    const entries: AuditEntry[] = [
      ...removed.map((r) => ({
        orgId,
        actorId,
        action: "unmatch",
        entity: "payout",
        entityId: r.payout_id,
        before: matchAuditView(r),
      })),
      ...created.map((r) => ({
        orgId,
        actorId,
        action: "match",
        entity: "payout",
        entityId: r.payout_id,
        after: matchAuditView(r),
      })),
    ];
    for (let i = 0; i < entries.length; i += 1_000) await audit(tx, entries.slice(i, i + 1_000));

    return {
      created: created.length,
      removed: removed.length,
      unchanged: kept.size,
      skipped: toInsert.length - created.length,
    };
  });
}

/** How a match appears in the audit log. */
export function matchAuditView(r: MatchRow) {
  return {
    matchId: r.id,
    payoutId: r.payout_id,
    transactionId: r.transaction_id,
    kind: r.kind,
    rule: r.rule,
    score: r.score,
    businessDayDelta: r.business_day_delta,
    note: r.note,
  };
}
