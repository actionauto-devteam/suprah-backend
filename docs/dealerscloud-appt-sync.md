# DealersCloud appointment sync

Hourly two-way sync between Suprah appointments and DealersCloud CRM appointments. DealersCloud has no appointment export, ICS, webhook, or confirmed appointment API, so a Playwright worker reads and writes the CRM Console / lead Appointments UI.

Suprah wins when both sides disagree. Automatic customer texts and emails stay off for imported or DealersCloud-updated visits (`customerMessagesOff: true`). The sync path does not call `appointment.service` create/update.

Playwright is **not** an API dependency. The worker loads it at runtime, matching the Phase B dry-run worker.

## Environment

Copy `docs/dealerscloud-appt-sync.env.example` to a private file. Names only:

| Name | Purpose |
| --- | --- |
| `DEALERSCLOUD_BOT_URL` | DealersCloud origin |
| `DEALERSCLOUD_BOT_USERNAME` | Dedicated bot login |
| `DEALERSCLOUD_BOT_PASSWORD` | Dedicated bot password |
| `DEALERSCLOUD_APPT_SYNC_ENABLED` | Hourly scheduler. Default off |
| `DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED` | Live DealersCloud modal saves. Default off |
| `DEALERSCLOUD_APPT_SYNC_APPLY_SUPRAH` | Allow DC → Suprah writes while DC writes stay off |
| `DEALERSCLOUD_APPT_SYNC_SCHEDULE` | Cron expression. Default `0 * * * *` |
| `DEALERSCLOUD_APPT_SYNC_ORG_ID` | Suprah organization id |
| `DEALERSCLOUD_APPT_SYNC_ACTOR_USER_ID` | User id stored as `createdBy` on imports |
| `DEALERSCLOUD_APPT_SYNC_STAFF_MAP` | JSON map of DealersCloud attendee ids to Suprah staff |
| `DEALERSCLOUD_APPT_SYNC_LOCATION_MAP` | Optional JSON map of location labels |
| `DEALERSCLOUD_APPT_SYNC_PROBE_LEAD_ID` | Optional lead id for modal probe |
| `DEALERSCLOUD_APPT_SYNC_OUT_DIR` | Report directory |
| `MONGODB_URI` | Used when snapshot files are not provided |

## Operator runbook

1. Create a dedicated DealersCloud bot login. Put credentials only in the private env file.
2. On the worker host: `npm install playwright && npx playwright install chromium`.
3. Probe selectors (read-only):

```bash
npx ts-node --transpile-only src/workers/dealersCloudApptSync/cli.ts --probe-selectors --out-dir ./dc-appt-sync-out
```

4. Tune `src/workers/dealersCloudApptSync/selectors.ts` from the probe dump. Confirm staff map ids and Lehi/Orem location labels.
5. Dry-run (default). Plans Suprah and DealersCloud actions and writes `report.json`. Does not mutate DealersCloud:

```bash
npx ts-node --transpile-only src/workers/dealersCloudApptSync/cli.ts --dry-run --out-dir ./dc-appt-sync-out
```

Offline dry-run with snapshot files does not open a browser:

```bash
npx ts-node --transpile-only src/workers/dealersCloudApptSync/cli.ts --dry-run --snapshot-file ./dc-appts.json --suprah-snapshot-file ./suprah-appts.json --out-dir ./dc-appt-sync-out
```

6. Enable read-only hourly sync: `DEALERSCLOUD_APPT_SYNC_ENABLED=true` and leave `DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=false`. The scheduler stays in dry-run until `DEALERSCLOUD_APPT_SYNC_APPLY_SUPRAH=true`.
7. After dry-run reports look right, set `DEALERSCLOUD_APPT_SYNC_APPLY_SUPRAH=true` to import DealersCloud-only changes into Suprah. Customer messages stay off.
8. Enable live two-way writes only after probe + dry-run: `DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=true`. CLI writes also need `--apply`.

## Rollback

- Set `DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=false` to stop DealersCloud creates/edits immediately.
- Set `DEALERSCLOUD_APPT_SYNC_APPLY_SUPRAH=false` to stop Suprah imports.
- Set `DEALERSCLOUD_APPT_SYNC_ENABLED=false` to stop the hourly job.
- Appointment `externalRefs.dealersCloud` and `dealersCloudSync` fields can stay; Google Calendar fields are unchanged.

## Safety

- Scheduler and DealersCloud writes default off.
- Dry-run never clicks `#btn-task-submit` or `DeleteTask`.
- `--apply` without `DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=true` is rejected.
- Overlap lock: a second run is skipped while one is in progress.
- Per-record errors are isolated; one bad appointment does not abort the rest.
- Reports omit appointment titles' customer contact details; logs redact emails, phones, and long tokens.

## Selector assumptions for the first live probe

Confirm these against live DealersCloud before enabling writes:

- Login fields on `/Login/?ReturnUrl=%2fhome`
- Console list view and FullCalendar event markup on `/marketing/crm/console`
- Lead Appointments tab rows: `data-activity-id`, `javascript:EditTask('<id>','<id>')`, `javascript:DeleteTask(<id>)`
- New Appointment opener `javascript:ShowPopup(11)` and modal `#responsive` / `#user-task-form`
- Fields `TaskName`, `TaskDate`, `TaskTime`, `AttendeeID`, `TaskStatusID`, `Location`, `Memo`, `#btn-task-submit`
- Date/time formats (`MM/dd/yyyy`, `h:mm a`) and `America/Denver` local times
- Staff `AttendeeID` values for the bot-visible users
- Whether cancelled appointments are deleted or given a status id

Rollback point for this work: `9360850cc4c1aa61a6e91ef4041df9af727fa42c`.
