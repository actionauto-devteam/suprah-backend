/**
 * Fan-out for one Suprah Meet room on the socket.io namespace "/meet".
 * The namespace is attached from the meet routes (same pattern as Deal Desk).
 * When no socket server is up, emits are skipped; the meeting document is
 * still the source of truth and the next heartbeat returns it.
 */
type Emitter = { emit: (event: string, payload: unknown) => void };
type Namespace = { to: (room: string) => Emitter };

let nsp: Namespace | null = null;

export function setMeetNamespace(namespace: Namespace | null) {
  nsp = namespace;
}

export function meetRoom(orgId: string, code: string) {
  return `meet:${orgId}:${String(code || '').trim().toUpperCase()}`;
}

export function emitMeet(orgId: unknown, code: unknown, event: string, payload: unknown) {
  if (!nsp) return;
  try {
    nsp.to(meetRoom(String(orgId), String(code))).emit(event, payload);
  } catch (err) {
    console.error('[meet] socket emit failed', event, err);
  }
}
