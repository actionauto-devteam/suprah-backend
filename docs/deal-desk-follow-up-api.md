# Deal Desk Follow Up

Park a deal that is waiting on the customer. The stored stage value is `follow_up`. The display label is **Follow Up**.

Base path: `/api/crm/deal-desk`  
Auth: existing CRM Deal Desk auth.

## Move a deal to Follow Up

`POST /api/crm/deal-desk/deals/:id/stage`

```json
{ "to": "follow_up" }
```

Allowed from every other stage, including Draft, Signed, Funded, and Cancelled. Entering Follow Up is never blocked by the submit gate, F&I completeness gate, or the Finance Manager / DealersCloud number checks.

The deal stores:

- `followUpFromStatus` — the stage it came from
- `followUpAt`
- `followUpBy` — `{ id, name }`

The stage change is written to `stageHistory` and the deal event log.

## Leave Follow Up

Return to the previous stage:

```json
{ "to": "working" }
```

Use `followUpFromStatus` from the deal payload for the one-click **Back to &lt;previous status&gt;** action. The deal may also move to any stage that previous status could already reach.

Leaving Follow Up still uses the existing gates:

- Submitted still needs the intake packet when the deal came from Draft or Needs info
- Structured / Ready for F&I / In F&I still need the F&I packet
- Signed still needs a Finance Manager and a DealersCloud deal number

On exit, `followUpFromStatus`, `followUpAt`, and `followUpBy` are cleared. History stays on the deal.

## Queue

Follow Up deals stay active, but they sit on their own tab:

- `GET /api/crm/deal-desk/deals?scope=open` — All open, without Follow Up
- `GET /api/crm/deal-desk/deals?scope=needs_me` — Needs me, without Follow Up
- `GET /api/crm/deal-desk/deals?scope=mine` — My deals, without Follow Up
- `GET /api/crm/deal-desk/deals?scope=follow_up` or `?stage=follow_up` — Follow Up tab
- The list response `counts` object includes `follow_up` even when the current tab hides those deals
- `GET /api/crm/deal-desk/metrics` live `byStage` includes Follow Up, and `live.followUp` is the parked count

Follow Up deals are not auto-claimed, auto-advanced, requeued, or pinged by SLA timers.
