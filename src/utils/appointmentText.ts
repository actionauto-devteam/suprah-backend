import { formatInTimeZone } from 'date-fns-tz';
import { CALENDAR_TZ } from '../constants/calendarTimezone';
import {
  appointmentKindNote,
  appointmentTypeKey,
  appointmentTypeLabel,
  isPhoneAppointmentType,
  isRemoteAppointmentType,
  isTestDriveAppointmentType,
  isVideoWalkaroundType,
} from './appointmentType';

export const BRING_LIST = "Please bring your driver's license and proof of insurance. Trading in? Bring the title and keys.";
const STOP_LINE = 'Reply STOP to opt out.';

export interface AppointmentTextFacts {
  firstName: string;
  visit: string;
  start: Date;
  vehicleName: string;
  vinTail: string;
  moreVehicles: number;
  storeName: string;
  address: string;
  directionsUrl: string | null;
  repFirstName: string;
  remote?: boolean;
  /** Stored appointment type, used for type-specific customer wording. */
  kind?: string;
  /** The appointment's Suprah Meet room link, for video calls (2026-12-11). */
  meetingUrl?: string | null;
}

export function cleanFirstName(value: unknown): string {
  const first = String(value || '').trim().split(/\s+/)[0] || '';
  return first && !/^(unknown|customer|-+)$/i.test(first) ? first : '';
}

export function isRemoteVisit(type: unknown): boolean {
  return isRemoteAppointmentType(type);
}

export function visitLabel(type: unknown): string {
  const key = appointmentTypeKey(type);
  if (key === 'test-drive' || key === 'phone' || key === 'video' || key === 'video-walkaround') {
    return appointmentTypeLabel(type);
  }
  return 'Appointment';
}

