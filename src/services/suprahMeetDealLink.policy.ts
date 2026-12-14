/**
 * A deal-meeting guest pass is proof the caller presented the unguessable
 * share token. Revoking the link bumps `dealLinkNonce` and clears
 * `shareActive`, so older passes stop matching without touching other guests
 * the host admitted through the waiting room.
 */
export function dealLinkPassMatches(
  meeting: { dealRef?: unknown; dealLinkNonce?: number | null; shareActive?: boolean | null } | null | undefined,
  pass: { dealLink?: boolean; dealLinkNonce?: number | null } | null | undefined,
): boolean {
  if (!meeting?.dealRef || meeting.shareActive === false || !pass?.dealLink) return false;
  return Number(pass.dealLinkNonce) === Number(meeting.dealLinkNonce ?? 0);
}
