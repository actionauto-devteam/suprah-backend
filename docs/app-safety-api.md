# App safety API (AI consent, reporting, blocking)

Additive backend support for Apple App Store and Google Play review of the Suprah mobile app. Existing desktop and automated clients can ignore these endpoints.

Base path: `/api`. Success responses use the existing `{ success, data, message, statusCode }` envelope from `ApiResponse`. Errors use the global handler shape `{ code, message, errorType? }`.

Mobile clients are detected by:

- User-Agent containing `SuprahiOSApp` or `SuprahAndroidApp` (Capacitor `appendUserAgent`)
- Optional header `X-Suprah-Client: mobile` (also `ios` or `android`)

## Surface identifiers

Use these `surface` values when reporting:

| Surface | Meaning | Typical ids |
| --- | --- | --- |
| `supraspace` | SupraSpace DMs and channels | `conversationId`, SupraSpace message `_id` |
| `dispatch_chat` | Private dispatcher ↔ driver chat | thread id, `DispatchChatMessage._id` |
| `dispatch_channel` | Dispatch group channels | channel id, channel message `_id` |
| `shipment_chat` | Customer ↔ driver/dispatcher load chat | thread id, `ShipmentChatMessage._id` |
| `support_chat` | Customer concern and customer call chats | SupraSpace conversation id, message `_id` |
| `webchat` | Public embed website chat | session id, `WebChatMessage._id` |
| `shop_assistant` | Shop assistant | session id, message `_id` or index |
| `supra_leo` | SupraLeo assistant history | chat id, message `_id` or index |

Report reasons: `spam`, `harassment`, `hate`, `sexual`, `violence`, `self_harm`, `scam`, `ai_inaccurate`, `ai_harmful`, `other`.

## Auth

| Caller | How |
| --- | --- |
| Staff, driver, customer | `Authorization: Bearer <main access token>` |
| SupraSpace / CRM staff | CRM cookie `crm_token` or CRM Bearer token |
| Public webchat visitor | Session `token` in JSON body (GET consent may use `?token=`) |
| Shop assistant visitor | `x-shop-session-id` or `sessionId` |
| Org admin report review | Same as staff, and the account must be an org admin (`User.role` admin/super_admin, `organizationRole` admin, or CRM role admin/manager/owner) |

Organization isolation: every stored consent, report, and block is keyed by the signed-in organization (or the webchat session organization). Target users are resolved only inside that organization.

## Error codes (`errorType`)

| Code | HTTP | When |
| --- | --- | --- |
| `AI_CONSENT_REQUIRED` | 403 | Mobile user-initiated AI request without consent |
| `USER_BLOCKED` | 403 | Direct message blocked by either party |
| `REPORT_DUPLICATE` | 409 | Same reporter already reported that message |
| `FORBIDDEN` | 403 | Not allowed to see or act on the resource |
| `NOT_FOUND` | 404 | Missing message, session, person, or report |
| `VALIDATION` | 400 | Bad surface, reason, or body |
| `RATE_LIMITED` | 429 | Too many reports |

## AI providers returned to the app

`GET /api/app-safety/ai-providers` (no auth) and every consent read return:

| id | Name | Role in this backend |
| --- | --- | --- |
| `gemini` | Google Gemini | Primary model for SupraLeo, Shop assistant, webchat/SMS AI, lead drafts |
| `openai` | OpenAI | Deal Desk when `OPENAI_API_KEY` / `DEAL_AI_PROVIDER=openai` |
| `anthropic` | Anthropic | SupraLeo fallback, Deal Desk, optional Meet summaries |
| `grok_webhook` | Grok webhook | SupraSpace channel messages posted to the configured agent webhook (not the xAI API) |
| `groq` | Groq | SupraLeo fallback/transcription; customer shop AI if that route is enabled |
| `aws_bedrock` | AWS Bedrock | Default Suprah Meet AI summaries |

The earlier audit list (Gemini, OpenAI, Anthropic, Grok webhook) is confirmed. Groq and Bedrock are also used and are included so the consent screen can name them.

## AI consent

Consent text version: `2026-12-29`.

### Authenticated

`GET /api/app-safety/ai-consent`

Response `data`:

```json
{
  "granted": false,
  "status": "unknown",
  "textVersion": "2026-12-29",
  "grantedAt": null,
  "revokedAt": null,
  "providers": [{ "id": "gemini", "name": "Google Gemini", "kind": "model_api", "usedFor": ["SupraLeo assistant"] }],
  "enforcement": {
    "mobileUserInitiatedAiRequiresConsent": true,
    "desktopAndAutomatedFlowsUngated": true
  }
}
```

`POST /api/app-safety/ai-consent`  
Body: `{ "textVersion": "2026-12-29" }` (optional)

`DELETE /api/app-safety/ai-consent`

### Public webchat visitor

- `GET /api/webchat/public/sessions/:sessionId/ai-consent?token=`
- `POST /api/webchat/public/sessions/:sessionId/ai-consent` body `{ "token", "textVersion?" }`
- `DELETE /api/webchat/public/sessions/:sessionId/ai-consent` body `{ "token" }`

### Shop assistant

