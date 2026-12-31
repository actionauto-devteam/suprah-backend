# Isolated reviewer demo workspace

Do not edit `/opt/actionauto/.env`. After this backend is deployed, production boot creates the reviewer dealership automatically. Tests and development do not.

The staff login is pinned to `jason+demo@suprahai.com`. It starts locked with an unusable password. Whoever can read that mailbox can set the password.

## Set the password

1. Deploy this backend.
2. Open `https://www.suprah-app.com/forgot-password`.
3. Enter `jason+demo@suprahai.com`.
4. Stay on that same page, enter the emailed code, and set the password from the password manager.
5. Sign in at `https://www.suprah-app.com/sign-in`.

There is no separate `/reset-password` page. The reset form is the second step of `/forgot-password`.

Only that one address receives the reset email. Every other demo outbound message stays suppressed. The linked CRM password stays in sync, so `REVIEWERDEMO` uses the same password if a CRM screen asks for an employee id. A later restart does not overwrite a password that was already set. Reset cannot change a non-demo account. If the pinned email already belongs to a real account, provisioning refuses and leaves that account alone.

## Reviewer access

The reviewer is a dealership admin, not the demo owner, and not a platform super admin. After the password is set, the account is already email-verified and onboarded. The demo dealership stays on an active Premium Ultra plan, so featured screens including `/crm/supra-leo` and the seeded SupraSpace chat stay open. The demo admin cannot create another organization or invite real email addresses.
