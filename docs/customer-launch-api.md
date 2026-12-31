# Customer launch API

Exact contract for the approved customer-app launch backend. Existing response envelopes stay `{ success, data, message, statusCode }` from `ApiResponse`. Errors stay `{ code, message }` from the global handler unless noted.

This release does not change SuprahPay. Aftermarket stays browse-and-ask. App-safety consent/report/block and the reviewer demo org are unchanged.

## Defaults

Until a dealership admin configures otherwise:

| Rule | Default |
| --- | --- |
| Automatic cash referral payouts | off |
| Withdrawal of an existing cash balance | on, staff-reviewed as before |
| Uncapped member pricing on vehicles and parts | off |
| Dealer-funded perks | inactive |
| Counter offer text and terms | blank |
| Referral tracking | on |
| Existing wallet balances | preserved |
| Already-submitted withdrawal requests | preserved for staff settlement |

No reward amount is invented. A dealer-funded feature cannot turn on until an admin enters the amount and at least one cap (per customer and/or share of margin).

## Auth

| Caller | How |
| --- | --- |
| Customer | `Authorization: Bearer <main access token>` |
| Dealership admin | CRM cookie `crm_token` or CRM Bearer token, CRM role `admin` |
| Shop staff at the counter | no login; unguessable verification token |

Every loyalty, perk, cost, report, support, and call record is scoped to one dealership.

## Portal section readiness

`GET /api/customer/portal/sections`

Public. The frontend can drop **In development** labels for `ready: true` paths.

```json
{
  "sections": [
    { "id": "membership", "path": "/customer/membership", "ready": true, "summary": "..." },
    { "id": "refer", "path": "/customer/refer", "ready": true, "summary": "..." },
    { "id": "network", "path": "/customer/network", "ready": true, "summary": "..." },
    { "id": "support", "path": "/customer/support", "ready": true, "summary": "..." },
    { "id": "callCenter", "path": "/customer/call-center", "ready": true, "summary": "..." },
    { "id": "aftermarket", "path": "/customer/aftermarket", "ready": false, "mode": "browse_and_ask", "summary": "..." },
    { "id": "suprahPay", "path": "/customer/payments", "ready": false, "summary": "..." }
  ],
  "readyPaths": ["/customer/membership", "/customer/refer", "/customer/network", "/customer/support", "/customer/call-center"],
  "unfinishedPaths": ["/customer/aftermarket", "/customer/payments"]
}
```

## Membership (customer)

Existing endpoints stay:

- `GET /api/membership/tiers` — catalog unchanged, including stored `discountPercent`
- `GET /api/membership/me` — existing points/tier fields, plus launch overlay
- `GET /api/membership/history`
- `POST /api/membership/generate-discount-token`
- `POST /api/membership/verify-discount-token`

`GET /api/membership/me` adds:

```json
{
  "currentTier": {
    "discountPercent": 0,
    "catalogDiscountPercent": 8
  },
  "launch": {
    "mode": "status_and_partner_perks",
    "memberPricingEnabled": false,
    "effectiveDiscountPercent": 0,
    "perks": [],
    "counterOfferText": "",
    "counterOfferTerms": ""
  }
}
```

`currentTier.discountPercent` is the **effective** vehicle/parts member price. It stays `0` until the dealership enables capped member pricing. Catalog values remain on `catalogDiscountPercent` and on `GET /tiers`.

Shop, wishlist, and shop-assistant member prices use the same effective percent.

### Membership card token

`GET /api/membership/card`

Issues a rotating verification token. Previous tokens stay valid for 15 minutes, then expire. Tokens last 24 hours unless revoked.

```json
{
  "token": "<unguessable>",
  "expiresAt": "ISO-8601",
  "verifyPath": "/api/public/members/<token>",
  "firstName": "Alex",
  "dealership": "Sample Motors",
  "offer": null
}
```

`offer` is `{ "text": "", "terms": "" }` only after an admin saves counter copy. The unconfirmed 18% figure is never returned.

