-- Tally schema. Money is bigint cents (C1); positive is money in (C2).
-- Unique constraints enforce idempotent imports (C3) and one-to-one matches (C5).

create extension if not exists pgcrypto;
create extension if not exists citext;

create table orgs (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 120),
  is_demo     boolean not null default false,
  expires_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index orgs_demo_expiry on orgs (expires_at) where is_demo;

create table users (
  id            uuid primary key default gen_random_uuid(),
  email         citext unique,
  display_name  text not null check (length(display_name) between 1 and 80),
  color         text not null check (color ~ '^#[0-9a-f]{6}$'),
  created_at    timestamptz not null default now()
);

create table memberships (
  org_id      uuid not null references orgs on delete cascade,
  user_id     uuid not null references users on delete cascade,
  role        text not null check (role in ('owner', 'member')),
  created_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user on memberships (user_id);

create table sessions (
  token_hash  bytea primary key,
  user_id     uuid not null references users on delete cascade,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);
create index sessions_user on sessions (user_id);

create table login_tokens (
  token_hash  bytea primary key,
  email       citext not null,
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table invites (
  token_hash  bytea primary key,
  org_id      uuid not null references orgs on delete cascade,
  created_by  uuid not null references users,
  expires_at  timestamptz not null
);

create table outbox_emails (
  id          bigserial primary key,
  to_email    citext not null,
  subject     text not null,
  body        text not null,
  created_at  timestamptz not null default now()
);

create table connections (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs on delete cascade,
  provider        text not null check (provider in ('plaid', 'stripe', 'demo')),
  status          text not null default 'active' check (status in ('active', 'error', 'disconnected')),
  secret_enc      bytea,          -- AES-256-GCM (C10); never selected into API responses
  cursor          text,           -- Plaid /transactions/sync cursor (C4)
  external_id     text,           -- Plaid item_id or Stripe account id
  last_synced_at  timestamptz,
  last_error      text,
  created_at      timestamptz not null default now(),
  unique (org_id, provider, external_id)
);

create table bank_accounts (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references orgs on delete cascade,
  connection_id        uuid not null references connections on delete cascade,
  provider_account_id  text not null,
  name                 text not null,
  mask                 text,
  type                 text not null,
  currency             char(3) not null,
  unique (org_id, provider_account_id)
);

create table categories (
  id      uuid primary key default gen_random_uuid(),
  org_id  uuid not null references orgs on delete cascade,
  key     text,
  name    text not null check (length(name) between 1 and 60),
  kind    text not null check (kind in ('income', 'expense', 'transfer')),
  unique (org_id, name)
);

create table transactions (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references orgs on delete cascade,
  account_id           uuid not null references bank_accounts on delete cascade,
  provider_txn_id      text not null,
  posted_date          date not null,
  authorized_date      date,
  amount_cents         bigint not null,
  currency             char(3) not null,
  description          text not null,
  merchant_name        text,
  category_id          uuid references categories on delete set null,
  note                 text check (length(note) <= 500),
  pending              boolean not null default false,
  version              integer not null default 1,           -- C7
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (org_id, provider_txn_id)                            -- C3
);
-- Keyset pagination and filters for the table (C12).
create index transactions_list on transactions (org_id, posted_date desc, id desc);
create index transactions_category on transactions (org_id, category_id, posted_date desc);
create index transactions_inflow on transactions (org_id, posted_date) where amount_cents > 0;
create index transactions_search on transactions using gin (to_tsvector('simple', description || ' ' || coalesce(merchant_name, '')));

create table stripe_payouts (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references orgs on delete cascade,
  connection_id     uuid not null references connections on delete cascade,
  stripe_payout_id  text not null,
  amount_cents      bigint not null,
  currency          char(3) not null,
  created_date      date not null,
  arrival_date      date not null,
  status            text not null check (status in ('paid', 'pending', 'in_transit', 'canceled', 'failed')),
  unique (org_id, stripe_payout_id)                           -- C3
);
create index stripe_payouts_arrival on stripe_payouts (org_id, arrival_date);

create table stripe_balance_txns (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references orgs on delete cascade,
  connection_id       uuid not null references connections on delete cascade,
  stripe_txn_id       text not null,
  payout_id           uuid references stripe_payouts on delete set null,
  type                text not null,
  reporting_category  text not null,
  amount_cents        bigint not null,
  fee_cents           bigint not null,
  net_cents           bigint not null,
  currency            char(3) not null,
  created_date        date not null,
  description         text,
  unique (org_id, stripe_txn_id)                              -- C3
);
create index stripe_balance_txns_payout on stripe_balance_txns (payout_id);

create table matches (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references orgs on delete cascade,
  payout_id           uuid not null references stripe_payouts on delete cascade,
  transaction_id      uuid not null references transactions on delete cascade,
  kind                text not null check (kind in ('auto', 'manual')),
  rule                text not null,
  score               integer,
  business_day_delta  integer,
  note                text,
  created_by          uuid references users,
  created_at          timestamptz not null default now(),
  unique (payout_id),                                         -- C5: one deposit per payout
  unique (transaction_id)                                     -- C5: one payout per deposit
);
create index matches_org on matches (org_id);

create table dismissals (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references orgs on delete cascade,
  entity       text not null check (entity in ('payout', 'transaction')),
  entity_id    uuid not null,
  reason       text not null check (length(reason) between 1 and 300),
  created_by   uuid references users,
  created_at   timestamptz not null default now(),
  unique (org_id, entity, entity_id)
);

create table recurring_series (
  id                     uuid primary key default gen_random_uuid(),
  org_id                 uuid not null references orgs on delete cascade,
  merchant_key           text not null,
  display_name           text not null,
  cadence                text not null,
  typical_cents          bigint not null,
  last_cents             bigint not null,
  last_date              date not null,
  next_expected          date not null,
  price_from_cents       bigint,
  price_to_cents         bigint,
  transaction_ids        uuid[] not null,
  duplicate_txn_ids      uuid[] not null default '{}',
  computed_at            timestamptz not null default now(),
  unique (org_id, merchant_key)
);

-- Append-only (C8). Rows are never updated. They are deleted only when their whole company
-- is purged (an expired demo, or an account deletion), inside a transaction that sets
-- tally.purging_org = 'on'.
create table audit_log (
  id          bigserial primary key,
  org_id      uuid not null references orgs on delete cascade,
  actor_id    uuid references users,
  action      text not null,
  entity      text not null,
  entity_id   text not null,
  before      jsonb,
  after       jsonb,
  at          timestamptz not null default now()
);
create index audit_log_entity on audit_log (org_id, entity, entity_id, at desc);

create or replace function audit_log_append_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and current_setting('tally.purging_org', true) = 'on' then
    return old;
  end if;
  raise exception 'audit_log is append-only';
end $$;
create trigger audit_log_no_update before update or delete on audit_log
  for each row execute function audit_log_append_only();
