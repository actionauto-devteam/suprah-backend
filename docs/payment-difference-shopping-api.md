# Payment-difference shopping API

Existing car buyers can browse their own dealership's retail-ready inventory and, instead of the sticker price, see only how their monthly payment would change (for example `+$60/mo`). Every figure is an estimate pending inspection.

This API is additive. Existing Shop (`GET /api/vehicles/marketplace`) and My Garage (`GET /api/customer/vehicles`) are unchanged. The feature is **off by default** per dealership.

Base URL prefix: `/api`

## Auth and roles

| Caller | Auth | Role gate |
| --- | --- | --- |
| Customer app | `Authorization: Bearer <access JWT>` | `User.role === 'customer'` and the customer belongs to a dealership (`organizationId`) |
| Dealership staff | same JWT | `admin`, `employee`, or `super_admin`, plus org context |
| Dealership admin | same JWT | global `admin` / `super_admin`, or org role `admin` |
| Valuation assistant | `Authorization: Bearer svk_…` | org-bound machine key; scopes `valuation:list` and `valuation:submit` only |

Organization isolation: every customer, staff, and assistant read/write is scoped to the caller's dealership. A customer cannot see another dealership's inventory in this mode. Assistant keys cannot call customer or staff routes. Staff cannot read another org's keys, valuations, or interests.

Customer responses never include sticker price, acquisition cost, gross, lender data, MMR dollar value, or another customer's data.

## Estimate formula

Reuse of Deal Desk `computeStructure` and `monthlyPayment` (Deal Desk behavior is unchanged):

1. Trade allowance = Manheim MMR at condition grade **4.0**.
2. Taxable amount = `max(0, price + docFee − trade allowance)` when `taxTradeCredit` is true (Deal Desk default rule). The trade credit cannot reduce tax below zero.
3. Tax = taxable amount × dealership tax rate.
4. Net trade = MMR − payoff. Negative equity rolls into the amount financed.
5. Amount financed = `max(0, price + docFee + otherFees + tax − net trade)`. Estimates assume $0 down and no backend products.
6. New payment = standard amortization at the dealership's **one** standard term and assumed APR.
7. Payment difference = new payment − current monthly payment. Negative means a lower payment. Paid-off / cash cars use current payment `0` and payoff `0`.

No live default APR, term, fees, or tax is applied. An admin must save those settings before the feature can be turned on.

## Customer states

`GET /api/customer/shopping/status` returns one `state`:

| State | Meaning | Frontend |
| --- | --- | --- |
| `feature_off` | Dealership has not enabled the feature | Keep the current Shop |
| `settings_incomplete` | Enabled flag is off or required settings are missing | Keep the current Shop |
| `no_trade_vehicle` | Customer has not chosen a My Garage car | Ask them to pick the trade-in |
| `mileage_required` | No fresh confirmed odometer reading | Require mileage confirm/update |
| `loan_inputs_required` | Current payment and payoff are unknown | Ask the customer to enter them, or mark paid off |
| `valuation_pending` | Fresh mileage exists, but no usable MMR 4.0 value | Show listings with no payment figure |
| `valuation_held` | Assistant value is waiting on staff review after an absurd swing | Show listings with no payment figure |
| `ready` | Fresh mileage, loan inputs, and a usable MMR 4.0 value | Show `paymentDifference` in place of price |

Vehicles without a usable valuation get `paymentDifference: null` and `estimateAvailable: false`.

## Customer endpoints

All require a customer JWT.

### `GET /api/customer/shopping/status`

```json
{
  "success": true,
  "data": {
    "state": "mileage_required",
    "featureEnabled": true,
    "estimatePendingInspection": true,
    "tradeVehicle": {
      "id": "…",
      "vin": "…",
      "year": "2019",
      "make": "Honda",
      "model": "Civic",
      "trim": "LX",
      "lastKnownMileage": 41200
    },
    "mileage": null,
    "loan": null,
    "assumptions": { "termMonths": 72, "assumedAprPercent": 7.5 }
  }
}
```

When mileage is confirmed:

```json
"mileage": {
  "confirmedMiles": 41880,
  "confirmedAt": "2026-12-29T03:00:00.000Z",
  "confirmedByRole": "customer",
  "expiresAt": "2027-01-28T03:00:00.000Z",
  "implausibleJump": false,
  "fresh": true
}
```

When loan inputs are known:

```json
"loan": {
  "currentMonthlyPayment": 312.44,
  "payoffAmount": 9800,
  "paidOff": false,
  "source": "customer",
  "paymentEstimated": false,
  "payoffEstimated": false
}
```

`source` is `customer`, `deal_record` (cash / paid off from a verifiably linked deal), or `amortized_estimate` (remaining balance rolled forward). `payoffEstimated: true` means the payoff was amortized and is not a lender quote.

Linked deal data is used only when a staff **garage transfer** ties this app user to the VIN. Email or phone matches are never used.

### `PUT /api/customer/shopping/trade-vehicle`

