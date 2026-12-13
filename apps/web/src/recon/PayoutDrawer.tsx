/**
 * Track E: the side panel for one payout. Why it matched (or what's wrong), the deposit, the
 * line-by-line breakdown, and the manual actions: match from the candidates, unmatch, dismiss.
 */
import { formatCents } from "@tally/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { detailKey, fetchPayoutDetail, type CheckProblem, type Deposit, type Payout, type PayoutDetail } from "./api";
import { Breakdown } from "./Breakdown";
import { DismissForm } from "./DismissForm";
import { dayGap, explainEntry, formatDate, formatTimestamp, isExceptionStatus, payoutEntry } from "./explain";
import { Picker, type PickOption } from "./Picker";
import { StatusPill } from "./StatusPill";
import type { ReconActions } from "./useReconActions";

export type DrawerMode = "view" | "match" | "unmatch" | "dismiss";

interface Props {
  orgId: string;
  payout: Payout;
  problem: CheckProblem | null;
  today: string;
  mode: DrawerMode;
  setMode: (m: DrawerMode) => void;
  actions: ReconActions;
}

const candidateOptions = (d: PayoutDetail): PickOption[] =>
  d.candidates.map((c) => ({
    id: c.transactionId,
    title: c.description,
    detail: `${formatDate(c.postedDate)} · ${dayGap(c.businessDayDelta)} · ${c.accountName}`,
    amountCents: c.amountCents,
    currency: d.currency,
    differenceCents: c.differenceCents,
    tags: [
      ...(d.mismatch?.deposit.id === c.transactionId ? ["closest Stripe deposit"] : []),
      ...(c.stripeDescription ? ["says Stripe"] : []),
      ...(c.inAutoWindow ? [] : ["outside the usual window"]),
    ],
  }));

