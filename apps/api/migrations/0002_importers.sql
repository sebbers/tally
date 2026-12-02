-- Track B: importers. Additive only.

-- A name to show for a connection (the bank's name from Plaid Link, the Stripe account's
-- display name). Never a secret.
alter table connections add column display_name text check (length(display_name) <= 120);

-- Why a Stripe payout failed, as Stripe reports it (failure_code, failure_message).
alter table stripe_payouts
  add column failure_code text,
  add column failure_message text;