```json
{ "ownedVehicleId": "<My Garage vehicle id>" }
```

Returns the same status object. Changing the trade vehicle clears mileage and loan inputs.

### `POST /api/customer/shopping/mileage`

```json
{ "miles": 41880 }
```

- Required before any estimate or valuation request.
- Stores confirmed miles, who confirmed, and when.
- Rejects a reading lower than the last known mileage unless staff correct it.
- Flags `implausibleJump` when the increase exceeds the dealership's `maxImplausibleJumpMiles`.
- Confirmation expires after `mileageConfirmationMaxAgeDays`; then state returns to `mileage_required`.
- A valuation is requested only with fresh confirmed mileage and records that mileage as `mileageBasis`.
- If later confirmed mileage differs from `mileageBasis` by more than `mileageToleranceMiles`, the old valuation no longer backs estimates and a refresh is queued.

### `PUT /api/customer/shopping/loan`

Paid off / cash:

```json
{ "paidOff": true }
```

Otherwise:

```json
{ "currentMonthlyPayment": 312.44, "payoffAmount": 9800, "paidOff": false }
```

Customer-entered values replace linked-deal values.

### `GET /api/customer/shopping/inventory`

Query params match Shop filters where they apply: `page`, `limit`, `search`, `make`, `model`, `year`, `bodyStyle`, `sortBy`, `sortOrder`.

Scoped to the customer's dealership, `Ready for Sale`, not archived/deleted, and plan listing rules.

```json
{
  "state": "ready",
  "estimatePendingInspection": true,
  "hideStickerPrice": true,
  "vehicles": [
    {
      "id": "…",
      "vin": "…",
      "year": 2022,
      "make": "Toyota",
      "model": "RAV4",
      "trim": "XLE",
      "mileage": 22100,
      "image": "…",
      "images": ["…"],
      "estimateAvailable": true,
      "paymentDifference": 60.12,
      "paymentDifferenceLabel": "+$60/mo"
    }
  ],
  "total": 1,
  "pagination": { "page": 1, "limit": 12, "total": 1, "totalPages": 1 }
}
```

`price`, `memberPrice`, `cost`, and MMR are omitted. If `state` is not `ready`, cards still return with `estimateAvailable: false` and `paymentDifference: null`.

Lower payments use a negative `paymentDifference` and a label such as `-$25/mo`.

### `GET /api/customer/shopping/inventory/:vehicleId`

Same card shape for one retail-ready car at the customer's dealership.

### `POST /api/customer/shopping/inventory/:vehicleId/interest`

```json
{ "comments": "I'd like to see this one Saturday." }
```

Creates a shopping-interest record with the estimate context for staff. Also tries the existing customer inquiry flow (`leadService.processInquiry`). If that inbox is not configured, interest is still saved and `leadSubmitted` is `false`. Existing test-drive booking (`POST /api/appointments/public/book-test-drive`) is unchanged and can still be used from Shop.

## Admin / staff endpoints

Prefix: `/api/shopping-estimates`. Staff JWT + org context.

### Settings (admin to write)

`GET /settings` — staff  
`PUT /settings` — admin

```json
{
  "standardTermMonths": 72,
  "assumedAprPercent": 7.5,
  "docFee": 399,
  "otherFees": 0,
  "taxRatePercent": 7.45,
  "taxTradeCredit": true,
  "valuationMaxAgeDays": 14,
  "mileageConfirmationMaxAgeDays": 30,
  "mileageToleranceMiles": 500,
  "maxImplausibleJumpMiles": 3000,
  "maxSwingPercent": 25,
  "assistantValuationSource": "carketa"
}
```

`assistantValuationSource` is `carketa` or `manheim`. The scheduled assistant may pull MMR from either tool; submissions must match this setting. The backend does not call Carketa or Manheim and does not scrape Manheim.

`POST /settings/enabled` — admin

```json
{ "enabled": true }
```

Returns 409 until every required setting above except `assistantValuationSource` is saved. Turning the feature off does not delete settings.

Required to enable: `standardTermMonths`, `assumedAprPercent`, `docFee`, `otherFees`, `taxRatePercent`, `taxTradeCredit`, `valuationMaxAgeDays`, `mileageConfirmationMaxAgeDays`, `mileageToleranceMiles`, `maxImplausibleJumpMiles`, `maxSwingPercent`.

### Staff valuation fallback

`POST /valuations` — staff

```json
{
  "userId": "<customer user id>",
  "value": 12450,
  "grade": 4.0,
  "asOf": "2026-12-28"
}
```

Records source `staff_manual`, grade 4.0, as-of date, and the customer's fresh confirmed mileage. A recent staff value takes precedence over a later assistant submission until the staff value goes stale.

The customer must have fresh confirmed mileage first.

### Mileage correction

`POST /customers/:userId/mileage` — staff

```json
{ "miles": 40100 }
```

Staff may enter a reading lower than the last known value.

### Held assistant values

`GET /valuations/held`  
`POST /valuations/:valuationId/review` `{ "decision": "approve" | "reject" }`

