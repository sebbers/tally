/**
 * Track G: live updates for the transactions table (C11).
 *
 * Other people's edits patch the cached rows (newer versions only). A row this person is
 * editing right now (note box open, or category palette open on it) is left alone instead:
 * their input isn't touched, the row is flagged with the usual "someone else changed this"
 * banner, and when they save, their edit still carries the version they started from, so
 * the server answers 409 and the existing conflict path shows the other person's version.
 * The held-back change is applied once they stop editing. After a reconnect, refetch.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { Transaction } from "../../api/transactions";
import { useLiveEvents, useLiveState, type RowChange } from "../../realtime";
import { transactionsKey, type EditProblem } from "./useTransactionEdits";

interface Options {
  /** Rows the person is editing right now. */
  editingIds: Set<string>;
  applyLive: (rows: RowChange[]) => void;
  isPending: (id: string) => boolean;
  findRow: (id: string) => Transaction | undefined;
  onProblem: (p: EditProblem) => void;
}

export function useLiveTransactions(orgId: string, o: Options) {
  const qc = useQueryClient();
  const { members } = useLiveState();
  const held = useRef(new Map<string, RowChange>());

  useLiveEvents("transactions", (e) => {
    if (e.t === "resync") {
      held.current.clear();
      void qc.invalidateQueries({ queryKey: transactionsKey(orgId) });
      return;
    }
    const now: RowChange[] = [];
    const hold: RowChange[] = [];
    for (const c of e.rows) {
      const cached = o.findRow(c.id);
      if (!cached || c.version <= cached.version) continue;
      // An edit of ours in flight on this row settles it by itself (success or 409).
      if (o.editingIds.has(c.id) && !o.isPending(c.id)) hold.push(c);
      else now.push(c);
    }
    if (now.length) o.applyLive(now);
    if (hold.length) {
      for (const c of hold) {
        const prev = held.current.get(c.id);
        if (!prev || prev.version < c.version) held.current.set(c.id, c);
      }
      const who = members.find((m) => m.userId === e.actorId)?.name ?? "Someone else";
      o.onProblem({
        message: `${who} just changed this transaction while you were editing it. Your edit won't overwrite theirs: saving will show you their version.`,
        ids: hold.map((c) => c.id),
      });
    }
  });

  // Once editing stops, apply what was held back (older versions are ignored by applyLive).
  const { editingIds, applyLive } = o;
  useEffect(() => {
    const ready = [...held.current.values()].filter((c) => !editingIds.has(c.id));
    if (ready.length === 0) return;
    for (const c of ready) held.current.delete(c.id);
    applyLive(ready);
  }, [editingIds, applyLive]);
}
