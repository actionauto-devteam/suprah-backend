# DealersCloud dry-run worker (Phase B)

Phase A freezes a Deal Desk `dcHandoff.snapshot` and a plain-text entry sheet. This worker reads that snapshot and fills the DealersCloud **New Deal** form in a browser **without saving**.

It never clicks Save, never creates or updates a customer, and never calls `PATCH /deals/:id/dc-handoff` with `entered`.

## Why Playwright is not an API dependency

The production API image runs `npm ci --omit=dev` and `tsc`. Adding Playwright there would download Chromium on every VPS/Docker build. Playwright is loaded only when the worker launches a browser. Install it on the worker host:

```bash
npm install playwright
npx playwright install chromium
```

`--plan-only` and unit tests do not need Playwright.

## Environment (worker host only)

Copy `docs/deal-desk-dc-dry-run-worker.env.example` to a private `.env` on the worker machine. Do not commit values.

| Name | Used for |
| --- | --- |
| `DEALERSCLOUD_BOT_URL` | DealersCloud origin, for example `https://actionauto.autodealerscloud.com` |
| `DEALERSCLOUD_BOT_USERNAME` | Dedicated DealersCloud bot login |
| `DEALERSCLOUD_BOT_PASSWORD` | Dedicated DealersCloud bot password |
| `SUPRAH_API_URL` | Suprah API origin |
| `SUPRAH_BOT_TOKEN` | CRM bearer token for read-only Deal Desk GETs |

The worker sends `Authorization: Bearer <SUPRAH_BOT_TOKEN>` and only issues GET requests:

- `GET /api/crm/deal-desk/dc-handoffs?status=requested`
- `GET /api/crm/deal-desk/deals/by-number/:dealNumber`
- `GET /api/crm/deal-desk/deals/:id` (reads `dcHandoff.snapshot`)

## Commands

Probe blank New Deal selectors (no customer data):

```bash
npx ts-node --transpile-only src/workers/dealerscloudDryRun/cli.ts --probe-selectors --out-dir ./dc-dry-run-out
```

Plan a snapshot without a browser:

```bash
npx ts-node --transpile-only src/workers/dealerscloudDryRun/cli.ts --snapshot-file ./snapshot.json --plan-only --out-dir ./dc-dry-run-out
```

Dry-run a snapshot against DealersCloud:

```bash
npx ts-node --transpile-only src/workers/dealerscloudDryRun/cli.ts --snapshot-file ./snapshot.json --out-dir ./dc-dry-run-out
```

List the requested handoff queue:

```bash
npx ts-node --transpile-only src/workers/dealerscloudDryRun/cli.ts --list-requested
```

Dry-run a requested deal:

```bash
npx ts-node --transpile-only src/workers/dealerscloudDryRun/cli.ts --deal-number 1042 --out-dir ./dc-dry-run-out
npx ts-node --transpile-only src/workers/dealerscloudDryRun/cli.ts --deal-id 507f1f77bcf86cd799439099 --out-dir ./dc-dry-run-out
```

`--headless` is the default. Pass `--headed` to watch the browser. `--live` is rejected.

After `npm run build`:

```bash
node dist/workers/dealerscloudDryRun/cli.js --probe-selectors --out-dir ./dc-dry-run-out
```

## Safety

- Dry-run opens `/sales/deal/create`, searches `#SelectCustomer` and `#ChangeVehicle`, fills fields, screenshots each section, and closes modals.
- Search Submit is allowed only inside those two search modals.
- Buyer Save, deal Save, Create, Update, and Delete are blocked.
- Console logs print field names and statuses (`filled`, `matched`, `missing_selector`, `skipped_empty`, `not_implemented`). Values are redacted.
- `--probe-selectors` dumps tag/id/name/label/type only.
- Keep `--out-dir` private. Screenshots can show filled form values.
- SSN, DOB, DL, income, and credit keys are refused, matching Phase A.

## First live dry-run checklist

Exact modal `name`/`id` attributes were not scraped yet. After `--probe-selectors`, tune `src/workers/dealerscloudDryRun/selectors.ts` for:

- Login field ids
- Lienholder Select2 matching
- `#FeeTaxInfo` vs DealersCloud auto-filled Utah fees
- Rebates in `#DiscountInfo` vs another discount control
- `#OtherInfo` 1st seller / F&I manager
- Trade and aftermarket row editors
- Search result row selectors

Rollback point for this work: `6491f8ec6debfa2e594994184022cd2ac4f928ea`.
