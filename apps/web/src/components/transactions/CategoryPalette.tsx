import { useEffect, useMemo, useRef, useState } from "react";
import type { Category } from "../../api/transactions";

interface Props {
  categories: Category[];
  count: number;
  onPick: (categoryId: string | null) => void;
  onClose: () => void;
}

interface Option {
  id: string | null;
  name: string;
  kind: string;
}

/** "c, then type": a small command palette for choosing a category. */
export function CategoryPalette({ categories, count, onPick, onClose }: Props) {
  const [text, setText] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const options = useMemo<Option[]>(() => {
    const all: Option[] = [
      ...categories.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      { id: null, name: "Uncategorized", kind: "clear" },
    ];
    const t = text.trim().toLowerCase();
    if (!t) return all;
    // Prefix matches first, then matches anywhere in the name.
    const starts = all.filter((o) => o.name.toLowerCase().startsWith(t));
    const contains = all.filter((o) => !starts.includes(o) && o.name.toLowerCase().includes(t));
    return [...starts, ...contains];
  }, [categories, text]);

  useEffect(() => setIndex(0), [text]);

  const choose = (o: Option | undefined) => {
    if (o) onPick(o.id);
  };

  return (
    <div className="tx-palette-backdrop" onMouseDown={onClose}>
      <div
        className="tx-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Choose a category"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="tx-palette-title">
          Categorize {count === 1 ? "1 transaction" : `${count.toLocaleString("en-US")} transactions`}
        </div>
        <input
          ref={input}
          value={text}
          placeholder="Type a category…"
          aria-label="Category"
          aria-controls="tx-palette-list"
          aria-activedescendant={options[index] ? `tx-opt-${index}` : undefined}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setIndex((i) => Math.min(i + 1, options.length - 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setIndex((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(options[index]);
            }
          }}
        />
        <ul id="tx-palette-list" role="listbox" className="tx-palette-list">
          {options.length === 0 && <li className="muted tx-palette-empty">No category matches.</li>}
          {options.map((o, i) => (
            <li
              key={o.id ?? "none"}
              id={`tx-opt-${i}`}
              role="option"
              aria-selected={i === index}
              className={i === index ? "active" : undefined}
              onMouseEnter={() => setIndex(i)}
              onClick={() => choose(o)}
            >
              <span>{o.name}</span>
              <span className="muted tx-kind">{o.kind === "clear" ? "remove category" : o.kind}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
