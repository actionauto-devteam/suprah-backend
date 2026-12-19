# Deal Desk sold-vehicle guard and turn cars — API contract

Base CRM path: `/api/crm/deal-desk`  
Public path: `/api/public/turn-cars`  
Auth: existing CRM Deal Desk auth (`crmAuth`) on CRM routes. Public routes have no auth.

Flags (each on unless `false`, `0`, `off`, or `no`):

| Flag | Default | Effect |
| --- | --- | --- |
| `DEAL_DESK_VEHICLE_SOLD_GUARD` | on | Sold/unavailable propagation, F&I block, create check, reassign |
| `DEAL_DESK_TURN_CARS` | on | Turn-car compute, list, select, notify, outcome |
| `DEAL_DESK_TURN_CARS_CUSTOMER_LINK` | on | Customer link, public list/pick, manual text. Requires turn cars on |
| `DEAL_DESK_REASSIGN_PRICE_BAND` | `15` | Percent either side of the current price for reassignment |
| `DEAL_DESK_APPROVAL_TRACKING` | on | Accuracy endpoint, including the turn-car section |
| `DEAL_BUILDER_BACKEND_TARGET` | `4750` | Dollars of backend room the FM should still be able to sell |

No customer SMS is sent automatically. The only customer text is `POST .../turn-cars-text`.

---

## New deal fields

Returned on summaries (`GET /deals`) and detail (`GET /deals/:id`) while the matching flag is on.

### `vehicleSold`

`null` when the deal is not flagged.

```json
{
  "stockNumber": "M23011",
  "vin": "1HGCM82633A004352",
  "soldOnDealId": "665f0c2a9b1e4a0012ab34cd",
  "soldOnDealNumber": 323,
  "source": "deal",
  "at": "2026-12-19T05:00:00.000Z",
  "resolvedAt": null
}
```

`source`: `deal` | `inventory` | `dealerscloud`.

### `turnCar`

```json
{
  "originalVehicle": { "stockNumber": "M23011", "vin": "...", "year": 2022, "make": "Toyota", "model": "RAV4", "trim": "XLE", "price": 28000 },
  "chosenVehicleId": "665f0c2a9b1e4a0012ab34ce",
  "optionsCount": 7,
  "chosenAt": "2026-12-19T05:10:00.000Z",
  "chosenBy": { "id": "...", "name": "Fran FM" },
  "source": "staff",
  "sold": null
}
```

`source`: `staff` | `customer_pick`. `sold` is `true` when the deal later reaches signed/funded, `false` when marked Dead.

### `customerPick`

```json
{ "vehicleId": "665f0c2a9b1e4a0012ab34ce", "at": "2026-12-19T05:09:00.000Z" }
```

Does not change `deal.vehicle`.

### `turnCarsLink` (staff view; token is never returned after create)

```json
{
  "active": true,
  "expiresAt": "2027-01-18T05:00:00.000Z",
  "revokedAt": null,
  "showRates": false,
  "showCreditDetails": false,
  "views": 2,
  "firstViewedAt": "...",
  "lastViewedAt": "...",
  "shareMethod": "text",
  "sharedAt": "..."
}
```

`shareMethod`: `text` | `copy` | `in_person` | `null`.

---

## Sold-vehicle guard

### When it runs

- A deal moves to `signed` or `funded` with a stock # or VIN.
- Inventory/DealersCloud data shows the unit `Sold`, deleted, or archived (VIN missing from the latest confirmed DealersCloud feed).
- Periodic sweep on scheduler start and every 60s, plus a non-blocking sweep on `GET /deals`.

Every **other** open deal or draft with that stock/VIN gets `vehicleSold`. The deal that sold the unit is not flagged.

### Auto-advance and F&I

Flagged deals get an auto-advance hold with `stock_conflict` and/or `vehicle_unavailable`.

`POST /deals/:id/approve` and `POST /deals/:id/start-fi` (and any transition to `ready_for_fi` or `in_fi`) return **409** until the unit is reassigned or the deal is marked Dead:

```json
{
  "code": 409,
  "message": "Stock M23011 sold on Deal #323. Reassign a vehicle or mark Deal #301 Dead before moving to F&I."
}
```

### Notify (once per conflict)

Salesperson and FM receive a push and a deal-thread system note:

`Deal #301: stock M23011 sold on Deal #323. Pick a new unit or mark the deal Dead if the customer is out.`

Push opens `/crm/deal-desk/<dealId>`. Sweeps do not re-notify the same conflict (`notifyKey`). The sold-on deal is the funded deal when one exists, otherwise the earliest signed deal, and that attribution stays put. A deal is never flagged by itself or by a deal it was duplicated or merged from. Dead and closed deals are ignored.

