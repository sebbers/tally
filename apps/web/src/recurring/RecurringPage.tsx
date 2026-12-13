/**
 * Track F: recurring charges. Series sorted by monthly cost (or name, or next charge), the
 * total monthly recurring spend, price increases and possible duplicates called out at the
 * top, and the focused series' charges over time. Keyboard: j/k move, s sorts, f jumps to the
 * next flagged series, like the transactions table.
 */
import { formatCents } from "@tally/shared";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CADENCE_LABEL, fetchRecurring, formatDate, formatShortDate, recurringKey, type Series } from "./api";
import { Timeline } from "./Timeline";
import "./recurring.css";

type SortKey = "cost" | "name" | "next";
const SORTS: { key: SortKey; label: string }[] = [
  { key: "cost", label: "Monthly cost" },
  { key: "name", label: "Name" },
  { key: "next", label: "Next charge" },
];

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const label = (s: Series) => (s.detail ? `${s.displayName} · ${s.detail}` : s.displayName);

function sortSeries(list: Series[], by: SortKey): Series[] {
  return [...list].sort((a, b) => {
    // Amounts in different currencies are never compared: currency first.
    const c = cmp(a.currency, b.currency);
    if (c) return c;
    if (by === "name") return a.displayName.localeCompare(b.displayName) || cmp(a.key, b.key);
    if (by === "next") return cmp(a.nextExpected, b.nextExpected) || cmp(a.key, b.key);
    return Number(a.lapsed) - Number(b.lapsed) || b.monthlyCents - a.monthlyCents || cmp(a.key, b.key);
  });
}

interface Flag {
  key: string;
  seriesKey: string;
  kind: "price" | "duplicate";
  text: string;
}

function flagsOf(series: Series[]): Flag[] {
  const out: Flag[] = [];
  for (const s of series) {
    if (s.priceIncrease) {
      const p = s.priceIncrease;
      out.push({
        key: `${s.key}:price`,
        seriesKey: s.key,
        kind: "price",
        text: `${label(s)} went from ${formatCents(p.fromCents, s.currency)} to ${formatCents(p.toCents, s.currency)} on ${formatDate(p.on)}.`,
      });
    }
    for (const d of s.duplicates) {
      out.push({
        key: `${s.key}:dup:${d.transactionId}`,
        seriesKey: s.key,
        kind: "duplicate",
        text: `${label(s)} charged ${formatCents(d.chargeCents, s.currency)} twice in one cycle: ${formatShortDate(d.originalDate)} and ${formatDate(d.date)}.`,
      });
    }
  }
  return out;
}

