/**
 * The guided tour: a highlighted element and a short popover per step, with Back, Next and
 * Skip. It starts by itself on a visitor's first demo company and can be replayed from the
 * sidebar. Steps that live on another page navigate there; a step whose element doesn't turn
 * up is skipped. Everything outside this file and engine.ts only carries `data-tour` hooks.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router";
import {
  browserStorage,
  placePopover,
  resolveStep,
  saveOutcome,
  shouldAutoStart,
  waitForElement,
  type Box,
  type Placement,
  type TourOutcome,
} from "./engine";
import { TOUR_STEPS, type TourStep } from "./steps";
import "./tour.css";

interface TourApi {
  active: boolean;
  start: () => void;
}
const TourContext = createContext<TourApi>({ active: false, start: () => {} });
export const useTour = () => useContext(TourContext);

interface ProviderProps {
  orgId: string;
  isDemo: boolean;
  children: ReactNode;
  /** Overridable for tests. */
  steps?: TourStep[];
  storage?: Storage | null;
  findTimeoutMs?: number;
}

const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export function TourProvider({
  orgId,
  isDemo,
  children,
  steps = TOUR_STEPS,
  storage = browserStorage(),
  findTimeoutMs = 8000,
}: ProviderProps) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const pathRef = useRef(pathname);
  pathRef.current = pathname;

  const [active, setActive] = useState(false);
  const [current, setCurrent] = useState<{ index: number; el: HTMLElement } | null>(null);
  const [busy, setBusy] = useState(false);
  // Each walk gets a generation; starting another (Next, Back, close) makes the old one stop.
  const gen = useRef(0);
  const returnFocus = useRef<HTMLElement | null>(null);

  const find = useCallback(
    async (step: TourStep, g: number) => {
      const isCurrent = () => gen.current === g;
      const path = `/o/${orgId}/${step.page}`;
      if (pathRef.current !== path) void navigate(path);
      if (step.open) {
        const opener = await waitForElement(step.open, findTimeoutMs, isCurrent);
        if (!opener || !isCurrent()) return null;
        opener.scrollIntoView?.({ block: "nearest" });
        opener.click();
      }
      return waitForElement(step.target, findTimeoutMs, isCurrent);
    },
    [orgId, navigate, findTimeoutMs],
  );

  const finish = useCallback(
    (outcome: TourOutcome) => {
      gen.current++;
      setActive(false);
      setCurrent(null);
      setBusy(false);
      saveOutcome(storage, outcome);
      const back = returnFocus.current;
      returnFocus.current = null;
      if (back?.isConnected) back.focus({ preventScroll: true });
    },
    [storage],
  );

  const go = useCallback(
    async (from: number, dir: 1 | -1) => {
      const g = ++gen.current;
      const isCurrent = () => gen.current === g;
      setBusy(true);
      let found = await resolveStep(steps, from, dir, (s) => find(s, g), isCurrent);
      // Nothing earlier to go back to: find the step we were on again (we may have left its page).
      if (!found && dir === -1 && isCurrent())
        found = await resolveStep(steps, from + 1, 1, (s) => find(s, g), isCurrent);
      if (!isCurrent()) return;
      setBusy(false);
      if (found) setCurrent(found);
      else finish("completed");
    },
    [steps, find, finish],
  );

  const start = useCallback(() => {
    if (!returnFocus.current && document.activeElement instanceof HTMLElement)
      returnFocus.current = document.activeElement;
    setActive(true);
    setCurrent(null);
    void go(0, 1);
  }, [go]);

  // Leaving the company (sign out) stops any walk in progress without recording anything.
  // StrictMode runs this cleanup and setup once more on mount, so the auto-start below re-arms.
  const autoStarted = useRef(false);
  useEffect(
    () => () => {
      gen.current++;
      autoStarted.current = false;
    },
    [],
  );

  // First demo visit: start by itself, once.
  useEffect(() => {
    if (autoStarted.current || !shouldAutoStart(isDemo, storage)) return;
    autoStarted.current = true;
    start();
  }, [isDemo, storage, start]);

  // Esc closes the tour from anywhere, before the pages' own Esc handling sees it.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      finish("skipped");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, finish]);

  const api = useMemo(() => ({ active, start }), [active, start]);
  const step = current ? steps[current.index] : undefined;

  return (
    <TourContext.Provider value={api}>
      {children}
      {active && current && step && (
        <TourPopover
          key={step.id}
          step={step}
          index={current.index}
          total={steps.length}
          el={current.el}
          busy={busy}
          onNext={() => (current.index === steps.length - 1 ? finish("completed") : void go(current.index + 1, 1))}
          onBack={() => void go(current.index - 1, -1)}
          onSkip={() => finish(current.index === steps.length - 1 ? "completed" : "skipped")}
        />
      )}
    </TourContext.Provider>
  );
}

/** The sidebar button that replays the tour. */
export function TourButton() {
  const { active, start } = useTour();
  return (
    <button type="button" className="tour-button" onClick={start} disabled={active} aria-label="Take the tour">
      <span aria-hidden className="tour-button-icon">
        ?
      </span>
      Take the tour
    </button>
  );
}

