/** Track F: the recurring-charges API, as the page uses it. Mirrors services/recurring.ts. */
import type { Cadence } from "@tally/shared";
import { api } from "../api/client";

export interface Charge {
  id: string;
  date: string;
  amountCents: number; // as stored: negative
  chargeCents: number; // size of the charge, positive
  description: string;
  accountName: string;
  duplicateOf: string | null;
}

export interface Series {
  key: string;
  merchantKey: string;
  displayName: string;
  detail: string | null;
  currency: string;
  cadence: Cadence;
  typicalCents: number;
  monthlyCents: number;
  lastCents: number;
  lastDate: string;
  nextExpected: string;
  lapsed: boolean;
  priceIncrease: { fromCents: number; toCents: number; on: string } | null;
  duplicates: { transactionId: string; originalId: string; chargeCents: number; date: string; originalDate: string }[];
  charges: Charge[];
}

export interface RecurringList {
  today: string;
  totals: { currency: string; monthlyCents: number; series: number }[];
  series: Series[];
}

export const recurringKey = (orgId: string) => ["recurring", orgId] as const;

export const fetchRecurring = (orgId: string) => api<RecurringList>("GET", `/api/orgs/${orgId}/recurring`);

export const CADENCE_LABEL: Record<Cadence, string> = {
  weekly: "Weekly",
  biweekly: "Every 2 weeks",
  monthly: "Monthly",
  quarterly: "Quarterly",
  yearly: "Yearly",
};

const DATE_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const SHORT_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const MONTH_FMT = new Intl.DateTimeFormat("en-US", { month: "short", year: "2-digit", timeZone: "UTC" });
const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);
export const formatDate = (iso: string) => DATE_FMT.format(utc(iso));
export const formatShortDate = (iso: string) => SHORT_FMT.format(utc(iso));
export const formatMonth = (iso: string) => MONTH_FMT.format(utc(iso));
