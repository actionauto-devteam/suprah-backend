# Test drive agreement v2 API

Backend contract for `feature/test-drive-agreement-v2`. Frontend repo is separate; this file is the source of truth for new and changed fields.

Staff responses keep the existing envelope: `{ success, statusCode, message, data }`.
Public responses keep `{ success, data }` or `{ success: false, message, code }`.

Existing v1 routes still work. Single-vehicle agreements keep `vehicle`. New clients should read `vehicles` (always an array). If `vehicles` is missing on an old record, the API fills it from `vehicle`.

## Unchanged staff routes

- `GET /api/leads/:id/test-drive-agreement`
- `POST /api/leads/:id/test-drive-agreement/send`
- `POST /api/leads/:id/test-drive-agreement/resend`
- `GET /api/leads/:id/test-drive-agreement/:agreementId`
- `GET /api/leads/:id/test-drive-agreement/:agreementId/pdf`

## Changed: `GET /api/leads/:id/test-drive-agreement`

Adds:

```
locations: [{
  id, code, name,
  streetAddress, city, state, zip, fullAddress,
  streetAddress, city, state, zip, phone, fullAddress,
  addressSource: "location" | "inventory" | "organization" | "none"
}]
defaultLocation: { id, code, name, fullAddress, source } | null
salesAgent: { name, locationStatus: "resolved" | "missing" | "ambiguous" | "unassigned" }
latest.vehicles, latest.location, latest.lastPostSignSmsError
agreements[].vehicles, agreements[].location
```

`GET /api/crm/locations` stays manager/admin only. Sales staff should use the locations on this payload, or:

### `GET /api/leads/:id/test-drive-agreement/locations`

Any CRM staff who can open the lead. Returns `{ locations, defaultLocation, salesAgent }`.

## Changed: `POST /api/leads/:id/test-drive-agreement/send`

Existing body still works: optional `vehicleId`, `vehicle`, `clientRequestId`.

New optional fields:

- `locationId` — CrmLocation id. Defaults to the agent's assigned store, then the existing fallbacks.
- `vehicleIds` — inventory ids, in order. Replaces the single vehicle when present.
- `vehicles` — array of `{ vehicleId }` or `{ year, make, model, trim, vin, stock }`.

If an unsigned agreement was already sent and the vehicle list or store changes, the old public token returns `404 INVALID`. Staff must send again (this endpoint reissues and texts the new link). Adding or removing vehicles through the dedicated endpoints below invalidates the link immediately and does **not** auto-resend, so staff can edit the list first.

Success still `{ agreement, signingUrl, duplicate }`. `agreement.vehicle` is the first vehicle. `agreement.vehicles` is the full list. `agreement.location` is the stored store snapshot.

## New staff routes

All require CRM auth and lead org scoping. Send/addendum use `replyLimiter`.

### `PATCH /api/leads/:id/test-drive-agreement/location`

Body: `{ locationId }`. Unsigned latest agreement only. Stores the chosen store. If a link was already sent, invalidates it.

### `POST /api/leads/:id/test-drive-agreement/vehicles`

Body: `{ vehicleId }` or `{ vehicle }`. Unsigned only. Max 6 vehicles. Duplicate vehicle is `409`. If a link was already sent, invalidates it.

### `POST /api/leads/:id/test-drive-agreement/vehicles/remove`

Body: `{ vehicleId }` or `{ vin, stock }` or `{ index }`. Unsigned only. At least one vehicle must remain. If a link was already sent, invalidates it.

### `POST /api/leads/:id/test-drive-agreement/addendum`

Signed latest agreement only. Body: `{ vehicleId }` or `{ vehicle }`, optional `clientRequestId`. Adds the vehicle as a pending addendum and texts a 72-hour addendum signing link. Does not change the original signature.

### `GET /api/leads/:id/test-drive-agreement/:agreementId/addendums/:addendumId/pdf`

Staff PDF for one signed addendum.

## Public, no login

Mounted at `/api/public/test-drive-agreements`. Rate limit unchanged: 60 requests / 10 minutes / IP.

Register more specific paths first:

- `GET /copies/:token` — signed agreement PDF. Read-only. Token is unguessable, scoped to that document, **30 days**.
- `GET /addendums/:token` — addendum page payload.
- `POST /addendums/:token/submit` — sign the addendum.
- `GET /addendum-copies/:token` — signed addendum PDF, 30 days.
- `POST /:token/license-photos` — upload front and back license photos.
- `GET /:token` and `POST /:token/submit` — original signing flow.

### License photos

The customer takes a photo of the front and the back of the license. Live barcode scanning is no longer required.

