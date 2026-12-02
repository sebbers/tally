/**
 * Kysely table types for migrations/0001_init.sql. Keep the two in step.
 * Generated<T>: the database fills it in (defaults, serials).
 */
import type { ColumnType, Generated } from "kysely";

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type IsoDate = string;

export interface OrgsTable {
  id: Generated<string>;
  name: string;
  is_demo: Generated<boolean>;
  expires_at: Date | null;
  created_at: Generated<Timestamp>;
}

export interface UsersTable {
  id: Generated<string>;
  email: string | null;
  display_name: string;
  color: string;
  created_at: Generated<Timestamp>;
}

export interface MembershipsTable {
  org_id: string;
  user_id: string;
  role: "owner" | "member";
  created_at: Generated<Timestamp>;
}

export interface SessionsTable {
  token_hash: Buffer;
  user_id: string;
  expires_at: Date;
  created_at: Generated<Timestamp>;
}

export interface LoginTokensTable {
  token_hash: Buffer;
  email: string;
  expires_at: Date;
  used_at: Date | null;
}

export interface InvitesTable {
  token_hash: Buffer;
  org_id: string;
  created_by: string;
  expires_at: Date;
}

export interface OutboxEmailsTable {
  id: Generated<number>;
  to_email: string;
  subject: string;
  body: string;
  created_at: Generated<Timestamp>;
}

export interface ConnectionsTable {
  id: Generated<string>;
  org_id: string;
  provider: "plaid" | "stripe" | "demo";
  status: Generated<"active" | "error" | "disconnected">;
  secret_enc: Buffer | null;
  cursor: string | null;
  external_id: string | null;
  last_synced_at: Date | null;
  last_error: string | null;
  display_name: string | null; // 0002
  created_at: Generated<Timestamp>;
}

export interface BankAccountsTable {
  id: Generated<string>;
  org_id: string;
  connection_id: string;
  provider_account_id: string;
  name: string;
  mask: string | null;
  type: string;
  currency: string;
}

export interface CategoriesTable {
  id: Generated<string>;
  org_id: string;
  key: string | null;
  name: string;
  kind: "income" | "expense" | "transfer";
}

export interface TransactionsTable {
  id: Generated<string>;
  org_id: string;
  account_id: string;
  provider_txn_id: string;
  posted_date: IsoDate;
  authorized_date: IsoDate | null;
  amount_cents: number;
  currency: string;
  description: string;
  merchant_name: string | null;
  category_id: string | null;
  note: string | null;
  pending: Generated<boolean>;
  version: Generated<number>;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

export interface StripePayoutsTable {
  id: Generated<string>;
  org_id: string;
  connection_id: string;
  stripe_payout_id: string;
  amount_cents: number;
  currency: string;
  created_date: IsoDate;
  arrival_date: IsoDate;
  status: "paid" | "pending" | "in_transit" | "canceled" | "failed";
  failure_code: string | null; // 0002
  failure_message: string | null; // 0002
}

export interface StripeBalanceTxnsTable {
  id: Generated<string>;
  org_id: string;
  connection_id: string;
  stripe_txn_id: string;
  payout_id: string | null;
  type: string;
  reporting_category: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  currency: string;
  created_date: IsoDate;
  description: string | null;
}

export interface MatchesTable {
  id: Generated<string>;
  org_id: string;
  payout_id: string;
  transaction_id: string;
  kind: "auto" | "manual";
  rule: string;
  score: number | null;
  business_day_delta: number | null;
  note: string | null;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

export interface DismissalsTable {
  id: Generated<string>;
  org_id: string;
  entity: "payout" | "transaction";
  entity_id: string;
  reason: string;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

/** migrations/0003_recon.sql */
export interface MatchRejectionsTable {
  org_id: string;
  payout_id: string;
  transaction_id: string;
  created_by: string | null;
  created_at: Generated<Timestamp>;
}

export interface RecurringSeriesTable {
  id: Generated<string>;
  org_id: string;
  merchant_key: string;
  display_name: string;
  cadence: string;
  typical_cents: number;
  last_cents: number;
  last_date: IsoDate;
  next_expected: IsoDate;
  price_from_cents: number | null;
  price_to_cents: number | null;
  transaction_ids: string[];
  duplicate_txn_ids: Generated<string[]>;
  computed_at: Generated<Timestamp>;
}

export interface AuditLogTable {
  id: Generated<number>;
  org_id: string;
  actor_id: string | null;
  action: string;
  entity: string;
  entity_id: string;
  before: unknown;
  after: unknown;
  at: Generated<Timestamp>;
}

export interface DB {
  orgs: OrgsTable;
  users: UsersTable;
  memberships: MembershipsTable;
  sessions: SessionsTable;
  login_tokens: LoginTokensTable;
  invites: InvitesTable;
  outbox_emails: OutboxEmailsTable;
  connections: ConnectionsTable;
  bank_accounts: BankAccountsTable;
  categories: CategoriesTable;
  transactions: TransactionsTable;
  stripe_payouts: StripePayoutsTable;
  stripe_balance_txns: StripeBalanceTxnsTable;
  matches: MatchesTable;
  dismissals: DismissalsTable;
  match_rejections: MatchRejectionsTable;
  recurring_series: RecurringSeriesTable;
  audit_log: AuditLogTable;
}
