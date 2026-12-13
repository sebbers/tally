import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { TOUR_STORAGE_KEY } from "../src/tour/engine";
import type { TourStep } from "../src/tour/steps";
import { TourButton, TourProvider } from "../src/tour/Tour";

afterEach(cleanup);

const steps: TourStep[] = [
  { id: "one", page: "reconcile", target: '[data-tour="one"]', title: "First", body: "The first step." },
  { id: "gone", page: "reconcile", target: '[data-tour="missing"]', title: "Missing", body: "Never shown." },
  {
    id: "panel",
    page: "reconcile",
    open: '[data-tour="row"]',
    target: '[data-tour="panel"]',
    title: "Panel",
    body: "Opened by a click.",
  },
  { id: "other", page: "recurring", target: '[data-tour="other"]', title: "Other page", body: "After navigating." },
];

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  } as unknown as Storage & { data: Map<string, string> };
}

function Reconcile() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div data-tour="one">One</div>
      <div data-tour="row" onClick={() => setOpen(true)}>
        Row
      </div>
      {open && <div data-tour="panel">Panel</div>}
    </div>
  );
}

function Where() {
  return <output data-testid="path">{useLocation().pathname}</output>;
}

function setup({ isDemo = true, store = memoryStore() } = {}) {
  render(
    <MemoryRouter initialEntries={["/o/org1/reconcile"]}>
      <TourProvider orgId="org1" isDemo={isDemo} steps={steps} storage={store} findTimeoutMs={120}>
        <TourButton />
        <Where />
        <Routes>
          <Route path="/o/:orgId/reconcile" element={<Reconcile />} />
          <Route path="/o/:orgId/recurring" element={<div data-tour="other">Other</div>} />
        </Routes>
      </TourProvider>
    </MemoryRouter>,
  );
  return store;
}

const dialog = () => screen.findByRole("dialog");
const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });

describe("guided tour", () => {
  it("starts by itself in a demo company, with focus on Next", async () => {
    setup();
    const d = await dialog();
    expect(d).toHaveProperty("textContent", expect.stringContaining("Step 1 of 4"));
    expect(screen.getByRole("heading", { name: "First" })).toBeTruthy();
    expect(d.getAttribute("aria-labelledby")).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Next"));
  });

  it("doesn't start by itself outside a demo, or once finished or skipped", async () => {
    setup({ isDemo: false });
    setup({ store: memoryStore({ [TOUR_STORAGE_KEY]: "skipped" }) });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("skips a step whose target is missing, clicks to open a panel, and navigates", async () => {
    const store = setup();
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("heading", { name: "Panel" })).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).toContain("Step 3 of 4");
    expect(screen.queryByRole("heading", { name: "Missing" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("heading", { name: "Other page" })).toBeTruthy();
    expect(screen.getByTestId("path").textContent).toBe("/o/org1/recurring");

    // Back returns to the reconcile page, past the missing step again.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "Panel" })).toBeTruthy();
    expect(screen.getByTestId("path").textContent).toBe("/o/org1/reconcile");

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Other page" });
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(store.data.get(TOUR_STORAGE_KEY)).toBe("completed");
  });

  it("works from the keyboard: arrows move, Esc closes and remembers the skip", async () => {
    const store = setup();
    await dialog();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Next"));
    press("ArrowRight");
    expect(await screen.findByRole("heading", { name: "Panel" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Next"));
    press("ArrowLeft");
    expect(await screen.findByRole("heading", { name: "First" })).toBeTruthy();
    press("Escape");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(store.data.get(TOUR_STORAGE_KEY)).toBe("skipped");
  });

  it("keeps Tab inside the popover", async () => {
    setup();
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Panel" });
    const buttons = screen.getByRole("dialog").querySelectorAll("button");
    const first = buttons[0]!;
    const last = buttons[buttons.length - 1]!;
    last.focus();
    press("Tab");
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("Skip closes it, and the button replays it from the start", async () => {
    const store = setup();
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Skip tour" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(store.data.get(TOUR_STORAGE_KEY)).toBe("skipped");

    fireEvent.click(screen.getByRole("button", { name: "Take the tour" }));
    expect(await screen.findByRole("heading", { name: "First" })).toBeTruthy();
  });

  it("finishes cleanly when every remaining target is missing", async () => {
    const store = memoryStore();
    render(
      <MemoryRouter initialEntries={["/o/org1/reconcile"]}>
        <TourProvider orgId="org1" isDemo steps={steps.slice(0, 2)} storage={store} findTimeoutMs={60}>
          <Routes>
            <Route path="/o/:orgId/reconcile" element={<Reconcile />} />
          </Routes>
        </TourProvider>
      </MemoryRouter>,
    );
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(store.data.get(TOUR_STORAGE_KEY)).toBe("completed");
  });
});
