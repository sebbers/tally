/**
 * Track D: the transactions table. Virtualized rows over a keyset-paginated infinite query,
 * keyboard-first (j/k, x, shift for ranges, c to categorize, n to note, / to search), with
 * optimistic, versioned edits that roll back on a 409 (C7). Live (C11): other people's edits
 * patch the rows as they happen, and their focused rows show a bar in their color.
 */
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchAccounts, fetchCategories, fetchTransactions, type Transaction } from "../api/transactions";
import { CategoryPalette } from "../components/transactions/CategoryPalette";
import { useSearchParams } from "react-router";
import { draftToFilters, EMPTY_DRAFT, FiltersBar, type FilterDraft } from "../components/transactions/FiltersBar";
import { TransactionRow } from "../components/transactions/TransactionRow";
import { useLiveTransactions } from "../components/transactions/useLiveTransactions";
import { transactionsKey, useTransactionEdits, type EditProblem } from "../components/transactions/useTransactionEdits";
import { useRowCursors, useShareCursor } from "../realtime";
import "../transactions.css";

const ROW_HEIGHT = 38;
const PREFETCH_ROWS = 60;

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

export function TransactionsPage({ orgId }: { orgId: string }) {
  // Links such as the month-end checklist's ("?category=uncategorized&from=…&to=…") open pre-filtered.
  const [params] = useSearchParams();
  const [draft, setDraft] = useState<FilterDraft>(() => draftFromParams(params));
  const { filters, invalid } = useMemo(() => draftToFilters(draft), [draft]);
  // Hold the last valid filters while an amount box has something that isn't an amount yet.
  const [applied, setApplied] = useState(filters);
  useEffect(() => {
    if (invalid.size === 0) setApplied(filters);
  }, [filters, invalid]);

  const categoriesQ = useQuery({ queryKey: ["categories", orgId], queryFn: () => fetchCategories(orgId) });
  const accountsQ = useQuery({ queryKey: ["accounts", orgId], queryFn: () => fetchAccounts(orgId) });
  const categories = useMemo(() => categoriesQ.data ?? [], [categoriesQ.data]);
  const accounts = useMemo(() => accountsQ.data ?? [], [accountsQ.data]);
  const categoryName = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const accountName = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts]);

  const list = useInfiniteQuery({
    queryKey: [...transactionsKey(orgId), applied],
    queryFn: ({ pageParam, signal }) => fetchTransactions(orgId, applied, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // Edits are written into the cache; a background refetch would only fight them.
    refetchOnWindowFocus: false,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  const rows: Transaction[] = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const total = list.data?.pages[0]?.total ?? null;

  // ---- problems from edits (409s, network) ----
  const [problem, setProblem] = useState<EditProblem | null>(null);
  const [flagged, setFlagged] = useState<Set<string>>(new Set());
  const onProblem = useCallback((p: EditProblem) => {
    setProblem(p);
    setFlagged(new Set(p.ids));
  }, []);
  useEffect(() => {
    if (flagged.size === 0) return;
    const id = setTimeout(() => setFlagged(new Set()), 6000);
    return () => clearTimeout(id);
  }, [flagged]);
  const { edit, saving, applyLive, isPending, findRow } = useTransactionEdits(orgId, onProblem);

  // ---- focus and selection (by id, so they survive new pages loading) ----
  const [focus, setFocus] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<number | null>(null);
  // The selection from before a shift-range began; the range is added to it, not swapped in.
  const rangeBase = useRef<Set<string> | null>(null);
  const [editingNote, setEditingNote] = useState<string | null>(null);
  const [palette, setPalette] = useState<string[] | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const clearSelection = useCallback(() => {
    setSelected(new Set());
    rangeBase.current = null;
  }, []);

  useEffect(() => {
    setFocus(0);
    setSelected(new Set());
    anchor.current = null;
    rangeBase.current = null;
  }, [applied]);

  const focusIndex = Math.min(focus, Math.max(rows.length - 1, 0));

  // ---- live: others' edits, our focused row, theirs ----
  const editingIds = useMemo(
    () => new Set([...(editingNote ? [editingNote] : []), ...(palette ?? [])]),
    [editingNote, palette],
  );
  useLiveTransactions(orgId, { editingIds, applyLive, isPending, findRow, onProblem });
  useShareCursor(rows[focusIndex]?.id ?? null);
  const cursors = useRowCursors();

  // ---- virtualizer and infinite scroll ----
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();
  const lastVisible = items[items.length - 1]?.index ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && lastVisible >= rows.length - PREFETCH_ROWS) void fetchNextPage();
  }, [lastVisible, rows.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const moveFocus = useCallback(
    (to: number, extend: boolean) => {
      const next = Math.max(0, Math.min(to, rows.length - 1));
      setFocus(next);
      virtualizer.scrollToIndex(next, { align: "auto" });
      if (extend) {
        const from = anchor.current ?? focusIndex;
        anchor.current = from;
        const [a, b] = from < next ? [from, next] : [next, from];
        setSelected((prev) => {
          rangeBase.current ??= prev;
          const out = new Set(rangeBase.current);
          for (const r of rows.slice(a, b + 1)) out.add(r.id);
          return out;
        });
      } else {
        anchor.current = next;
        rangeBase.current = null;
      }
    },
    [rows, virtualizer, focusIndex],
  );

  const toggle = useCallback(
    (index: number, shift: boolean) => {
      const row = rows[index];
      if (!row) return;
      setSelected((prev) => {
        const next = new Set(prev);
        if (shift && anchor.current !== null) {
          const [a, b] = anchor.current < index ? [anchor.current, index] : [index, anchor.current];
          for (const r of rows.slice(a, b + 1)) next.add(r.id);
        } else if (next.has(row.id)) next.delete(row.id);
        else next.add(row.id);
        return next;
      });
      if (!shift) anchor.current = index;
      rangeBase.current = null;
      setFocus(index);
    },
    [rows],
  );

  const onRowClick = useCallback(
    (index: number, e: React.MouseEvent) => {
      if (e.shiftKey || e.metaKey || e.ctrlKey) toggle(index, e.shiftKey);
      else {
        setFocus(index);
        anchor.current = index;
        rangeBase.current = null;
      }
    },
    [toggle],
  );

  const targets = useCallback((): string[] => {
    if (selected.size) return rows.filter((r) => selected.has(r.id)).map((r) => r.id);
    const r = rows[focusIndex];
    return r ? [r.id] : [];
  }, [selected, rows, focusIndex]);

  const onNoteStart = useCallback(
    (index: number) => {
      const r = rows[index];
      if (!r) return;
      setFocus(index);
      setEditingNote(r.id);
    },
    [rows],
  );

  const onNoteDone = useCallback(
    (id: string, value: string | null) => {
      setEditingNote(null);
      scrollRef.current?.focus();
      if (value === null) return; // Escape
      const note = value.trim() || null;
      edit([id], { note });
    },
    [edit],
  );

  // ---- keyboard ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (palette || editingNote || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTyping(e.target)) return;
      if (e.target instanceof HTMLButtonElement && (e.key === "Enter" || e.key === " ")) return;
      const k = e.key;
      if (k === "j" || k === "J" || k === "ArrowDown") moveFocus(focusIndex + 1, e.shiftKey);
      else if (k === "k" || k === "K" || k === "ArrowUp") moveFocus(focusIndex - 1, e.shiftKey);
      else if (k === "PageDown") moveFocus(focusIndex + 15, e.shiftKey);
      else if (k === "PageUp") moveFocus(focusIndex - 15, e.shiftKey);
      else if (k === "Home" || k === "g") moveFocus(0, e.shiftKey);
      else if (k === "End" || k === "G") moveFocus(rows.length - 1, e.shiftKey);
      else if (k === "x" || k === "X" || k === " ") toggle(focusIndex, e.shiftKey);
      else if (k === "c") {
        const ids = targets();
        if (ids.length) setPalette(ids);
      } else if (k === "n" || k === "Enter") onNoteStart(focusIndex);
      else if (k === "/") searchRef.current?.focus();
      else if (k === "Escape") {
        if (selected.size) clearSelection();
        else setProblem(null);
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    palette,
    editingNote,
    moveFocus,
    focusIndex,
    rows.length,
    toggle,
    targets,
    onNoteStart,
    selected.size,
    clearSelection,
  ]);

  const pick = (categoryId: string | null) => {
    if (palette) edit(palette, { categoryId });
    setPalette(null);
    clearSelection();
    scrollRef.current?.focus();
  };

  const countText = total
    ? `${total.count.toLocaleString("en-US")}${total.capped ? "+" : ""} transaction${total.count === 1 ? "" : "s"}`
    : "";

  return (
    <section className="page tx-page">
      <div className="tx-head">
        <h1>Transactions</h1>
        <span className="muted tx-count" aria-live="polite">
          {list.isFetching && !isFetchingNextPage ? "Loading…" : countText}
          {saving ? " · Saving…" : ""}
        </span>
      </div>

      <FiltersBar
        ref={searchRef}
        draft={draft}
        onChange={setDraft}
        accounts={accounts}
        categories={categories}
        invalid={invalid}
      />

      {problem && (
        <div className="tx-banner" role="alert">
          <span>{problem.message}</span>
          <button type="button" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </div>
      )}

      {selected.size > 0 && (
        <div className="tx-bulkbar">
          <strong>{selected.size.toLocaleString("en-US")} selected</strong>
          <button type="button" className="primary" onClick={() => setPalette(targets())}>
            Categorize… <kbd>c</kbd>
          </button>
          <button type="button" onClick={clearSelection}>
            Clear selection <kbd>Esc</kbd>
          </button>
        </div>
      )}

      <div
        className="tx-table"
        data-tour="transactions"
        role="grid"
        aria-rowcount={total?.capped ? -1 : (total?.count ?? rows.length) + 1}
      >
        <div className="tx-row tx-header" role="row" aria-rowindex={1}>
          <div role="columnheader" className="tx-c-check" />
          <div role="columnheader" className="tx-c-date">
            Date
          </div>
          <div role="columnheader" className="tx-c-desc">
            Description
          </div>
          <div role="columnheader" className="tx-c-account">
            Account
          </div>
          <div role="columnheader" className="tx-c-cat">
            Category
          </div>
          <div role="columnheader" className="tx-c-amount">
            Amount
          </div>
          <div role="columnheader" className="tx-c-note">
            Note
          </div>
        </div>
        <div className="tx-scroll" ref={scrollRef} tabIndex={0} aria-label="Transactions">
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {items.map((v) => {
              const row = rows[v.index]!;
              return (
                <TransactionRow
                  key={row.id}
                  row={row}
                  index={v.index}
                  top={v.start}
                  focused={v.index === focusIndex}
                  selected={selected.has(row.id)}
                  flagged={flagged.has(row.id)}
                  others={cursors.get(row.id)}
                  editingNote={editingNote === row.id}
                  accountName={accountName.get(row.accountId) ?? ""}
                  categoryName={row.categoryId ? (categoryName.get(row.categoryId) ?? "…") : null}
                  onRowClick={onRowClick}
                  onToggle={toggle}
                  onNoteStart={onNoteStart}
                  onNoteDone={onNoteDone}
                />
              );
            })}
          </div>
          {list.isError && (
            <p className="tx-empty">
              Couldn't load transactions. {list.error instanceof Error ? list.error.message : ""}
            </p>
          )}
          {list.isSuccess && rows.length === 0 && <p className="tx-empty muted">No transactions match.</p>}
          {isFetchingNextPage && <p className="tx-empty muted">Loading more…</p>}
        </div>
      </div>

      <p className="tx-help muted">
        <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>x</kbd> select · <kbd>shift</kbd>+move or click selects a range ·{" "}
        <kbd>c</kbd> categorize · <kbd>n</kbd> note · <kbd>/</kbd> search · <kbd>Esc</kbd> clear
      </p>

      {palette && (
        <CategoryPalette
          categories={categories}
          count={palette.length}
          onPick={pick}
          onClose={() => {
            setPalette(null);
            scrollRef.current?.focus();
          }}
        />
      )}
    </section>
  );
}

/** Seed the filters from the URL; unknown keys and malformed values are ignored. */
function draftFromParams(params: URLSearchParams): FilterDraft {
  const draft = { ...EMPTY_DRAFT };
  for (const key of Object.keys(EMPTY_DRAFT) as (keyof FilterDraft)[]) {
    const value = params.get(key);
    if (value === null) continue;
    if (key === "direction") {
      if (value === "in" || value === "out") draft.direction = value;
    } else if ((key === "from" || key === "to") && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      continue;
    } else {
      draft[key] = value.slice(0, 200);
    }
  }
  return draft;
}