Frontend PR #138 currently sends `licenseFrontDataUrl` and `licenseBackDataUrl` on submit, and reads `licenseFrontUrl` and `licenseBackUrl` on the staff signed agreement. Those names are supported.

**Submit shape used by frontend PR #138**

`POST /api/public/test-drive-agreements/:token/submit` accepts optional:

- `licenseFrontDataUrl`
- `licenseBackDataUrl`

Each value is a `data:image/...;base64,...` URL. The API-wide JSON body limit is **512kb**. Two compressed photos plus the signature can exceed that limit. If submit returns 413, use the upload endpoint below, then submit without the data URLs.

**Separate upload endpoint, for size**

`POST /api/public/test-drive-agreements/:token/license-photos`

Multipart fields: `front`, `back`. Optional `aamvaText` or `barcodeText` if the phone already decoded the PDF417 barcode on the back.

Limits: JPG, PNG, WEBP, or HEIC. 8 MB each. The server rotates, downscales to 1600px on the long edge, and stores JPEG.

Success:

```
{
  stored: true,
  extracted: { firstName, middleName, lastName, street, city, state, postalCode, dateOfBirth, licenseNumber, licenseState, licenseExpiration } | null,
  extractionSource: "aamva" | "none"
}
```

The frontend may decode the back barcode itself and autofill from `extracted` or from its own parse. The customer can still review and correct the fields. The 18+ and unexpired-license checks still run on submit.

This repo has no existing barcode decoder, and `package.json` is in other open PRs, so the server does not OCR the photo. If the client sends the decoded AAMVA text, the server parses it and returns the fields. Photos are still required either way.

Photos are stored in the private R2 bucket under `test-drive-licenses/{orgId}/{agreementId}/`. They are never public, never listed, and never returned on the public signing endpoints. Local disk fallback is off, same as Deal Desk ID files.

### Changed public GET `/:token`

Unsigned and signed payloads include `vehicles` (array) and keep `vehicle` as the first item. Unsigned also includes `location: { name, fullAddress }` when stored, and `licensePhotosUploaded`. Still no license data and no photo URLs.

### Changed public POST `/:token/submit`

Same required signer fields. The customer must provide both license photos, either as `licenseFrontDataUrl` and `licenseBackDataUrl` on this request, or by uploading them first. Success still `{ status, dealershipName, vehicle, signedAt }` plus `vehicles`. Signing is saved even if the follow-up text fails.

### Staff license photo reads

`GET /api/leads/:id/test-drive-agreement/:agreementId` now includes `licenseFrontUrl` and `licenseBackUrl` when photos were saved. Those URLs are short-lived signed URLs when private storage is configured, otherwise the authenticated proxy paths below. Frontend PR #138 puts these URLs in `<img src>`, so signed URLs are the ones that work across the frontend and API origins.

Any authenticated CRM staff who can open leads and deals:

- `GET /api/leads/:id/license-images` — metadata plus `licenseFrontUrl` and `licenseBackUrl` for the latest signed agreement on that lead
- `GET /api/leads/:id/license-images/front` and `.../back` — authenticated image stream
- `GET /api/leads/license-images/deal/:dealId` — same payload for the deal's `customer.leadId`, including `licenseFrontUrl` and `licenseBackUrl`

Each read appends `license_images_viewed` to the agreement audit. Addendums reuse the original photos; there is no second upload.

### Addendum GET `/addendums/:token`

```
{
  status: "sent" | "signed",
  dealershipName,
  customerFirstName,
  vehicle,
  vehicles,          // original signed list
  insuranceCarrier,  // from the original signed record, so the customer can confirm it
  originalSignedAt,
  expiresAt
}
```

No license number, date of birth, or address.

### Addendum POST `/addendums/:token/submit`

```
{
  sameTermsAcknowledged: true,
  sameInfoAcknowledged: true,
  insuranceAcknowledged: true,
  signatureDataUrl
}
```

No re-entry of license or insurance fields, and no new license photos. The original front and back photos stay on the signed agreement. Same 72-hour token model as the original signing link. After signing, the customer is texted that vehicle's listing link and photo, plus the addendum copy link.

## Frontend routes (for the frontend repo)

- `/test-drive-agreement/:token` — existing signing page. Render `vehicles`.
- `/test-drive-agreement-copy/:token` — signed copy view/download. Calls `GET /api/public/test-drive-agreements/copies/:token`.
- `/test-drive-agreement-addendum/:token` — lightweight addendum page.
- `/test-drive-agreement-addendum-copy/:token` — addendum copy.

Public copy endpoints return `application/pdf`.

## Customer texts

Signing-link SMS is unchanged.

Addendum signing SMS:

`Hi {firstName}, {dealership} added the {year make model} #{stock} to your test drive. Please confirm the same terms apply and sign: {signingUrl}`

