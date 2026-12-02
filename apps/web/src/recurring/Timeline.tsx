/**
 * Track F: one series' charges over time, as an inline SVG. Each charge is a dot at its
 * date and size; a step line joins them, so a price increase shows as a step. A possible
 * duplicate is drawn in the warning colour next to the charge it repeats.
 */
import { formatCents } from "@tally/shared";
import { formatDate, formatMonth, formatShortDate, type Series } from "./api";

const W = 560;
const H = 190;
const PAD = { top: 16, right: 16, bottom: 26, left: 64 };
const DAY = 86_400_000;

/** A pixel position to one decimal place, for the path string. */
const px1 = (v: number) => Math.round(v * 10) / 10;
const time = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

/** First of each month between two dates, thinned to at most `max` labels. */
function monthTicks(fromIso: string, toIso: string, max: number): string[] {
  const out: string[] = [];
  const d = new Date(`${fromIso.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  while (d.getTime() <= time(toIso)) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  const step = Math.ceil(out.length / max);
  return out.filter((_, i) => i % step === 0);
}

export function Timeline({ series }: { series: Series }) {
  const { charges, currency } = series;
  if (charges.length === 0) return null;
  const first = charges[0]!.date;
  const last = charges[charges.length - 1]!.date;
  const t0 = time(first) - 5 * DAY;
  const t1 = Math.max(time(last), time(series.nextExpected)) + 5 * DAY;

  const sizes = charges.map((c) => c.chargeCents);
  let lo = Math.min(...sizes);
  let hi = Math.max(...sizes);
  // Give a flat series some room, and keep a step from filling the whole height.
  const span = Math.max(hi - lo, Math.round(hi * 0.1), 100);
  lo = Math.max(0, lo - Math.round(span * 0.35));
  hi = hi + Math.round(span * 0.35);

  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const x = (iso: string) => PAD.left + ((time(iso) - t0) / (t1 - t0)) * innerW;
  const y = (cents: number) => PAD.top + (1 - (cents - lo) / (hi - lo)) * innerH;

  const regular = charges.filter((c) => !c.duplicateOf);
  let path = "";
  regular.forEach((c, i) => {
    const px = px1(x(c.date));
    const py = px1(y(c.chargeCents));
    path += i === 0 ? `M${px},${py}` : `H${px}V${py}`;
  });

  const ticksY = series.priceIncrease
    ? [series.priceIncrease.fromCents, series.priceIncrease.toCents]
    : hi - lo > 0 && Math.min(...sizes) !== Math.max(...sizes)
      ? [Math.min(...sizes), Math.max(...sizes)]
      : [series.typicalCents];
  const ticksX = monthTicks(first, last, 7);
  const nextX = x(series.nextExpected);
  const stepX = series.priceIncrease ? x(series.priceIncrease.on) : null;

  const summary =
    `${charges.length} charges from ${formatDate(first)} to ${formatDate(last)}` +
    (series.priceIncrease
      ? `; the price went from ${formatCents(series.priceIncrease.fromCents, currency)} to ${formatCents(series.priceIncrease.toCents, currency)} on ${formatDate(series.priceIncrease.on)}`
      : "") +
    (series.duplicates.length ? `; ${series.duplicates.length} possible duplicate` : "") +
    `. Next expected ${formatDate(series.nextExpected)}.`;

  return (
    <figure className="recur-timeline">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary}>
        {ticksY.map((c) => (
          <g key={c}>
            <line className="recur-grid" x1={PAD.left} x2={W - PAD.right} y1={y(c)} y2={y(c)} />
            <text className="recur-axis" x={PAD.left - 8} y={y(c)} dy="0.32em" textAnchor="end">
              {formatCents(c, currency)}
            </text>
          </g>
        ))}
        {ticksX.map((d) => (
          <text key={d} className="recur-axis" x={x(d)} y={H - 6} textAnchor="middle">
            {formatMonth(d)}
          </text>
        ))}
        {stepX !== null && (
          <g>
            <line className="recur-step" x1={stepX} x2={stepX} y1={PAD.top} y2={PAD.top + innerH} />
            <text className="recur-note recur-note-step" x={stepX - 6} y={PAD.top + 10} textAnchor="end">
              {formatShortDate(series.priceIncrease!.on)}: {formatCents(series.priceIncrease!.toCents, currency)}
            </text>
          </g>
        )}
        <path className="recur-line" d={path} />
        <line
          className="recur-next"
          x1={x(last)}
          x2={nextX}
          y1={y(series.lastCents)}
          y2={y(series.lastCents)}
          strokeDasharray="3 3"
        />
        <circle className="recur-dot recur-dot-next" cx={nextX} cy={y(series.lastCents)} r={3.5}>
          <title>Next expected {formatDate(series.nextExpected)}</title>
        </circle>
        {regular.map((c) => (
          <circle key={c.id} className="recur-dot" cx={x(c.date)} cy={y(c.chargeCents)} r={charges.length > 60 ? 2 : 3}>
            <title>
              {formatDate(c.date)}: {formatCents(c.chargeCents, currency)}
            </title>
          </circle>
        ))}
        {charges
          .filter((c) => c.duplicateOf)
          .map((c) => (
            <g key={c.id}>
              <circle className="recur-dot recur-dot-dup" cx={x(c.date)} cy={y(c.chargeCents) - 9} r={4.5}>
                <title>
                  Possible duplicate: {formatDate(c.date)}, {formatCents(c.chargeCents, currency)}
                </title>
              </circle>
              <text className="recur-note recur-note-dup" x={x(c.date)} y={y(c.chargeCents) - 18} textAnchor="middle">
                charged twice
              </text>
            </g>
          ))}
      </svg>
      <figcaption className="muted small">{summary}</figcaption>
    </figure>
  );
}
