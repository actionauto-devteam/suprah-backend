# DealersCloud closed-deals sync

Read-only worker that pulls DealersCloud deals for Lehi and Orem, strips customer PII, and stores non-PII rows in `DealersCloudClosedDeal`. The Sales leaderboard can later switch to those closed retail deals per salesperson.

Playwright is **not** an API dependency. The worker loads it at runtime on the worker host only.

DealersCloud writes are never implemented. After login, the worker only GETs pages and parses embedded HTML JSON.

## Environment

Copy `docs/dealerscloud-closed-deals-sync.env.example` to a private file. Names only:

| Name | Purpose |
| --- | --- |
| `DEALERSCLOUD_BOT_URL` | DealersCloud origin |
| `DEALERSCLOUD_BOT_USERNAME` | Dedicated bot login |
| `DEALERSCLOUD_BOT_PASSWORD` | Dedicated bot password |
| `DEALERSCLOUD_DEALS_SYNC_ENABLED` | Hourly scheduler. Default off |
| `DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH` | Allow Suprah Mongo upserts. Default off |
| `DEALERSCLOUD_SALES_LEADERBOARD_ENABLED` | Sales lane uses synced closed retail deals. Default off |
| `DEALERSCLOUD_DEALS_SYNC_INCLUDE_WORKING` | Include `Working` in closed retail. Default off |
| `DEALERSCLOUD_DEALS_SYNC_SCHEDULE` | Cron expression. Default `0 * * * *` |
| `DEALERSCLOUD_DEALS_SYNC_ORG_ID` | Suprah organization id |
| `DEALERSCLOUD_DEALS_SYNC_STAFF_MAP` | JSON map of DealersCloud staff names to Suprah users |
| `DEALERSCLOUD_SALES_REP_ALLOWLIST` | Optional comma-separated Sales Rep names |
| `DEALERSCLOUD_DEALS_SYNC_DATE_FROM` / `_TO` | Optional `M/D/YYYY` window |
| `DEALERSCLOUD_DEALS_SYNC_OUT_DIR` | Report directory |
| `MONGODB_URI` | Used when snapshot files are not provided |

## Operator runbook

1. Create a dedicated DealersCloud bot login. Put credentials only in the private env file.
2. On the worker host: `npm install playwright && npx playwright install chromium`.
3. Probe selectors (read-only):

```bash
npx ts-node --transpile-only src/workers/dealersCloudClosedDealsSync/cli.ts --probe-selectors --out-dir ./dc-deals-sync-out
```

4. Dry-run (default). Parses Lehi and Orem separately and writes `report.json`. Does not write Suprah or DealersCloud:

```bash
npx ts-node --transpile-only src/workers/dealersCloudClosedDealsSync/cli.ts --dry-run --out-dir ./dc-deals-sync-out
```

Offline dry-run with a snapshot file does not open a browser:

```bash
npx ts-node --transpile-only src/workers/dealersCloudClosedDealsSync/cli.ts --dry-run --snapshot-file ./dc-deals.json --out-dir ./dc-deals-sync-out
```

5. After dry-run reports look right, set `DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH=true` and run `--apply-suprah` to upsert non-PII deals.
6. Enable the hourly scheduler only after that: `DEALERSCLOUD_DEALS_SYNC_ENABLED=true`. Leave apply off until dry-run is verified.
7. Leave `DEALERSCLOUD_SALES_LEADERBOARD_ENABLED=false` until Jason confirms the closed retail counts. Then turn the Sales switch on.

## DealersCloud read path

- Deals page: `/sales/deal/index` (`#fViewDeals`, GET).
- Date fields: `FilterDeal.DateRangeFrom` / `FilterDeal.DateRangeTo` as `M/D/YYYY`.
- Page size: `FilterDeal.PageSize=10000`.
- Store filter: `FilterDeal.SoldAtID` `1359428` = Lehi, `1375472` = Orem. Query each store separately; row JSON does not include store.
- Do **not** pass `DealStatusID`. That query returns an empty list. Status and deal type are filtered in code.
- Best extraction source: embedded `data = { "list": [...], pagesize, totalpages }` in the page HTML.
- Employees page: `/setup_businessparty/employee/index`, table `#datatable_orders`. Phone and email are stripped immediately.

