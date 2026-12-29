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

Do not edit `/opt/actionauto/.env`. That file is immutable. Set these GitHub Actions secrets on `actionauto-devteam/suprah-backend`, then deploy `main`:

- `DEMO_REVIEWER_PROVISION` = `true`
- `DEMO_REVIEWER_STAFF_EMAIL` = `store-reviewer@example.com` (optional; this is the default)
- `DEMO_REVIEWER_STAFF_PASSWORD_HASH` = bcrypt hash of the reviewer password
- optional `DEMO_REVIEWER_DRIVER_PASSWORD_HASH` to also create the driver login
- optional `DEMO_REVIEWER_DRIVER_EMAIL` = `driver-reviewer@example.com`

Produce a hash without putting the password in shell history files you commit:

```
node -e "console.log(require('bcryptjs').hashSync(process.argv[1], 12))" 'choose-a-password'
```

The deploy workflow writes those secrets into `deploy/reviewer-demo.env` and mounts that file into `actionauto-api`. If the secrets are absent, the file is empty and provisioning stays off. A normal deploy is unchanged.

Staff sign in on the main app with `store-reviewer@example.com` and the password that matches the hash. That same login opens CRM, including TimeProof, because the CRM account is linked by email. `REVIEWERDEMO` is the CRM employee id if a screen asks for one; it uses the same password.

The reviewer is a dealership admin, not the owner, so Request account deletion works. The shared login is kept for the next reviewer.

## What reviewers get

- Dealership `Suprah Reviewer Demo` (`suprah-reviewer-demo`)
- Sample leads, inventory, a team feed post, and location-sharing / TimeProof settings on Lot Tech (`mobileMonitoringMode: always`)
- Optional pre-approved demo driver and sample load `DEMO-LOAD-1`

## Isolation

The demo dealership is flagged `isDemoWorkspace`. Its cars, loads, drivers, and Radar rows stay out of real users' views. Demo accounts cannot see real marketplace cars, real board loads, real Radar dealers, or unassigned garage customers. Outbound email, SMS, calls, SuprahPay, payouts, and sales-rep / SupraSpace webhooks are suppressed for this workspace.

Sample contacts use `example.com` and `555-01xx` numbers.
