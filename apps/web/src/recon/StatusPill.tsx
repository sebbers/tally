import type { PayoutStatus } from "@tally/shared";
import { STATUS_LABEL, STATUS_TONE } from "./explain";

export function StatusPill({ status }: { status: PayoutStatus }) {
  return <span className={`rc-pill ${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span>;
}

export function DepositPill({ dismissed }: { dismissed: boolean }) {
  return dismissed ? (
    <span className="rc-pill quiet">Dismissed</span>
  ) : (
    <span className="rc-pill bad">Unexpected deposit</span>
  );
}
