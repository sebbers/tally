/** Track G: who's here, for the sidebar. One avatar per person, however many tabs they have open. */
import { usePresence } from "./RealtimeProvider";
import "./realtime.css";

export const initialOf = (name: string) => (name.trim()[0] ?? "?").toUpperCase();

export function PresenceList() {
  const { status, people } = usePresence();
  if (status === "ended") return null;
  const label =
    status === "open"
      ? `${people.length} here: ${people.map((p) => (p.you ? `${p.name} (you)` : p.name)).join(", ")}`
      : "Live updates reconnecting";
  return (
    <div className="presence" aria-label={label} title={label}>
      {status === "open" ? (
        people.map((p) => (
          <span
            key={p.userId}
            className={p.you ? "presence-avatar you" : "presence-avatar"}
            style={{ background: p.color }}
            title={p.you ? `${p.name} (you)` : p.name}
            aria-hidden
          >
            {initialOf(p.name)}
          </span>
        ))
      ) : (
        <span className="presence-offline muted small">Reconnecting…</span>
      )}
    </div>
  );
}
