# Deal Desk store-line AI calls

Off unless `DEAL_DESK_AI_CALLS_ENABLED=true`.

Oakley uses a hashed org API key with scope `rep:calls`.

- `POST /api/external-rep/calls`
- `GET /api/external-rep/calls/:id`

Suprah dials from the store number, speaks the AI and recorded-line notice, then hosts the Conversation Relay socket and runs each turn through the existing Gemini sales-rep client (`GEMINI_API_KEY`, `AI_AGENT_GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL`).

Saving the recording into private storage is a follow-up. This change requests `record-from-answer` and keeps the transcript.