`POST /api/membership/card/revoke` → `{ "revoked": <number> }`

### Perk not honored

`POST /api/membership/perk-reports`

```json
{
  "locationName": "Jiffy Lube American Fork",
  "locationId": "<optional ServiceLocation id>",
  "perkId": "<optional perk id>",
  "details": "optional"
}
```

Creates an org-scoped report and a support case routed to the customer's dealership. `201` body: `{ id, organizationId, conversationId, status: "open" }`.

## Counter verification (public)

`GET /api/public/members/:token`

No login. Rate limit: 30 requests / 15 minutes / IP.

A Mongo ObjectId or other enumerable id returns `{ "valid": false }` and is not looked up as a user.

Valid:

```json
{
  "valid": true,
  "firstName": "Alex",
  "dealership": "Sample Motors",
  "offer": { "text": "", "terms": "" }
}
```

`offer` is `null` when both text and terms are blank. Invalid, expired, or revoked tokens return `{ "valid": false }` with HTTP 200 so a scan does not leak whether a token existed.

The frontend QR should encode the token from `GET /api/membership/card`, not the user id.

## Refer and wallet (customer)

Existing:

- `GET /api/customer/wallet`
- `POST /api/customer/wallet/link-referral`
- `POST /api/customer/wallet/withdraw`

`GET /api/customer/wallet` adds:

```json
{
  "launch": {
    "referralTrackingEnabled": true,
    "automaticCashReferralPayouts": false,
    "cashWithdrawalsEnabled": true,
    "referralRewardEnabled": false,
    "referralRewardAmount": null
  }
}
```

**Flag meaning change:** `launch.cashWithdrawalsEnabled` is no longer the dealership admin switch alone. It is `true` when this customer has an available existing cash balance (`walletBalance` minus pending withdrawals) or when an admin has turned cash withdrawals on. Frontend clients that hide the withdraw button from this flag should show it for customers who already earned cash. Admin `GET/PATCH /api/crm/loyalty/settings.cashWithdrawalsEnabled` still defaults to `false` and does not start new automatic cash rewards.

`POST /api/customer/wallet/withdraw` keeps the previous staff-reviewed request flow for an existing balance. It still returns `201` with a `pending` withdrawal. Insufficient available balance still returns `400`. New automatic cash rewards remain blocked.

Referral linking still records the relationship. `POST /link-referral` now stores `organizationId`.

Automatic `$100` credits no longer run. A configured cash reward is paid only when:

1. the dealership enabled automatic cash referral payouts and a referral reward,
2. an admin entered the amount and a cap,
3. the referred customer's payment is realized vehicle business (`purpose` `vehicle`, `car_deposit`, or `down_payment`, or a quote payment that is not a load/shipping invoice).

Shipping, load-only, aftermarket, service, and dealership-billed invoices do not earn a referral reward. If a share-of-margin cap is set and sale margin is unknown, the reward is not issued.

Lead conversion no longer awards referral-conversion points at join.

## Dealership admin loyalty

CRM admin only. Base: `/api/crm/loyalty`.

### Settings

`GET /api/crm/loyalty/settings`

`PATCH /api/crm/loyalty/settings`

```json
{
  "memberPricingEnabled": false,
  "memberPricingCapPerCustomer": null,
  "memberPricingMaxShareOfMargin": null,
  "automaticCashReferralPayouts": false,
  "cashWithdrawalsEnabled": false,
  "referralRewardEnabled": false,
  "referralRewardAmount": null,
  "referralRewardCapPerCustomer": null,
  "referralRewardMaxShareOfMargin": null,
  "counterOfferText": "",
  "counterOfferTerms": ""
}
```

`memberPricingMaxShareOfMargin` and `referralRewardMaxShareOfMargin` are fractions from `0` to `1`. Enabling member pricing without a cap is rejected. Enabling a referral reward without an admin-entered amount and a cap is rejected. Automatic cash payouts cannot turn on until the referral reward is configured.

