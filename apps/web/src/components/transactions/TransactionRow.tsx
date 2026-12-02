import { formatCents } from "@tally/shared";
import { memo, useEffect, useRef, useState } from "react";
import type { Transaction } from "../../api/transactions";
import { RowCursor, type LiveMember } from "../../realtime";

interface Props {
  row: Transaction;
  index: number;
  top: number;
  focused: boolean;
  selected: boolean;
  flagged: boolean;
  /** Other people whose cursor is on this row (Track G). */
  others?: LiveMember[];
  editingNote: boolean;
  accountName: string;
  categoryName: string | null;
  onRowClick: (index: number, e: React.MouseEvent) => void;
  onToggle: (index: number, shift: boolean) => void;
  onNoteStart: (index: number) => void;
  onNoteDone: (id: string, note: string | null) => void;
}

const DATE_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const formatDate = (iso: string) => DATE_FMT.format(new Date(`${iso}T00:00:00Z`));

function NoteInput({ initial, onDone }: { initial: string; onDone: (value: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  return (
    <input
      ref={ref}
      className="tx-note-input"
      value={value}
      maxLength={500}
      aria-label="Note"
      placeholder="Add a note"
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(value);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={() => finish(value)}
    />
  );
}

export const TransactionRow = memo(function TransactionRow(p: Props) {
  const { row } = p;
  const cls = ["tx-row", p.focused && "focused", p.selected && "selected", p.flagged && "flagged"]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={cls}
      role="row"
      aria-rowindex={p.index + 2}
      aria-selected={p.selected}
      data-index={p.index}
      style={{ transform: `translateY(${p.top}px)` }}
      onClick={(e) => p.onRowClick(p.index, e)}
      onDoubleClick={() => p.onNoteStart(p.index)}
    >
      {p.others && <RowCursor people={p.others} />}
      <div role="gridcell" className="tx-c-check">
        <input
          type="checkbox"
          tabIndex={-1}
          aria-label="Select"
          checked={p.selected}
          onClick={(e) => {
            e.stopPropagation();
            p.onToggle(p.index, e.shiftKey);
          }}
          onChange={() => undefined}
        />
      </div>
      <div role="gridcell" className="tx-c-date">
        {formatDate(row.postedDate)}
      </div>
      <div role="gridcell" className="tx-c-desc" title={row.description}>
        <span className="tx-merchant">{row.merchantName ?? row.description}</span>
        {row.merchantName && <span className="muted tx-raw">{row.description}</span>}
        {row.pending && <span className="tx-pending">pending</span>}
      </div>
      <div role="gridcell" className="tx-c-account muted">
        {p.accountName}
      </div>
      <div role="gridcell" className="tx-c-cat">
        {p.categoryName ? <span className="tx-chip">{p.categoryName}</span> : <span className="tx-uncat">—</span>}
      </div>
      <div role="gridcell" className={row.amountCents > 0 ? "tx-c-amount in" : "tx-c-amount"}>
        {formatCents(row.amountCents, row.currency)}
      </div>
      <div role="gridcell" className="tx-c-note">
        {p.editingNote ? (
          <NoteInput initial={row.note ?? ""} onDone={(v) => p.onNoteDone(row.id, v)} />
        ) : (
          <span className="muted">{row.note}</span>
        )}
      </div>
    </div>
  );
});
