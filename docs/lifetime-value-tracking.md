# Lifetime value tracking (phase 1)

Tracking is **off by default** for every dealership. Turn it on only after the privacy policy and app-store disclosures cover the data listed below.

## Enable

CRM admin:

- `GET /api/crm/lifetime-value/settings`
- `PATCH /api/crm/lifetime-value/settings`

```json
{
  "trackingEnabled": true,
  "saleAuthority": "funded",
  "activityRetentionDays": 2555
}
```

`saleAuthority` defaults to `funded` (Deal Desk funded, or DealersCloud Contracted/Funded). `signed` also counts Deal Desk signed deals. `lead_sold` also counts a lead marked Sold.

With `funded` authority, a lead marked Sold that has no Deal Desk deal is **not** dropped. It is stored as a provisional sale and counted in `recordedSales`, monthly `sales`, and `provisionalLeadSold`. It is not counted as a completed sale or in realized value until a funded Deal Desk or DealersCloud close exists.

The reviewer demo org (`slug: suprah-reviewer-demo`, or `isDemoWorkspace: true`) is never tracked.

## Backfill

Not run automatically.

```bash
npx ts-node --transpile-only src/scripts/backfill-lifetime-value.ts --org <organizationId> --dry-run
npx ts-node --transpile-only src/scripts/backfill-lifetime-value.ts --org <organizationId>
```

Or `POST /api/crm/lifetime-value/backfill` with `{ "dryRun": true }`.

## Reports

`GET /api/crm/lifetime-value/cohorts?from=ISO&to=ISO` — admin only, org scoped.

Headline realized lifetime value is known gross profit minus deductible reward and discount cost. Gross profit uses `netPl`, otherwise `vgp`. Sale price is never treated as profit. If profit is unknown, the headline stays unknown rather than becoming a cost-only negative. Gross profit and perk cost are also returned separately.

A membership discount that already reduced the deal is already inside VGP/netPl. Those discount tokens are stored as percent-only and flagged `alreadyInSaleProfit`, so they are not subtracted again. Referral rewards are dollar costs after the sale and are subtracted.

Daily inventory snapshots run at 02:20 server time and are included on the cohort report as `inventorySnapshots`. Snapshots skip the reviewer demo org. They do not wait for customer tracking to be enabled, so lot-size history can start immediately.

## Client event contract

`POST /api/customer/activity`

Auth: customer bearer token.

```json
{
  "events": [
    { "type": "shop_view", "occurredAt": "2026-12-29T03:00:00.000Z", "vehicleId": "<optional vehicle id>" }
  ]
}
```

Allowlisted types: `app_open`, `garage_view`, `shop_view`, `wishlist_view`, `vehicle_view`, `membership_view`, `referral_share`, `shipments_view`.

Limits: 10 events per request, 30 requests per 5 minutes per user. Unknown types are ignored. If tracking is off, the endpoint returns recorded 0.

## Privacy disclosures need to cover

- Account creation and invite use, without storing invite codes
- App login times
- First-party feature use: app open, garage, shop, wishlist, vehicle view, membership, referral share, shipments
- A lasting analytics-only link between the app account and the dealership customer record
- Sale history used for repeat-purchase and lifetime-value reports
- Reward and discount cost
- Daily inventory counts (dealership stock, not customer location)
- Retention period for activity events
- Deletion or de-identification of usage events when the customer deletes the account
- No third-party analytics SDK