## Stored deal fields

`DealersCloudClosedDeal` keeps non-PII fields needed for Sales now and Online Team contribution later (`AWF-20`): `vin`, `stockNumber`, `vehicleId`, `dealDate`, `dealDateText`, `leadSourceName`, `dealStatusText`, `dealTypeText`, `storeCode`, `sellerName`, `secondSellerName`, `signerName`, `salePrice`, `vgp`, `netPl`, plus staff matches.

Customer names, phones, emails, and addresses are stripped during parse and never written to Mongo, reports, snapshots, or tests.

## Sales attribution

- Sales credit uses only `SellerName` and optional `SecondSellerName`.
- Never fall back to CRM lead owner or Finance `SignerName`.
- Solo seller = `1.0`. Split sellers = `0.5` / `0.5`. Identical second seller is credited once and flagged.
- Closed retail default: status `Contracted` or `Funded`; exclude `Wholesale`, `Internal`, `Prospect`, `Cancelled`, and `Working`.
- `SignerName` is stored and resolved as the deal's one finance manager. `buildFinanceLane` is unchanged in this PR.
- When the Sales switch is on, the Sales lane counts in-person retail closed deals only. Online Team reps are not mixed into Sales. Online contribution stays on the stored deal for a later standalone Online lane.

## Sales roster when the switch is on

Include a person only when they are an active Sales Rep (`isSalesRep`, staff-map role allowlist) or they have closed retail `SellerName` / `SecondSellerName` credit. Exclude:

- Test accounts such as `Customer Test`
- Online Team reps
- F&I / Finance staff with 0 retail seller credit (`Steena Berry`)
- Wholesale-only sellers (`Marielle Babano`, `Jason Berry`, `Alexandra SAA`, `Erik Schofield`)
- Zero-activity people who do not play a Sales role

## Report integrity checks

`report.json` flags closed retail deals that:

- are missing `SellerName`
- have `SecondSellerName` identical to `SellerName`
- are missing `SignerName`
- have unmatched seller or signer names
- share a vehicle with another active/closed row

## Ground-truth sanity (Dec 16–23, 2026 probe)

63 Working/Contracted/Funded total = 31 Contracted + 1 Working + 19 Funded retail (51 retail, 6 splits) + 12 Wholesale. Use this as a fixture sanity check, not a hardcoded total.

## Manual overrides (Suprah only)

Admins, managers, and owners can fill missing DealersCloud fields inside Suprah. Overrides never write back to DealersCloud.

- `GET /api/crm/dealerscloud/closed-deals`
- `PATCH /api/crm/dealerscloud/closed-deals/:dealId/override`
- `DELETE /api/crm/dealerscloud/closed-deals/:dealId/override`
- `PATCH /api/crm/dealerscloud/closed-deals/:dealId/override/clear`

Raw DealersCloud fields stay intact. Effective values use `manualOverride.<field> ?? <rawField>`. Re-syncs update raw snapshot fields only and never clear `manualOverride` or `overrideHistory`.

## Rollback

- Set `DEALERSCLOUD_SALES_LEADERBOARD_ENABLED=false` to restore the previous Sales lane immediately.
- Set `DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH=false` to stop Suprah upserts.
- Set `DEALERSCLOUD_DEALS_SYNC_ENABLED=false` to stop the hourly job.
- Pre-change `main` SHA: `3be3a31e156347c39c552ef2d3bae4d5d0baaff4`.

## Safety

- Scheduler, Suprah apply, and Sales switch default off.
- CLI defaults to `--dry-run`. `--probe-selectors` is read-only.
- Overlap lock skips concurrent ticks.
- Per-record parse/upsert errors are isolated.
- Credentials stay in env vars only.
