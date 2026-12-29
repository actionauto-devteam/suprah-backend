# Isolated reviewer demo workspace

Do not edit `/opt/actionauto/.env`. Activation does not use deploy secrets.

## Activate

1. Deploy this backend.
2. Sign in as a super admin.
3. Call `POST /api/admin/demo-reviewer/provision` with:

```json
{ "staffEmail": "jason+demo@suprahai.com" }
```

The call is idempotent. It creates one fictional dealership and a locked staff account. It never changes a real dealership. If that email already belongs to another account, it refuses.

4. Open `https://www.suprah-app.com/forgot-password`.
5. Enter the same demo email. Only that address receives the reset email. Every other demo outbound message stays suppressed.
6. Open `https://www.suprah-app.com/reset-password`, enter the code, and set the password from the password manager.
7. Sign in at `https://www.suprah-app.com/sign-in` with that email and password.

The main login also opens CRM, including `/crm/supra-leo` and the seeded chat with the fictional teammate. If a CRM screen asks for an employee id, use `REVIEWERDEMO` and the same password.

A later provision call does not overwrite a password that was already set.

## Reviewer limits

The demo staff account is a dealership admin, not a platform super admin. It cannot create another organization or invite real email addresses.
