-- Track H: reports and the audit trail.

-- A transaction's history includes the match and unmatch audits that name it. Track C files
-- those under entity 'payout' with the transaction id in after (match) or before (unmatch);
-- this index finds them by that id. The expression must stay identical to the one in
-- db/queries/reports.ts (auditTrail), or the planner can't use it.
create index audit_log_match_txn on audit_log
  (org_id, (coalesce(after ->> 'transactionId', before ->> 'transactionId')))
  where entity = 'payout';

-- The month report reads one company's Stripe activity by creation date.
create index stripe_balance_txns_org_created on stripe_balance_txns (org_id, created_date);
