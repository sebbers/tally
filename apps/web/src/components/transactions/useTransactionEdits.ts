/**
 * Optimistic, versioned edits (C7).
 *
 * The query cache holds the server's rows; an edit paints its fields onto the cached rows at
 * once and remembers what they were. Edits run one at a time (a mutation scope), each with
 * the version the person saw. When one of our own edits moves a row from version v to w,
 * a later queued edit based on v is sent as w: it was made on top of ours, so it isn't a
 * conflict. Anyone else's change still is. A 409 puts the server's row in place, keeps any
 * other pending edits painted on top, rolls the rest back, and reports which rows changed.
 *
 * Live changes from other people (Track G, C11) come in through `applyLive`: a row is only
 * patched when the incoming version is newer than the cached one, and edits still in flight
 * stay painted on top, so their own 409 decides who wins, exactly as without realtime.
 */
import { useMutation, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import type { RowChange } from "../../realtime";
import {
  ApiError,
  bulkCategorize,
  conflictRows,
  patchTransaction,
  type Transaction,
  type TransactionPage,
} from "../../api/transactions";

export interface EditFields {
  categoryId?: string | null;
  note?: string | null;
}

interface Vars {
  token: number;
  bulk: boolean;
  bases: Map<string, number>;
  fields: EditFields;
}

interface Pending {
  ids: string[];
  fields: EditFields;
  previous: Map<string, EditFields>;
  sent: Map<string, number>;
}

export interface EditProblem {
  message: string;
  ids: string[];
}

type Data = InfiniteData<TransactionPage, string | null>;

export const transactionsKey = (orgId: string) => ["transactions", orgId] as const;

function pick(row: Transaction, fields: EditFields): EditFields {
  const out: EditFields = {};
  if ("categoryId" in fields) out.categoryId = row.categoryId;
  if ("note" in fields) out.note = row.note;
  return out;
}

export function useTransactionEdits(orgId: string, onProblem: (p: EditProblem) => void) {
  const qc = useQueryClient();
  const token = useRef(0);
  const pending = useRef(new Map<number, Pending>());
  const rebased = useRef(new Map<string, number>()); // `${id}@${from}` -> version our own edit produced

  /** Apply `fn` to the cached rows whose ids are in `ids`, in every filtered list of this org. */
  const updateRows = useCallback(
    (ids: Set<string>, fn: (row: Transaction) => Transaction) => {
      qc.setQueriesData<Data>({ queryKey: transactionsKey(orgId) }, (data) => {
        if (!data) return data;
        let changed = false;
        const pages = data.pages.map((p) => {
          if (!p.items.some((r) => ids.has(r.id))) return p;
          changed = true;
          return { ...p, items: p.items.map((r) => (ids.has(r.id) ? fn(r) : r)) };
        });
        return changed ? { ...data, pages } : data;
      });
    },
    [qc, orgId],
  );

  const findRow = useCallback(
    (id: string): Transaction | undefined => {
      for (const [, data] of qc.getQueriesData<Data>({ queryKey: transactionsKey(orgId) })) {
        for (const p of data?.pages ?? []) {
          const r = p.items.find((x) => x.id === id);
          if (r) return r;
        }
      }
      return undefined;
    },
    [qc, orgId],
  );

  /** Put server rows in the cache, then repaint edits still in flight on top. */
  const applyServer = useCallback(
    (rows: Transaction[]) => {
      const byId = new Map(rows.map((r) => [r.id, r]));
      updateRows(new Set(byId.keys()), (old) => {
        const fresh = byId.get(old.id)!;
        if (fresh.version < old.version) return old; // never step back to an older version
        let row = { ...fresh };
        for (const p of pending.current.values()) if (p.ids.includes(row.id)) row = { ...row, ...p.fields };
        return row;
      });
    },
    [updateRows],
  );

  /** Patch cached rows from live changes, newer versions only; repaint edits in flight on top. */
  const applyLive = useCallback(
    (changes: RowChange[]) => {
      const byId = new Map(changes.map((c) => [c.id, c]));
      updateRows(new Set(byId.keys()), (old) => {
        const c = byId.get(old.id)!;
        if (c.version <= old.version) return old; // C11: never step back to what we already have
        let row = { ...old, version: c.version };
        if (c.categoryId !== undefined) row.categoryId = c.categoryId;
        if (c.note !== undefined) row.note = c.note;
        for (const p of pending.current.values()) if (p.ids.includes(row.id)) row = { ...row, ...p.fields };
        return row;
      });
    },
    [updateRows],
  );

  /** Does this tab have an edit to this row in flight? */
  const isPending = useCallback((id: string) => {
    for (const p of pending.current.values()) if (p.ids.includes(id)) return true;
    return false;
  }, []);

  const rollback = useCallback(
    (p: Pending, ids: string[]) => {
      updateRows(new Set(ids), (row) => {
        const prev = p.previous.get(row.id);
        if (!prev) return row;
        const next = { ...row };
        // Only undo a field that still shows this edit's value.
        if ("categoryId" in prev && row.categoryId === p.fields.categoryId) next.categoryId = prev.categoryId ?? null;
        if ("note" in prev && row.note === p.fields.note) next.note = prev.note ?? null;
        return next;
      });
    },
    [updateRows],
  );

  const mutation = useMutation<Transaction[], unknown, Vars>({
    scope: { id: `transaction-edits-${orgId}` },
    mutationFn: async ({ token: t, bulk, bases, fields }) => {
      const p = pending.current.get(t)!;
      for (const [id, base] of bases) {
        let v = base;
        for (let next = rebased.current.get(`${id}@${v}`); next !== undefined; next = rebased.current.get(`${id}@${v}`))
          v = next;
        p.sent.set(id, v);
      }
      if (bulk) {
        return bulkCategorize(
          orgId,
          fields.categoryId ?? null,
          [...p.sent].map(([id, version]) => ({ id, version })),
        );
      }
      const [[id, version]] = [...p.sent] as [[string, number]];
      return [await patchTransaction(orgId, id, { version, ...fields })];
    },
    onSuccess: (rows, { token: t }) => {
      const p = pending.current.get(t);
      pending.current.delete(t);
      for (const r of rows) {
        const sent = p?.sent.get(r.id);
        if (sent !== undefined && sent !== r.version) rebased.current.set(`${r.id}@${sent}`, r.version);
      }
      applyServer(rows);
    },
    onError: (err, { token: t, bases }) => {
      const p = pending.current.get(t);
      pending.current.delete(t);
      if (!p) return;
      const conflict = conflictRows(err);
      if (conflict) {
        const changed = new Set(conflict.current.map((r) => r.id));
        applyServer(conflict.current);
        rollback(
          p,
          [...bases.keys()].filter((id) => !changed.has(id)),
        );
        const n = changed.size + conflict.missing.length;
        onProblem({
          message:
            bases.size === 1
              ? "Someone else changed this transaction, so your edit wasn't saved. You're now seeing their version."
              : `Someone else changed ${n} of these ${bases.size} transactions, so nothing was saved. You're now seeing their version.`,
          ids: [...changed, ...conflict.missing],
        });
        return;
      }
      rollback(p, [...bases.keys()]);
      onProblem({
        message: `Couldn't save: ${err instanceof ApiError ? err.message : "the server didn't answer"}.`,
        ids: [...bases.keys()],
      });
    },
  });

  const { mutate } = mutation;

  /** Edit rows optimistically. One id: PATCH. Several: bulk (category only). */
  const edit = useCallback(
    (ids: string[], fields: EditFields) => {
      const rows = ids.map(findRow).filter((r): r is Transaction => !!r);
      if (rows.length === 0) return;
      const bulk = rows.length > 1;
      if (bulk && "note" in fields) throw new Error("bulk edits set the category only");
      // Skip rows the edit wouldn't change; the server would skip them too.
      const changing = rows.filter(
        (r) =>
          ("categoryId" in fields && r.categoryId !== fields.categoryId) ||
          ("note" in fields && r.note !== fields.note),
      );
      if (changing.length === 0) return;
      const t = ++token.current;
      pending.current.set(t, {
        ids: changing.map((r) => r.id),
        fields,
        previous: new Map(changing.map((r) => [r.id, pick(r, fields)])),
        sent: new Map(),
      });
      updateRows(new Set(changing.map((r) => r.id)), (r) => ({ ...r, ...fields }));
      mutate({ token: t, bulk, bases: new Map(changing.map((r) => [r.id, r.version])), fields });
    },
    [findRow, mutate, updateRows],
  );

  return { edit, saving: mutation.isPending, applyLive, isPending, findRow };
}
