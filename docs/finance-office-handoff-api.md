# Finance-office app handoff API

After a Deal Desk deal is signed, a staff member takes one explicit action to invite that buyer into the customer app. When the buyer accepts, they land in My Garage with the purchased vehicle already there. If the buyer already has a customer account at that dealership, the vehicle is added to it.

This API is additive. Existing customer invites (`POST /api/crm/customer-invites/generate`, 24-hour links), Garage Review transfer, and `/join/<code>` stay unchanged. Signing a deal still does **not** invite the buyer or send a message.

Base path prefix: `/api`

## Outcome

1. Staff open a signed deal and request handoff status.
2. Staff create an invite (`delivery: "link"` for QR / copy, or `"email"` / `"sms"`).
3. The buyer opens `/join/<shortCode>` (existing page).
4. A new buyer registers with the bound email, confirms the 6-digit code, and the vehicle is transferred.
5. An existing buyer at the same dealership signs in. Login / email verification completes the pending invite bound to that exact email. The customer app can also call accept.
6. My Garage (`GET /api/customer/vehicles`, frontend `/customer`) shows the car.

The transfer writes the same `GarageTransfer` record Garage Review and load-to-garage already write (`customerId`, `vin`, `ownedVehicleId`, `organizationId`). Payment-difference shopping (backend PR #102) trusts loan data only after that staff garage transfer. This handoff produces that record. It does not match a deal to a buyer by a loose email or phone.

## Auth and roles

| Caller | Auth | Who may use it |
| --- | --- | --- |
| Staff status | CRM cookie / CRM Bearer / staff main Bearer | Anyone who can view the deal on Deal Desk, or who may issue |
| Staff invite / resend / revoke | same | CRM `admin` or `manager`; Deal Desk manager (`settings.managerIds`); Deal Desk finance manager (`settings.financeManagerIds`); the deal’s salesperson; the deal’s assigned finance manager |
| Public validate / register | none | Existing `/api/auth/invite/:shortCode` |
| Buyer accept | customer `Authorization: Bearer <access JWT>` | The signed-in customer whose email matches the invite |
| Other CRM employees | staff auth | Status only if they can already view the deal; they cannot invite |

Conservative choice: ordinary employees who are not on the deal and are not finance managers cannot send a handoff invite. Garage Review’s existing transfer permission is unchanged.

Organization isolation: every staff read and write is scoped to the caller’s dealership. A deal, invite, vehicle, or customer from another organization is not returned. An account that already belongs to another dealership is never moved.

## Staff endpoints

Prefix: `/api/crm/finance-handoff`

### `GET /deals/:dealId`

Returns handoff status. No financing fields (APR, payment, lender, credit, SSN, income, trade payoff, book value).

```json
{
  "success": true,
  "data": {
    "dealId": "…",
    "dealNumber": 1042,
    "stage": "signed",
    "eligible": true,
    "blockers": [],
    "canIssue": true,
    "buyer": {
      "name": "Alex Rivera",
      "email": "alex@example.com",
      "smsAvailable": true
    },
    "vehicle": {
      "vin": "1HGCM82633A004352",
      "year": 2022,
      "make": "Honda",
      "model": "Civic",
      "trim": "Sport",
      "stockNumber": "H1234",
      "label": "2022 Honda Civic"
    },
    "existingAccount": "none",
    "nextPath": "/customer",
    "handoff": {
      "id": "…",
      "status": "pending",
      "expiresAt": "2027-01-05T04:00:00.000Z",
      "lastSentAt": null,
      "lastSentChannel": "link",
      "acceptedAt": null,
      "revokedAt": null,
      "revokeReason": null,
      "garageTransferId": null,
      "link": "https://www.suprah-app.com/join/Ab12Cd34",
      "qrPayload": "https://www.suprah-app.com/join/Ab12Cd34"
    }
  }
}
```

`existingAccount`: `none` | `same_dealership` | `unassigned` | `other_dealership`.

`handoff.status`: `pending` | `registered` | `completed` | `revoked` | `expired`.

`blockers` may include `deal_not_signed`, `deal_dead`, `buyer_email_required`, `vehicle_vin_required`, `vehicle_not_in_inventory`, `buyer_belongs_to_another_dealership`.

If the deal was unwound, cancelled, or marked Dead, a pending invite is revoked and status shows that.

### `POST /deals/:dealId/invite`

Staff-initiated only. Idempotent: a second call while a pending invite exists returns the same link.

```json
{ "delivery": "link" }
```

`delivery`:

| Value | Effect |
| --- | --- |
| `link` (default) | Create or reuse the invite. Return `link` and `qrPayload` for in-person QR / copy. Does not email or text. |
| `email` | Same, and email the bound buyer address. |
| `sms` | Same, and text the deal’s buyer phone through the existing staff SMS path. Fails if there is no phone or the buyer opted out. |

Requires:

- Deal is `signed` or `funded`, or parked in Follow Up from one of those stages
- Deal is not Dead
- Buyer email is on the deal (the invite is bound to that email)
- VIN is on the deal and the vehicle is in this dealership’s inventory
- Buyer does not already have an account at another dealership

Invite lifetime is **7 days**. Other customer invite links stay 24 hours.

Response is the same status object as `GET`, plus:

```json
"delivery": { "sent": false, "channel": "link", "link": "https://www.suprah-app.com/join/Ab12Cd34", "reused": false }
```

If the handoff is already `completed`, the call returns the completed status and does not create another invite.

### `POST /deals/:dealId/resend`

```json
{ "delivery": "email" }
```

Resends the current pending invite. Default `delivery` is `email`. If the invite expired, a new 7-day invite is issued. If the buyer email on the deal changed, resend is rejected until staff revoke and invite again.

### `POST /deals/:dealId/revoke`

```json
{ "reason": "Buyer asked to wait" }
```

Revokes a pending or registered invite. The `/join` link stops working. A completed garage transfer is left in place.

## Buyer endpoints

### `GET /api/auth/invite/:shortCode`

Existing validate. Unchanged for ordinary customer / driver / dealership invites.

Handoff invites add:

```json
{
  "valid": true,
  "orgName": "Sample Motors",
  "orgLogo": null,
  "expiresAt": "…",
  "accountType": "customer",
  "handoff": true,
  "nextPath": "/customer",
  "boundEmailMasked": "a***@example.com"
}
```

Invalid handoff links use the existing `reason` values `not_found`, `used`, or `expired` so the current `/join` page keeps working. Revoked or unwound invites report `expired`.

### `POST /api/auth/invite/:shortCode/register`

Existing register. For a handoff invite the email **must** match the bound buyer email. A different email is `403`. Other invite types stay shareable unless they already had an email bind.

If that email already has an account, the existing `409` still applies. The buyer signs in instead.

Register creates the account in the invite’s dealership. The vehicle is **not** transferred until the email is confirmed.

Handoff register responses add `handoff: true` and `nextPath: "/customer"`.

### `POST /api/auth/invite/:shortCode/accept`

Auth: customer JWT.

Used when the buyer already has an account. The signed-in email must match the bound email. The account must belong to the invite’s dealership, or have no dealership yet (then it is linked to this dealership only). An account at another dealership is `403` and is not moved.

Idempotent: accepting again returns success if this same customer already completed the handoff.

```json
{
  "success": true,
  "data": {
    "completed": true,
    "reused": false,
    "nextPath": "/customer",
    "garageTransferId": "…",
    "vehicle": { "vin": "1HGCM82633A004352", "label": "2022 Honda Civic" }
  }
}
```

Email verification and customer login also complete a pending invite bound to that exact verified email and dealership, so an existing buyer who signs in after the invite lands in My Garage with the car. Failures never block login.

## Security

- Invite is bound to one deal and one buyer email. Phone is used only as an optional SMS destination.
- Vehicle and deal are never attached because an email or phone loosely matches a customer record.
- Organizations stay isolated. Accounts are never moved between dealerships.
- Staff payloads omit financing data.
- Issue, resend, accept, and garage transfer are idempotent.
- Unwound, cancelled, or Dead deals revoke pending invites. Completed garage entries are not automatically removed.
- Signing a deal does not create or send an invite.

## Lifetime-value tracking (backend PR #103)

PR #103 is unmerged. This handoff does **not** import or require it.

When #103 lands, connect later by recording onboarding events from the existing invite and garage-transfer hooks it already uses:

- Invite issued / used (`CustomerInviteToken`)
- Account created
- Garage transfer (`GarageTransfer`)

Do not store invite codes in those records. Token expiry for ordinary invites stays unchanged.

## Frontend follow-up

This PR is backend only. Deal Desk and CRM screens are unchanged.

A later frontend change can:

- Show handoff status, Invite, Resend, Revoke, copy link, and QR on a signed deal
- After `/join` register, keep the current verify-email path (`nextPath` `/customer`)
- If register returns `409`, send the buyer to sign in, then call `POST /api/auth/invite/:shortCode/accept` if login completion is not enough for that client

Until that UI exists, staff can call these endpoints directly. Existing `/join` still registers a new buyer.

## Errors

| HTTP | When |
| --- | --- |
| 401 | Missing staff or customer auth |
| 403 | Wrong role, wrong buyer email, or account belongs to another dealership |
| 404 | Deal, vehicle, or invite not in this organization |
| 409 | Deal not signed, buyer at another dealership, or buyer email on the deal changed |
| 410 | Invite used, expired, revoked, or deal no longer eligible |
| 400 | Missing buyer email, VIN, phone, or SMS opt-out |

## Tests

- `tests/unit/financeOfficeHandoff.rules.test.ts`
- `tests/unit/financeOfficeHandoff.routes.test.ts`
- `tests/unit/financeOfficeHandoff.service.test.ts`
