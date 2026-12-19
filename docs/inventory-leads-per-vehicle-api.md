# Inventory leads per vehicle

Staff inventory uses these endpoints to list CRM leads for one car and to load newest-lead badges for a page of cars.

## Auth

Both routes use the same staff JWT gate as `GET /api/vehicles`: `auth()`, organization context, and `super_admin` / `admin` / `employee`. Lead rows are then scoped with the same organization filter and exclusion rules as `GET /api/leads` (`combinedInto.leadId` absent, status not `Not a Lead`). CRM cookie auth is not used here, so super-admin impersonation via `x-impersonate-org-id` keeps the inventory organization.

## Match rules

A lead belongs to a vehicle when any of these is true, in this order:

1. `lead.vehicleId` equals the vehicle `_id`
2. `lead.vehicle.vin` equals `vehicle.vin` (trimmed, case-insensitive)
3. `lead.vehicle.stock` equals `vehicle.stockNumber` (trimmed, case-insensitive; empty and `N/A` do not match)

Matches stay inside the caller’s organization. A lead that matches more than one rule is returned once.

## `GET /api/vehicles/:id/leads`

Query: `page` (default 1), `limit` (default 50, max 100), optional `status`, `includeClosed` (default false).

When `includeClosed` is false and `status` is omitted, sold / lost / closed CRM statuses are omitted so the list matches the inventory work screen. Combined leads and `Not a Lead` are always omitted.

Newest first by `createdAt`.

## `GET /api/vehicles/lead-summaries?ids=`

`ids` is a comma-separated list of vehicle ids. Required. Max 50 ids. Summaries use the same match rules and the same default closed-lead exclusion as the list endpoint, so the badge count matches the tap-through list.

Vehicles that are missing, deleted, or in another organization are omitted from `summaries`.

## Differences from the frontend proposal

- Inventory staff JWT is required. CRM lead routes use `crmAuth()`; these paths stay on the vehicle router so impersonation and inventory roles stay consistent.
- Summaries omit closed leads by default, matching `includeClosed=false` on the list. The proposal did not name that filter on the batch endpoint.
- Stock matching ignores empty values and `N/A`.
- `ids` max remains 50, as proposed. Inventory pages currently request the visible page (staff default 24).