### Assistant keys (admin)

`GET /keys`  
`POST /keys` `{ "name": "Nightly MMR assistant" }` — returns the plaintext key once  
`DELETE /keys/:keyId` — revoke

A key cannot be created until `assistantValuationSource` is set.

### Staff visibility

`GET /audit`

#### `GET /customers?scope=needs_valuation|all&q=&page=&limit=`

Staff only. Returns customers in the staff member's own organization who have a shopping profile. Users with a missing `organizationId` are never included. `scope` defaults to `needs_valuation`, which keeps `valuation_pending` and `valuation_held`. `scope=all` returns every shopping-profile customer in the org.

```json
{
  "success": true,
  "data": {
    "customers": [
      {
        "userId": "…",
        "name": "Alex Buyer",
        "email": "alex@example.com",
        "state": "valuation_pending",
        "tradeVehicle": {
          "ownedVehicleId": "…",
          "year": "2019",
          "make": "Honda",
          "model": "Civic",
          "trim": "LX",
          "vin": "1HG…"
        },
        "mileage": { "miles": 41880, "confirmedAt": "2026-12-29T03:00:00.000Z" },
        "valuation": null,
        "reason": "new",
        "requestedAt": "2026-12-29T03:01:00.000Z"
      }
    ],
    "total": 1,
    "pagination": { "page": 1, "limit": 25, "total": 1, "totalPages": 1 }
  }
}
```

`reason` is `new`, `expired`, `mileage_changed`, `held`, `rejected`, or `null`.

#### Held and interest lists

`GET /valuations/held` and `GET /interests` keep their existing fields and add:

```json
"customer": { "userId": "…", "name": "Alex Buyer", "email": "alex@example.com" },
"tradeVehicle": {
  "ownedVehicleId": "…",
  "year": "2019",
  "make": "Honda",
  "model": "Civic",
  "trim": "LX",
  "vin": "1HG…"
}
```

Held items also include `previousValue` (`number | null`). Interest items also include:

```json
"listing": {
  "vehicleId": "…",
  "year": 2022,
  "make": "Toyota",
  "model": "RAV4",
  "trim": "XLE",
  "stockNumber": "L1234"
}
```

## Valuation assistant endpoints

Prefix: `/api/shopping-valuation`  
Auth: `Authorization: Bearer svk_…`  
The assistant cannot do anything else with this credential.

### `GET /jobs`

Returns only jobs that still have fresh confirmed mileage:

```json
{
  "jobs": [
    {
      "lookupId": "vl_…",
      "vin": "1HG…",
      "year": "2019",
      "make": "Honda",
      "model": "Civic",
      "trim": "LX",
      "mileage": 41880,
      "requestedGrade": 4
    }
  ]
}
```

If VIN is missing, year/make/model/trim are still present. No customer name, email, phone, user id, or loan data.

### `POST /jobs/:lookupId`

```json
{
  "source": "carketa",
  "grade": 4.0,
  "value": 12450,
  "asOf": "2026-12-28"
}
```

- `source` must equal the dealership's `assistantValuationSource` (`carketa` or `manheim`).
- Grade must be 4.0.
- Value must be between $500 and $250,000.
- `asOf` is required to be a real date and not more than one day in the future.
- If a fresh staff manual value exists, the submission is audited and ignored (`ignored_staff_precedence`).
- If the new value swings more than `maxSwingPercent` from the current active value, it is stored as `held` and does not back estimates until staff approve it.
- Every list, submit, hold, staff override, key create, and key revoke is written to the audit trail.

## Errors

| HTTP | When |
| --- | --- |
| 401 | Missing/invalid JWT or assistant key |
| 403 | Wrong role, wrong org, or assistant key used on a non-valuation route |
| 404 | Vehicle, customer, job, or key not in this org |
| 409 | Feature off, settings incomplete, mileage not confirmed, or assistant source unset |
| 400 | Validation (mileage rollback, bad grade, wrong source, absurd value) |

## Rollout

1. Deploy the backend. Existing clients ignore the new routes.
2. Admin saves term, APR, fees, tax, expiry, mileage, and swing settings.
3. Staff enter MMR 4.0 values, and/or an admin sets `assistantValuationSource` and issues a machine key to the scheduled assistant.
4. Admin enables the feature.
5. Customer app reads `/api/customer/shopping/status` and switches Shop into payment-difference mode.

Rollback: disable the feature, or revert the deploy. Rollback SHA is the parent of this change on `main`.

## Decisions for the owner

- Estimates assume $0 down and no backend products, matching the approved formula.
- Shopping inventory hides sticker price; the public marketplace is unchanged.
- Deal payment/payoff is used only after a garage transfer ties the app user to the VIN. Otherwise the customer enters the numbers.
- Amortized payoff is marked `payoffEstimated`.
- Interest reuses inquiry intake when that inbox is configured; otherwise staff use `GET /interests`.
- Assistant source is per dealership: `carketa` or `manheim`.