Vehicle-sold pushes default on. Mute with `PATCH /api/crm/notifications/preferences` body `{ "vehicleSoldPush": false }` (or add `deal_desk_vehicle_sold` to `mutedTypes`). The server also sends at most one vehicle-sold push per deal per 24 hours. `GET /deals` runs the sold sweep at most once per minute.

### Create / set vehicle

`POST /deals`, `PATCH /deals/:id` when stock/VIN changes, and Start Deal from a lead:

**409** when the unit is sold or unavailable:

```json
{
  "code": 409,
  "message": "Stock M23011 sold on Deal #323. Pick a different unit.",
  "errors": [
    {
      "code": "VEHICLE_UNAVAILABLE",
      "source": "deal",
      "soldOnDealId": "...",
      "soldOnDealNumber": 323,
      "alternatives": [{ "vehicleId": "...", "stockNumber": "M23999", "year": 2021, "make": "Honda", "model": "CR-V", "price": 21000, "payment": 389, "rate": 5.99 }]
    }
  ]
}
```

Managers may send `{ "override": true }` to save anyway.

### Queue filter

`GET /deals?vehicleSold=true` — label: Vehicle sold — reassign. Summaries include `vehicleSold`.

### `GET /deals/:id/reassign-options`

Query: `page`, `limit` (default 50, max 200).

Similar in-stock units: same body/vehicle type, price within ±`DEAL_DESK_REASSIGN_PRICE_BAND`%, at least one lender still fits at the customer's target payment. Ranked by closeness, then rate. All matches are returned (paginated). `top` is the first 3 for the UI.

```json
{
  "enabled": true,
  "priceBandPercent": 15,
  "total": 12,
  "page": 1,
  "limit": 50,
  "top": [/* first 3 */],
  "options": [
    {
      "vehicleId": "...",
      "stockNumber": "M23999",
      "vin": "...",
      "year": 2021,
      "make": "Honda",
      "model": "CR-V",
      "trim": "EX",
      "bodyType": "SUV",
      "miles": 28000,
      "price": 21000,
      "bookValue": 20500,
      "photoUrl": "https://...",
      "bestLender": { "id": "...", "name": "Credit Union A" },
      "rate": 5.99,
      "termMonths": 72,
      "payment": 389,
      "ltv": 104.2,
      "closeness": 12.4
    }
  ]
}
```

### `POST /deals/:id/reassign-vehicle`

```json
{ "stockNumber": "M23999" }
```

or `{ "vehicleId": "..." }`.

Swaps the unit, sets `vehicleSold.resolvedAt`, reruns Deal Builder numbers, writes an audit event and a system note.

---

## Turn cars (staff)

Computed when Deal Builder finds no eligible lender, or no structure meeting the customer's payment and down on the selected unit. Every in-stock unit the customer can get approved on is included (no cap). Eligibility uses `analyzeDeal` (LTV vs book, DTI caps, backend room).

Default sort: closest to the original vehicle type and customer payment, then lowest rate.

Each option:

```json
{
  "vehicleId": "...",
  "stockNumber": "M23999",
  "year": 2021,
  "make": "Honda",
  "model": "CR-V",
  "trim": "EX",
  "bodyType": "SUV",
  "color": "Blue",
  "miles": 28000,
  "price": 21000,
  "bookValue": 20500,
  "photoUrl": "https://...",
  "bestLender": { "id": "...", "name": "Credit Union A" },
  "rate": 5.99,
  "termMonths": 72,
  "payment": 455,
  "paymentWithBackend": 455,
  "paymentWithoutBackend": 389,
  "downNeeded": 1500,
  "coSignerRequired": false,
  "coSignerReason": null,
  "stips": ["Proof of income"],
  "ltv": 104.2,
  "backendRoom": 800,
  "backendRoomLimited": true,
  "noBackendRoom": false,
  "fitScore": 88
}
```

`coSignerRequired` is `true`/`false` when the file or lender reasons support it; otherwise `null` with `coSignerReason`.

Backend tiers (turn cars and reassign options):

- Full room: with-backend structure still fits lender LTV/advance, DTI, and payment, and `backendRoom` ≥ `DEAL_BUILDER_BACKEND_TARGET`.
- `backendRoomLimited: true`: qualifies only with less room than the target. Included, sorted after full-room units.
- `noBackendRoom: true`: zero room. Included, sorted last.
- Within comparable fit, more `backendRoom` ranks higher.
- Staff `payment` / `paymentWithBackend` include the backend target in amount financed. `paymentWithoutBackend` is the structure without that package.
- Salesperson “from $X/mo” uses the with-backend payment.