After the original agreement is signed, one summary text, then one MMS per vehicle when a public photo can be sent:

Summary:

`Hi {firstName}, thanks for signing your test drive agreement. You test drove with {agentName} at {storeName}, {fullAddress}. {listing lines} View or download your copy: {copyUrl}`

Listing line when `vdpUrl` is a real http(s) URL:

`{year make model} #{stock}: {vdpUrl}`

If there is no stored listing URL, that vehicle is named without a link. The API does not invent a website path.

Per vehicle when a photo can be sent as MMS:

`Here is the {year make model} #{stock} from your test drive. {vdpUrl}`

plus the main photo.

If there is no photo, or MMS fails, the summary SMS still goes out with the links.

After an addendum is signed:

`Hi {firstName}, thanks for signing the addendum for the {year make model} #{stock}. {listing line} View or download the addendum: {copyUrl}`

plus that vehicle's photo when MMS works.

These texts use the existing staff SMS path (`sendManualLeadSms`), so they appear in the lead conversation. AI is auto-paused the same way as the original agreement send. Failures are logged on `lastPostSignSmsError` and added as a lead note. They never roll back a signature. Each notice is sent once.

## Listing URLs, photos, stores

- Listing URL: `Vehicle.vdpUrl` from the DealersCloud feed (`vdp_vin_url`). Used only when it is already an http(s) URL.
- Main photo: first entry of `Vehicle.images` (feed picture URLs). MMS needs a public https image. The backend fetches it and sends it through the existing staff MMS path. If the file is missing, not an image, or MMS fails, SMS fallback.
- Multiple vehicles: **one MMS per vehicle**, not several photos on one MMS. Telnyx MMS is limited to 10 items and 1 MB total; inventory photos are often larger than that, and one photo per text keeps each car paired with its listing.
- Stores: `CrmLocation` now stores `streetAddress`, `city`, `state`, `zip`, and optional `phone`. That stored address is the primary source (`addressSource: "location"`). Inventory `dealerAddress` / city / state / zip is used only when the location has no street and city yet. Organization `physicalMailingAddress` is used only when both of those are missing.
- Sales agent: `Lead.assignedTo` is a `User` id. Staff records now have `assignedLocationId`, a `CrmLocation` reference, on both `CrmUser` and the linked `User`. Default store order: the agent's assigned store, then lead `location`, assigned user's profile location, vehicle stock prefix / dealer city, then the only active store if the org has one. Staff can still override the store on the agreement before send.

## Store address and staff assignment

These sit on the existing CRM location and user routes.

### Location address

`GET /api/crm/locations` and `GET /api/crm/locations/:id` now include `streetAddress`, `city`, `state`, `zip`, `phone`, and `hasAddress`. Managers and admins can already read those routes.

Any CRM staff can read one store address:

- `GET /api/crm/locations/:id/address` → `{ address: { id, code, name, streetAddress, city, state, zip, phone, hasAddress, revision } }`

Admins and super admins, the same roles that can already edit locations, update it with the existing location revision check:

- `PATCH /api/crm/locations/:id/address`
- Body: `{ expectedRevision, address: { streetAddress, city, state, zip, phone } }` or the same fields at the top level
- `streetAddress` and `city` are what count as a stored address. `state` must be two letters when present. `zip` must be a US ZIP when present. `phone` is optional and must be a 10-digit US number when present.

The existing `PATCH /api/crm/locations/:id` also accepts those address fields inside `location`.

### Assigned staff store

- `PATCH /api/crm/users/:id` now accepts `assignedLocationId` (admin). `null` clears it.
- `PATCH /api/crm/users/:id/assigned-location` body `{ locationId }` or `{ assignedLocationId }`. Same roles that can edit locations: `admin` and `super_admin`. `null` clears it.
- `GET /api/crm/users` now includes `assignedLocationId`.
- Setting the store writes both the `CrmUser` and the linked `User` with the same email, because lead assignment uses the `User` id.

### Counts only

- `GET /api/crm/locations/assignment-counts` — admin, read-only.

```
{
  agents: { total, withAssignedStore, withoutAssignedStore },
  locations: { active, withAddress, withoutAddress }
}
```

Counts active, non-system, non-bot, non-offboarded CRM users. A location counts as having an address when it has both street and city. No names, emails, or street values are returned.

## Tokens

- Signing and addendum links: 32-byte tokens, SHA-256 stored, 72 hours, same as v1.
- Signed-copy and addendum-copy links: separate 32-byte tokens, read-only, 30 days. The PDF contains license data, so the link is unguessable and scoped to that one document. 30 days is long enough to save a copy after the drive and short enough that a forwarded text does not stay open indefinitely. Staff can still download the PDF while signed in.
