/**
 * Track E: pick the other side of a manual match. Options are buttons, so Tab and Enter work;
 * j/k and the arrow keys move between them. A note is required when the amounts differ
 * (spec rule 5), so the note box appears only then.
 */
import { formatCents } from "@tally/shared";
import { useEffect, useRef, useState } from "react";

export interface PickOption {
  id: string;
  title: string;
  detail: string;
  amountCents: number;
  currency: string;
  differenceCents: number; // deposit minus payout
  tags: string[];
}

interface Props {
  options: PickOption[];
  /** Focus the list when it appears (the "m" key). */
  autoFocus: boolean;
  /** An option to start on, such as the near-miss deposit of an amount mismatch. */
  initialId?: string | null;
  busy: boolean;
  confirmLabel: string;
  onConfirm: (option: PickOption, note: string) => void;
  onCancel: () => void;
}

export function Picker({ options, autoFocus, initialId, busy, confirmLabel, onConfirm, onCancel }: Props) {
  const [chosen, setChosen] = useState<string | null>(initialId ?? null);
  const [note, setNote] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const option = options.find((o) => o.id === chosen) ?? null;
  const needsNote = option !== null && option.differenceCents !== 0;

  useEffect(() => {
    if (!autoFocus) return;
    const start = listRef.current?.querySelector<HTMLButtonElement>(
      initialId ? `[data-id="${CSS.escape(initialId)}"]` : "button",
    );
    (start ?? listRef.current?.querySelector<HTMLButtonElement>("button"))?.focus();
  }, [autoFocus, initialId]);

  const choose = (o: PickOption) => {
    setChosen(o.id);
    if (o.differenceCents !== 0) setTimeout(() => noteRef.current?.focus(), 0);
  };

  const onListKey = (e: React.KeyboardEvent) => {
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button.rc-pick") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === "j" || e.key === "ArrowDown") next = Math.min(at + 1, buttons.length - 1);
    else if (e.key === "k" || e.key === "ArrowUp") next = Math.max(at - 1, 0);
    else return;
    e.preventDefault();
    buttons[next]?.focus();
  };

  const submit = () => {
    if (!option || busy || (needsNote && !note.trim())) return;
    onConfirm(option, note.trim());
  };

  if (options.length === 0) return null;
  return (
    <div className="rc-picker">
      <ul className="rc-picklist" ref={listRef} onKeyDown={onListKey}>
        {options.map((o) => (
          <li key={o.id}>
            <button
              type="button"
              data-id={o.id}
              className={o.id === chosen ? "rc-pick chosen" : "rc-pick"}
              aria-pressed={o.id === chosen}
              onClick={() => choose(o)}
            >
              <span className="rc-pick-main">
                <span className="rc-pick-title">{o.title}</span>
                <span className="rc-pick-detail muted">{o.detail}</span>
              </span>
              <span className="rc-pick-side">
                <span className="rc-money">{formatCents(o.amountCents, o.currency)}</span>
                {o.differenceCents === 0 ? (
                  <span className="rc-tag good">exact amount</span>
                ) : (
                  <span className="rc-tag bad">{formatCents(o.differenceCents, o.currency, { sign: true })}</span>
                )}
                {o.tags.map((t) => (
                  <span key={t} className="rc-tag">
                    {t}
                  </span>
                ))}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {option && (
        <form
          className="rc-confirm"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {needsNote && (
            <label className="rc-note">
              <span>
                The amounts differ by <strong>{formatCents(option.differenceCents, option.currency)}</strong>. Say why
                (required):
              </span>
              <textarea
                ref={noteRef}
                value={note}
                maxLength={500}
                rows={2}
                placeholder="e.g. Bank took a $15.00 incoming wire fee"
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    onCancel();
                  }
                }}
              />
            </label>
          )}
          <div className="rc-confirm-row">
            <button type="submit" className="primary" disabled={busy || (needsNote && !note.trim())}>
              {busy ? "Saving…" : confirmLabel}
            </button>
            <button type="button" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