Admin `cashWithdrawalsEnabled` still defaults to `false`. That setting does not block a customer from requesting withdrawal of cash they already earned. The customer wallet flag is documented above.

### Perks

- `GET /api/crm/loyalty/perks`
- `POST /api/crm/loyalty/perks`
- `PATCH /api/crm/loyalty/perks/:id`
- `POST /api/crm/loyalty/perks/:id/redemptions`

Create body:

```json
{
  "name": "Partner oil-change access",
  "description": "",
  "terms": "",
  "funding": "partner",
  "partnerName": "Jiffy Lube",
  "counterVisible": true
}
```

`funding` is `partner` or `dealer`. New perks are created `active: false`. Activating a dealer-funded perk requires `costAmount` and a cap. Partner-funded perks do not record a dealer cost.

Dealer redemption:

```json
{
  "customerUserId": "<customer user id>",
  "saleMargin": 1200,
  "sourceId": "optional-idempotency-key"
}
```

### Cost records (PR #103 join)

`GET /api/crm/loyalty/cost-records?customerUserId=&page=&limit=`

Each record:

| Field | Use |
| --- | --- |
| `organizationId` | dealership |
| `customerUserId` | app user |
| `customerId` | optional CRM customer id |
| `kind` | `member_pricing` \| `dealer_perk` \| `referral_reward` \| `legacy_referral_cash` |
| `funding` | `dealer` \| `partner` |
| `amount` | dollars |
| `alreadyInSaleProfit` | `true` when the discount is already inside VGP/netPl |
| `sourceType` / `sourceId` | unique per org with the unique index |
| `paymentId` / `referralId` / `perkId` | optional joins |
| `saleMargin` | optional, never invented |
| `occurredAt` | timestamp |

PR #103 can subtract `amount` from realized lifetime value unless `alreadyInSaleProfit` is true. Referral rewards are dollar costs after the sale (`alreadyInSaleProfit: false`).

### Impact and perk reports

`GET /api/crm/loyalty/impact` — org counts for wallet balances, pending withdrawals, completed referral rewards, and shipping-related referral rewards.

`GET /api/crm/loyalty/perk-reports`

## Support and Call Center

Dealership resolution order:

1. `User.organizationId`
2. the customer invite the account used
3. a unique CRM customer email match in exactly one dealership

The old single-organization database fallback is not used for support or calls.

If a missing org is recovered, it is written back onto the user.

Unlinked accounts:

- `GET /api/customer-concern/routing`
- `GET /api/customer-call/routing`

```json
{
  "linked": false,
  "organizationId": null,
  "dealershipName": null,
  "repaired": false,
  "fallback": {
    "channel": "email",
    "email": "support@suprahai.com",
    "message": "Your account is not linked to a dealership yet. Email support@suprahai.com for help."
  }
}
```

Linked:

```json
{
  "linked": true,
  "organizationId": "<id>",
  "dealershipName": "Sample Motors",
  "repaired": false,
  "fallback": null
}
```

Existing init/send/request endpoints still 403 when unlinked, now with that fallback message.

Concern and call conversations store `metadata.organizationId`. CRM concern lists are limited to the staff member's dealership. Call channels refresh to the current dealership staff.

`GET /api/customer/dealership-chat` uses the same dealership repair.

## Existing users

- Wallet balances stay.
- Customers who already earned a cash balance can still request withdrawal of that balance. Staff review stays the same.
- Pending withdrawals stay pending and can still be approved or rejected in the existing admin payout tools.
- Point history stays.
- Hardcoded automatic `$100` referral credits stop, including credits that previously fired from shipping/load payments.
- Member prices on vehicles and parts return retail until capped member pricing is configured.
- Old `/member/<userId>` QR codes are not accepted by the public verify API.

## Out of scope

- SuprahPay invoices, fees, and payouts
- Aftermarket checkout
- App-safety consent, content reports, and blocking
- Reviewer demo org provisioning
- Production data changes
