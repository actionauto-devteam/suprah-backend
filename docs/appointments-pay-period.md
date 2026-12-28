# Appointments: pay period, duplicates, and silent close

Appointment lists and summary counts default to the current semi-monthly pay period in `America/Denver`:

- 1st through 15th
- 16th through the last day of the month

The window is the **whole** period, including days still ahead, so upcoming visits stay visible. This reuses `getPayPeriodBounds` in `src/utils/payPeriod.ts`.

## Query params

These apply to:

- `GET /api/crm/calendar/appointments`
- `GET /api/appointments`
- `GET /api/appointments/stats/overview`
- `GET /api/appointments/customer-bookings/list`

First match wins:

| Params | Window |
| --- | --- |
| `startDate` and/or `endDate` | Existing ISO instants (`$gte` / `$lte`). Calendar month views and older clients keep this contract. |
| `from` and/or `to` | `YYYY-MM-DD` days in `America/Denver`, inclusive. |
| `period=all` | No date window. Use this for full history. |
| `period=last_pay_period` | Previous 1st–15th or 16th–end of month. |
| `period=pay_period` or omitted | Current pay period. |

Service Hub dashboard (`GET /api/appointments/dashboard` and `/stats`) still requires `date` or `view=month` / `month=YYYY-MM`. It also accepts `period=pay_period` or `view=pay_period` with no date.

## Counts

Each response includes:

- `total`: unique visits matching the list filter (duplicates dropped)
- `counts.open`: scheduled + confirmed
- `counts.upcoming`: open and still in the future
- `counts.completed` / `counts.cancelled` / `counts.noShow`
- `counts.pastOpen`: open visits whose start time has passed
- `counts.duplicatesDropped`
- `period`: `{ key, from, to, timezone, start, end, label }`

Completed visits stay in the historical pay-period `total`. The live badge should use `counts.open`, so marking Completed removes the visit from the open count.

A visit identity is the same customer at the same start minute, with the same salesperson. The customer matches when lead, email, or phone overlap, so a lead-linked booking and an email-only copy of that person count as one visit. Two different salespeople may book the same customer at the same time. An unassigned copy joins that visit when the customer has only one salesperson at that minute. If one copy has a vehicle and the other has none, the list keeps the copy with the vehicle. Two copies with different vehicles stay separate. Hidden copies stay in Mongo; blank notes on the visible row are filled from a hidden copy when that can be done without rewriting stored documents. Staff events with no customer identity stay unique by id.

## Duplicate create guard

Creating a customer appointment returns 409 when a non-cancelled appointment already exists for that lead or customer at the same start minute with the same salesperson. A different salesperson may still book that customer at that time. The existing salesperson double-booking check still runs first, so booking the same salesperson twice still returns the Double-Booking Conflict message. This is an application check. There is no unique index and no production data rewrite.

Dry-run audit (read only):

```
npx ts-node --transpile-only src/scripts/report-duplicate-appointments.ts
```

## Silent close of past appointments

CRM `POST /api/crm/calendar/appointments/:id/status` does not send customer SMS or email.

When staff mark a visit **completed**, **cancelled**, or **no-show** and the visit’s Denver calendar day is already over, the server sets `customerMessagesOff: true`. Review-request and no-show follow-up schedulers skip that flag. Intentional manual sends (`textCustomer: true`, `notifyCustomer: true` on a still-future visit) are unchanged.

`POST .../status` also accepts `customerMessagesOff: true` to force a silent close.
