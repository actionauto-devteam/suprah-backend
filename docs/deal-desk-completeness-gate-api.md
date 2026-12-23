# Deal Desk completeness gate — API contract

Base path: `/api/crm/deal-desk`  
Auth: existing CRM Deal Desk auth.

Deals do not enter **Submitted** (Waiting pickup / the live desk) until the intake gate is complete. The same gate applies to DealersCloud credit apps, CarGurus Digital Deals, drafts, Start Deal, manual submit, and auto-advance.

Incomplete auto-created deals stay in `draft` (the existing convention). They are not on the live open queue. The owner can edit them there. Auto-advance does not move an incomplete Submitted deal to `picked_up`. Deals already past Submitted are not pulled back by the API; they expose `incomplete` / `missing` so the UI can flag them.

## Required to enter Submitted

| Code | Label | When |
| --- | --- | --- |
| `customer_name` | Customer name | Always (first and last) |
| `customer_contact` | Customer phone or email | Always |
| `salesperson` | Salesperson | Always (owning salesperson) |
| `vehicle_id` | Stock number or VIN | Always |
| `purchase_type` | Payment method (cash or finance) | Always (`cash`, `finance`, or `purchase_contract`) |
| `down_payment` | Down payment | Finance and purchase contract (0 is allowed) |
| `cash_amount` | Cash amount | Cash |
| `credit_app` | Credit application | Finance, unless the deal arrived as a DealersCloud / credit-app source |
| `credit_score` | Credit score or tier | Finance (`creditApp.creditScore` or `creditApp.creditTier`) |
| `trade_vehicle` | Trade year/make/model or VIN | When the deal has a trade |
| `trade_payoff` | Trade payoff or 'no payoff' | When the deal has a trade (`payoff` including 0, or `noPayoff: true`) |

Income, credit authorization, sale price, and the driver's license stay on `missingItems` and still block F&I. They do not block submit.

`creditAppReceived` on the summary and detail payloads is the desk badge. It is true only when a `credit_app` document is uploaded, or when `creditApp.grossMonthlyIncome` is present and `creditApp.consent.granted` is true (the public website form). A DealersCloud or credit-app source is not enough for the badge. The submit gate still treats that source as a stand-in for the uploaded application, so changing the badge does not add a new submit or F&I blocker.

## Summary and detail fields

Returned on `GET /deals` summaries and `GET /deals/:id` detail (and socket deal payloads that use the same serializers):

```json
{
  "incomplete": true,
  "missing": [{ "code": "down_payment", "label": "Down payment" }],
  "missingItems": [{ "code": "down_payment", "label": "Down payment", "blocksSubmit": true, "blocksFi": false }],
  "submitOverride": null
}
```

- `incomplete` — computed. `true` when any submit-gate item is still open.
- `missing` — submit-gate items only (`code` + `label`).
- `missingItems` — full gap list, including F&I packet items. Existing clients can keep reading this.
- `submitOverride` — `null`, or `{ reason, at, by, missing }` after a staff override.

## Submit and override

`POST /deals/:id/submit`

Normal submit (owner or staff), deal must be `draft` or `needs_info`:

```json
{}
```

If the gate is short, the API returns 400 and lists the labels. The owner is nudged in-app.

Staff / manager override:

```json
{
  "override": true,
  "overrideReason": "Customer is in the tower; score coming from the bureau pull."
}
```

`reason` is accepted as an alias for `overrideReason`. The reason is required (at least 3 characters). The override is written to the deal audit trail (`submit_override`), labeled on `deal.submitOverride`, and posted on the Deal Desk thread.

Permissions on the deal payload:

- `permissions.submit`
- `permissions.submitOverride` — Deal Desk staff and managers, `draft` or `needs_info` only

## Owner edit access

The deal's salesperson / creator can edit notes, customer info, vehicle, trade, down payment, documents, and the thread through:

`draft`, `needs_info`, `submitted`, `picked_up`, `processing`, `structured`, `ready_for_fi`, `offered`, `working`

From `in_fi` on, plus `signed`, `funded`, `cancelled`, and Dead, the previous staff-only rules stay. Other salespeople still cannot edit a deal they do not own.

## Owner fallback

When a deal is created from a lead — Start Deal (`POST /deals/from-lead/:leadId`), `POST /deals` with `customer.leadId`, or a DealersCloud / CarGurus credit app — the owner is the lead's rep, not the person who clicked:

1. Lead sales rep: `assignedTo`
2. Lead online rep: `onlineRep`
3. The requester, only when the lead has no rep and the requester is a salesperson (`role: employee`)

There is no `salesRep` field on the lead. `worksheet.salesRepName` is a display string only. Assigning a salesperson (`POST /deals/:id/assign` with `role: "salesperson"`) writes `salesperson` `{ id, name }`, which summary and detail return, and also updates `worksheet.salesRepName`.

## Nudge

If auto-create or submit finds the gate short, the owner gets an in-app notification (`deal_desk_missing_info`) and a Deal Desk thread line: `Missing: X, Y`. No customer SMS. Nothing is written to DealersCloud.

## One-time cleanup (not run)

Script: `scripts/dealDesk/requeue-incomplete.ts`

Dry run (default, writes nothing):

```bash
npx ts-node --transpile-only scripts/dealDesk/requeue-incomplete.ts --dry-run
```

Prints deal number, customer first name only, current stage, owner, and missing items.

Apply (do not run against production unless you intend to move deals):

```bash
npx ts-node --transpile-only scripts/dealDesk/requeue-incomplete.ts --apply
```

Selects open deals at Submitted or later that fail the gate. Skips Signed, Funded, Cancelled, Dead, In F&I, and any deal an FM or desk user touched in the last 24 hours. `--apply` moves matches to `needs_info`, fills the owner with the same fallback, writes an audit entry, and nudges the owner.
