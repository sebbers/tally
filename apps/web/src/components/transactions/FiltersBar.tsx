import { parseCents } from "@tally/shared";
import { forwardRef, useEffect, useState } from "react";
import type { Account, Category, TransactionFilters } from "../../api/transactions";

/** Raw text of the amount boxes, as typed; turned into cents only when it parses. */
export interface FilterDraft {
  q: string;
  account: string;
  category: string;
  direction: "" | "in" | "out";
  from: string;
  to: string;
  min: string;
  max: string;
}

export const EMPTY_DRAFT: FilterDraft = {
  q: "",
  account: "",
  category: "",
  direction: "",
  from: "",
  to: "",
  min: "",
  max: "",
};

/** Dollars typed by a person -> whole cents for the API (C1). Null when it isn't an amount. */
function amountToCents(text: string): number | undefined | null {
  if (!text.trim()) return undefined;
  try {
    return Math.abs(parseCents(text));
  } catch {
    return null;
  }
}

export function draftToFilters(d: FilterDraft): { filters: TransactionFilters; invalid: Set<keyof FilterDraft> } {
  const invalid = new Set<keyof FilterDraft>();
  const min = amountToCents(d.min);
  const max = amountToCents(d.max);
  if (min === null) invalid.add("min");
  if (max === null) invalid.add("max");
  const filters: TransactionFilters = {
    q: d.q.trim() || undefined,
    account: d.account || undefined,
    category: d.category || undefined,
    direction: d.direction || undefined,
    from: d.from || undefined,
    to: d.to || undefined,
    min: min ?? undefined,
    max: max ?? undefined,
  };
  return { filters, invalid };
}

interface Props {
  draft: FilterDraft;
  onChange: (d: FilterDraft) => void;
  accounts: Account[];
  categories: Category[];
  invalid: Set<keyof FilterDraft>;
}

export const FiltersBar = forwardRef<HTMLInputElement, Props>(function FiltersBar(
  { draft, onChange, accounts, categories, invalid },
  searchRef,
) {
  const set = <K extends keyof FilterDraft>(k: K, v: FilterDraft[K]) => onChange({ ...draft, [k]: v });
  // The search box keeps its own text so typing never waits on a re-render of the table.
  const [q, setQ] = useState(draft.q);
  useEffect(() => setQ(draft.q), [draft.q]);
  useEffect(() => {
    if (q === draft.q) return;
    const id = setTimeout(() => onChange({ ...draft, q }), 200);
    return () => clearTimeout(id);
  }, [q, draft, onChange]);

  const active = Object.entries(draft).some(([, v]) => v !== "");

  return (
    <div className="tx-filters" role="search">
      <input
        ref={searchRef}
        className="tx-search"
        type="search"
        placeholder="Search description or merchant  ( / )"
        aria-label="Search transactions"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" || e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
      <select aria-label="Account" value={draft.account} onChange={(e) => set("account", e.target.value)}>
        <option value="">All accounts</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
            {a.mask ? ` ··${a.mask}` : ""}
          </option>
        ))}
      </select>
      <select aria-label="Category" value={draft.category} onChange={(e) => set("category", e.target.value)}>
        <option value="">All categories</option>
        <option value="uncategorized">Uncategorized</option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <select
        aria-label="Direction"
        value={draft.direction}
        onChange={(e) => set("direction", e.target.value as FilterDraft["direction"])}
      >
        <option value="">In and out</option>
        <option value="in">Money in</option>
        <option value="out">Money out</option>
      </select>
      <label className="tx-range">
        <span className="muted">From</span>
        <input type="date" aria-label="From date" value={draft.from} onChange={(e) => set("from", e.target.value)} />
        <span className="muted">to</span>
        <input type="date" aria-label="To date" value={draft.to} onChange={(e) => set("to", e.target.value)} />
      </label>
      <label className="tx-range">
        <span className="muted">Amount</span>
        <input
          className={invalid.has("min") ? "tx-amount invalid" : "tx-amount"}
          inputMode="decimal"
          placeholder="min $"
          aria-label="Minimum amount in dollars"
          aria-invalid={invalid.has("min")}
          value={draft.min}
          onChange={(e) => set("min", e.target.value)}
        />
        <span className="muted">–</span>
        <input
          className={invalid.has("max") ? "tx-amount invalid" : "tx-amount"}
          inputMode="decimal"
          placeholder="max $"
          aria-label="Maximum amount in dollars"
          aria-invalid={invalid.has("max")}
          value={draft.max}
          onChange={(e) => set("max", e.target.value)}
        />
      </label>
      {active && (
        <button type="button" className="tx-clear" onClick={() => onChange(EMPTY_DRAFT)}>
          Clear
        </button>
      )}
    </div>
  );
});
