# Isolated reviewer demo workspace

Apple and Google Play reviewers need a login that cannot see a real dealership.
This backend can provision one isolated fictional dealership on boot.

## Existing paths that are not enough

- Public dealership signup is closed. New dealerships need a super-admin setup link.
- `POST /api/organizations` can create an org, but it moves the signed-in owner onto that org and does not isolate marketplace, load boards, Radar, or the shared driver pool.
- A leftover reviewer account that was removed from a real dealership lands on `/org-selection` and can offer to create a first dealership. That self-created org cannot open the previous dealership's CRM customers or leads, because those reads stay on `organizationId`. It is still not a safe reviewer shortcut: the new org is a normal dealership, so Shop, Radar, the driver directory, and outbound SMS/email/payments still reach real production data. Use a fresh reviewer email. Do not reuse the deactivated account.
- Demo Lab adds fictional leads inside an existing dealership. It does not create a separate tenant.
- `demo-seed-permanent.ts` refuses anything except a local database and contains a committed sample password.

## Activate

Set these on the backend environment, then restart the API (no SSH session is required if the host already restarts on env changes):

```
DEMO_REVIEWER_PROVISION=true
DEMO_REVIEWER_STAFF_EMAIL=store-reviewer@example.com
DEMO_REVIEWER_STAFF_PASSWORD=<choose a password of at least 12 characters>
DEMO_REVIEWER_DRIVER_EMAIL=driver-reviewer@example.com
DEMO_REVIEWER_DRIVER_PASSWORD=<optional; leave empty to skip the driver login>
```

The staff password is never stored in git. After the first successful boot, leave `DEMO_REVIEWER_PROVISION=true` so later restarts stay idempotent. Set `DEMO_REVIEWER_RESET_PASSWORDS=true` only when rotating the reviewer passwords.

Staff can sign in on the main app with the staff email, and on CRM / TimeProof with username `REVIEWERDEMO` and the same password.

## What reviewers get

- Dealership `Suprah Reviewer Demo` (`suprah-reviewer-demo`)
- Sample leads, inventory, a team feed post, and location-sharing / TimeProof settings on Lot Tech (`mobileMonitoringMode: always`)
- Optional pre-approved demo driver and sample load `DEMO-LOAD-1`

## Isolation

The demo dealership is flagged `isDemoWorkspace`. Its cars, loads, drivers, and Radar rows stay out of real users' views. Demo accounts cannot see real marketplace cars, real board loads, real Radar dealers, or unassigned garage customers. Outbound email, SMS, calls, SuprahPay, payouts, and sales-rep / SupraSpace webhooks are suppressed for this workspace.

Sample contacts use `example.com` and `555-01xx` numbers.
