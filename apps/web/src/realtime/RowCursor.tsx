/** Track G: other people on a row: a thin bar in the first person's color, and initials. */
import type { LiveMember } from "./protocol";
import { initialOf } from "./PresenceList";
import "./realtime.css";

export function RowCursor({ people }: { people: LiveMember[] }) {
  const first = people[0];
  if (!first) return null;
  const names = people.map((p) => p.name).join(", ");
  return (
    <>
      <span className="live-cursor-bar" style={{ background: first.color }} aria-hidden />
      <span className="live-cursor-tags" title={`${names} ${people.length === 1 ? "is" : "are"} here`} aria-hidden>
        {people.slice(0, 3).map((p) => (
          <span key={p.conn} className="live-cursor-tag" style={{ background: p.color }}>
            {initialOf(p.name)}
          </span>
        ))}
      </span>
    </>
  );
}
