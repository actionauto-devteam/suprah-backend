# Deal Desk duplicate deals

Close a deal that is the same customer twice without marking it Dead.

Base path: `/api/crm/deal-desk`  
Auth: existing CRM Deal Desk auth.

Closed duplicates leave the board, Dead counts, metrics, leaderboard/PVR, FM clock sweep and scoreboard, Lead Inbox routing, desk totals, and default search. They stay viewable by direct link or the admin Duplicates filter.

Closing never writes DealersCloud and never texts or emails the customer. The kept deal's stage, Finance Manager and financials are not changed.

## Close as duplicate

`POST /api/crm/deal-desk/deals/:id/duplicate`

```json
{ "keepDealNumber": 11, "reason": "Same customer as the funded deal", "mergeThread": true }
```

- Admins, managers and Finance Managers. Salespeople cannot.
- Allowed at any stage, including Draft, Signed and Funded.
- `keepDealNumber` must be a different existing deal that is not itself closed as a duplicate.
- Optional `reason` and `mergeThread`.
- Records who, when, reason, and the kept deal. Writes an activity event on both deals.
- The kept deal lists `#X` under closed duplicates.

## Reopen

`POST /api/crm/deal-desk/deals/:id/duplicate/reopen`

Restores the deal to the stage, Finance Manager and state it already had (those fields were never changed). If the thread was merged, copies on the kept deal stay and remain marked `Merged from #X`.

## Likely duplicates (admin, read-only)

`GET /api/crm/deal-desk/duplicates/likely`

Uses a projection/aggregation over customer name, phone (digits, last 10) and email (lowercased). Writes nothing.

## Bulk close (admin)

`POST /api/crm/deal-desk/duplicates/close-bulk`

```json
{ "pairs": [{ "dup": 12, "keep": 11, "reason": "Same customer" }], "dryRun": true }
```

`dryRun` defaults to true. Invalid pairs are skipped with a reason.

## Lookup for the keep-deal typeahead

`GET /api/crm/deal-desk/deals/lookup?q=Boston&excludeDealId=...`