### `GET /deals/:id/turn-cars`

Query: `sort=payment|down|rate|fit`, `maxPayment`, `maxDown`, `noCoSigner=true`, `bodyType`, `page`, `limit`.

```json
{
  "enabled": true,
  "generatedAt": "...",
  "facets": { "bodyType": ["SUV", "Truck"] },
  "page": 1,
  "limit": 50,
  "total": 7,
  "top": [/* first 3 */],
  "options": [/* page */]
}
```

Cache is per deal and invalidates when the deal, credit, or inventory changes.

Notify (once, first compute): salesperson and FM. Push + thread note:

`<first name> qualifies on <N> cars, from $<lowest payment>/mo`

Link: `/crm/deal-desk/<dealId>?tab=turn-cars`.

The public list is always computed from the **current** deal inputs. The same customer link keeps working after down payment, co-signer, trade, credit, income, or payment-target changes. Cache invalidates on those inputs plus inventory.

When count or lowest with-backend payment changes materially, salesperson and FM get a push and thread note: `<customer> now qualifies on N cars, from $X/mo`. The link stores `version` and `updatedAt`.

### `POST /deals/:id/turn-cars/recalculate`

```json
{
  "downPayment": 3000,
  "targetPayment": 400,
  "coSigner": { "income": 2800, "creditScore": 680 },
  "tradeIn": { "present": true, "allowance": 4000, "payoff": 1500 }
}
```

`coSigner` may also be `true`. Applies the change (unless `?preview=true`), writes audit + thread note, reruns Deal Builder and turn cars.

```json
{
  "preview": false,
  "persisted": true,
  "options": [],
  "total": 22,
  "diff": {
    "beforeCount": 14,
    "afterCount": 22,
    "newlyQualified": 8,
    "lowestPaymentBefore": 389,
    "lowestPaymentAfter": 359,
    "summary": "Now qualifies on 22 cars (was 14), from $359/mo"
  }
}
```

`?preview=true` returns the same shape with `preview: true` and `persisted: false` and does not save.

### `POST /deals/:id/turn-cars/select`

```json
{ "vehicleId": "...", "source": "customer_pick" }
```

`source` optional. Switches the unit, reruns Deal Builder, records `turnCar`. FM uses this to confirm a customer pick.

---

## Customer cars link

Who can create/revoke/text/share: the deal's salesperson, the deal's FM, any FM, managers, admins.

`showRates` / `showCreditDetails` are honored only for FM/manager/admin. Salesperson-created links always hide them.

### `POST /deals/:id/turn-cars-link`

```json
{ "showRates": false, "showCreditDetails": false }
```

Both default false. Response **201**:

```json
{
  "url": "https://www.suprah-app.com/cars/<token>",
  "expiresAt": "...",
  "showRates": false,
  "showCreditDetails": false
}
```

Token: 32 random bytes (base64url). Server stores SHA-256 hash only (plus optional encrypted copy so a later text can reuse the same URL). 30-day expiry. Creating again rotates the token.

### `DELETE /deals/:id/turn-cars-link`

Revokes the link. `{ "revoked": true, "revokedAt": "..." }`

### `POST /deals/:id/turn-cars-link/shared`

```json
{ "method": "copy" }
```

`method`: `text` | `copy` | `in_person`.

### `POST /deals/:id/turn-cars-text`

Manual send only. Creates the link if none is active. Checks SMS opt-out **before** send. Uses the existing staff SMS path (`sendSmsFromUser`, dealership/company number). Rate-limit: one text per deal per 60 seconds.

Text body:

`Hi <first>, here are cars you're pre-qualified for at <dealership>: <url> Estimates are subject to final lender approval. Reply STOP to opt out.`

Optional body `{ "template": "updated" }`:

`Hi <first>, good news — your options at <dealership> were updated: <url> Reply STOP to opt out.`

**409** if the customer opted out. **429** if the deal was texted in the last minute. Audit + thread note record who sent it.

---

## Public customer shopping

Rate limit: 30 requests / minute / IP.

### `GET /api/public/turn-cars/:token`

Query:

| Param | Meaning |
| --- | --- |
| `q` | Keyword across year, make, model, trim, bodyType, color |
| `bodyType` | Comma-separated |
| `make` | Comma-separated |
| `maxPayment` | Max estimated payment |
| `maxDown` | Max estimated down |
| `maxMiles` | Max miles |
| `minYear` | Min model year |
| `noCoSigner` | `true` hides units that need a co-signer |
| `sort` | `best_fit` (default) \| `payment_asc` \| `down_asc` \| `price_asc` \| `miles_asc` \| `year_desc` |
| `page`, `limit` | Default page 1, limit 24, max 100 |

