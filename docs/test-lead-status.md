# Test Lead status

Staff can mark a CRM lead as a fake or internal test record.

## Exact value

Use this string everywhere. It is the stored `lead.status` value, the API value, and the UI label:

```
Test Lead
```

Backend constant: `TEST_LEAD_STATUS` in `src/constants/leadStatus.ts`.

Category key: `NotALead` (same group as `Not a Lead`).

`GET` lead lists hide `Test Lead` unless the caller asks for that exact status, matching `Not a Lead`.

## API notes

- `PATCH` lead status accepts `Test Lead` once this backend is deployed.
- Status history records the change the same way as other statuses.
- The mongoose Lead `status` enum is `LEAD_STATUS_VALUES`, which includes `Test Lead`.
- Deploy backend before frontend. Until the frontend ships, the API will already accept the value.

## Frontend match

The frontend status picker, filters, and badges should use the exact label `Test Lead`. Do not send `test_lead`, `TestLead`, or `TEST_LEAD`.
