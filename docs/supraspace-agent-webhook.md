# SupraSpace agent webhook and bot

An outside agent can listen to selected SupraSpace channels and reply in them.
Delivery uses the env webhook when both `SUPRASPACE_AGENT_WEBHOOK_URL` and
`SUPRASPACE_AGENT_WEBHOOK_SECRET` are set, otherwise the organization webhook,
otherwise the platform default saved by a super admin. The bot HTTP endpoints
stay unavailable (HTTP 503) until a bot token or webhook secret is available.

A channel is watched when `grokEnabled` is true on that channel, or when its
id or exact name is listed in `SUPRASPACE_AGENT_WEBHOOK_CHANNELS`. The env
list is optional. Name matching is case-insensitive. `Deal Desk` does not
match `Deal Desk Feedback`.

Each organization keeps its own `grokToggleUserIds` on its agent config.
People who can manage that dealership's billing (`canManagePlan`: the owner
and its admins) edit the list with `PUT /api/integrations/agent/config`.
Users on that organization's list can turn Grok on or off for its channels.
An empty list falls back to those billing managers, and to
`SUPRASPACE_GROK_TOGGLE_USERS` (comma-separated ids or emails in that org).
A person in another organization cannot read or change this list, or toggle
that organization's channels. Channel lists include `grokEnabled` and
`canToggleGrok` for the signed-in user.

## Environment variables

| Name | Role |
| --- | --- |
| `SUPRASPACE_AGENT_WEBHOOK` | Feature flag. Unset or empty keeps it on. `false`, `0`, `off`, or `no` disables delivery. |
| `SUPRASPACE_AGENT_WEBHOOK_URL` | HTTPS (or HTTP) URL that receives `message.created`. |
| `SUPRASPACE_AGENT_WEBHOOK_SECRET` | HMAC secret. Never logged. |
| `SUPRASPACE_AGENT_WEBHOOK_CHANNELS` | Comma-separated channel ids or exact names. |
| `SUPRASPACE_AGENT_BOT_NAME` | Display name for the bot user. Default `Suprah Web Dev`. |
| `SUPRASPACE_AGENT_BOT_TOKEN` | Bearer token for the bot endpoints. Never logged. |

Leave the values empty in example env files. Set them only in the real environment.

A platform super admin can save a default webhook with
`PUT /api/integrations/agent/config?scope=platform`. Organizations with no
webhook of their own inherit that default. Channel Grok on/off is the only
switch a dealership needs. Org admins can still save an organization webhook
in Suprah (`PUT /api/integrations/agent/config`); that override wins over the
platform default. `SUPRASPACE_AGENT_WEBHOOK_URL` and
`SUPRASPACE_AGENT_WEBHOOK_SECRET`, when set, override both. Saved secrets are
encrypted with `DEAL_PII_KEY` when that variable is set, otherwise with an
automatically provisioned key, and are never returned by the API.

When `SUPRASPACE_AGENT_BOT_TOKEN` is unset, the bot bearer token is

```text
hex(HMAC-SHA256(key=webhook secret, message="suprah-agent-bot-token"))
```

Whoever holds the webhook secret can derive it. No separate bot token has to be configured.

## Signature

Each delivery is an HTTP POST of the JSON body with:

- `Content-Type: application/json`
- `X-Hub-Signature-256: sha256=<hex>`

The hex digest is HMAC-SHA256 of the exact raw body bytes, using
`SUPRASPACE_AGENT_WEBHOOK_SECRET` as the key. This is the same scheme GitHub
uses for `X-Hub-Signature-256`. Compare the header to the expected value with
a constant-time comparison.

```text
expected = "sha256=" + hex(hmac_sha256(secret, raw_body))
```

Delivery is fire-and-forget. A timeout (5 seconds), a non-2xx response, or a
network error is logged and retried at most twice with backoff. The chat send
still succeeds.

Messages authored by the agent bot user are not delivered, so a reply does not
loop. The payload contains the author id and display name, message text, and
attachment name, URL, and MIME type. It does not include email addresses,
phone numbers, or other contact details.

