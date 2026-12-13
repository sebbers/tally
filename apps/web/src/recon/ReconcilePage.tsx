/**
 * Track E: the reconciliation page, the first screen of the demo. A summary strip, the
 * exception queue, every payout with a status filter, and a side panel that explains a payout
 * and takes the manual actions. Keyboard-first like the transactions table: j/k move, Enter
 * opens, Esc closes, m match, u unmatch, d dismiss.
 */
import { formatCents, PAYOUT_STATUSES, type PayoutStatus } from "@tally/shared";
import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { checksKey, fetchChecks, fetchPayoutList, listKey, type CheckProblem, type Payout } from "./api";
import { DepositDrawer } from "./DepositDrawer";
import {
  depositEntry,
  exceptionQueue,
  explainEntry,
  formatDate,
  isExceptionStatus,
  payoutEntry,
  STATUS_LABEL,
  type Entry,
} from "./explain";
import { PayoutDrawer, type DrawerMode } from "./PayoutDrawer";
import { DepositPill, StatusPill } from "./StatusPill";
import { SummaryStrip } from "./SummaryStrip";
import { useReconActions, type Notice } from "./useReconActions";
import "./recon.css";

type Filter = PayoutStatus | "all";
type Section = "queue" | "all";
type Row =
  | { t: "head"; section: Section }
  | { t: "entry"; section: Section; entry: Entry; nav: number; id: string }
  | { t: "empty"; section: Section; text: string };

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

const n = (x: number) => x.toLocaleString("en-US");

function canMatch(e: Entry) {
  return e.kind === "payout" ? e.payout.match === null : e.dismissal === null;
}
function canDismiss(e: Entry) {
  return e.kind === "payout" ? isExceptionStatus(e.payout.status) && !e.payout.dismissal : e.dismissal === null;
}

