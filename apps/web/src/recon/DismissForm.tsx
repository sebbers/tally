import { useEffect, useRef, useState } from "react";

/** Dismiss an exception with a required reason ("d"). Enter saves, Esc cancels. */
export function DismissForm({
  what,
  busy,
  onDismiss,
  onCancel,
}: {
  what: string;
  busy: boolean;
  onDismiss: (reason: string) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const ok = reason.trim().length > 0 && !busy;
  return (
    <form
      className="rc-dismiss"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onDismiss(reason.trim());
      }}
    >
      <label htmlFor="rc-dismiss-reason">Why can {what} be set aside? (required)</label>
      <input
        id="rc-dismiss-reason"
        ref={input}
        value={reason}
        maxLength={300}
        placeholder="e.g. Confirmed with Stripe support; funds returned to balance"
        onChange={(e) => setReason(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <div className="rc-confirm-row">
        <button type="submit" className="primary" disabled={!ok}>
          {busy ? "Saving…" : "Dismiss"}
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
