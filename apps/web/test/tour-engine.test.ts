import { describe, expect, it } from "vitest";
import {
  placePopover,
  readOutcome,
  resolveStep,
  saveOutcome,
  shouldAutoStart,
  TOUR_STORAGE_KEY,
  waitForElement,
} from "../src/tour/engine";
import { TOUR_STEPS } from "../src/tour/steps";

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  };
}
const throwing = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
};

describe("tour persistence", () => {
  it("auto-starts only in a demo company that hasn't finished or skipped the tour", () => {
    expect(shouldAutoStart(true, memoryStore())).toBe(true);
    expect(shouldAutoStart(false, memoryStore())).toBe(false);
    expect(shouldAutoStart(true, memoryStore({ [TOUR_STORAGE_KEY]: "completed" }))).toBe(false);
    expect(shouldAutoStart(true, memoryStore({ [TOUR_STORAGE_KEY]: "skipped" }))).toBe(false);
  });

  it("saves and reads the outcome, ignoring values it doesn't know", () => {
    const store = memoryStore();
    saveOutcome(store, "skipped");
    expect(store.data.get(TOUR_STORAGE_KEY)).toBe("skipped");
    expect(readOutcome(store)).toBe("skipped");
    expect(readOutcome(memoryStore({ [TOUR_STORAGE_KEY]: "maybe" }))).toBeNull();
  });

  it("survives storage that throws or is missing", () => {
    expect(() => saveOutcome(throwing, "completed")).not.toThrow();
    expect(readOutcome(throwing)).toBeNull();
    expect(readOutcome(null)).toBeNull();
    expect(shouldAutoStart(true, null)).toBe(true);
  });
});

describe("resolveStep", () => {
  const steps = ["a", "b", "c", "d", "e"];
  const present = (...ids: string[]) => {
    const asked: string[] = [];
    const find = async (s: string) => {
      asked.push(s);
      return ids.includes(s) ? `#${s}` : null;
    };
    return { find, asked };
  };

  it("goes forward to the next step whose element exists, skipping the rest", async () => {
    const { find, asked } = present("a", "d");
    expect(await resolveStep(steps, 1, 1, find)).toEqual({ index: 3, el: "#d" });
    expect(asked).toEqual(["b", "c", "d"]);
  });

  it("goes back the same way", async () => {
    const { find } = present("a", "e");
    expect(await resolveStep(steps, 3, -1, find)).toEqual({ index: 0, el: "#a" });
  });

  it("returns null when nothing is left in that direction", async () => {
    const { find } = present("a");
    expect(await resolveStep(steps, 1, 1, find)).toBeNull();
    expect(await resolveStep(steps, -1, -1, find)).toBeNull();
    expect(await resolveStep(steps, 5, 1, find)).toBeNull();
  });

  it("stops when a newer walk has replaced it", async () => {
    const { find, asked } = present("e");
    let current = true;
    const result = await resolveStep(
      steps,
      0,
      1,
      async (s) => {
        if (s === "b") current = false;
        return find(s);
      },
      () => current,
    );
    expect(result).toBeNull();
    expect(asked).toEqual(["a", "b"]);
  });
});

describe("waitForElement", () => {
  it("finds an element that appears later", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    setTimeout(() => (root.innerHTML = '<p data-tour="late">hi</p>'), 80);
    const el = await waitForElement('[data-tour="late"]', 1000, () => true, root);
    expect(el?.textContent).toBe("hi");
    root.remove();
  });

  it("gives up after the timeout, or as soon as it's no longer wanted", async () => {
    const t0 = Date.now();
    expect(await waitForElement('[data-tour="never"]', 150)).toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    const t1 = Date.now();
    expect(await waitForElement('[data-tour="never"]', 5000, () => false)).toBeNull();
    expect(Date.now() - t1).toBeLessThan(100);
  });
});

describe("placePopover", () => {
  const desk = { width: 1440, height: 900 };
  const pop = { width: 360, height: 180 };
  const inside = (p: { top: number; left: number }, vp: { width: number; height: number }, size = pop) =>
    p.top >= 0 && p.left >= 0 && p.top + size.height <= vp.height && p.left + size.width <= vp.width;

  it("prefers below the target, aligned with its left edge", () => {
    const p = placePopover({ top: 100, left: 240, width: 400, height: 60 }, pop, desk);
    expect(p).toEqual({ side: "bottom", top: 172, left: 240 });
  });

  it("goes above a target near the bottom, and keeps inside the right edge", () => {
    const p = placePopover({ top: 780, left: 1300, width: 120, height: 40 }, pop, desk);
    expect(p.side).toBe("top");
    expect(p.left).toBe(1440 - 360 - 12);
    expect(inside(p, desk)).toBe(true);
  });

  it("goes beside a tall target when above and below are full", () => {
    const p = placePopover({ top: 40, left: 960, width: 440, height: 820 }, pop, desk);
    expect(p.side).toBe("left");
    expect(inside(p, desk)).toBe(true);
  });

  it("lays over a target that fills the screen, still inside the viewport", () => {
    const p = placePopover({ top: 150, left: 220, width: 1200, height: 2000 }, pop, desk);
    expect(p.side).toBe("over");
    expect(inside(p, desk)).toBe(true);
  });

  it("becomes a sheet on a phone, on the side away from the target", () => {
    const phone = { width: 390, height: 844 };
    const sheet = { width: 366, height: 220 };
    const low = placePopover({ top: 600, left: 10, width: 370, height: 80 }, sheet, phone);
    expect(low).toEqual({ side: "sheet-top", top: 12, left: 12 });
    const high = placePopover({ top: 80, left: 10, width: 370, height: 80 }, sheet, phone);
    expect(high.side).toBe("sheet-bottom");
    expect(inside(high, phone, sheet)).toBe(true);
  });
});

describe("the demo tour", () => {
  it("has 6 to 9 steps with unique ids and short copy", () => {
    expect(TOUR_STEPS.length).toBeGreaterThanOrEqual(6);
    expect(TOUR_STEPS.length).toBeLessThanOrEqual(9);
    expect(new Set(TOUR_STEPS.map((s) => s.id)).size).toBe(TOUR_STEPS.length);
    for (const s of TOUR_STEPS) expect(s.body.split(/\s+/).length).toBeLessThanOrEqual(45);
  });
});
