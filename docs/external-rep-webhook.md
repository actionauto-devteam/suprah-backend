# External sales rep webhook and reply API

Off by default. An organization turns it on from the CRM. The server kill switch
is `EXTERNAL_REP_WEBHOOK_ENABLED` (on unless `false`, `0`, `off`, or `no`).

## Admin (CRM session, `userCanToggleGrok`)

- `GET /api/integrations/external-rep/webhook` — `{ enabled, url, hasSecret, events, killSwitchOn }`. Never returns the secret.
- `PUT /api/integrations/external-rep/webhook` — `{ enabled, url, secret, events }`. Omit `secret` to keep the saved value.
- `POST /api/integrations/external-rep/webhook/test` — queues a `test` event.
- `POST /api/integrations/external-rep/keys` — `{ name?, scopes?: ['rep:messages'] }`. Plaintext key is returned once.
- `GET /api/integrations/external-rep/keys`
- `POST /api/integrations/external-rep/keys/:id/revoke`

## External rep (`Authorization: Bearer <key>`, scope `rep:messages`)

- `POST /api/external-rep/messages` — `{ suprah_lead_id | lead_phone | lead_id, channel: 'sms', body }`
- `GET /api/external-rep/leads/:id/conversation?limit=`

Limits: body 480 characters, 60 messages per minute per key, 1 message per 10 seconds per lead. STOP, contact restrictions, and SSN/DOB requests are refused.

A text that replies in a conversation the customer already started (inbound SMS, webchat, or call) does not need a separate consent grant. Proactive outreach to a lead who has not messaged requires `hasActiveSmsConsent`.

## When the webhook fires

Inbound customer messages, new leads, and AI handoffs, and only when the built-in
sales rep is not handling the lead. Built-in handling matches the sales-rep
switch: `AI_SALES_REP_ENABLED=true`, `metadata.salesRep.enabled`, and
`metadata.salesRep.mode === 'live'`. The webhook still fires when the lead is
AI-paused, the AI handed off, or a DealersCloud/ADF import has no granted SMS
consent (`hasActiveSmsConsent`). Outbound, staff, and AI messages never fire it.