export function vinTail(vin: unknown): string {
  const clean = String(vin || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return clean.length >= 6 ? clean.slice(-6) : '';
}

export function whenText(date: Date): string {
  return formatInTimeZone(date, CALENDAR_TZ, "EEE, MMM d 'at' h:mm a");
}

function clockText(date: Date): string {
  return formatInTimeZone(date, CALENDAR_TZ, 'h:mm a');
}

function sameDenverDay(a: Date, b: Date): boolean {
  return formatInTimeZone(a, CALENDAR_TZ, 'yyyy-MM-dd') === formatInTimeZone(b, CALENDAR_TZ, 'yyyy-MM-dd');
}

function lower(visit: string): string {
  return visit.charAt(0).toLowerCase() + visit.slice(1);
}

function vehicleLine(facts: AppointmentTextFacts): string {
  if (!facts.vehicleName) return '';
  const vin = facts.vinTail ? `, VIN ending ${facts.vinTail}` : '';
  const more = facts.moreVehicles > 0 ? ` (+${facts.moreVehicles} more)` : '';
  return `Vehicle: ${facts.vehicleName}${vin}${more}`;
}

function vehicleWords(facts: AppointmentTextFacts): string {
  if (!facts.vehicleName) return '';
  return facts.vinTail ? ` for the ${facts.vehicleName} (VIN ending ${facts.vinTail})` : ` for the ${facts.vehicleName}`;
}

export function placeLines(facts: Pick<AppointmentTextFacts, 'remote' | 'storeName' | 'address' | 'directionsUrl'>): string[] {
  if (facts.remote) return [];
  const where = [facts.storeName, facts.address].filter(Boolean).join(', ');
  return [where ? `Address: ${where}` : '', facts.directionsUrl ? `Directions: ${facts.directionsUrl}` : ''].filter(Boolean);
}

/** A video call's Suprah Meet link (2026-12-11). */
function joinLine(facts: AppointmentTextFacts): string {
  return facts.remote && facts.meetingUrl && !isVideoWalkaroundType(facts.kind) && !isPhoneAppointmentType(facts.kind)
    ? `Video call link: ${facts.meetingUrl}`
    : '';
}

function kindOf(facts: AppointmentTextFacts): string {
  return facts.kind || facts.visit;
}

function kindNote(facts: AppointmentTextFacts): string {
  return appointmentKindNote(kindOf(facts), facts.repFirstName);
}

function agentName(facts: AppointmentTextFacts): string {
  return facts.repFirstName || 'Your sales agent';
}

function lines(parts: string[]): string {
  return parts.filter(Boolean).join('\n');
}

function hello(facts: AppointmentTextFacts): string {
  return facts.firstName ? `Hi ${facts.firstName}, ` : 'Hi, ';
}

function dayWords(facts: AppointmentTextFacts, now: Date): string {
  return sameDenverDay(facts.start, now) ? `today at ${clockText(facts.start)}` : `on ${whenText(facts.start)}`;
}

export function buildBookedText(facts: AppointmentTextFacts, options: { bringList?: boolean } = {}): string {
  return lines([
    facts.firstName ? `You're booked, ${facts.firstName}!` : "You're booked!",
    `${facts.visit}: ${whenText(facts.start)}`,
    kindNote(facts),
    vehicleLine(facts),
    ...placeLines(facts),
    joinLine(facts),
    facts.repFirstName ? `Rep: ${facts.repFirstName}` : '',
    options.bringList && !facts.remote ? BRING_LIST : '',
    `Reply RESCHEDULE or CANCEL to make changes. ${STOP_LINE}`,
  ]);
}

export function buildDayBeforeText(facts: AppointmentTextFacts): string {
  const kind = kindOf(facts);
  if (isPhoneAppointmentType(kind)) {
    return lines([
      `${hello(facts)}reminder: ${agentName(facts)} will call you tomorrow at ${clockText(facts.start)}${vehicleWords(facts)}.`,
      `Reply YES to confirm or RESCHEDULE to change. ${STOP_LINE}`,
    ]);
  }
  if (isVideoWalkaroundType(kind)) {
    return lines([
      `${hello(facts)}reminder: ${agentName(facts)} will send your video walkaround(s) tomorrow at ${clockText(facts.start)}${vehicleWords(facts)}.`,
      `Reply YES to confirm or RESCHEDULE to change. ${STOP_LINE}`,
    ]);
  }
  const visit = isTestDriveAppointmentType(kind) ? 'in-person test drive' : lower(facts.visit);
  const rep = facts.repFirstName ? ` with ${facts.repFirstName}` : '';
  return lines([
    `${hello(facts)}reminder of your ${visit} tomorrow at ${clockText(facts.start)}${rep}${vehicleWords(facts)}.`,
    ...placeLines(facts),
    joinLine(facts),
    `Reply YES to confirm or RESCHEDULE to change. ${STOP_LINE}`,
  ]);
}

export function buildSoonText(facts: AppointmentTextFacts, now = new Date()): string {
  const name = facts.firstName ? `, ${facts.firstName}` : '';
  const kind = kindOf(facts);
  if (isPhoneAppointmentType(kind)) {
    return lines([
      `Hi${name}, ${agentName(facts)} will call you ${dayWords(facts, now)}.`,
      `Reply YES to confirm or RESCHEDULE to change. ${STOP_LINE}`,
    ]);
  }
  if (isVideoWalkaroundType(kind)) {
    return lines([
      `Hi${name}, ${agentName(facts)} will send your video walkaround(s) ${dayWords(facts, now)}.`,
      `Reply YES to confirm or RESCHEDULE to change. ${STOP_LINE}`,
    ]);
  }
  const visit = isTestDriveAppointmentType(kind) ? 'in-person test drive' : lower(facts.visit);
  return lines([
    `See you soon${name}! Your ${visit} is ${dayWords(facts, now)}.`,
    isTestDriveAppointmentType(kind) ? 'This is an in-person test drive at the dealership.' : '',
    ...placeLines(facts),
    joinLine(facts),
    facts.remote ? '' : BRING_LIST,
    `Reply YES to confirm or RESCHEDULE to change. ${STOP_LINE}`,
  ]);
}

export function buildNoShowText(facts: AppointmentTextFacts, sender: string, bookingUrl: string | null, now = new Date()): string {
  const name = facts.firstName ? `Hi ${facts.firstName}, this is ${sender}.` : `Hi, this is ${sender}.`;
  const vehicle = facts.vehicleName ? ` for the ${facts.vehicleName}` : '';
  const when = sameDenverDay(facts.start, now) ? 'today' : `on ${formatInTimeZone(facts.start, CALENDAR_TZ, 'EEE, MMM d')}`;
  const remote = Boolean(facts.remote) || isPhoneAppointmentType(kindOf(facts)) || isVideoWalkaroundType(kindOf(facts));
  const missed = isVideoWalkaroundType(kindOf(facts))
    ? `${name} We noticed we missed sending your video walkaround${vehicle} ${when}.`
    : `${name} We noticed you couldn't make it to your ${lower(facts.visit)}${vehicle} ${when}.`;
  const follow = remote
    ? (bookingUrl
      ? 'Reply RESCHEDULE to pick a new time, or NOT INTERESTED if you no longer want to continue.'
      : "Reply RESCHEDULE and we'll help you pick a new time, or NOT INTERESTED if you no longer want to continue.")
    : (bookingUrl
      ? 'Reply RESCHEDULE to pick a new time, or NOT INTERESTED if you no longer want to come in.'
      : "Reply RESCHEDULE and we'll help you pick a new time, or NOT INTERESTED if you no longer want to come in.");
  return lines([
    missed,
    follow,
    bookingUrl ? `Book a new time here: ${bookingUrl}` : '',
    STOP_LINE,
  ]);
}

export function buildPickNewTimeText(facts: AppointmentTextFacts, bookingUrl: string): string {
  const name = facts.firstName ? `, ${facts.firstName}` : '';
  return `No problem${name}. Pick a new time here: ${bookingUrl}`;
}

export function buildCancelledText(facts: AppointmentTextFacts, bookingUrl: string | null, options: { greet?: boolean } = {}): string {
  const opening = options.greet ? `${hello(facts)}your` : 'Your';
  const next = bookingUrl ? `Want a new time? Book here: ${bookingUrl}` : "Reply to this text anytime if you'd like a new time.";
  return lines([
    `${opening} ${lower(facts.visit)}${vehicleWords(facts)} on ${whenText(facts.start)} has been cancelled.`,
    next,
    options.greet ? STOP_LINE : '',
  ]);
}

export function buildNotInterestedText(facts: AppointmentTextFacts): string {
  const name = facts.firstName ? `, ${facts.firstName}` : '';
  return `Thanks for letting us know${name}. If anything changes, just text us here.`;
}

/** The visit is now somewhere else (2026-12-15). `first`: the customer hadn't been given an address before. */
export function buildPlaceChangeText(facts: AppointmentTextFacts, options: { first?: boolean; newRep?: boolean } = {}): string {
  const visit = `your ${lower(facts.visit)} on ${whenText(facts.start)}`;
  return lines([
    `${hello(facts)}${options.first ? `here is the address for ${visit}.` : `${visit} has a new address.`}`,
    ...placeLines(facts),
    options.newRep && facts.repFirstName ? `${facts.repFirstName} will be helping you now.` : '',
    STOP_LINE,
  ]);
}

export function buildRepChangeText(facts: AppointmentTextFacts): string {
  return lines([
    `${hello(facts)}your ${lower(facts.visit)} on ${whenText(facts.start)} is still on. ${facts.repFirstName} will be helping you now.`,
    STOP_LINE,
  ]);
}
