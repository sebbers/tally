/**
 * Track H: the month-end report. A month picker (defaulting to the latest complete month of
 * the data), cash in and out, categories with inline bars, accounts, the Stripe summary, and
 * a "ready to close?" checklist. Money is shown only through formatCents (C1).
 */
import { formatCents, isYearMonth, shiftMonth } from "@tally/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { csvUrl, fetchMonthReport, type CategoryLine, type MonthReport } from "./api";
import "./reports.css";

function monthLabel(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

export function ReportsPage({ orgId }: { orgId: string }) {
  const [params, setParams] = useSearchParams();
  const asked = params.get("month");
  const month = asked && isYearMonth(asked) ? asked : null; // null: the server picks the default
  const currency = params.get("currency");

  const q = useQuery({
    queryKey: ["report", orgId, month, currency],
    queryFn: () => fetchMonthReport(orgId, month, currency),
    placeholderData: keepPreviousData,
  });

  const setMonth = (m: string) => {
    const next = new URLSearchParams(params);
    next.set("month", m);
    setParams(next, { replace: true });
  };
  const setCurrency = (c: string) => {
    const next = new URLSearchParams(params);
    next.set("currency", c);
    setParams(next, { replace: true });
  };

  const r = q.data;
  const shown = r?.month ?? month;
  return (
    <section className="page rp-page">
      <div className="rp-head">
        <h1>Month-end report</h1>
        {shown && (
          <div className="rp-picker" role="group" aria-label="Month">
            <button onClick={() => setMonth(shiftMonth(shown, -1))} aria-label="Previous month">
              ‹
            </button>
            <input
              type="month"
              value={shown}
              min={r?.data.first?.slice(0, 7)}
              max={r?.data.last?.slice(0, 7)}
              onChange={(e) => isYearMonth(e.target.value) && setMonth(e.target.value)}
              aria-label="Month"
            />
            <button onClick={() => setMonth(shiftMonth(shown, 1))} aria-label="Next month">
              ›
            </button>
          </div>
        )}
        {r && r.currencies.length > 1 && (
          <select value={r.currency} onChange={(e) => setCurrency(e.target.value)} aria-label="Currency">
            {r.currencies.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        )}
        {shown && (
          <a className="button-link" href={csvUrl(orgId, shown)} download>
            Download CSV
          </a>
        )}
      </div>

      {q.isPending && <p className="muted">Loading…</p>}
      {q.isError && <p className="error">Couldn't load the report: {q.error.message}</p>}
      {r && <Report orgId={orgId} r={r} stale={q.isPlaceholderData} />}
    </section>
  );
}

function Report({ orgId, r, stale }: { orgId: string; r: MonthReport; stale: boolean }) {
  const money = (c: number, sign = false) => formatCents(c, r.currency, { sign });
  const { cash, stripe } = r;
  const empty = cash.all.count === 0;
  return (
    <div className={stale ? "rp-body rp-stale" : "rp-body"}>
      <p className="muted rp-sub">
        {monthLabel(r.month)} · {r.from} to {r.to} by posted date · {plural(cash.all.count, "transaction")} in{" "}
        {r.currency}
        {r.pendingExcluded > 0 && ` · ${r.pendingExcluded} pending left out until they settle`}
        {r.data.latestCompleteMonth && r.month > r.data.latestCompleteMonth && " · this month isn't complete yet"}
      </p>

      <Checklist orgId={orgId} r={r} />

      <div className="rp-cards">
        <Card label="Cash in" value={money(cash.operating.inCents)} tone="good" />
        <Card label="Cash out" value={money(cash.operating.outCents)} tone="bad" />
        <Card label="Net" value={money(cash.operating.netCents, true)} />
        <Card
          label="Uncategorized"
          value={money(cash.uncategorized.netCents, true)}
          note={plural(cash.uncategorized.count, "transaction")}
          tone={cash.uncategorized.count > 0 ? "warn" : undefined}
        />
      </div>
      {cash.transfers.count > 0 && (
        <p className="muted small">
          Transfers between your own accounts are left out of cash in and out: {money(cash.transfers.inCents)} in,{" "}
          {money(cash.transfers.outCents)} out across {plural(cash.transfers.count, "transaction")} (net{" "}
          {money(cash.transfers.netCents, true)}). All accounts together changed by {money(cash.all.netCents, true)}.
        </p>
      )}

      {empty ? (
        <p className="muted">No settled transactions in this month.</p>
      ) : (
        <div className="rp-grid">
          <section className="rp-panel">
            <h2>By category</h2>
            <Categories lines={cash.byCategory} money={money} />
          </section>
          <section className="rp-panel">
            <h2>By account</h2>
            <table className="rp-table">
              <thead>
                <tr>
                  <th>Account</th>
                  <th className="num">In</th>
                  <th className="num">Out</th>
                  <th className="num">Net</th>
                </tr>
              </thead>
              <tbody>
                {cash.byAccount.map((a) => (
                  <tr key={a.accountId}>
                    <td>
                      {a.name}
                      {a.mask && <span className="muted"> ··{a.mask}</span>}
                      <div className="muted small">{plural(a.count, "transaction")}</div>
                    </td>
                    <td className="num">{money(a.inCents)}</td>
                    <td className="num">{money(a.outCents)}</td>
                    <td className="num">{money(a.netCents, true)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}

      <section className="rp-panel">
        <h2>Stripe</h2>
        <div className="rp-grid rp-stripe">
          <div>
            <h3>Activity created this month</h3>
            <dl className="rp-dl">
              <dt>Gross charges</dt>
              <dd>{money(stripe.activity.chargesCents)}</dd>
              <dt>Refunds</dt>
              <dd>{money(stripe.activity.refundsCents)}</dd>
              <dt>Disputes</dt>
              <dd>{money(stripe.activity.disputesCents)}</dd>
              {stripe.activity.adjustmentsCents !== 0 && (
                <>
                  <dt>Adjustments</dt>
                  <dd>{money(stripe.activity.adjustmentsCents)}</dd>
                </>
              )}
              {stripe.activity.otherCents !== 0 && (
                <>
                  <dt>Other</dt>
                  <dd>{money(stripe.activity.otherCents)}</dd>
                </>
              )}
              <dt>Fees</dt>
              <dd>{money(stripe.activity.feesCents)}</dd>
              <dt className="rp-total">Net</dt>
              <dd className="rp-total">{money(stripe.activity.netCents)}</dd>
            </dl>
          </div>
          <div>
            <h3>Payouts arriving this month</h3>
            <dl className="rp-dl">
              <dt>Paid out by Stripe</dt>
              <dd>{money(stripe.payouts.paidOutCents)}</dd>
              <dt>Deposited (matched in the bank)</dt>
              <dd>{money(stripe.payouts.depositedCents)}</dd>
              <dt>Payouts</dt>
              <dd>{stripe.payouts.count}</dd>
              <dt>Matched</dt>
              <dd>{stripe.payouts.statusCounts.matched ?? 0}</dd>
              <dt>Exceptions outstanding</dt>
              <dd className={stripe.payouts.exceptions.length ? "rp-warn" : undefined}>
                {stripe.payouts.exceptions.length}
              </dd>
              {(stripe.payouts.statusCounts.dismissed ?? 0) > 0 && (
                <>
                  <dt>Dismissed</dt>
                  <dd>{stripe.payouts.statusCounts.dismissed}</dd>
                </>
              )}
              {(stripe.payouts.statusCounts.in_transit ?? 0) + (stripe.payouts.statusCounts.awaiting_deposit ?? 0) >
                0 && (
                <>
                  <dt>In transit or awaiting deposit</dt>
                  <dd>
                    {(stripe.payouts.statusCounts.in_transit ?? 0) +
                      (stripe.payouts.statusCounts.awaiting_deposit ?? 0)}
                  </dd>
                </>
              )}
            </dl>
          </div>
        </div>
      </section>

      <p className="muted small">{r.balanceNote}</p>
    </div>
  );
}

function Card({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: string }) {
  return (
    <div className="rp-card">
      <div className="muted small">{label}</div>
      <div className={tone ? `rp-value rp-${tone}` : "rp-value"}>{value}</div>
      {note && <div className="muted small">{note}</div>}
    </div>
  );
}

function Categories({ lines, money }: { lines: CategoryLine[]; money: (c: number, sign?: boolean) => string }) {
  // Bar widths are display only: a share of the largest movement, never added back up as money.
  const size = (l: CategoryLine) => Math.max(Math.abs(l.netCents), l.inCents, -l.outCents);
  const max = Math.max(1, ...lines.map(size));
  return (
    <table className="rp-table">
      <tbody>
        {lines.map((l) => {
          const tone = l.kind === null ? "warn" : l.kind === "transfer" ? "muted" : l.netCents >= 0 ? "good" : "bad";
          return (
            <tr key={l.categoryId ?? "uncategorized"}>
              <td className="rp-cat">
                {l.name}
                <div className="muted small">
                  {l.kind ?? "needs a category"} · {l.count.toLocaleString("en-US")}
                </div>
              </td>
              <td className="rp-barcell" aria-hidden>
                <div className={`rp-bar rp-bg-${tone}`} style={{ width: `${(size(l) / max) * 100}%` }} />
              </td>
              <td className="num">{money(l.netCents, true)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Checklist({ orgId, r }: { orgId: string; r: MonthReport }) {
  const link = (key: string) => {
    if (key === "uncategorized") return `/o/${orgId}/transactions?category=uncategorized&from=${r.from}&to=${r.to}`;
    return `/o/${orgId}/reconcile`;
  };
  return (
    <section
      className={r.checklist.ready ? "rp-check rp-ready" : "rp-check"}
      aria-label="Ready to close?"
      data-tour="month-close"
    >
      <h2>{r.checklist.ready ? "Ready to close" : "Not ready to close yet"}</h2>
      <ul>
        {r.checklist.items.map((i) => (
          <li key={i.key} className={i.ok ? "ok" : "todo"}>
            <span className="rp-mark" aria-hidden>
              {i.ok ? "✓" : "!"}
            </span>
            <span>
              {i.label}: <strong>{i.count.toLocaleString("en-US")}</strong>
            </span>
            {!i.ok && (
              <Link to={link(i.key)} className="rp-fix">
                {i.key === "uncategorized" ? "Categorize" : "Reconcile"} →
              </Link>
            )}
            {!i.ok && i.key === "payouts_not_adding_up" && (
              <span className="muted small">
                {r.stripe.payouts.notAddingUp
                  .map(
                    (p) =>
                      `${p.stripePayoutId} off by ${formatCents(p.differenceCents ?? 0, r.currency, { sign: true })}`,
                  )
                  .join(", ")}
              </span>
            )}
            {!i.ok && i.key === "payout_exceptions" && (
              <span className="muted small">
                {r.stripe.payouts.exceptions
                  .map((p) => `${p.stripePayoutId} ${p.status.replaceAll("_", " ")}`)
                  .join(", ")}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
