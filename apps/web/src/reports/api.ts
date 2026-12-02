/**
 * Track H: the reports API as the web app uses it. Amounts are integer cents (C1).
 */
import { api } from "../api/client";

export interface Flow {
  inCents: number;
  outCents: number;
  netCents: number;
  count: number;
}

export interface CategoryLine extends Flow {
  categoryId: string | null;
  name: string;
  kind: "income" | "expense" | "transfer" | null;
}

export interface AccountLine extends Flow {
  accountId: string;
  name: string;
  mask: string | null;
}

export interface PayoutProblem {
  id: string;
  stripePayoutId: string;
  amountCents: number;
  arrivalDate: string;
  status: string;
  differenceCents: number | null;
}

export interface MonthReport {
  month: string;
  from: string;
  to: string;
  currency: string;
  currencies: string[];
  data: { first: string | null; last: string | null; latestCompleteMonth: string | null };
  pendingExcluded: number;
  cash: {
    operating: Flow;
    transfers: Flow;
    all: Flow;
    uncategorized: Flow;
    byCategory: CategoryLine[];
    byAccount: AccountLine[];
  };
  stripe: {
    activity: {
      chargesCents: number;
      refundsCents: number;
      disputesCents: number;
      adjustmentsCents: number;
      otherCents: number;
      feesCents: number;
      netCents: number;
      count: number;
    };
    payouts: {
      count: number;
      paidOutCents: number;
      depositedCents: number;
      statusCounts: Record<string, number>;
      exceptions: PayoutProblem[];
      notAddingUp: PayoutProblem[];
    };
    unexpectedDeposits: {
      id: string;
      postedDate: string;
      amountCents: number;
      description: string;
      accountName: string;
    }[];
  };
  balance: null;
  balanceNote: string;
  checklist: {
    ready: boolean;
    items: {
      key: "uncategorized" | "payout_exceptions" | "unexpected_deposits" | "payouts_not_adding_up";
      label: string;
      count: number;
      ok: boolean;
    }[];
  };
}

export function fetchMonthReport(orgId: string, month: string | null, currency: string | null): Promise<MonthReport> {
  const q = new URLSearchParams();
  if (month) q.set("month", month);
  if (currency) q.set("currency", currency);
  const qs = q.toString();
  return api<MonthReport>("GET", `/api/orgs/${orgId}/reports/month${qs ? `?${qs}` : ""}`);
}

export const csvUrl = (orgId: string, month: string) =>
  `/api/orgs/${orgId}/reports/month.csv?month=${encodeURIComponent(month)}`;