interface PopoverProps {
  step: TourStep;
  index: number;
  total: number;
  el: HTMLElement;
  busy: boolean;
  onNext: () => void;
  onBack: () => void;
  onSkip: () => void;
}

const PAD = 6;
const sameBox = (a: Box | null, b: Box | null) =>
  a === b || (!!a && !!b && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height);

function TourPopover({ step, index, total, el, busy, onNext, onBack, onSkip }: PopoverProps) {
  const popRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const target = useRef(el);
  const [spot, setSpot] = useState<Box | null>(null);
  const [place, setPlace] = useState<Placement | null>(null);
  const titleId = useId();
  const bodyId = useId();
  const last = index === total - 1;

  // Bring the target into view: centered, or from its top when it's taller than most of the screen.
  useEffect(() => {
    const tall = el.getBoundingClientRect().height > window.innerHeight * 0.6;
    el.scrollIntoView?.({
      block: tall ? "start" : "center",
      inline: "nearest",
      behavior: reducedMotion() ? "auto" : "smooth",
    });
  }, [el]);

  // Follow the target every frame: it moves while the page scrolls, loads or resizes.
  useLayoutEffect(() => {
    target.current = el;
    let raf = 0;
    const frame = () => {
      const pop = popRef.current;
      if (!target.current.isConnected) {
        const again = document.querySelector<HTMLElement>(step.target);
        if (again) target.current = again;
      }
      const vp = { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight };
      const t = target.current.isConnected ? target.current.getBoundingClientRect() : null;
      const box: Box | null = t
        ? {
            top: Math.max(t.top - PAD, 2),
            left: Math.max(t.left - PAD, 2),
            width: Math.min(t.width + PAD * 2, vp.width - 4),
            height: Math.min(t.bottom + PAD, vp.height - 2) - Math.max(t.top - PAD, 2),
          }
        : null;
      setSpot((prev) => (sameBox(prev, box) ? prev : box));
      if (pop) {
        const p = placePopover(
          box ?? { top: vp.height / 2, left: vp.width / 2, width: 0, height: 0 },
          { width: pop.offsetWidth, height: pop.offsetHeight },
          vp,
        );
        setPlace((prev) => (prev && prev.side === p.side && prev.top === p.top && prev.left === p.left ? prev : p));
      }
      raf = requestAnimationFrame(frame);
    };
    frame();
    return () => cancelAnimationFrame(raf);
  }, [el, step.target]);

  // Focus moves into the popover once it's placed (a hidden element can't take focus). A page
  // may grab focus for itself as it loads, so take it back until the popover has it.
  const placed = place !== null;
  useEffect(() => {
    if (!placed) return;
    let tries = 0;
    const id = setInterval(() => {
      if (++tries > 8) return clearInterval(id);
      if (!popRef.current?.contains(document.activeElement)) nextRef.current?.focus({ preventScroll: true });
    }, 50);
    nextRef.current?.focus({ preventScroll: true });
    return () => clearInterval(id);
  }, [placed]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Keep the pages' own shortcuts (j/k, Enter, m…) from firing while the tour has focus.
    e.stopPropagation();
    if (e.key === "ArrowRight" && !busy) {
      e.preventDefault();
      onNext();
    } else if (e.key === "ArrowLeft" && index > 0 && !busy) {
      e.preventDefault();
      onBack();
    } else if (e.key === "Tab") {
      // Tab cycles inside the popover.
      const items = [...(popRef.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
      const first = items[0];
      const lastItem = items[items.length - 1];
      if (!first || !lastItem) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        lastItem.focus();
      } else if (!e.shiftKey && document.activeElement === lastItem) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const sheet = place?.side.startsWith("sheet") ?? false;
  return (
    <>
      {spot && (
        <div
          className="tour-spot"
          aria-hidden
          style={{ top: spot.top, left: spot.left, width: spot.width, height: spot.height }}
        />
      )}
      <div
        ref={popRef}
        className={`tour-pop${sheet ? " sheet" : ""}`}
        data-side={place?.side}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        aria-busy={busy}
        style={{ top: place?.top ?? 0, left: place?.left ?? 0, visibility: place ? "visible" : "hidden" }}
        onKeyDown={onKeyDown}
      >
        <div className="tour-top">
          <span className="tour-count">
            Step {index + 1} of {total}
          </span>
          <button type="button" className="tour-close" aria-label="Close the tour" onClick={onSkip}>
            ×
          </button>
        </div>
        <h2 id={titleId}>{step.title}</h2>
        <p id={bodyId}>{step.body}</p>
        <div className="tour-actions">
          {!last && (
            <button type="button" className="link tour-skip" onClick={onSkip}>
              Skip tour
            </button>
          )}
          <span className="tour-fill" />
          {index > 0 && (
            <button type="button" onClick={() => !busy && onBack()}>
              Back
            </button>
          )}
          <button
            ref={nextRef}
            type="button"
            className="primary"
            aria-disabled={busy}
            onClick={() => !busy && onNext()}
          >
            {busy ? "Loading…" : last ? "Finish" : "Next"}
          </button>
        </div>
      </div>
    </>
  );
}
