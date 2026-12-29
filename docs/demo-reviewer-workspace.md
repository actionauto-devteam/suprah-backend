# Isolated reviewer demo workspace

Do not edit `/opt/actionauto/.env`. Activation does not use deploy secrets.

## Activate

1. Deploy this backend.
2. Sign in at `https://www.suprah-app.com/sign-in` as the existing real dealership owner. A super admin can also do this. The demo account itself cannot.
3. While still signed in, call:

`POST https://api.suprah-app.com/api/demo-reviewer/provision`

```json
{ "staffEmail": "jason+demo@suprahai.com" }
```

The same path also works through the app origin: `POST https://www.suprah-app.com/api/demo-reviewer/provision`.

The call is idempotent and limited to 5 attempts per 15 minutes. It creates one fictional dealership and a locked staff account. It never changes a real dealership. If that email already belongs to another account, it refuses.

4. Sign out.
5. Open `https://www.suprah-app.com/forgot-password`.
6. Enter the same demo email. Only that address receives the reset email. Every other demo outbound message stays suppressed.
7. Open `https://www.suprah-app.com/reset-password`, enter the code, and set the password from the password manager.
8. Sign in at `https://www.suprah-app.com/sign-in` with that email and password.

The main login also opens CRM, including `/crm/supra-leo` and the seeded chat with the fictional teammate. If a CRM screen asks for an employee id, use `REVIEWERDEMO` and the same password.

A later provision call does not overwrite a password that was already set.

## Reviewer limits

The demo staff account is a dealership admin, not a platform super admin. It cannot create another organization or invite real email addresses.
