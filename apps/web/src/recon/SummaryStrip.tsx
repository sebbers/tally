import { formatCents, type PayoutStatus } from "@tally/shared";
import { attentionTotals, type Entry } from "./explain";
import type { PayoutList } from "./api";

const n = (x: number) => x.toLocaleString("en-US");

interface Props {
  data: PayoutList | undefined;
  queue: Entry[];
  onFilter: (status: PayoutStatus | "all") => void;
}

/** Four numbers a visitor reads first: matched, exceptions, money in question, set aside. */
export function SummaryStrip({ data, queue, onFilter }: Props) {
  if (!data) {
    return (
      <div className="rc-strip" aria-busy="true">
        {["Matched", "Exceptions", "Needs attention", "Dismissed"].map((t) => (
          <div key={t} className="rc-tile">
            <span className="rc-tile-label">{t}</span>
            <span className="rc-tile-value rc-skeleton">&nbsp;</span>
            <span className="rc-tile-sub">&nbsp;</span>
          </div>
        ))}
      </div>
    );
  }
  const c = data.counts;
  const total = data.payouts.length;
  const onTheWay = c.in_transit + c.awaiting_deposit;
  const payoutExceptions = queue.filter((e) => e.kind === "payout").length;
  const deposits = queue.length - payoutExceptions;
  const totals = attentionTotals(queue);
  const dismissed = c.dismissed + data.dismissedDeposits.length;

  return (
    <div className="rc-strip" data-tour="summary">
      <button type="button" className="rc-tile" onClick={() => onFilter("matched")}>
        <span className="rc-tile-label">Matched</span>
        <span className="rc-tile-value good">{n(c.matched)}</span>
        <span className="rc-tile-sub">
          of {n(total)} payout{total === 1 ? "" : "s"}
          {onTheWay > 0 ? ` · ${n(onTheWay)} on the way` : ""}
        </span>
      </button>
      <div className={queue.length ? "rc-tile alert" : "rc-tile"}>
        <span className="rc-tile-label">Exceptions</span>
        <span className={queue.length ? "rc-tile-value bad" : "rc-tile-value good"}>{n(queue.length)}</span>
        <span className="rc-tile-sub">
          {queue.length === 0
            ? "nothing needs a look"
            : `${n(payoutExceptions)} payout${payoutExceptions === 1 ? "" : "s"}, ${n(deposits)} deposit${deposits === 1 ? "" : "s"}`}
        </span>
      </div>
      <div className={queue.length ? "rc-tile alert" : "rc-tile"}>
        <span className="rc-tile-label">Needs attention</span>
        <span className={totals.length ? "rc-tile-value bad" : "rc-tile-value good"}>
          {totals.length === 0 ? formatCents(0) : totals.map((t) => formatCents(t.cents, t.currency)).join(" + ")}
        </span>
        <span
          className="rc-tile-sub"
          title="Whole payouts that are missing or failed, the difference when a deposit is short or over, and unexpected deposits."
        >
          missing, short, over, failed or unexpected
        </span>
      </div>
      <button type="button" className="rc-tile" onClick={() => onFilter("dismissed")}>
        <span className="rc-tile-label">Dismissed</span>
        <span className="rc-tile-value">{n(dismissed)}</span>
        <span className="rc-tile-sub">set aside with a reason</span>
      </button>
    </div>
  );
}