Response:

```json
{
  "dealershipName": "Action Auto",
  "customerFirstName": "Maria",
  "disclaimer": "Estimates are subject to final lender approval.",
  "updatedAt": "2026-12-19T05:20:00.000Z",
  "version": 2,
  "cars": [
    {
      "vehicleId": "...",
      "photoUrl": "https://...",
      "year": 2021,
      "make": "Honda",
      "model": "CR-V",
      "trim": "EX",
      "bodyType": "SUV",
      "color": "Blue",
      "miles": 28000,
      "price": 21000,
      "estimatedPayment": 455,
      "isNew": false,
      "estimatedDown": 1500,
      "coSignerRequired": false
    }
  ],
  "facets": {
    "bodyTypes": ["SUV", "Truck"],
    "makes": ["Ford", "Honda", "Toyota"],
    "minPayment": 360,
    "maxPayment": 520,
    "minDown": 1000,
    "maxDown": 2500,
    "totalCount": 7,
    "filteredCount": 2
  },
  "page": 1,
  "limit": 24,
  "totalCount": 7,
  "filteredCount": 2
}
```

`estimatedPayment` includes the backend target in amount financed. Public responses do not include `paymentWithoutBackend`.

Omitted unless the FM enabled them on the link:

- `showRates`: `rate`, `termMonths`
- `showCreditDetails`: `bestLender`, `ltv`, `backendRoom`, `stips`, `coSignerReason`

Invalid, expired, or revoked token: **404** `This cars link is not valid.`

Each successful GET increments view count and updates `firstViewedAt` / `lastViewedAt`.

### `POST /api/public/turn-cars/:token/pick`

```json
{ "vehicleId": "..." }
```

Records `customerPick`, adds a thread note, pushes salesperson + FM:

`<customer> likes <Y M M> (stock <s>)`

Does **not** change the deal vehicle. FM confirms with `POST .../turn-cars/select`.

---

## Accuracy metrics

`GET /api/crm/deal-desk/approval-accuracy` (and the `/crm/deal-desk/accuracy` data it backs) adds, while turn cars are on:

```json
{
  "turnCars": {
    "offered": 10,
    "chosen": 4,
    "sold": 2,
    "rate": 20,
    "byLender": [{ "lenderId": "...", "lenderName": "Credit Union A", "offered": 3, "chosen": 2, "sold": 1, "rate": 33.3 }],
    "customerLink": {
      "created": 5,
      "views": 18,
      "picks": 3,
      "soldAfterPick": 1,
      "byMethod": { "text": 2, "copy": 2, "in_person": 1, "unshared": 0 }
    }
  }
}
```

---

## Error codes

| HTTP | When |
| --- | --- |
| 400 | Missing stock/vehicleId, no customer phone, bad share method |
| 403 | Caller cannot create/text/share/revoke the link or reassign |
| 404 | Deal, vehicle, or public token not found / invalid |
| 409 | Sold unit, F&I blocked, opted-out SMS, flag off, vehicle not on the public list |
| 429 | Public IP limit (30/min) or per-deal text cooldown (60s) |

---

## Assumptions

- Sold from inventory: an inventory record exists and is `Sold` / pending sold, or was explicitly `isDeleted`. A stock/VIN that is not found is **not** flagged.
- Sold from DealersCloud: `isArchived` **and** `lastSeenInFeedAt` is set (the VIN was previously on a confirmed feed).
- In-stock for matching: `Ready for Sale`, `In Recon`, `In Transit`, not deleted/archived.
- Book value is taken from the deal when present; inventory has no book field, so other units may have `bookValue: null` and LTV is then unchecked by the Deal Builder the same way as today.
- Co-signer: `false` if a co-buyer is already on the deal; `true` if lender/file reasons mention co-signer or a stretch fit with DTI/PTI/income pressure; otherwise `null` with a reason.
- Backend room and target come from ranking v2: `backendHeadroom` / `dollarBackendHeadroom` and `backendTargetFromEnv` (`DEAL_BUILDER_BACKEND_TARGET`, default $4,750). Turn-car and reassign lists keep Deal Builder ranking v2 order.
- With-backend payment runs `analyzeDeal` again after raising `fourSquare.backendProducts` to at least the target.
- Turn-car tokens reuse `createStatusToken`, `hashStatusToken`, `isStatusToken`, and `tokenMatches` from the customer status link.
- Sweeps are single-flight and skip a repeat run for the same org within 60s. Notify is claimed with `notifyKey`/`notifiedAt` so the first deploy sweep sends at most one push per conflicted deal per person.
- Texting reuses the active URL when the encrypted token can be recovered; otherwise a new link is minted.
