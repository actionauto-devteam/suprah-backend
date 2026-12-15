import { formatInTimeZone } from 'date-fns-tz';
import { CALENDAR_TZ } from '../constants/calendarTimezone';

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
  /** The appointment's Suprah Meet room link, for video calls (2026-12-11). */
  meetingUrl?: string | null;
}

const REMOTE_VISIT_LABELS = new Map([['phone', 'Phone call'], ['video', 'Video call']]);

export function cleanFirstName(value: unknown): string {
  const first = String(value || '').trim().split(/\s+/)[0] || '';
  return first && !/^(unknown|customer|-+)$/i.test(first) ? first : '';
}

export function isRemoteVisit(type: unknown): boolean {
  return REMOTE_VISIT_LABELS.has(String(type || '').toLowerCase());
}

export function visitLabel(type: unknown): string {
  const key = String(type || '').toLowerCase();
  return key === 'test-drive' ? 'Test drive' : REMOTE_VISIT_LABELS.get(key) || 'Appointment';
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
  return facts.remote && facts.meetingUrl ? `Video call link: ${facts.meetingUrl}` : '';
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
    vehicleLine(facts),
    ...placeLines(facts),
    joinLine(facts),
    facts.repFirstName ? `Rep: ${facts.repFirstName}` : '',
    options.bringList && !facts.remote ? BRING_LIST : '',
    `Reply RESCHEDULE or CANCEL to make changes. ${STOP_LINE}`,
  ]);
}

export function buildDayBeforeText(facts: AppointmentTextFacts): string {
  const rep = facts.repFirstName ? ` with ${facts.repFirstName}` : '';
  return lines([
    `${hello(facts)}reminder of your ${lower(facts.visit)} tomorrow at ${clockText(facts.start)}${rep}${vehicleWords(facts)}.`,
    ...placeLines(facts),
    joinLine(facts),
    `Reply YES to confirm or RESCHEDULE to change. ${STOP_LINE}`,
  ]);
}

export function buildSoonText(facts: AppointmentTextFacts, now = new Date()): string {
  const name = facts.firstName ? `, ${facts.firstName}` : '';
  return lines([
    `See you soon${name}! Your ${lower(facts.visit)} is ${dayWords(facts, now)}.`,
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
  return lines([
    `${name} We noticed you couldn't make it to your ${lower(facts.visit)}${vehicle} ${when}.`,
    bookingUrl
      ? 'Reply RESCHEDULE to pick a new time, or NOT INTERESTED if you no longer want to come in.'
      : "Reply RESCHEDULE and we'll help you pick a new time, or NOT INTERESTED if you no longer want to come in.",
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
