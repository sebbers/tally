/**
 * Track E: the reconciliation API, as the web app uses it. Amounts are integer cents (C1);
 * differences are always deposit minus payout.
 */
import type { PayoutCheck, PayoutStatus } from "@tally/shared";
import { api } from "../api/client";

export interface Deposit {
  id: string;
  postedDate: string;
  amountCents: number;
  currency: string;
  description: string;
  accountId: string;
  accountName: string;
  pending: boolean;
}

export interface Match {
  id: string;
  kind: "auto" | "manual";
  rule: string;
  score: number | null;
  businessDayDelta: number | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  differenceCents: number;
  explanation: string;
  deposit: Deposit;
}

export interface Dismissal {
  id: string;
  reason: string;
  createdBy: string | null;
  createdAt: string;
}

export interface Payout {
  id: string;
  stripePayoutId: string;
  amountCents: number;
  currency: string;
  createdDate: string;
  arrivalDate: string;
  stripeStatus: "paid" | "pending" | "in_transit" | "canceled" | "failed";
  status: PayoutStatus;
  match: Match | null;
  mismatch: { differenceCents: number; deposit: Deposit } | null;
  dismissal: Dismissal | null;
}

export interface PayoutList {
  today: string;
  counts: Record<PayoutStatus, number>;
  payouts: Payout[];
  unexpectedDeposits: Deposit[];
  dismissedDeposits: (Deposit & { dismissal: Dismissal })[];
}

export interface Candidate {
  transactionId: string;
  postedDate: string;
  amountCents: number;
  description: string;
  differenceCents: number;
  businessDayDelta: number;
  exactAmount: boolean;
  inAutoWindow: boolean;
  stripeDescription: boolean;
  accountName: string;
}

export interface BreakdownLine {
  id: string;
  stripeTxnId: string;
  type: string;
  reportingCategory: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  currency: string;
  createdDate: string;
  description: string | null;
}

export interface PayoutDetail extends Payout {
  candidates: Candidate[];
  breakdown: { lines: BreakdownLine[]; check: PayoutCheck };
}

/** A payout whose Stripe lines don't add up to its amount (C6). */
export interface CheckProblem {
  payoutId: string;
  sumNetCents: number;
  differenceCents: number; // lines minus payout
  inconsistentCount: number;
}

export interface RunResult {
  created: number;
  removed: number;
  unchanged: number;
  skipped: number;
}

const base = (orgId: string) => `/api/orgs/${encodeURIComponent(orgId)}/recon`;

/** Every query on this page starts with this key, so one invalidation refreshes them all. */
export const reconKey = (orgId: string) => ["recon", orgId] as const;
export const listKey = (orgId: string) => [...reconKey(orgId), "payouts"] as const;
export const detailKey = (orgId: string, payoutId: string) => [...reconKey(orgId), "payout", payoutId] as const;

export const fetchPayoutList = (orgId: string) => api<PayoutList>("GET", `${base(orgId)}/payouts`);

export const checksKey = (orgId: string) => [...reconKey(orgId), "checks"] as const;
export const fetchChecks = (orgId: string) => api<{ problems: CheckProblem[] }>("GET", `${base(orgId)}/checks`);

export const fetchPayoutDetail = (orgId: string, payoutId: string) =>
  api<PayoutDetail>("GET", `${base(orgId)}/payouts/${encodeURIComponent(payoutId)}`);

export const runMatching = (orgId: string) => api<RunResult>("POST", `${base(orgId)}/run`);

export const createMatch = (orgId: string, body: { payoutId: string; transactionId: string; note?: string }) =>
  api<Match>("POST", `${base(orgId)}/matches`, body);

export const deleteMatch = (orgId: string, matchId: string) =>
  api<void>("DELETE", `${base(orgId)}/matches/${encodeURIComponent(matchId)}`);

export const createDismissal = (
  orgId: string,
  body: { entity: "payout" | "transaction"; entityId: string; reason: string },
) => api<Dismissal>("POST", `${base(orgId)}/dismissals`, body);