## Payload

```json
{
  "event": "message.created",
  "messageId": "665f0c0a0a0a0a0a0a0a0a0a",
  "channelId": "665f0c0b0b0b0b0b0b0b0b0b",
  "channelName": "Deal Desk Feedback",
  "grokEnabled": true,
  "purpose": "feedback",
  "threadId": null,
  "parentMessageId": null,
  "author": { "id": "665f0c0c0c0c0c0c0c0c0c0c", "name": "Ada Lovelace" },
  "text": "Please review the desk note",
  "attachments": [
    { "name": "note.txt", "url": "https://cdn.example.test/note.txt", "mimeType": "text/plain" }
  ],
  "createdAt": "2026-12-19T01:02:03.000Z",
  "permalink": "https://space.suprah-app.com/?conversationId=665f0c0b0b0b0b0b0b0b0b0b&messageId=665f0c0a0a0a0a0a0a0a0a0a"
}
```

`purpose` is `feedback` when the channel name matches `deal desk feedback`, and `learn` otherwise.
`threadId` and `parentMessageId` are the message this one replies to, or `null`.
The permalink opens that message in SupraSpace: the app reads `conversationId`
and `messageId` on `https://space.suprah-app.com/`.

## Finding a channel id

A channel id is the SupraSpace conversation `_id`.

- Open the channel in SupraSpace. The address uses `convId` or `conversationId`, for example `https://space.suprah-app.com/?convId=<channelId>`.
- `GET /api/supraspace/conversations` (CRM session) returns each conversation's `_id` and `name`.

Use that id, or the exact channel name, in `SUPRASPACE_AGENT_WEBHOOK_CHANNELS`.

## Admin configuration

People who can manage that dealership's billing (`canManagePlan`: the organization owner and its admins, not a Suprah super admin). The organization id is the signed-in user's organization. Another organization's config is never readable or writable from this session.

- `GET /api/integrations/agent/config` returns `webhookUrl`, `enabled`, `hasSecret`, `grokToggleUserIds`, `grokToggleUsers` (`id`, `name`, `email`), `updatedBy`, `updatedAt`, `platformDefaultActive`, `inheritsPlatformDefault`, `hideWebhookFields`, `canEditWebhook`, and `canEditPlatformDefault`. It never returns the secret or its ciphertext. When `hideWebhookFields` is true, organization users should not see URL or secret inputs.
- `GET /api/integrations/agent/config?scope=platform` is limited to platform super admins and returns the platform default.
- `PUT /api/integrations/agent/config` accepts `webhookUrl` (https only), `webhookSecret` (omit to keep the saved secret; empty clears it), `enabled`, and `grokToggleUserIds` (omit to keep the saved list; an array of this organization's user ids, at most 50). The audit entry records that the secret changed, not the secret itself, and records the user ids, not their emails.
- `PUT /api/integrations/agent/config?scope=platform` is limited to platform super admins and saves the default URL and secret.
- `GET /api/integrations/agent/users?q=` searches this organization's users by name or email so the list can be edited.

## Bot endpoints

Both require `Authorization: Bearer <SUPRASPACE_AGENT_BOT_TOKEN>`.

- `POST /api/integrations/agent/messages`
  - Body: `{ "channelId" or "channelName", "text", "threadId" or "parentMessageId" optional }`
  - Posts through the normal message path, so sockets and notifications fire.
- `GET /api/integrations/agent/channels/:idOrName/messages?since=&limit=`
  - Recent messages in one watched channel, oldest first within the limited window. `since` is an ISO date or a unix timestamp. `limit` defaults to 50 and caps at 100.

The bot can only read and post in channels listed in `SUPRASPACE_AGENT_WEBHOOK_CHANNELS`.
The first post in an organization creates one bot user (`isBot`) named
`SUPRASPACE_AGENT_BOT_NAME` and reuses it after that. Writes are limited to 30
per minute and reads to 60 per minute.
