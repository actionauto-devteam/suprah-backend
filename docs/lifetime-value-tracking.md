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

Headline realized value uses profit fields (`netPl`, otherwise `vgp`). Sale price is never treated as profit. Perk cost is reported separately and is not subtracted from headline lifetime value.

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
