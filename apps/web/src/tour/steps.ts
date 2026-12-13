/**
 * The guided tour of the demo company. Each step points at something real on a page, found by
 * its `data-tour` attribute. Facts quoted here are the planted problems in packages/demo; the
 * numbers that change with the date (counts, totals, days late) are left to the page itself.
 */

export type TourPage = "reconcile" | "transactions" | "recurring" | "reports";

export interface TourStep {
  id: string;
  /** The page the step lives on, under /o/:orgId/. */
  page: TourPage;
  /** CSS selector for the element to highlight. A step whose target never appears is skipped. */
  target: string;
  /** Optional element to click first, e.g. a payout row so its side panel opens. */
  open?: string;
  title: string;
  body: string;
}

const tour = (name: string) => `[data-tour="${name}"]`;

export const TOUR_STEPS: TourStep[] = [
  {
    id: "summary",
    page: "reconcile",
    target: tour("summary"),
    title: "Every payout, matched to its deposit",
    body: "Tally pulls payouts from Stripe and deposits from the bank, then matches each payout to the deposit it became, allowing for weekends, holidays and late postings. Payouts still in transit aren't flagged until they're actually late.",
  },
  {
    id: "missing-deposit",
    page: "reconcile",
    target: tour("queue-missing_deposit"),
    title: "A deposit that never arrived",
    body: "Stripe says this payout was paid, but no deposit for it ever reached the bank. Tally doesn't guess: it lists nearby deposits so you can match one by hand, or chase it with Stripe.",
  },
  {
    id: "short-deposit",
    page: "reconcile",
    target: tour("queue-amount_mismatch"),
    title: "A deposit $12.40 short",
    body: "The closest deposit is $12.40 less than the payout. Tally won't match unequal amounts on its own; a person matches it with a note saying where the money went.",
  },
  {
    id: "failed-payout",
    page: "reconcile",
    target: tour("queue-failed"),
    title: "A failed payout",
    body: "Stripe reports this payout failed, so no deposit is coming. The money went into a later payout, and that one still adds up. Below it, a stray Stripe deposit that no payout explains.",
  },
  {
    id: "breakdown",
    page: "reconcile",
    open: tour("queue-not_adding_up"),
    target: tour("breakdown"),
    title: "A payout, line by line",
    body: "Every payout is checked against its Stripe lines: charges, refunds, fees and disputes must net to the payout to the cent. This one's export is missing a charge, so the difference shows up here.",
  },
  {
    id: "why-matched",
    page: "reconcile",
    open: tour("all-matched"),
    target: tour("why-matched"),
    title: "Why it matched",
    body: "Each match says which rule paired it, how many business days the deposit took, and the difference. The database allows one payout per deposit, so two people matching at once can't double-count.",
  },
  {
    id: "recurring",
    page: "recurring",
    target: tour("recurring-flags"),
    title: "Recurring charges and price increases",
    body: "Tally finds subscriptions and bills from the bank feed alone, then flags what changed: Brewlog went from $89 to $99, Stackcrate from $15 to $18, and Steamline charged twice in one cycle.",
  },
  {
    id: "transactions",
    page: "transactions",
    target: tour("transactions"),
    title: "Categorize together, live",
    body: "Select rows with x or a click, press c and pick a category. Open this demo in a second tab: edits appear there straight away, and the sidebar shows who's here.",
  },
  {
    id: "month-close",
    page: "reports",
    target: tour("month-close"),
    title: "Ready to close the month?",
    body: "The month-end report rolls it all up: cash in and out, categories, accounts and Stripe, with a checklist of what's still open. Download CSV exports the month. Replay this tour from “Take the tour”.",
  },
];