export function PayoutDrawer({ orgId, payout, problem, today, mode, setMode, actions }: Props) {
  const detailQ = useQuery({
    queryKey: detailKey(orgId, payout.id),
    queryFn: () => fetchPayoutDetail(orgId, payout.id),
    staleTime: 10_000,
  });
  // The list is the source of status and match; the detail adds candidates and the breakdown.
  const detail = detailQ.data;
  const p = payout;
  const money = (c: number) => formatCents(c, p.currency);
  const label = `${p.stripePayoutId} (${money(p.amountCents)})`;
  const m = p.match;
  const canDismiss = isExceptionStatus(p.status) && !p.dismissal;
  const unmatchRef = useRef<HTMLButtonElement>(null);
  const matchRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (mode === "unmatch") unmatchRef.current?.focus();
    if (mode === "match") matchRef.current?.scrollIntoView({ block: "nearest" });
  }, [mode]);

  // When the lines don't add up, that's the news, so the breakdown comes first.
  const breakdown = (
    <section className="rc-section">
      <h2>What's in this payout</h2>
      {detailQ.isPending && <p className="muted">Loading the breakdown…</p>}
      {detailQ.isError && <p className="error">Couldn't load the breakdown.</p>}
      {detail && <Breakdown key={p.id} detail={detail} />}
    </section>
  );

  return (
    <>
      <header className="rc-drawer-head">
        <div>
          <div className="rc-drawer-amount rc-money">{money(p.amountCents)}</div>
          <div className="muted small">
            <span className="rc-mono">{p.stripePayoutId}</span> · created {formatDate(p.createdDate)} · arrival{" "}
            {formatDate(p.arrivalDate)}
          </div>
        </div>
        <StatusPill status={p.status} />
      </header>

      <p className="rc-what">{explainEntry(payoutEntry(p, problem), today)}</p>

      {problem && breakdown}

      {m && (
        <section className="rc-section" data-tour="why-matched">
          <h2>Why it matched</h2>
          <p className="rc-why">{m.explanation}</p>
          <dl className="rc-facts">
            <dt>How</dt>
            <dd>{m.kind === "auto" ? `Automatically (${m.rule.replaceAll("_", " ")})` : "By hand"}</dd>
            <dt>Timing</dt>
            <dd>
              Deposit posted {formatDate(m.deposit.postedDate)}, {dayGap(m.businessDayDelta)}
            </dd>
            <dt>Payout</dt>
            <dd className="rc-money">{money(p.amountCents)}</dd>
            <dt>Deposit</dt>
            <dd className="rc-money">{formatCents(m.deposit.amountCents, m.deposit.currency)}</dd>
            <dt>Difference</dt>
            <dd className={m.differenceCents === 0 ? "rc-money good" : "rc-money bad"}>
              {m.differenceCents === 0
                ? "None, same amount"
                : formatCents(m.differenceCents, p.currency, { sign: true })}
            </dd>
            {m.note && (
              <>
                <dt>Note</dt>
                <dd>{m.note}</dd>
              </>
            )}
          </dl>
          <DepositCard deposit={m.deposit} />
          {mode === "unmatch" ? (
            <div className="rc-confirm" role="alertdialog" aria-label="Confirm unmatch">
              <p>
                Unmatch this payout from the {formatCents(m.deposit.amountCents, m.deposit.currency)} deposit? Automatic
                matching won't pair these two again; you can still match them by hand.
              </p>
              <div className="rc-confirm-row">
                <button
                  ref={unmatchRef}
                  type="button"
                  className="danger"
                  disabled={actions.unmatch.isPending}
                  onClick={() => actions.unmatch.mutate({ matchId: m.id, label }, { onSuccess: () => setMode("view") })}
                >
                  {actions.unmatch.isPending ? "Unmatching…" : "Unmatch"}
                </button>
                <button type="button" onClick={() => setMode("view")}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setMode("unmatch")}>
              Unmatch <kbd>u</kbd>
            </button>
          )}
        </section>
      )}

      {!m && (
        <section className="rc-section" ref={matchRef}>
          <h2>Match by hand</h2>
          {detailQ.isPending && <p className="muted">Finding deposits…</p>}
          {detailQ.isError && <p className="error">Couldn't load deposits for this payout.</p>}
          {detail && detail.candidates.length === 0 && (
            <p className="muted">
              No unmatched deposits in {p.currency} from 5 business days before to 10 after the arrival date.
            </p>
          )}
          {detail && detail.candidates.length > 0 && (
            <>
              <p className="muted small">
                Unmatched deposits near {formatDate(p.arrivalDate)}, exact amounts first. Pick one
                {mode === "match" ? (
                  " (j/k to move, Enter to pick)"
                ) : (
                  <>
                    {" "}
                    or press <kbd>m</kbd>
                  </>
                )}
                .
              </p>
              <Picker
                key={p.id}
                options={candidateOptions(detail)}
                autoFocus={mode === "match"}
                initialId={p.mismatch?.deposit.id ?? null}
                busy={actions.match.isPending}
                confirmLabel="Match to this deposit"
                onCancel={() => setMode("view")}
                onConfirm={(o, note) =>
                  actions.match.mutate(
                    { payoutId: p.id, transactionId: o.id, note: note || undefined, label },
                    { onSuccess: () => setMode("view") },
                  )
                }
              />
            </>
          )}
        </section>
      )}

      {(canDismiss || p.dismissal) && (
        <section className="rc-section">
          <h2>Dismiss</h2>
          {p.dismissal ? (
            <p>
              Dismissed {formatTimestamp(p.dismissal.createdAt)}: <em>{p.dismissal.reason}</em>
            </p>
          ) : mode === "dismiss" ? (
            <DismissForm
              what="this payout"
              busy={actions.dismiss.isPending}
              onCancel={() => setMode("view")}
              onDismiss={(reason) =>
                actions.dismiss.mutate(
                  { entity: "payout", entityId: p.id, reason, label },
                  { onSuccess: () => setMode("view") },
                )
              }
            />
          ) : (
            <button type="button" onClick={() => setMode("dismiss")}>
              Dismiss with a reason <kbd>d</kbd>
            </button>
          )}
        </section>
      )}

      {!problem && breakdown}
    </>
  );
}

export function DepositCard({ deposit }: { deposit: Deposit }) {
  return (
    <div className="rc-deposit">
      <div className="rc-deposit-top">
        <span className="rc-ellipsis" title={deposit.description}>
          {deposit.description}
        </span>
        <span className="rc-money">{formatCents(deposit.amountCents, deposit.currency)}</span>
      </div>
      <div className="muted small">
        {formatDate(deposit.postedDate)} · {deposit.accountName}
        {deposit.pending ? " · pending" : ""}
      </div>
    </div>
  );
}
