# Demo company

`generateDemo({ asOf })` builds Juniper Coffee Roasters, a fictional roaster with four cafés
and an online shop: 18 months of history, about 50,000 bank and card transactions, daily
Stripe payouts with their balance transactions, and these planted problems. The tests in
`test/demo.test.ts` check that reconciliation finds exactly these, and nothing else:

| Problem | Where | What Tally should show |
|---|---|---|
| Missing deposit | A paid payout about 40 business days ago | `missing_deposit` |
| Short deposit | A payout about 25 business days ago arrives $12.40 short | `amount_mismatch`, difference -$12.40 |
| Failed payout | A payout about 60 business days ago fails; Stripe adds the funds to a later payout (`payout_failure`) | `failed`, and the later payout still adds up |
| Unexpected deposit | A Stripe deposit from an old account | Listed under unexpected deposits |
| Payout that doesn't add up | One payout's export is missing a charge | Payout check off by that charge's net |
| Price increases | Brewlog $89 → $99 (4 months ago), Stackcrate $15 → $18 (2 months ago) | Price-increase flags |
| Duplicate charge | Steamline Espresso charged twice in one month | Possible-duplicate flag |

About 30% of card purchases are left uncategorized, for the bulk-categorize flow.
Every business and person in it is made up.
