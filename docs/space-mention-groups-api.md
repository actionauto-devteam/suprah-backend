# Suprah Space mention groups API

Backend contract for mentionable teams in Suprah Space. Groups are created through this API. Nothing is seeded.

Auth: CRM session (`crm_token` cookie or CRM Bearer), same as other `/api/supraspace` routes. Every query is scoped to the signed-in user's `organizationId`.

Success envelope: `{ success, data, message, statusCode }`.

Base paths (equivalent):

- `/api/supraspace/...`
- `/supraspace/...`

## Chat list search

`GET /api/supraspace/conversations` returns the caller's chats. It has no search query parameter.

`GET /api/supraspace/search?q=` searches **message content**, not the chat list.

Ordering the chat list so a matching teammate's direct chat appears above group chats is a frontend concern. The frontend already has each conversation's `type` (`direct` | `group`) and populated `members` (`fullName`, `username`).

## What already existed

- Individual `@mentions` in Space are plain text. The server matches `@all`, a member's `username`, and name aliases (first name, first + last, full name).
- There was no mention-autocomplete endpoint. The composer used `GET /api/supraspace/users`.
- `SupraSpaceSpace` is a chat folder, not a people group.
- `EotmTeam` is Employee of the Month only.
- CRM roles are `employee` | `manager` | `admin`. Users have an optional free-text `department`. Locations live in `CrmLocation` and are not assigned on `CrmUser`.

## Mention format

The server expands a group mention when the message text contains any of:

1. Structured token (preferred): `@[Lehi FMs](group:<24-hex-group-id>)`
2. Display name: `@Lehi FMs`
3. Handle: `@lehi-fms`
4. Handle with spaces or apostrophes: `@lehi fms`, `@lehi fm's`

Matching is case-insensitive. Longest group alias wins so `@Lehi FMs` does not also match a shorter group named `Lehi`.

`@all` is unchanged and still notifies every conversation member except the sender.

The frontend may keep inserting `@Name` the same way it does for people. Structured tokens are more stable if a group is later renamed.

Visible rendering: `normalizeMentionText` already strips `@[Name](id)` down to the name, so `@[Lehi FMs](group:...)` displays as `@Lehi FMs` in notification previews.

### Who gets notified

A group mention notifies **every active member of that group**, except:

- the sender
- anyone whose conversation notification preference suppresses mentions (same rules as a direct `@mention`)

If someone is `@mentioned` by name and also belongs to a mentioned group, they get **one** mention notification.

Before the notification is sent, the server gives each tagged group member access to that same conversation so the existing notification deep link can open, read, and reply:

- **Group or channel chat:** anyone in the mentioned group who is not already a member is added. People who previously left or archived the chat are restored, same as a manual add.
- **1:1 DM:** a direct chat stays two people. If the group mention includes anyone who is not one of those two, the server keeps the same conversation id, converts that chat to a group chat, names it from the two original people if it had no name, and adds the missing group members. Opening the notification lands on that conversation. A later DM between the original two people starts a new direct chat, because the old one is now a group.
- **Customer concern / customer call chats, DayPulse Reports, and Shift Alerts:** outsiders are not added. Those threads stay limited to their existing members.

The server emits `conversation:updated` to current members and `conversation:new` to newly added members, then sends the usual mention notification (`kind: 'mention'`, same title/body/deep link as an individual `@mention`). Notification reply uses `POST /conversations/:id/messages`, which succeeds because the recipient is now a member.

A system message records who was added.

Unread mention badges on `GET /conversations` also count messages that mention a group the viewer belongs to.

## Permissions

| Action | Who |
| --- | --- |
| List, get, search, mention autocomplete | Any signed-in CRM user in the tenant |
| Create, update, delete | CRM `admin` or `manager` |

Employees receive `403` on writes.

## Group object

```json
{
  "id": "665f0c0c0c0c0c0c0c0c0c0c",
  "organizationId": "665f0a0a0a0a0a0a0a0a0a0a",
  "name": "Lehi FMs",
  "handle": "lehi-fms",
  "mentionText": "@Lehi FMs",
  "token": "@[Lehi FMs](group:665f0c0c0c0c0c0c0c0c0c0c)",
  "memberIds": ["665f0b0b0b0b0b0b0b0b0b0b"],
  "members": [
    {
      "id": "665f0b0b0b0b0b0b0b0b0b0b",
      "fullName": "Example Person",
      "username": "example",
      "avatar": null,
      "role": "employee"
    }
  ],
  "memberCount": 1,
  "locationId": null,
  "createdBy": "665f0d0d0d0d0d0d0d0d0d0d",
  "updatedBy": "665f0d0d0d0d0d0d0d0d0d0d",
  "createdAt": "2026-12-31T00:00:00.000Z",
  "updatedAt": "2026-12-31T00:00:00.000Z"
}
```