export function RecurringPage({ orgId }: { orgId: string }) {
  const q = useQuery({ queryKey: recurringKey(orgId), queryFn: () => fetchRecurring(orgId) });
  const [sort, setSort] = useState<SortKey>("cost");
  const rows = useMemo(() => sortSeries(q.data?.series ?? [], sort), [q.data, sort]);
  const flags = useMemo(() => flagsOf(q.data?.series ?? []), [q.data]);
  const flaggedKeys = useMemo(() => new Set(flags.map((f) => f.seriesKey)), [flags]);

  // Focus follows a series by key, so re-sorting keeps it on the same one.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const focusIndex = Math.max(
    0,
    rows.findIndex((r) => r.key === focusKey),
  );
  const focused = rows[focusIndex] ?? null;

  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  // "Show" on a flag brings the series' details into view (they sit below the list on narrow screens).
  const [reveal, setReveal] = useState(0);
  useEffect(() => {
    if (reveal) detailRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [reveal]);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  const focusRow = useCallback(
    (index: number) => {
      const r = rows[Math.max(0, Math.min(index, rows.length - 1))];
      if (!r) return;
      setFocusKey(r.key);
      rowRefs.current.get(r.key)?.scrollIntoView({ block: "nearest" });
    },
    [rows],
  );

  const jumpTo = useCallback((seriesKey: string) => {
    setFocusKey(seriesKey);
    rowRefs.current.get(seriesKey)?.scrollIntoView({ block: "nearest" });
    listRef.current?.focus({ preventScroll: true });
  }, []);

  const nextFlagged = useCallback(() => {
    if (rows.length === 0) return;
    for (let i = 1; i <= rows.length; i++) {
      const r = rows[(focusIndex + i) % rows.length]!;
      if (flaggedKeys.has(r.key)) return jumpTo(r.key);
    }
  }, [rows, focusIndex, flaggedKeys, jumpTo]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (e.target instanceof HTMLButtonElement && (e.key === "Enter" || e.key === " ")) return;
      const k = e.key;
      if (k === "j" || k === "ArrowDown") focusRow(focusIndex + 1);
      else if (k === "k" || k === "ArrowUp") focusRow(focusIndex - 1);
      else if (k === "PageDown") focusRow(focusIndex + 10);
      else if (k === "PageUp") focusRow(focusIndex - 10);
      else if (k === "Home" || k === "g") focusRow(0);
      else if (k === "End" || k === "G") focusRow(rows.length - 1);
      else if (k === "s") setSort((s) => SORTS[(SORTS.findIndex((x) => x.key === s) + 1) % SORTS.length]!.key);
      else if (k === "f") nextFlagged();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusRow, focusIndex, rows.length, nextFlagged]);

  const lapsedCount = rows.filter((r) => r.lapsed).length;

  return (
    <section className="page recur-page">
      <div className="recur-head">
        <h1>Recurring</h1>
        <span className="muted" aria-live="polite">
          {q.isPending ? "Finding recurring charges…" : q.isSuccess ? `${rows.length} series` : ""}
        </span>
      </div>

      {q.isError && (
        <p className="error">Couldn't load recurring charges. {q.error instanceof Error ? q.error.message : ""}</p>
      )}

      {q.isSuccess && (
        <>
          <div className="recur-totals">
            {q.data.totals.length === 0 ? (
              <span className="muted">No recurring charges found yet.</span>
            ) : (
              q.data.totals.map((t) => (
                <div key={t.currency} className="recur-total">
                  <span className="recur-total-amount">{formatCents(t.monthlyCents, t.currency)}</span>
                  <span className="muted">
                    a month in recurring charges, across {t.series} series
                    {q.data.totals.length > 1 ? ` (${t.currency})` : ""}
                  </span>
                </div>
              ))
            )}
            {lapsedCount > 0 && (
              <span className="muted small">
                {lapsedCount} lapsed series {lapsedCount === 1 ? "isn't" : "aren't"} counted.
              </span>
            )}
          </div>

          {flags.length > 0 && (
            <ul className="recur-flags" aria-label="Needs a look" data-tour="recurring-flags">
              {flags.map((f) => (
                <li key={f.key} className={`recur-flag recur-flag-${f.kind}`}>
                  <span className="recur-flag-tag">{f.kind === "price" ? "Price increase" : "Possible duplicate"}</span>
                  <span className="recur-flag-text">{f.text}</span>
                  <button
                    type="button"
                    onClick={() => {
                      jumpTo(f.seriesKey);
                      setReveal((n) => n + 1);
                    }}
                  >
                    Show
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="recur-body">
            <div className="recur-list-wrap">
              <div className="recur-sort" role="group" aria-label="Sort by">
                <span className="muted small">Sort by</span>
                {SORTS.map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    className={sort === s.key ? "active" : ""}
                    aria-pressed={sort === s.key}
                    onClick={() => setSort(s.key)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
              <div
                className="recur-table"
                role="grid"
                aria-label="Recurring series"
                aria-rowcount={rows.length + 1}
                aria-activedescendant={focused ? `recur-row-${focusIndex}` : undefined}
                tabIndex={0}
                ref={listRef}
              >
                <div className="recur-row recur-header" role="row">
                  <div role="columnheader">Merchant</div>
                  <div role="columnheader">Cadence</div>
                  <div role="columnheader" className="recur-num">
                    Typical
                  </div>
                  <div role="columnheader" className="recur-num">
                    Per month
                  </div>
                  <div role="columnheader" className="recur-num">
                    Last charge
                  </div>
                  <div role="columnheader">Next</div>
                </div>
                {rows.map((s, i) => (
                  <div
                    key={s.key}
                    id={`recur-row-${i}`}
                    ref={(el) => {
                      if (el) rowRefs.current.set(s.key, el);
                      else rowRefs.current.delete(s.key);
                    }}
                    role="row"
                    aria-selected={i === focusIndex}
                    className={["recur-row", i === focusIndex && "focused", s.lapsed && "lapsed"]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={() => {
                      setFocusKey(s.key);
                      listRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <div role="gridcell" className="recur-merchant">
                      <span className="recur-name">{s.displayName}</span>
                      {s.detail && <span className="muted recur-detail-text">{s.detail}</span>}
                      {s.priceIncrease && <span className="recur-tag recur-tag-price">price up</span>}
                      {s.duplicates.length > 0 && <span className="recur-tag recur-tag-dup">duplicate?</span>}
                      {s.lapsed && <span className="recur-tag">lapsed</span>}
                    </div>
                    <div role="gridcell" className="muted">
                      {CADENCE_LABEL[s.cadence]}
                    </div>
                    <div role="gridcell" className="recur-num">
                      {formatCents(s.typicalCents, s.currency)}
                    </div>
                    <div role="gridcell" className="recur-num recur-strong">
                      {formatCents(s.monthlyCents, s.currency)}
                    </div>
                    <div role="gridcell" className="recur-num recur-last">
                      {formatCents(s.lastCents, s.currency)}
                      <span className="muted small">{formatShortDate(s.lastDate)}</span>
                    </div>
                    <div role="gridcell" className="muted recur-date">
                      {s.lapsed ? "—" : formatDate(s.nextExpected)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {focused && <SeriesDetail key={focused.key} series={focused} ref={detailRef} />}
          </div>

          <p className="recur-help muted">
            <kbd>j</kbd>/<kbd>k</kbd> move · <kbd>s</kbd> change sort · <kbd>f</kbd> next flagged series · <kbd>g</kbd>/
            <kbd>G</kbd> first/last
          </p>
        </>
      )}
    </section>
  );
}

const RECENT = 8;

function SeriesDetail({ series: s, ref }: { series: Series; ref: React.Ref<HTMLElement> }) {
  const [all, setAll] = useState(false);
  const newestFirst = [...s.charges].reverse();
  const shown = all ? newestFirst : newestFirst.slice(0, RECENT);
  return (
    <aside className="recur-detail" ref={ref} aria-label={`${label(s)} details`}>
      <h2>{s.displayName}</h2>
      {s.detail && <p className="muted small recur-sub">{s.detail}</p>}
      <dl className="recur-facts">
        <div>
          <dt>Cadence</dt>
          <dd>{CADENCE_LABEL[s.cadence]}</dd>
        </div>
        <div>
          <dt>Typical</dt>
          <dd>{formatCents(s.typicalCents, s.currency)}</dd>
        </div>
        <div>
          <dt>Per month</dt>
          <dd>{formatCents(s.monthlyCents, s.currency)}</dd>
        </div>
        <div>
          <dt>{s.lapsed ? "Expected" : "Next"}</dt>
          <dd>
            {formatDate(s.nextExpected)}
            {s.lapsed ? " (lapsed)" : ""}
          </dd>
        </div>
      </dl>
      <Timeline series={s} />
      <table className="recur-charges">
        <caption className="muted small">
          {s.charges.length} charge{s.charges.length === 1 ? "" : "s"}, newest first
        </caption>
        <tbody>
          {shown.map((c) => (
            <tr key={c.id} className={c.duplicateOf ? "dup" : undefined}>
              <td className="recur-date">{formatDate(c.date)}</td>
              <td className="recur-desc" title={`${c.description} · ${c.accountName}`}>
                {c.description}
                {c.duplicateOf && <span className="recur-tag recur-tag-dup">possible duplicate</span>}
              </td>
              <td className="recur-num">{formatCents(c.chargeCents, s.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {s.charges.length > RECENT && (
        <button type="button" className="link recur-more" onClick={() => setAll((v) => !v)}>
          {all ? "Show fewer" : `Show all ${s.charges.length}`}
        </button>
      )}
    </aside>
  );
}
