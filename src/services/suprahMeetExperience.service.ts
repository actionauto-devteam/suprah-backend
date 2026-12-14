import { ApiError } from '../utils/ApiError';

/** Shared room layouts. The host changes these for everyone; clients render them. */
export const MEET_LAYOUTS = [
  'conference',
  'together',
  'classroom',
  'presentation',
  'gallery',
  'speaker',
  'sidebar',
] as const;
export type MeetLayout = (typeof MEET_LAYOUTS)[number];

export const MEET_THEMES = [
  'default',
  'midnight',
  'daylight',
  'slate',
  'forest',
  'showroom',
] as const;
export type MeetTheme = (typeof MEET_THEMES)[number];

export const MEET_EVENTS = {
  state: 'meet:state',
  layout: 'meet:layout',
  hand: 'meet:hand',
  reaction: 'meet:reaction',
  audio: 'meet:audio',
  participantAudio: 'meet:participant-audio',
  participantRemoved: 'meet:participant-removed',
  linkRevoked: 'meet:link-revoked',
} as const;

/** How long a reaction stays on the meeting document so a heartbeat can still deliver it. */
export const REACTION_TTL_MS = 12_000;

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && list.some((item) => item === value);
}

export function isMeetLayout(value: unknown): value is MeetLayout {
  return isOneOf(MEET_LAYOUTS, value);
}

export function isMeetTheme(value: unknown): value is MeetTheme {
  return isOneOf(MEET_THEMES, value);
}

export function wantsEchoReduction(meeting: { audio?: { echoReduction?: boolean } | null } | null | undefined): boolean {
  return meeting?.audio?.echoReduction !== false;
}

export function parseLayout(raw: unknown): MeetLayout {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!isMeetLayout(value)) {
    throw new ApiError(400, `Layout must be one of: ${MEET_LAYOUTS.join(', ')}.`);
  }
  return value;
}

export function parseTheme(raw: unknown, fallback: MeetTheme = 'default'): MeetTheme {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!isMeetTheme(value)) {
    throw new ApiError(400, `Theme must be one of: ${MEET_THEMES.join(', ')}.`);
  }
  return value;
}

export function cleanEmoji(raw: unknown): string {
  if (typeof raw !== 'string') throw new ApiError(400, 'Choose an emoji reaction.');
  const emoji = raw.trim();
  if (!emoji || emoji.length > 16 || /[<>&\u0000-\u001f]/.test(emoji)) {
    throw new ApiError(400, 'Choose an emoji reaction.');
  }
  return emoji;
}

export function currentLayout(meeting: { experience?: { layout?: unknown } | null } | null | undefined): MeetLayout {
  const layout = meeting?.experience?.layout;
  return isMeetLayout(layout) ? layout : 'conference';
}

export function currentTheme(meeting: { experience?: { theme?: unknown } | null } | null | undefined): MeetTheme {
  const theme = meeting?.experience?.theme;
  return isMeetTheme(theme) ? theme : 'default';
}

export function experienceView(meeting: any) {
  const name = meeting?.experience?.updatedByName;
  return {
    layout: currentLayout(meeting),
    theme: currentTheme(meeting),
    updatedAt: meeting?.experience?.updatedAt ?? null,
    updatedBy: name
      ? { id: meeting.experience?.updatedById ? String(meeting.experience.updatedById) : null, name }
      : null,
  };
}

export function clientAudioPolicy(flags: { noiseCancellation: boolean; volumeLeveling: boolean; echoReduction: boolean }) {
  return {
    /** Browser getUserMedia constraint. On for every participant unless the host turns the room off. */
    noiseSuppression: flags.noiseCancellation,
    /** Browser auto gain. Pairs with the compressor below so levels stay comfortable. */
    autoGainControl: flags.volumeLeveling,
    echoCancellation: true,
    /** Prefer Amazon Voice Focus when the Chime SDK can load it; otherwise use noiseSuppression. */
    voiceFocus: flags.noiseCancellation,
    /** Ask the Chime client to use server echo reduction when the room was created with it. */
    echoReduction: flags.echoReduction,
    volumeLeveling: flags.volumeLeveling
      ? {
          enabled: true,
          targetRms: 0.08,
          maxGainDb: 12,
          compressor: { threshold: -24, knee: 18, ratio: 6, attack: 0.003, release: 0.25 },
        }
      : { enabled: false },
  };
}

export function audioFlags(meeting: any) {
  return {
    noiseCancellation: meeting?.audio?.noiseCancellation !== false,
    volumeLeveling: meeting?.audio?.volumeLeveling !== false,
    echoReduction: meeting?.audio?.echoReduction !== false,
  };
}

export function audioView(meeting: any) {
  const flags = audioFlags(meeting);
  return { ...flags, clientAudio: clientAudioPolicy(flags) };
}

export function recentReactions(meeting: any, now = Date.now()) {
  const list = Array.isArray(meeting?.signals?.reactions) ? meeting.signals.reactions : [];
  return list
    .filter((reaction: any) => {
      const at = new Date(reaction?.at).getTime();
      return Number.isFinite(at) && now - at <= REACTION_TTL_MS && now - at >= -5_000;
    })
    .slice(-12)
    .map((reaction: any) => ({
      id: String(reaction.id),
      emoji: String(reaction.emoji || ''),
      name: String(reaction.name || ''),
      participantId: String(reaction.participantId || ''),
      at: new Date(reaction.at).toISOString(),
    }));
}

export function raisedHands(meeting: any) {
  return (meeting?.participants ?? [])
    .filter((person: any) => person?.handRaised && !person.leftAt)
    .map((person: any) => ({
      participantId: person.crmUserId ? String(person.crmUserId) : `guest:${person.guestId}`,
      name: person.fullName,
      raised: true,
      at: person.handRaisedAt ? new Date(person.handRaisedAt).toISOString() : null,
    }));
}

/** Fields every in-room client (CRM heartbeat and guest heartbeat) should apply. */
export function roomSync(meeting: any, now = Date.now()) {
  return {
    experience: experienceView(meeting),
    audio: audioView(meeting),
    reactions: recentReactions(meeting, now),
    hands: raisedHands(meeting),
  };
}