export function ReconcilePage({ orgId }: { orgId: string }) {
  const listQ = useQuery({ queryKey: listKey(orgId), queryFn: () => fetchPayoutList(orgId) });
  const checksQ = useQuery({ queryKey: checksKey(orgId), queryFn: () => fetchChecks(orgId) });
  const data = listQ.data;
  const problems = useMemo(
    () => new Map<string, CheckProblem>((checksQ.data?.problems ?? []).map((x) => [x.payoutId, x])),
    [checksQ.data],
  );
  const [filter, setFilter] = useState<Filter>("all");
  const [notice, setNotice] = useState<Notice | null>(null);
  const actions = useReconActions(orgId, setNotice);

  useEffect(() => {
    if (notice?.tone !== "ok") return;
    const id = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(id);
  }, [notice]);

  // ---- rows: the queue, then all payouts (filtered) ----
  const queue = useMemo(
    () => (data ? exceptionQueue(data.payouts, data.unexpectedDeposits, problems) : []),
    [data, problems],
  );
  const rows = useMemo<Row[]>(() => {
    if (!data) return [];
    const out: Row[] = [{ t: "head", section: "queue" }];
    let nav = 0;
    for (const e of queue) out.push({ t: "entry", section: "queue", entry: e, nav: nav++, id: `queue:${e.key}` });
    if (queue.length === 0)
      out.push({
        t: "empty",
        section: "queue",
        text:
          data.payouts.length === 0
            ? "Nothing to check yet."
            : "Nothing needs attention. Every payout that should have arrived is matched to a deposit.",
      });
    out.push({ t: "head", section: "all" });
    const shown: Entry[] = data.payouts
      .filter((p) => filter === "all" || p.status === filter)
      .map((p) => payoutEntry(p, problems.get(p.id) ?? null));
    if (filter === "dismissed") for (const d of data.dismissedDeposits) shown.push(depositEntry(d, d.dismissal));
    for (const e of shown) out.push({ t: "entry", section: "all", entry: e, nav: nav++, id: `all:${e.key}` });
    if (shown.length === 0)
      out.push({
        t: "empty",
        section: "all",
        text:
          data.payouts.length === 0
            ? "No payouts yet. Connect Stripe and import, and they'll appear here."
            : `No payouts are ${STATUS_LABEL[filter as PayoutStatus]?.toLowerCase() ?? "here"}.`,
      });
    return out;
  }, [data, queue, filter, problems]);
  const navRows = useMemo(() => rows.filter((r): r is Extract<Row, { t: "entry" }> => r.t === "entry"), [rows]);
  const rowIndexOf = useMemo(
    () => new Map(rows.map((r, i) => [r.t === "entry" ? r.id : `${r.t}:${r.section}`, i])),
    [rows],
  );

  // ---- focus, by row id so it survives refetches; falls back to the last index ----
  const [focusId, setFocusId] = useState<string | null>(null);
  const lastNav = useRef(0);
  const focusNav = useMemo(() => {
    const r = focusId ? navRows.find((x) => x.id === focusId) : undefined;
    if (r) return r.nav;
    return Math.min(lastNav.current, Math.max(navRows.length - 1, 0));
  }, [focusId, navRows]);
  lastNav.current = focusNav;
  const focused = navRows[focusNav];

  // ---- the drawer: which entry and what it's doing ----
  const [open, setOpen] = useState<{ key: string; mode: DrawerMode } | null>(null);
  const openEntry = useMemo<Entry | null>(() => {
    if (!open || !data) return null;
    const [kind, id] = [open.key.slice(0, 1), open.key.slice(2)];
    if (kind === "p") {
      const p = data.payouts.find((x) => x.id === id);
      return p ? payoutEntry(p, problems.get(p.id) ?? null) : null;
    }
    const u = data.unexpectedDeposits.find((x) => x.id === id);
    if (u) return depositEntry(u);
    const d = data.dismissedDeposits.find((x) => x.id === id);
    return d ? depositEntry(d, d.dismissal) : null;
  }, [open, data, problems]);
  const setMode = useCallback((mode: DrawerMode) => setOpen((o) => (o ? { ...o, mode } : o)), []);

  // ---- the virtual list ----
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => {
      const r = rows[i];
      if (!r) return 40;
      if (r.t === "head") return r.section === "all" ? 92 : 52;
      if (r.t === "empty") return 56;
      return r.section === "queue" ? 66 : 40;
    },
    getItemKey: (i) => {
      const r = rows[i];
      return r ? (r.t === "entry" ? r.id : `${r.t}:${r.section}`) : i;
    },
    overscan: 10,
  });

  const moveTo = useCallback(
    (nav: number, follow: boolean) => {
      const r = navRows[Math.max(0, Math.min(nav, navRows.length - 1))];
      if (!r) return;
      setFocusId(r.id);
      lastNav.current = r.nav;
      const idx = rowIndexOf.get(r.id);
      if (idx !== undefined) virtualizer.scrollToIndex(idx, { align: "auto" });
      if (follow) setOpen((o) => (o ? { key: r.entry.key, mode: "view" } : o));
    },
    [navRows, rowIndexOf, virtualizer],
  );

  const openFocused = useCallback(
    (mode: DrawerMode) => {
      if (!focused) return;
      setOpen({ key: focused.entry.key, mode });
    },
    [focused],
  );

  const backToList = useCallback(() => scrollRef.current?.focus({ preventScroll: true }), []);

  // After a filter change, land on the first row of "All payouts", not wherever the index was.
  const jumpToAll = useRef(false);
  const changeFilter = useCallback((f: Filter) => {
    setFilter(f);
    jumpToAll.current = true;
  }, []);
  useEffect(() => {
    if (!jumpToAll.current) return;
    jumpToAll.current = false;
    const first = navRows.find((r) => r.section === "all");
    if (first) {
      setFocusId(first.id);
      lastNav.current = first.nav;
    }
    const idx = rowIndexOf.get("head:all");
    if (idx !== undefined) virtualizer.scrollToIndex(idx, { align: "start" });
  }, [navRows, rowIndexOf, virtualizer]);

  // A new entry in the drawer starts at its top, not where the last one was scrolled to.
  const drawerRef = useRef<HTMLElement>(null);
  const openKey = open?.key;
  useEffect(() => {
    drawerRef.current?.scrollTo({ top: 0 });
  }, [openKey]);

  // ---- keyboard ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const inDrawer = e.target instanceof Node && drawerRef.current?.contains(e.target);
      if (e.key === "Escape") {
        if (isTyping(e.target)) return; // inputs cancel themselves
        if (open && open.mode !== "view") setMode("view");
        else if (open) setOpen(null);
        else setNotice(null);
        backToList();
        e.preventDefault();
        return;
      }
      if (inDrawer || isTyping(e.target)) return;
      if (e.target instanceof HTMLButtonElement && (e.key === "Enter" || e.key === " ")) return;
      const k = e.key;
      const follow = open !== null;
      if (k === "j" || k === "ArrowDown") moveTo(focusNav + 1, follow);
      else if (k === "k" || k === "ArrowUp") moveTo(focusNav - 1, follow);
      else if (k === "g" || k === "Home") moveTo(0, follow);
      else if (k === "G" || k === "End") moveTo(navRows.length - 1, follow);
      else if (k === "Enter" || k === "o") openFocused("view");
      else if (k === "m" && focused) {
        if (canMatch(focused.entry)) openFocused("match");
        else
          setNotice({
            tone: "problem",
            message:
              focused.entry.kind === "payout"
                ? "This payout is already matched. Press u to unmatch it first."
                : "This deposit was dismissed, so there's nothing to match.",
          });
      } else if (k === "u" && focused) {
        if (focused.entry.kind === "payout" && focused.entry.payout.match) openFocused("unmatch");
        else setNotice({ tone: "problem", message: "There's no match here to undo." });
      } else if (k === "d" && focused) {
        if (canDismiss(focused.entry)) openFocused("dismiss");
        else
          setNotice({
            tone: "problem",
            message: "Only an exception (or an unexpected deposit) that isn't already dismissed can be dismissed.",
          });
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setMode, backToList, moveTo, focusNav, navRows.length, openFocused, focused]);

  // Focus the list on arrival so the keys work straight away.
  useEffect(() => {
    if (listQ.isSuccess) backToList();
  }, [listQ.isSuccess, backToList]);

  const onRowClick = (r: Extract<Row, { t: "entry" }>) => {
    setFocusId(r.id);
    lastNav.current = r.nav;
    setOpen({ key: r.entry.key, mode: "view" });
    backToList();
  };

  const filterOptions = useMemo(() => {
    if (!data) return [];
    return [
      { f: "all" as Filter, label: "All", count: data.payouts.length },
      ...PAYOUT_STATUSES.filter((s) => data.counts[s] > 0 || s === filter).map((s) => ({
        f: s as Filter,
        label: STATUS_LABEL[s],
        count: data.counts[s] + (s === "dismissed" ? data.dismissedDeposits.length : 0),
      })),
    ];
  }, [data, filter]);

  const items = virtualizer.getVirtualItems();

  return (
    <section className="page rc-page">
      <div className="rc-head">
        <div>
          <h1>Reconcile</h1>
          <p className="muted rc-lede">
            Every Stripe payout, the bank deposit it became, and anything that doesn't line up.
          </p>
        </div>
        <div className="rc-run">
          {data && <span className="muted small">As of {formatDate(data.today)}</span>}
          <button
            type="button"
            className="primary"
            disabled={actions.run.isPending || !data}
            onClick={() => actions.run.mutate()}
          >
            {actions.run.isPending ? "Matching…" : "Run matching"}
          </button>
        </div>
      </div>

      <SummaryStrip data={data} queue={queue} onFilter={changeFilter} />

      {notice && (
        <div className={`rc-banner ${notice.tone}`} role={notice.tone === "problem" ? "alert" : "status"}>
          <span>{notice.message}</span>
          <button type="button" onClick={() => setNotice(null)}>
            Close
          </button>
        </div>
      )}

      <div className={openEntry ? "rc-body with-drawer" : "rc-body"}>
        <div className="rc-list" ref={scrollRef} tabIndex={0} aria-label="Payouts and exceptions" role="list">
          {listQ.isPending && <p className="rc-empty muted">Loading payouts…</p>}
          {listQ.isError && (
            <div className="rc-empty">
              <p className="error">Couldn't load payouts. {listQ.error instanceof Error ? listQ.error.message : ""}</p>
              <button type="button" onClick={() => void listQ.refetch()}>
                Try again
              </button>
            </div>
          )}
          {data && (
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {items.map((v) => {
                const r = rows[v.index]!;
                return (
                  <div
                    key={v.key}
                    data-index={v.index}
                    ref={virtualizer.measureElement}
                    className="rc-vrow"
                    style={{ transform: `translateY(${v.start}px)` }}
                  >
                    {r.t === "head" ? (
                      r.section === "queue" ? (
                        <div className="rc-section-head">
                          <h2>Needs attention</h2>
                          <span className="muted">{queue.length ? n(queue.length) : "none"}</span>
                        </div>
                      ) : (
                        <div className="rc-section-head all">
                          <div className="rc-section-title">
                            <h2>All payouts</h2>
                            <span className="muted">newest arrival first</span>
                          </div>
                          <div className="rc-filters" role="group" aria-label="Filter by status">
                            {filterOptions.map((o) => (
                              <button
                                key={o.f}
                                type="button"
                                className={o.f === filter ? "rc-chip on" : "rc-chip"}
                                aria-pressed={o.f === filter}
                                onClick={() => changeFilter(o.f)}
                              >
                                {o.label} <span className="rc-chip-n">{n(o.count)}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )
                    ) : r.t === "empty" ? (
                      <p className="rc-empty muted">{r.text}</p>
                    ) : (
                      <EntryRow
                        row={r}
                        today={data.today}
                        focused={r.nav === focusNav}
                        open={openEntry?.kind === r.entry.kind && open?.key === r.entry.key}
                        onClick={() => onRowClick(r)}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {openEntry && data && open && (
          <aside className="rc-drawer" ref={drawerRef} aria-label="Details">
            <button
              type="button"
              className="rc-close"
              aria-label="Close"
              onClick={() => {
                setOpen(null);
                backToList();
              }}
            >
              ×
            </button>
            {openEntry.kind === "payout" ? (
              <PayoutDrawer
                key={openEntry.key}
                orgId={orgId}
                payout={openEntry.payout}
                problem={openEntry.problem}
                today={data.today}
                mode={open.mode}
                setMode={setMode}
                actions={actions}
              />
            ) : (
              <DepositDrawer
                key={openEntry.key}
                deposit={openEntry.deposit}
                dismissal={openEntry.dismissal}
                payouts={data.payouts}
                today={data.today}
                mode={open.mode}
                setMode={setMode}
                actions={actions}
              />
            )}
          </aside>
        )}
      </div>

      <p className="rc-help muted">
        <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close · <kbd>m</kbd> match ·{" "}
        <kbd>u</kbd> unmatch · <kbd>d</kbd> dismiss · click a status above to filter
      </p>
    </section>
  );
}

function EntryRow({
  row,
  today,
  focused,
  open,
  onClick,
}: {
  row: Extract<Row, { t: "entry" }>;
  today: string;
  focused: boolean;
  open: boolean;
  onClick: () => void;
}) {
  const e = row.entry;
  const cls = `rc-row ${row.section}${focused ? " focused" : ""}${open ? " open" : ""}`;
  if (e.kind === "deposit") {
    const d = e.deposit;
    return (
      <div
        className={cls}
        role="listitem"
        aria-current={focused || undefined}
        data-tour={`${row.section}-deposit`}
        onClick={onClick}
      >
        <div className="rc-row-main">
          <span className="rc-c-date">{formatDate(d.postedDate)}</span>
          <span className="rc-c-id rc-ellipsis" title={d.description}>
            {d.description}
          </span>
          <span className="rc-c-amount rc-money">{formatCents(d.amountCents, d.currency)}</span>
          <span className="rc-c-status">
            <DepositPill dismissed={e.dismissal !== null} />
          </span>
          {row.section === "all" && (
            <span className="rc-c-detail muted rc-ellipsis">{e.dismissal ? e.dismissal.reason : ""}</span>
          )}
        </div>
        {row.section === "queue" && <div className="rc-row-why">{explainEntry(e, today)}</div>}
      </div>
    );
  }
  const p = e.payout;
  // The guided tour finds rows by what they show, e.g. "queue-missing_deposit".
  const tourKey = e.problem && p.status === "matched" ? "not_adding_up" : p.status;
  return (
    <div
      className={cls}
      role="listitem"
      aria-current={focused || undefined}
      data-tour={`${row.section}-${tourKey}`}
      onClick={onClick}
    >
      <div className="rc-row-main">
        <span className="rc-c-date">{formatDate(p.arrivalDate)}</span>
        <span className="rc-c-id rc-mono rc-ellipsis">{p.stripePayoutId}</span>
        <span className="rc-c-amount rc-money">{formatCents(p.amountCents, p.currency)}</span>
        <span className="rc-c-status">
          {e.problem && p.status === "matched" && row.section === "queue" ? (
            <span className="rc-pill bad">Doesn't add up</span>
          ) : (
            <StatusPill status={p.status} />
          )}
          {e.problem && (p.status !== "matched" || row.section === "all") && (
            <span className="rc-flag" title="The Stripe lines don't add up to the payout">
              {" "}
              ≠
            </span>
          )}
        </span>
        {row.section === "all" && <span className="rc-c-detail muted rc-ellipsis">{rowDetail(p)}</span>}
      </div>
      {row.section === "queue" && <div className="rc-row-why">{explainEntry(e, today)}</div>}
    </div>
  );
}

/** The short right-hand column of the full list. */
function rowDetail(p: Payout): string {
  if (p.match) {
    const diff = p.match.differenceCents
      ? ` (${formatCents(p.match.differenceCents, p.currency, { sign: true })})`
      : "";
    return `${p.match.kind === "manual" ? "By hand · " : ""}${p.match.deposit.description} · ${formatDate(p.match.deposit.postedDate, false)}${diff}`;
  }
  if (p.mismatch)
    return `Closest deposit off by ${formatCents(p.mismatch.differenceCents, p.currency, { sign: true })}`;
  if (p.dismissal) return p.dismissal.reason;
  return "";
}