- `GET /api/shop-assistant/ai-consent` (`x-shop-session-id` or `sessionId`)
- `POST /api/shop-assistant/ai-consent`
- `DELETE /api/shop-assistant/ai-consent`

### Enforcement

Gated only when the request is from the mobile app **and** the caller has not granted consent:

- `POST /api/supraleo/chat`, `/summarize`, `/draft`, `/draft-lead-reply`, `/refine`, `/transcribe-chunk`
- `GET /api/supraleo/prepare-message/:leadId`, `POST /api/supraleo/prepare-thread-message`
- `POST /api/shop-assistant/chat`
- `POST /api/leads/:id/ai-draft`, `GET /api/leads/:id/ai-summary`, `POST /api/leads/:id/ai-summary/regenerate`
- `POST /api/crm/deal-desk/deals/:id/analyze`

Also skipped for mobile callers without consent (the human chat still works):

- Website chat AI auto-reply after a visitor message
- SupraSpace Grok webhook delivery of that sender's message

Not gated (desktop clients, and automated organization workflows):

- Desktop browser requests without the mobile markers
- Inbound SMS / email AI, sales-rep sweeps, follow-up schedulers, shadow drafts created by the system
- Vehicle re-engagement, training lab, coaching classifiers, call summaries
- CRM staff viewing or sending human webchat replies
- Background jobs with no mobile request context

A mobile 403 looks like:

```json
{ "code": 403, "message": "Allow sharing with AI providers before using this assistant on the mobile app.", "errorType": "AI_CONSENT_REQUIRED" }
```

## Reporting

### Authenticated

`POST /api/app-safety/reports`

```json
{
  "surface": "dispatch_chat",
  "conversationId": "optional",
  "messageId": "required",
  "reason": "harassment",
  "details": "optional, max 2000 chars",
  "targetKind": "user_message",
  "content": "required only for unsaved supra_leo or shop_assistant AI replies"
}
```

`targetKind` may be `user_message` or `ai_reply`. AI replies are also detected from the stored message.

For `supra_leo` and `shop_assistant`, an unsaved AI reply can be reported with `targetKind: "ai_reply"`, a `messageId` starting with `client-`, and `content` (truncated to 4000). Those snapshots set `clientSupplied: true`.

A successful report notifies organization admins in-app and notifies the Suprah platform team by super-admin notification and email to `support@suprahai.com`. The email does not include the message body. Notification failures do not fail the report.

The reporter must be able to see the message. Staff reporting webchat must be staff in that organization.

Rate limit: 30 reports / 15 minutes per signed-in user.

### Public webchat visitor

`POST /api/webchat/public/sessions/:sessionId/reports`

```json
{ "token": "...", "messageId": "...", "reason": "ai_harmful", "details": "optional" }
```

Rate limit: 10 reports / 15 minutes per session + IP.

### Admin list and resolve

Uses existing org-admin auth (not the platform `/api/admin` super-admin mount).

`GET /api/app-safety/admin/reports?status=open&surface=webchat&page=1&limit=20`

`PATCH /api/app-safety/admin/reports/:id`

```json
{ "status": "resolved", "resolution": "Warned the sender" }
```

`status` must be `resolved` or `dismissed`. Reports from another organization return 404.

## Blocking

Authenticated staff, drivers, and customers:

- `GET /api/app-safety/blocks` → `{ "results": [{ "id", "blockedActorId", "blockedUserId", "blockedCrmUserId", "label", "createdAt" }] }`
- `POST /api/app-safety/blocks` body `{ "userId": "<User or CrmUser id>" }`
- `DELETE /api/app-safety/blocks/:userId`

Rules:

- Cannot block yourself
- Target must belong to the same organization
- A User id and the linked CrmUser id (same email + org) are stored together so a block works on both main-app and SupraSpace identities

Enforcement:

- Direct messages are rejected with `USER_BLOCKED` on SupraSpace DMs, dispatch chat (including attachments), and shipment chat
- Group surfaces hide the blocked person's messages for the blocker: SupraSpace channels, dispatch channels, customer concern, customer call
- Public webchat visitors cannot block; they can report

### Surfaces where blocking is limited

- **Dispatch chat and shipment chat** still enforce block on send and hide. These threads are required to coordinate an active load. Blocking does not cancel or reassign the load. Dispatch can reassign the driver or dispatcher if coordination must continue.
- **Dispatch system cards and operational notifications** that are not user-authored chat rows are not rewritten by the block filter.
- **Live sockets** may still deliver a group message until the next history fetch; list endpoints hide blocked senders.
- Shipment chat message payloads now include `senderId` so the app can offer block/report against the sender.
- **Public webchat visitors** have no durable user identity, so block/list is authenticated-only.

## Rollout

1. Deploy this backend. Existing clients keep working; new routes are unused until the app calls them.
2. Ship the mobile consent screen using `GET/POST/DELETE` consent and the provider list. Send `X-Suprah-Client: mobile` if the WebView user-agent marker is missing.
3. Add report and block actions on the chat surfaces listed above.
4. Give org admins a reports queue using the admin list/resolve endpoints.
5. No production data migration. Collections are created on first write.
6. Rollback: revert the deploy. Unused collections can remain.

## Tests

```bash
npm run test:unit -- tests/unit/appSafety.test.ts tests/unit/appSafety.routes.test.ts
```
