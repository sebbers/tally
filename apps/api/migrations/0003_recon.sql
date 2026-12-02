-- Track C: reconciliation.
-- A pair a person unmatched by hand. Automatic matching never pairs them again (spec rule 5:
-- automatic matching never undoes manual work); a manual match of the same pair removes it.
create table match_rejections (
  org_id          uuid not null references orgs on delete cascade,
  payout_id       uuid not null references stripe_payouts on delete cascade,
  transaction_id  uuid not null references transactions on delete cascade,
  created_by      uuid references users,
  created_at      timestamptz not null default now(),
  primary key (org_id, payout_id, transaction_id)
);

-- The payout breakdown reads one payout's balance transactions, scoped by company.
create index stripe_balance_txns_org_payout on stripe_balance_txns (org_id, payout_id);