`locationId` is optional metadata pointing at a `CrmLocation` in the same organization. Membership is always the explicit `memberIds` list. The server does not infer members from location, role, or department.

## Endpoints

### `GET /api/supraspace/mention-groups`

List active groups in the tenant.

Query:

| Param | Meaning |
| --- | --- |
| `q` | Optional. Case-insensitive substring match on name or handle. |

Response `data`: array of group objects, sorted by name.

### `GET /api/supraspace/mention-groups/:id`

One active group in the tenant. `404` if missing or deleted.

### `POST /api/supraspace/mention-groups`

Create a group. Admin or manager.

Body:

```json
{
  "name": "Lehi FMs",
  "handle": "lehi-fms",
  "memberIds": ["665f0b0b0b0b0b0b0b0b0b0b"],
  "locationId": null
}
```

| Field | Rules |
| --- | --- |
| `name` | Required. 2–80 characters after trim. |
| `handle` | Optional. If omitted, generated from `name` (`Lehi FMs` → `lehi-fms`). Lowercase letters, digits, hyphens. 2–40 characters. Unique among active groups in the tenant. Reserved: `all`, `everyone`, `here`, `channel`. |
| `memberIds` | Required. 1–200 CRM user ids in the same organization, active, not bots. |
| `locationId` | Optional. `CrmLocation` id in the same organization, or `null`. |

`201` with the created group.

### `PATCH /api/supraspace/mention-groups/:id`

Update a group. Admin or manager. Any subset of `name`, `handle`, `memberIds`, `locationId`. Same validation as create. `memberIds` replaces the full list.

### `DELETE /api/supraspace/mention-groups/:id`

Soft-delete. Admin or manager. The handle can be reused after delete. Existing messages keep their text; deleted groups no longer expand.

### `GET /api/supraspace/mentions`

Mention autocomplete. People and groups together.

Query:

| Param | Meaning |
| --- | --- |
| `q` | Optional. Empty returns a short default list (groups first, then people). |
| `conversationId` | Optional. When set, people are limited to that conversation's members. Groups stay tenant-wide. |
| `limit` | Optional. Default 20, max 50. Applies separately to people and groups. |

Response `data`:

```json
{
  "query": "lehi",
  "groups": [
    {
      "type": "group",
      "id": "665f0c0c0c0c0c0c0c0c0c0c",
      "name": "Lehi FMs",
      "handle": "lehi-fms",
      "memberCount": 3,
      "mentionText": "@Lehi FMs",
      "token": "@[Lehi FMs](group:665f0c0c0c0c0c0c0c0c0c0c)"
    }
  ],
  "people": [
    {
      "type": "person",
      "id": "665f0b0b0b0b0b0b0b0b0b0b",
      "fullName": "Example Person",
      "username": "example",
      "avatar": null,
      "role": "employee",
      "mentionText": "@Example Person",
      "token": "@[Example Person](665f0b0b0b0b0b0b0b0b0b0b)"
    }
  ]
}
```

Insert either `mentionText` or `token`. The send path accepts both.

`GET /api/supraspace/users` is unchanged.

## Sending a message

No change to the request body of `POST /api/supraspace/conversations/:id/messages` or upload. Put the mention in `content` as today. The server expands groups, grants conversation access, then dispatches mention notifications.

Scheduled messages expand groups when they are released.

Editing a message still does not send new mention notifications (same as individual mentions today).

## Errors

| Status | When |
| --- | --- |
| 400 | Invalid name, handle, members, location, or id |
| 403 | Not in the tenant, or employee trying to write |
| 404 | Group not found in this tenant |
| 409 | Handle already used by an active group in this tenant |

## Rollout

1. Deploy this backend first. Existing clients keep working: `@Name` and `@all` are unchanged, and group tokens are ignored until groups exist.
2. Create groups through the API or the new UI. Do not seed employee names.
3. Frontend: mention picker should call `GET /mentions`; chat-list search should put a matching person's direct chat first. Opening a mention notification already uses `conversationId`. After this backend change, tagged group members are members of that conversation before the notification is sent, so existing open and reply handling works without a frontend change. Clients that already handle `conversation:new` and `conversation:updated` will show the chat, including a DM that became a group.
4. Mongo creates the `supraspacementiongroups` collection and indexes on first write. No data migration.
