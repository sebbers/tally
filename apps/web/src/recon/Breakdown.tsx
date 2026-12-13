/**
 * Track E: a payout line by line (spec flow 5), and whether it adds up (C6). The check comes
 * from the API (checkPayout in @tally/shared); this only lays it out. Nothing is rounded.
 */
import { formatCents } from "@tally/shared";
import { useState } from "react";
import type { PayoutDetail } from "./api";
import { formatDate } from "./explain";

const SHOW_LINES = 100;

export function Breakdown({ detail }: { detail: PayoutDetail }) {
  const { check, lines } = detail.breakdown;
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const cur = detail.currency;
  const money = (c: number) => formatCents(c, cur);

  if (check.count === 0) {
    return (
      <p className="muted">
        No balance transactions are recorded for this payout, so it can't be checked yet. They arrive with the next
        Stripe import.
      </p>
    );
  }

  const rows: [string, number, boolean][] = [
    ["Charges", check.gross.charges, true],
    ["Refunds", check.gross.refunds, true],
    ["Disputes", check.gross.disputes, check.gross.disputes !== 0],
    ["Stripe fees", check.feesCents, true],
    ["Adjustments", check.gross.adjustments, check.gross.adjustments !== 0],
    ["Other", check.gross.other, check.gross.other !== 0],
  ];
  const shown = all ? lines : lines.slice(0, SHOW_LINES);

  return (
    <div className="rc-breakdown" data-tour="breakdown">
      {check.addsUp ? (
        <div className="rc-check good" role="status">
          <strong>Adds up.</strong> {check.count.toLocaleString("en-US")} Stripe line
          {check.count === 1 ? "" : "s"} net to exactly {money(check.payoutAmountCents)}.
        </div>
      ) : (
        <div className="rc-check bad" role="status">
          <strong>Doesn't add up.</strong>{" "}
          {check.differenceCents !== 0 ? (
            <>
              The lines net to {money(check.sumNetCents)}, but the payout is {money(check.payoutAmountCents)}: a
              difference of <strong>{formatCents(check.differenceCents, cur, { sign: true })}</strong>.
            </>
          ) : (
            <>The total matches, but some lines don't satisfy amount − fee = net.</>
          )}
          {check.inconsistentTxnIds.length > 0 && (
            <>
              {" "}
              {check.inconsistentTxnIds.length} line{check.inconsistentTxnIds.length === 1 ? " has" : "s have"} an
              amount minus fee that doesn't equal its net (marked below).
            </>
          )}
        </div>
      )}

      <table className="rc-sum">
        <tbody>
          {rows
            .filter(([, , show]) => show)
            .map(([label, cents]) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                <td className="rc-money">{money(cents)}</td>
              </tr>
            ))}
          <tr className="rc-sum-total">
            <th scope="row">Lines add up to</th>
            <td className="rc-money">{money(check.sumNetCents)}</td>
          </tr>
          <tr>
            <th scope="row">Payout amount</th>
            <td className="rc-money">{money(check.payoutAmountCents)}</td>
          </tr>
          <tr className={check.differenceCents === 0 ? "rc-sum-diff good" : "rc-sum-diff bad"}>
            <th scope="row">Difference</th>
            <td className="rc-money">
              {check.differenceCents === 0 ? money(0) : formatCents(check.differenceCents, cur, { sign: true })}
            </td>
          </tr>
        </tbody>
      </table>

      <button type="button" className="rc-linkbtn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? "Hide" : "Show"} all {lines.length.toLocaleString("en-US")} lines
      </button>
      {open && (
        <div className="rc-lines-wrap">
          <table className="rc-lines">
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Description</th>
                <th className="rc-num">Amount</th>
                <th className="rc-num">Fee</th>
                <th className="rc-num">Net</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((l) => (
                <tr key={l.id} className={check.inconsistentTxnIds.includes(l.id) ? "bad" : undefined}>
                  <td>{formatDate(l.createdDate, false)}</td>
                  <td>{l.type.replaceAll("_", " ")}</td>
                  <td className="rc-ellipsis" title={l.description ?? l.stripeTxnId}>
                    {l.description ?? l.stripeTxnId}
                  </td>
                  <td className="rc-num">{formatCents(l.amountCents, l.currency)}</td>
                  <td className="rc-num">{l.feeCents ? formatCents(-l.feeCents, l.currency) : "—"}</td>
                  <td className="rc-num">{formatCents(l.netCents, l.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!all && lines.length > SHOW_LINES && (
            <button type="button" className="rc-linkbtn" onClick={() => setAll(true)}>
              Show the other {(lines.length - SHOW_LINES).toLocaleString("en-US")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
