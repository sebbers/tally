/**
 * Track E: the manual actions (match, unmatch, dismiss) and the matching run. Correctness
 * first: no optimistic writes; every outcome, success or 409, refetches the page's data so
 * what's shown is what's stored.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../api/client";
import { createDismissal, createMatch, deleteMatch, reconKey, runMatching, type RunResult } from "./api";

export interface Notice {
  tone: "ok" | "problem";
  message: string;
}

function problemText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 409) return `${err.message} The list has been refreshed to show the latest.`;
    if (err.status === 404)
      return `${err.message} It may have been changed by someone else; the list has been refreshed.`;
    return err.message;
  }
  return "Couldn't reach Tally's server. Check your connection and try again.";
}

const n = (x: number) => x.toLocaleString("en-US");

export function runSummary(r: RunResult): string {
  const parts = [
    `${n(r.created)} new match${r.created === 1 ? "" : "es"}`,
    `${n(r.removed)} removed`,
    `${n(r.unchanged)} unchanged`,
  ];
  if (r.skipped) parts.push(`${n(r.skipped)} skipped because someone matched them meanwhile`);
  return `Matching finished: ${parts.join(", ")}.`;
}

export function useReconActions(orgId: string, notify: (n: Notice) => void) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: reconKey(orgId) });
  const common = {
    onError: (err: unknown) => notify({ tone: "problem", message: problemText(err) }),
    onSettled: () => refresh(),
  };

  const match = useMutation({
    mutationFn: (v: { payoutId: string; transactionId: string; note?: string; label: string }) =>
      createMatch(orgId, { payoutId: v.payoutId, transactionId: v.transactionId, note: v.note }),
    ...common,
    onSuccess: (_d, v) => notify({ tone: "ok", message: `Matched ${v.label}.` }),
  });
  const unmatch = useMutation({
    mutationFn: (v: { matchId: string; label: string }) => deleteMatch(orgId, v.matchId),
    ...common,
    onSuccess: (_d, v) =>
      notify({ tone: "ok", message: `Unmatched ${v.label}. Automatic matching won't pair these two again.` }),
  });
  const dismiss = useMutation({
    mutationFn: (v: { entity: "payout" | "transaction"; entityId: string; reason: string; label: string }) =>
      createDismissal(orgId, { entity: v.entity, entityId: v.entityId, reason: v.reason }),
    ...common,
    onSuccess: (_d, v) => notify({ tone: "ok", message: `Dismissed ${v.label}.` }),
  });
  const run = useMutation({
    mutationFn: () => runMatching(orgId),
    ...common,
    onSuccess: (r: RunResult) => notify({ tone: "ok", message: runSummary(r) }),
  });

  const busy = match.isPending || unmatch.isPending || dismiss.isPending || run.isPending;
  return { match, unmatch, dismiss, run, busy };
}

export type ReconActions = ReturnType<typeof useReconActions>;
