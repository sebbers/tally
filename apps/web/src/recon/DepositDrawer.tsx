/**
 * Track E: the side panel for a deposit that looks like Stripe but matches no payout. It can
 * be matched to a payout that has no deposit yet, or dismissed with a reason.
 *
 * The API offers candidates per payout, not per deposit, so the payouts to offer come from the
 * list already loaded: unmatched payouts in the same currency that still expect a deposit,
 * nearest amount first. Any payout may be matched by hand (spec rule 5); this is only the order.
 */
import { formatCents, type PayoutStatus } from "@tally/shared";
import type { Deposit, Dismissal, Payout } from "./api";
import { DismissForm } from "./DismissForm";
import { depositEntry, explainEntry, formatDate, formatTimestamp, STATUS_LABEL } from "./explain";
import type { DrawerMode } from "./PayoutDrawer";
import { DepositCard } from "./PayoutDrawer";
import { Picker, type PickOption } from "./Picker";
import { DepositPill } from "./StatusPill";
import type { ReconActions } from "./useReconActions";

const OPEN: PayoutStatus[] = ["missing_deposit", "amount_mismatch", "awaiting_deposit", "in_transit"];
const LIMIT = 20;

const dayNumber = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y!, m! - 1, d!) / 86_400_000;
};

function payoutOptions(deposit: Deposit, payouts: Payout[]): PickOption[] {
  const day = dayNumber(deposit.postedDate);
  return payouts
    .filter((p) => !p.match && p.currency === deposit.currency && OPEN.includes(p.status))
    .map((p) => ({ p, diff: deposit.amountCents - p.amountCents, days: Math.abs(dayNumber(p.arrivalDate) - day) }))
    .sort(
      (a, b) =>
        Math.abs(a.diff) - Math.abs(b.diff) || a.days - b.days || (a.p.id < b.p.id ? -1 : a.p.id > b.p.id ? 1 : 0),
    )
    .slice(0, LIMIT)
    .map(({ p, diff }) => ({
      id: p.id,
      title: p.stripePayoutId,
      detail: `${STATUS_LABEL[p.status]} · arrival ${formatDate(p.arrivalDate)}`,
      amountCents: p.amountCents,
      currency: p.currency,
      differenceCents: diff,
      tags: [],
    }));
}

interface Props {
  deposit: Deposit;
  dismissal: Dismissal | null;
  payouts: Payout[];
  today: string;
  mode: DrawerMode;
  setMode: (m: DrawerMode) => void;
  actions: ReconActions;
}

export function DepositDrawer({ deposit, dismissal, payouts, today, mode, setMode, actions }: Props) {
  const money = formatCents(deposit.amountCents, deposit.currency);
  const label = `the ${money} deposit of ${formatDate(deposit.postedDate)}`;
  const options = dismissal ? [] : payoutOptions(deposit, payouts);
  return (
    <>
      <header className="rc-drawer-head">
        <div>
          <div className="rc-drawer-amount rc-money">{money}</div>
          <div className="muted small">Bank deposit · posted {formatDate(deposit.postedDate)}</div>
        </div>
        <DepositPill dismissed={dismissal !== null} />
      </header>

      <p className="rc-what">{explainEntry(depositEntry(deposit, dismissal), today)}</p>
      <DepositCard deposit={deposit} />

      {!dismissal && (
        <section className="rc-section">
          <h2>Match to a payout</h2>
          {options.length === 0 ? (
            <p className="muted">
              No payout in {deposit.currency} is waiting for a deposit, so there's nothing to match this to.
            </p>
          ) : (
            <>
              <p className="muted small">Payouts with no deposit yet, nearest amount first.</p>
              <Picker
                key={deposit.id}
                options={options}
                autoFocus={mode === "match"}
                busy={actions.match.isPending}
                confirmLabel="Match to this payout"
                onCancel={() => setMode("view")}
                onConfirm={(o, note) =>
                  actions.match.mutate(
                    {
                      payoutId: o.id,
                      transactionId: deposit.id,
                      note: note || undefined,
                      label: `${o.title} to ${label}`,
                    },
                    { onSuccess: () => setMode("view") },
                  )
                }
              />
            </>
          )}
        </section>
      )}

      <section className="rc-section">
        <h2>Dismiss</h2>
        {dismissal ? (
          <p>
            Dismissed {formatTimestamp(dismissal.createdAt)}: <em>{dismissal.reason}</em>
          </p>
        ) : mode === "dismiss" ? (
          <DismissForm
            what="this deposit"
            busy={actions.dismiss.isPending}
            onCancel={() => setMode("view")}
            onDismiss={(reason) =>
              actions.dismiss.mutate(
                { entity: "transaction", entityId: deposit.id, reason, label },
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
    </>
  );
}
