import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import CrmLocation from '../models/CrmLocation.model';
import CrmBookingSettings from '../models/CrmBookingSettings.model';
import Appointment from '../models/Appointment.model';
import CustomerFeedback from '../models/CustomerFeedback.model';
import DealershipPhoneNumber from '../models/DealershipPhoneNumber.model';
import WebChatMessage from '../models/WebChatMessage.model';
import LeadHandlingEvent from '../models/LeadHandlingEvent.model';
import SmsCampaignRecipient from '../models/SmsCampaignRecipient.model';
import LeaderboardSettings from '../models/LeaderboardSettings.model';
import { CallLog, CommunicationMessage } from '../models/communication.model';
import { LEAD_STATUS_CATEGORIES, countedLeadFilter, isNonCustomerLeadStatus } from '../constants/leadStatus';
import { isGenuineDemoLead } from '../constants/leadSource';
import { COMPANY_TZ, addDaysToDateStr, isValidTimeZone, zoneDateStr, zoneDayRange } from '../utils/companyTimezone';
import { normalizeLocationKey } from '../utils/locationKey';
import { storeForLabel } from '../utils/leadStore';
import { creditOwnerId, leadSoldCreditShares } from '../utils/soldCredit';
import { ApiError } from '../utils/ApiError';
import { mergeStoredScoringWeights, normalizeScoringWeights } from './leaderboard/performanceWeights';
import { ScoringWeights } from './leaderboard/performanceTypes';

export type BoardTab = 'employees' | 'locations';
export type MetricFormat = 'count' | 'duration' | 'rating' | 'money' | 'credit';
export type MetricKey =
  | 'new_leads'
  | 'first_response_time'
  | 'total_conversations'
  | 'calls_answered'
  | 'calls_made'
  | 'review_invites'
  | 'total_reviews'
  | 'average_review_rating'
  | 'amount_processed'
  | 'amount_requested'
  | 'invoices_sent'
  | 'invoices_paid'
  | 'cars_sold';

export interface BoardMetric {
  key: MetricKey;
  group: 'Inbox' | 'Calls' | 'Reviews' | 'Payments' | 'Sales';
  label: string;
  unit: [string, string];
  format: MetricFormat;
  better: 'high' | 'low';
  tabs: BoardTab[];
  ready: boolean;
  hint?: string;
}

const BOTH: BoardTab[] = ['employees', 'locations'];

export const METRIC_CATALOG: BoardMetric[] = [
  { key: 'new_leads', group: 'Inbox', label: 'New Leads', unit: ['lead received', 'leads received'], format: 'count', better: 'high', tabs: ['locations'], ready: true },
  { key: 'first_response_time', group: 'Inbox', label: 'First Response Time', unit: ['response', 'responses'], format: 'duration', better: 'low', tabs: BOTH, ready: false },
  { key: 'total_conversations', group: 'Inbox', label: 'Total Conversations', unit: ['conversation', 'conversations'], format: 'count', better: 'high', tabs: BOTH, ready: true },
  { key: 'calls_answered', group: 'Calls', label: 'Total Calls Answered', unit: ['call answered', 'calls answered'], format: 'count', better: 'high', tabs: BOTH, ready: true },
  { key: 'calls_made', group: 'Calls', label: 'Total Calls Made', unit: ['call made', 'calls made'], format: 'count', better: 'high', tabs: BOTH, ready: true },
  { key: 'review_invites', group: 'Reviews', label: 'Review Invites', unit: ['invite sent', 'invites sent'], format: 'count', better: 'high', tabs: BOTH, ready: true },
  { key: 'total_reviews', group: 'Reviews', label: 'Total Reviews', unit: ['review', 'reviews'], format: 'count', better: 'high', tabs: BOTH, ready: true, hint: "Star ratings from Suprah's feedback page" },
  { key: 'average_review_rating', group: 'Reviews', label: 'Average Review Rating', unit: ['rating', 'ratings'], format: 'rating', better: 'high', tabs: BOTH, ready: true, hint: "Star ratings from Suprah's feedback page" },
  { key: 'amount_processed', group: 'Payments', label: 'Amount Processed', unit: ['processed', 'processed'], format: 'money', better: 'high', tabs: ['locations'], ready: false },
  { key: 'amount_requested', group: 'Payments', label: 'Amount Requested', unit: ['requested', 'requested'], format: 'money', better: 'high', tabs: ['locations'], ready: false },
  { key: 'invoices_sent', group: 'Payments', label: 'Invoices Sent', unit: ['invoice sent', 'invoices sent'], format: 'count', better: 'high', tabs: ['locations'], ready: false },
  { key: 'invoices_paid', group: 'Payments', label: 'Invoices Paid', unit: ['invoice paid', 'invoices paid'], format: 'count', better: 'high', tabs: ['locations'], ready: false },
  { key: 'cars_sold', group: 'Sales', label: 'Cars Sold', unit: ['car sold', 'cars sold'], format: 'credit', better: 'high', tabs: BOTH, ready: true, hint: 'A split deal counts half for each rep' },
];

export const READY_METRICS = METRIC_CATALOG.filter((metric) => metric.ready);

export const DEFAULT_COLUMNS: Record<BoardTab, MetricKey[]> = {
  employees: ['total_conversations', 'review_invites', 'total_reviews', 'cars_sold'],
  locations: ['new_leads', 'review_invites', 'total_reviews', 'cars_sold'],
};

export const BOARD_PERIODS = ['today', 'yesterday', 'week_to_date', 'last_week', 'month_to_date', 'last_30_days', 'last_month', 'year_to_date', 'last_year', 'last_12_months', 'custom'] as const;
export type BoardPeriodPreset = (typeof BOARD_PERIODS)[number];

const PERIOD_LABELS: Record<BoardPeriodPreset, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  week_to_date: 'Week to Date',
  last_week: 'Last Week',
  month_to_date: 'Month to Date',
  last_30_days: 'Last 30 Days',
  last_month: 'Last Month',
  year_to_date: 'Year to Date',
  last_year: 'Last Year',
  last_12_months: 'Last 12 Months',
  custom: 'Custom',
};

const MAX_RANGE_DAYS = 366;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STAFF_ID = /^[0-9a-f]{24}$/i;
const STAFF_ROLES = ['employee', 'admin', 'super_admin'];
const SOLD_STATUSES = LEAD_STATUS_CATEGORIES.Sold;
const CAMPAIGN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const LIVE_CACHE_MS = 60 * 1000;
const ENDED_CACHE_MS = 10 * 60 * 1000;
const LEAD_CHUNK = 5000;
export const UNKNOWN_LOCATION = { id: 'unknown', name: 'Unknown Location' };

export interface BoardPeriod {
  preset: BoardPeriodPreset;
  label: string;
  from: string;
  to: string;
  days: number;
  timezone: string;
  start: Date;
  end: Date;
  includesToday: boolean;
}

export interface BoardRow {
  id: string;
  name: string;
  subtitle: string;
  avatar: string;
  former: boolean;
  values: Record<string, number | null>;
}

export interface BoardResult {
  tab: BoardTab;
  period: Omit<BoardPeriod, 'start' | 'end' | 'includesToday'>;
  metrics: MetricKey[];
  rows: BoardRow[];
  unknown: { values: Record<string, number | null> } | null;
  totals: Record<string, number | null>;
  generatedAt: string;
}

export interface BoardSettingsView {
  timezone: string;
  columns: Record<BoardTab, MetricKey[]>;
  catalog: BoardMetric[];
  scoringWeights: ScoringWeights;
  updatedBy: { name?: string } | null;
  updatedAt: Date | null;
}

const metricOf = (key: string): BoardMetric | undefined => METRIC_CATALOG.find((metric) => metric.key === key);

function orgVariants(orgId: string): any[] {
  return mongoose.isValidObjectId(orgId) ? [orgId, new mongoose.Types.ObjectId(orgId)] : [orgId];
}

function staffOnly(field: string) {
  return { $or: [{ [field]: { $type: 'objectId' } }, { [field]: { $regex: STAFF_ID } }] };
}

function cleanColumns(list: unknown, tab: BoardTab): MetricKey[] | null {
  if (!Array.isArray(list)) return null;
  const keys = Array.from(new Set(list.map(String))).filter((key) => {
    const metric = metricOf(key);
    return Boolean(metric && metric.ready && metric.tabs.includes(tab));
  }) as MetricKey[];
  return keys.length ? keys : null;
}

export async function getBoardSettings(orgId: string): Promise<BoardSettingsView> {
  const doc: any = await LeaderboardSettings.findOne({ organizationId: orgId }).lean();
  return {
    timezone: isValidTimeZone(doc?.timezone) ? doc.timezone : COMPANY_TZ,
    columns: {
      employees: cleanColumns(doc?.columns?.employees, 'employees') || DEFAULT_COLUMNS.employees,
      locations: cleanColumns(doc?.columns?.locations, 'locations') || DEFAULT_COLUMNS.locations,
    },
    catalog: READY_METRICS,
    scoringWeights: mergeStoredScoringWeights(doc?.scoringWeights),
    updatedBy: doc?.updatedBy?.name ? { name: doc.updatedBy.name } : null,
    updatedAt: doc?.updatedAt || null,
  };
}

function validateTabColumns(list: unknown, tab: BoardTab): MetricKey[] {
  if (!Array.isArray(list) || list.some((key) => typeof key !== 'string')) throw new ApiError(400, 'Pick the metrics from the list');
  const keys = Array.from(new Set(list as string[]));
  if (!keys.length) throw new ApiError(400, 'Keep at least one metric on each tab');
  for (const key of keys) {
    const metric = metricOf(key);
    if (!metric) throw new ApiError(400, 'Pick the metrics from the list');
    if (!metric.ready) throw new ApiError(400, `${metric.label} is not available yet`);
    if (!metric.tabs.includes(tab)) throw new ApiError(400, `${metric.label} can't be shown on the ${tab === 'employees' ? 'Employees' : 'Locations'} tab`);
  }
  return keys as MetricKey[];
}

export async function saveBoardSettings(
  orgId: string,
  input: { columns?: unknown; timezone?: unknown; scoringWeights?: unknown },
  actor: { id: string; kind: 'crm' | 'main'; name: string },
): Promise<BoardSettingsView> {
  const set: Record<string, unknown> = {};
  if (input.columns !== undefined) {
    if (!input.columns || typeof input.columns !== 'object' || Array.isArray(input.columns)) throw new ApiError(400, 'Pick the metrics from the list');
    const columns = input.columns as Record<string, unknown>;
    if (columns.employees === undefined && columns.locations === undefined) throw new ApiError(400, 'Pick the metrics from the list');
    if (columns.employees !== undefined) set['columns.employees'] = validateTabColumns(columns.employees, 'employees');
    if (columns.locations !== undefined) set['columns.locations'] = validateTabColumns(columns.locations, 'locations');
  }
  if (input.timezone !== undefined) {
    if (!isValidTimeZone(input.timezone)) throw new ApiError(400, 'Pick a time zone from the list');
    set.timezone = input.timezone;
  }
  if (input.scoringWeights !== undefined) {
    set.scoringWeights = normalizeScoringWeights(input.scoringWeights);
  }
  if (!Object.keys(set).length) throw new ApiError(400, 'Nothing to save');
  await LeaderboardSettings.findOneAndUpdate(
    { organizationId: orgId },
    { $set: { ...set, updatedBy: { id: actor.id, kind: actor.kind, name: actor.name.slice(0, 120) } }, $setOnInsert: { organizationId: orgId } },
    { upsert: true, new: true },
  );
  clearBoardCache(orgId);
  return getBoardSettings(orgId);
}

function weekdayIndex(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
}

function mondayOf(dateStr: string): string {
  return addDaysToDateStr(dateStr, -((weekdayIndex(dateStr) + 6) % 7));
}

function daysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86400000) + 1;
}

function shortDate(dateStr: string): string {
  return new Date(`${dateStr}T12:00:00.000Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function validDateStr(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function resolveBoardPeriod(input: { period?: unknown; from?: unknown; to?: unknown }, timeZone: string, now: Date = new Date()): BoardPeriod {
  const raw = String(input.period || 'week_to_date');
  if (!(BOARD_PERIODS as readonly string[]).includes(raw)) throw new ApiError(400, 'Unknown period');
  const preset = raw as BoardPeriodPreset;
  const today = zoneDateStr(now, timeZone);
  const year = Number(today.slice(0, 4));
  const firstOfMonth = `${today.slice(0, 8)}01`;
  let fromDate = today;
  let toDate = today;
  if (preset === 'yesterday') {
    fromDate = addDaysToDateStr(today, -1);
    toDate = fromDate;
  } else if (preset === 'week_to_date') {
    fromDate = mondayOf(today);
  } else if (preset === 'last_week') {
    fromDate = addDaysToDateStr(mondayOf(today), -7);
    toDate = addDaysToDateStr(fromDate, 6);
  } else if (preset === 'month_to_date') {
    fromDate = firstOfMonth;
  } else if (preset === 'last_30_days') {
    fromDate = addDaysToDateStr(today, -29);
  } else if (preset === 'last_month') {
    toDate = addDaysToDateStr(firstOfMonth, -1);
    fromDate = `${toDate.slice(0, 8)}01`;
  } else if (preset === 'year_to_date') {
    fromDate = `${year}-01-01`;
  } else if (preset === 'last_year') {
    fromDate = `${year - 1}-01-01`;
    toDate = `${year - 1}-12-31`;
  } else if (preset === 'last_12_months') {
    const sameDayLastYear = new Date(Date.UTC(year - 1, Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)))).toISOString().slice(0, 10);
    fromDate = addDaysToDateStr(sameDayLastYear, 1);
  } else if (preset === 'custom') {
    fromDate = String(input.from || '');
    toDate = String(input.to || '');
    if (!validDateStr(fromDate) || !validDateStr(toDate)) throw new ApiError(400, 'Pick a start and end date');
    if (fromDate > toDate) throw new ApiError(400, 'The start date must be before the end date');
    if (toDate > today) throw new ApiError(400, 'The end date cannot be in the future');
    if (daysBetween(fromDate, toDate) > MAX_RANGE_DAYS) throw new ApiError(400, 'Pick a range of one year or less');
  }
  const days = daysBetween(fromDate, toDate);
  return {
    preset,
    label: `${PERIOD_LABELS[preset]} (${fromDate === toDate ? shortDate(fromDate) : `${shortDate(fromDate)} - ${shortDate(toDate)}`})`,
    from: fromDate,
    to: toDate,
    days,
    timezone: timeZone,
    start: zoneDayRange(fromDate, timeZone).start,
    end: zoneDayRange(toDate, timeZone).end,
    includesToday: toDate >= today,
  };
}

interface BoardPerson {
  key: string;
  ids: string[];
  name: string;
  title: string;
  avatar: string;
  active: boolean;
  assistant: boolean;
}

interface PeopleIndex {
  people: Map<string, BoardPerson>;
  idToKey: Map<string, string>;
}

const emailKey = (value: unknown): string => String(value || '').trim().toLowerCase();

async function loadBoardPeople(orgId: string): Promise<PeopleIndex> {
  const orgObjectId = new mongoose.Types.ObjectId(orgId);
  const [users, crmUsers] = await Promise.all([
    User.find({ organizationId: orgObjectId, role: { $in: STAFF_ROLES } }).select('name email avatar isActive personalInfo.jobTitle').lean(),
    CrmUser.find({ organizationId: orgObjectId, isSystem: { $ne: true } }).select('fullName email avatar isActive isOffboarded department isAssistant').lean(),
  ]);
  const assistantKeys = new Set((crmUsers as any[]).filter((crm) => crm.isAssistant === true).map((crm) => emailKey(crm.email)).filter(Boolean));
  const people = new Map<string, BoardPerson>();
  const idToKey = new Map<string, string>();
  for (const user of users as any[]) {
    const id = String(user._id);
    const key = emailKey(user.email) || `user:${id}`;
    idToKey.set(id, key);
    const existing = people.get(key);
    if (existing) {
      existing.ids.push(id);
      continue;
    }
    people.set(key, {
      key,
      ids: [id],
      name: String(user.name || user.email || 'Team member').trim(),
      title: String(user.personalInfo?.jobTitle || '').trim(),
      avatar: String(user.avatar || ''),
      active: user.isActive !== false,
      assistant: assistantKeys.has(key),
    });
  }
  for (const crm of crmUsers as any[]) {
    const id = String(crm._id);
    const key = emailKey(crm.email) || `crm:${id}`;
    idToKey.set(id, key);
    const active = crm.isActive !== false && crm.isOffboarded !== true;
    const existing = people.get(key);
    if (existing) {
      existing.ids.push(id);
      if (!existing.title) existing.title = String(crm.department || '').trim();
      if (!existing.avatar) existing.avatar = String(crm.avatar || '');
      existing.active = existing.active && active;
      continue;
    }
    people.set(key, {
      key,
      ids: [id],
      name: String(crm.fullName || crm.email || 'Team member').trim(),
      title: String(crm.department || '').trim(),
      avatar: String(crm.avatar || ''),
      active,
      assistant: assistantKeys.has(key),
    });
  }
  return { people, idToKey };
}

function personKey(index: PeopleIndex, id: unknown, email?: unknown): string | null {
  const byId = index.idToKey.get(String(id || ''));
  if (byId) return byId;
  const byEmail = emailKey(email);
  return byEmail && index.people.has(byEmail) ? byEmail : null;
}

function repKey(index: PeopleIndex, id: unknown, email?: unknown): string | null {
  const key = personKey(index, id, email);
  return key && !index.people.get(key)?.assistant ? key : null;
}

interface BoardStore {
  code: string;
  name: string;
  address: string;
  keys: string[];
}

async function loadStores(orgId: string): Promise<BoardStore[]> {
  const [locations, booking] = await Promise.all([
    CrmLocation.find({ organizationId: String(orgId), status: 'active' }).select('code name aliasKeys').sort({ name: 1, _id: 1 }).lean(),
    CrmBookingSettings.findOne({ organizationId: String(orgId) }).select('stores').lean(),
  ]);
  const addresses = new Map(((booking as any)?.stores || []).map((store: any) => [String(store.code || '').toLowerCase(), String(store.address || '').trim()]));
  return (locations as any[]).map((location) => ({
    code: String(location.code || '').toLowerCase(),
    name: String(location.name || '').trim(),
    address: (addresses.get(String(location.code || '').toLowerCase()) as string) || '',
    keys: Array.from(new Set([normalizeLocationKey(location.name), normalizeLocationKey(location.code), ...((location.aliasKeys || []) as string[])].filter(Boolean))),
  }));
}

function storeCodeForLabel(stores: BoardStore[], label: unknown): string | null {
  const name = storeForLabel(stores.map((store) => ({ name: store.name, keys: store.keys })), label);
  return name ? stores.find((store) => store.name === name)?.code || null : null;
}

function storeCodeForCode(stores: BoardStore[], code: unknown): string | null {
  const value = String(code || '').trim().toLowerCase();
  return value && stores.some((store) => store.code === value) ? value : null;
}

interface LeadInfo {
  _id: string;
  status: string;
  source: string;
  phone: string;
  location: string;
  assignedTo: unknown;
  splitRep: unknown;
  soldCredit: unknown;
  combinedInto: string | null;
}

async function loadLeadInfo(orgId: string, ids: string[]): Promise<Map<string, LeadInfo>> {
  const byId = new Map<string, LeadInfo>();
  const orgObjectId = new mongoose.Types.ObjectId(orgId);
  let pending = Array.from(new Set(ids.filter((id) => mongoose.isValidObjectId(id))));
  for (let hop = 0; hop < 2 && pending.length; hop += 1) {
    const next: string[] = [];
    for (let i = 0; i < pending.length; i += LEAD_CHUNK) {
      const docs = await Lead.find({ _id: { $in: pending.slice(i, i + LEAD_CHUNK) }, organizationId: orgObjectId })
        .select('status source phone location assignedTo splitRep soldCredit combinedInto')
        .lean();
      for (const doc of docs as any[]) {
        const info: LeadInfo = {
          _id: String(doc._id),
          status: String(doc.status || ''),
          source: String(doc.source || ''),
          phone: String(doc.phone || ''),
          location: String(doc.location || ''),
          assignedTo: doc.assignedTo || null,
          splitRep: doc.splitRep || null,
          soldCredit: doc.soldCredit || null,
          combinedInto: doc.combinedInto?.leadId ? String(doc.combinedInto.leadId) : null,
        };
        byId.set(info._id, info);
        if (info.combinedInto && !byId.has(info.combinedInto)) next.push(info.combinedInto);
      }
    }
    pending = Array.from(new Set(next));
  }
  return byId;
}

function countedLead(byId: Map<string, LeadInfo>, id: unknown): LeadInfo | null {
  let lead = byId.get(String(id || ''));
  if (lead?.combinedInto) lead = byId.get(lead.combinedInto);
  if (!lead || lead.combinedInto || isNonCustomerLeadStatus(lead.status)) return null;
  if (isGenuineDemoLead(lead.source, lead.phone)) return null;
  return lead;
}

type Tally = Map<string, number>;

interface GroupResult {
  people: Record<string, Tally>;
  stores: Record<string, Tally>;
  teamTotals: Record<string, number | null>;
  storeTotals: Record<string, number | null>;
  ratings?: { people: Map<string, number[]>; stores: Map<string, number[]> };
}

const add = (tally: Tally, key: string, amount = 1) => tally.set(key, (tally.get(key) || 0) + amount);

async function loadConversations(orgId: string, start: Date, end: Date, index: PeopleIndex, stores: BoardStore[]): Promise<GroupResult> {
  const orgIds = orgVariants(orgId);
  const range = { $gte: start, $lt: end };
  const [campaignIds, lines] = await Promise.all([
    SmsCampaignRecipient.distinct('providerMessageId', {
      organizationId: orgId,
      sentAt: { $gte: new Date(start.getTime() - CAMPAIGN_LOOKBACK_MS), $lte: end },
      providerMessageId: { $exists: true, $nin: [null, ''] },
    }).maxTimeMS(20000),
    DealershipPhoneNumber.find({ organizationId: new mongoose.Types.ObjectId(orgId), kind: 'location' }).select('number location').lean(),
  ]);
  const skipIds = (campaignIds as unknown[]).map(String);
  const lastTen = (value: unknown) => String(value || '').replace(/\D/g, '').slice(-10);
  const lineStore = new Map<string, string>();
  for (const line of lines as any[]) {
    const code = storeCodeForLabel(stores, line.location);
    const digits = lastTen(line.number);
    if (code && digits.length === 10) lineStore.set(digits, code);
  }
  const [texts, chats, emails] = await Promise.all([
    CommunicationMessage.aggregate([
      {
        $match: {
          orgId: { $in: orgIds },
          direction: 'outbound',
          createdAt: range,
          status: { $ne: 'failed' },
          ...staffOnly('sentBy.userId'),
          ...(skipIds.length ? { providerMessageId: { $nin: skipIds } } : {}),
        },
      },
      { $group: { _id: { user: { $toString: '$sentBy.userId' }, email: '$sentBy.email', lead: '$leadId', to: '$to', from: '$from' } } },
    ]).option({ maxTimeMS: 20000 }),
    WebChatMessage.aggregate([
      { $match: { organizationId: { $in: orgIds.map(String) }, direction: 'outbound', createdAt: range, aiDispatchPending: { $ne: true }, ...staffOnly('sentBy.userId') } },
      { $group: { _id: { user: { $toString: '$sentBy.userId' }, lead: '$leadId', session: '$sessionId' } } },
    ]).option({ maxTimeMS: 20000 }),
    LeadHandlingEvent.aggregate([
      { $match: { organizationId: orgId, action: 'email_sent', at: range, ...staffOnly('actor.userId') } },
      { $group: { _id: { user: { $toString: '$actor.userId' }, lead: '$leadId' } } },
    ]).option({ maxTimeMS: 20000 }),
  ]);
  const leadIds = [...texts, ...chats, ...emails].map((row: any) => (row._id?.lead ? String(row._id.lead) : '')).filter(Boolean);
  const leads = await loadLeadInfo(orgId, leadIds);
  const peopleSets = new Map<string, Set<string>>();
  const storeSets = new Map<string, Set<string>>();
  const team = new Set<string>();
  const everyStore = new Set<string>();
  const note = (personId: string, email: unknown, customer: string | null, lead: LeadInfo | null, lineCode: string | null = null) => {
    if (!customer) return;
    const key = repKey(index, personId, email);
    if (key) {
      if (!peopleSets.has(key)) peopleSets.set(key, new Set());
      peopleSets.get(key)!.add(customer);
      team.add(customer);
    }
    const store = (lead && storeCodeForLabel(stores, lead.location)) || lineCode || UNKNOWN_LOCATION.id;
    if (!storeSets.has(store)) storeSets.set(store, new Set());
    storeSets.get(store)!.add(customer);
    everyStore.add(customer);
  };
  for (const row of texts as any[]) {
    const lineCode = lineStore.get(lastTen(row._id?.from)) || null;
    if (row._id?.lead) {
      const lead = countedLead(leads, row._id.lead);
      note(row._id.user, row._id.email, lead ? `lead:${lead._id}` : null, lead, lineCode);
    } else {
      const phone = lastTen(row._id?.to);
      note(row._id?.user, row._id?.email, phone.length === 10 ? `phone:${phone}` : null, null, lineCode);
    }
  }
  for (const row of chats as any[]) {
    const lead = row._id?.lead ? countedLead(leads, row._id.lead) : null;
    note(row._id?.user, null, lead ? `lead:${lead._id}` : row._id?.lead ? null : row._id?.session ? `chat:${row._id.session}` : null, lead);
  }
  for (const row of emails as any[]) {
    const lead = countedLead(leads, row._id?.lead);
    note(row._id?.user, null, lead ? `lead:${lead._id}` : null, lead);
  }
  const people: Tally = new Map();
  for (const [key, set] of peopleSets) people.set(key, set.size);
  const storeTally: Tally = new Map();
  for (const [key, set] of storeSets) storeTally.set(key, set.size);
  return {
    people: { total_conversations: people },
    stores: { total_conversations: storeTally },
    teamTotals: { total_conversations: team.size },
    storeTotals: { total_conversations: everyStore.size },
  };
}

async function loadCalls(orgId: string, start: Date, end: Date, index: PeopleIndex, stores: BoardStore[]): Promise<GroupResult> {
  const rows: any[] = await CallLog.aggregate([
    { $match: { orgId: { $in: orgVariants(orgId) }, createdAt: { $gte: start, $lt: end }, direction: { $in: ['inbound', 'outbound'] } } },
    {
      $group: {
        _id: {
          direction: '$direction',
          answered: { $ne: [{ $ifNull: ['$answeredAt', null] }, null] },
          answeredBy: { $toString: '$answeredBy.userId' },
          placedBy: { $toString: '$placedBy.userId' },
          location: '$locationCode',
          lead: '$leadId',
        },
        count: { $sum: 1 },
      },
    },
  ]).option({ maxTimeMS: 20000 });
  const leads = await loadLeadInfo(orgId, rows.map((row) => (row._id?.lead ? String(row._id.lead) : '')).filter(Boolean));
  const answered: Tally = new Map();
  const made: Tally = new Map();
  const storeAnswered: Tally = new Map();
  const storeMade: Tally = new Map();
  let teamAnswered = 0;
  let teamMade = 0;
  let allAnswered = 0;
  let allMade = 0;
  for (const row of rows) {
    const id = row._id || {};
    const lead = id.lead ? leads.get(String(id.lead)) : null;
    const store = storeCodeForCode(stores, id.location) || (lead && storeCodeForLabel(stores, lead.location)) || UNKNOWN_LOCATION.id;
    if (id.direction === 'inbound') {
      if (!id.answered) continue;
      allAnswered += row.count;
      add(storeAnswered, store, row.count);
      const key = STAFF_ID.test(String(id.answeredBy || '')) ? repKey(index, id.answeredBy) : null;
      if (key) {
        add(answered, key, row.count);
        teamAnswered += row.count;
      }
    } else {
      const key = STAFF_ID.test(String(id.placedBy || '')) ? repKey(index, id.placedBy) : null;
      if (!key && !STAFF_ID.test(String(id.placedBy || ''))) continue;
      allMade += row.count;
      add(storeMade, store, row.count);
      if (key) {
        add(made, key, row.count);
        teamMade += row.count;
      }
    }
  }
  return {
    people: { calls_answered: answered, calls_made: made },
    stores: { calls_answered: storeAnswered, calls_made: storeMade },
    teamTotals: { calls_answered: teamAnswered, calls_made: teamMade },
    storeTotals: { calls_answered: allAnswered, calls_made: allMade },
  };
}

async function loadReviews(orgId: string, start: Date, end: Date, index: PeopleIndex, stores: BoardStore[]): Promise<GroupResult> {
  const range = { $gte: start, $lt: end };
  const [invites, answers] = await Promise.all([
    CustomerFeedback.find({ organizationId: orgId, createdAt: range }).select('leadId appointmentId').lean(),
    CustomerFeedback.find({ organizationId: orgId, status: 'answered', answeredAt: range, rating: { $ne: null } }).select('leadId appointmentId rating').lean(),
  ]);
  const all = [...(invites as any[]), ...(answers as any[])];
  const appointmentIds = Array.from(new Set(all.map((row) => (row.appointmentId ? String(row.appointmentId) : '')).filter(Boolean)));
  const appointments = new Map<string, any>();
  for (let i = 0; i < appointmentIds.length; i += LEAD_CHUNK) {
    const docs = await Appointment.find({ _id: { $in: appointmentIds.slice(i, i + LEAD_CHUNK) }, organizationId: { $in: orgVariants(orgId).map(String) } })
      .select('salesperson location leadId')
      .lean();
    for (const doc of docs as any[]) appointments.set(String(doc._id), doc);
  }
  const leadIds = all.flatMap((row) => [row.leadId, appointments.get(String(row.appointmentId || ''))?.leadId]).filter(Boolean).map(String);
  const leads = await loadLeadInfo(orgId, leadIds);
  const placeOf = (row: any) => {
    const appointment = row.appointmentId ? appointments.get(String(row.appointmentId)) : null;
    const lead = leads.get(String(row.leadId || appointment?.leadId || '')) || null;
    const ownerId = lead ? creditOwnerId(lead, SOLD_STATUSES) : '';
    const person = (appointment?.salesperson?.crmUserId && personKey(index, appointment.salesperson.crmUserId))
      || (appointment?.salesperson?.userId && personKey(index, appointment.salesperson.userId))
      || (ownerId ? personKey(index, ownerId) : null);
    const store = (lead && storeCodeForLabel(stores, lead.location)) || (appointment?.location && storeCodeForLabel(stores, appointment.location)) || UNKNOWN_LOCATION.id;
    return { person, store };
  };
  const invited: Tally = new Map();
  const storeInvited: Tally = new Map();
  let teamInvited = 0;
  for (const row of invites as any[]) {
    const { person, store } = placeOf(row);
    add(storeInvited, store);
    if (person) {
      add(invited, person);
      teamInvited += 1;
    }
  }
  const reviewed: Tally = new Map();
  const storeReviewed: Tally = new Map();
  const peopleRatings = new Map<string, number[]>();
  const storeRatings = new Map<string, number[]>();
  const teamRatings: number[] = [];
  const allRatings: number[] = [];
  for (const row of answers as any[]) {
    const rating = Number(row.rating);
    if (!Number.isFinite(rating)) continue;
    const { person, store } = placeOf(row);
    add(storeReviewed, store);
    if (!storeRatings.has(store)) storeRatings.set(store, []);
    storeRatings.get(store)!.push(rating);
    allRatings.push(rating);
    if (person) {
      add(reviewed, person);
      if (!peopleRatings.has(person)) peopleRatings.set(person, []);
      peopleRatings.get(person)!.push(rating);
      teamRatings.push(rating);
    }
  }
  const average = (list: number[]) => (list.length ? Math.round((list.reduce((sum, value) => sum + value, 0) / list.length) * 10) / 10 : null);
  const averageTally = (source: Map<string, number[]>): Tally => {
    const result: Tally = new Map();
    for (const [key, list] of source) result.set(key, average(list) as number);
    return result;
  };
  return {
    people: { review_invites: invited, total_reviews: reviewed, average_review_rating: averageTally(peopleRatings) },
    stores: { review_invites: storeInvited, total_reviews: storeReviewed, average_review_rating: averageTally(storeRatings) },
    teamTotals: { review_invites: teamInvited, total_reviews: teamRatings.length, average_review_rating: average(teamRatings) },
    storeTotals: { review_invites: (invites as any[]).length, total_reviews: allRatings.length, average_review_rating: average(allRatings) },
  };
}

async function loadSales(orgId: string, start: Date, end: Date, index: PeopleIndex, stores: BoardStore[]): Promise<GroupResult> {
  const docs: any[] = await Lead.find({
    organizationId: new mongoose.Types.ObjectId(orgId),
    statusHistory: { $elemMatch: { to: { $in: SOLD_STATUSES }, changedAt: { $gte: start, $lt: end } } },
  })
    .select('status source phone location assignedTo splitRep onlineRep soldCredit combinedInto statusHistory')
    .lean();
  const credit: Tally = new Map();
  const storeSold: Tally = new Map();
  let teamCredit = 0;
  let allSold = 0;
  for (const lead of docs) {
    if (lead.combinedInto?.leadId || !SOLD_STATUSES.includes(String(lead.status || ''))) continue;
    if (isGenuineDemoLead(lead.source, lead.phone)) continue;
    const firstSold = (lead.statusHistory || [])
      .filter((entry: any) => SOLD_STATUSES.includes(entry?.to) && entry?.changedAt)
      .sort((a: any, b: any) => new Date(a.changedAt).getTime() - new Date(b.changedAt).getTime())[0];
    if (!firstSold) continue;
    const soldAt = new Date(firstSold.changedAt);
    if (soldAt < start || soldAt >= end) continue;
    allSold += 1;
    add(storeSold, storeCodeForLabel(stores, lead.location) || UNKNOWN_LOCATION.id);
    const shares = leadSoldCreditShares(lead);
    const credits = shares.length ? shares : firstSold.changedBy ? [{ userId: String(firstSold.changedBy), credit: 1 }] : [];
    const onlineKey = lead.onlineRep ? personKey(index, lead.onlineRep) : null;
    for (const share of credits) {
      const key = shares.length ? personKey(index, share.userId) : repKey(index, share.userId);
      if (!key || (!shares.length && key === onlineKey)) continue;
      add(credit, key, share.credit);
      teamCredit += share.credit;
    }
  }
  return {
    people: { cars_sold: credit },
    stores: { cars_sold: storeSold },
    teamTotals: { cars_sold: teamCredit },
    storeTotals: { cars_sold: allSold },
  };
}

async function loadNewLeads(orgId: string, start: Date, end: Date, stores: BoardStore[]): Promise<GroupResult> {
  const docs: any[] = await Lead.find({ organizationId: new mongoose.Types.ObjectId(orgId), createdAt: { $gte: start, $lt: end }, ...countedLeadFilter() })
    .select('location source phone')
    .lean();
  const storeLeads: Tally = new Map();
  let all = 0;
  for (const lead of docs) {
    if (isGenuineDemoLead(lead.source, lead.phone)) continue;
    all += 1;
    add(storeLeads, storeCodeForLabel(stores, lead.location) || UNKNOWN_LOCATION.id);
  }
  return { people: {}, stores: { new_leads: storeLeads }, teamTotals: {}, storeTotals: { new_leads: all } };
}

const GROUP_OF: Record<string, 'inbox' | 'calls' | 'reviews' | 'sales' | 'leads'> = {
  new_leads: 'leads',
  total_conversations: 'inbox',
  calls_answered: 'calls',
  calls_made: 'calls',
  review_invites: 'reviews',
  total_reviews: 'reviews',
  average_review_rating: 'reviews',
  cars_sold: 'sales',
};

const boardCache = new Map<string, { at: number; ttl: number; promise: Promise<GroupResult> }>();

export function clearBoardCache(orgId?: string): void {
  if (!orgId) {
    boardCache.clear();
    return;
  }
  for (const key of boardCache.keys()) if (key.startsWith(`${orgId}:`)) boardCache.delete(key);
}

function cachedGroup(orgId: string, group: string, period: BoardPeriod, load: () => Promise<GroupResult>): Promise<GroupResult> {
  const key = `${orgId}:${group}:${period.start.toISOString()}:${period.end.toISOString()}`;
  const now = Date.now();
  for (const [entryKey, entry] of boardCache) if (now - entry.at >= entry.ttl) boardCache.delete(entryKey);
  const hit = boardCache.get(key);
  if (hit) return hit.promise;
  const promise = load().catch((error) => {
    boardCache.delete(key);
    throw error;
  });
  boardCache.set(key, { at: now, ttl: period.includesToday ? LIVE_CACHE_MS : ENDED_CACHE_MS, promise });
  return promise;
}

export function parseMetrics(raw: unknown, tab: BoardTab, fallback: MetricKey[]): MetricKey[] {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const list = String(raw).split(',').map((key) => key.trim()).filter(Boolean);
  return validateTabColumns(list, tab);
}

export async function buildBoard(
  orgId: string,
  tab: BoardTab,
  query: { period?: unknown; from?: unknown; to?: unknown; metrics?: unknown },
  now: Date = new Date(),
): Promise<BoardResult> {
  if (!mongoose.isValidObjectId(orgId)) throw new ApiError(400, 'Organization context missing');
  const settings = await getBoardSettings(orgId);
  const period = resolveBoardPeriod(query, settings.timezone, now);
  const metrics = parseMetrics(query.metrics, tab, settings.columns[tab]);
  const [index, stores] = await Promise.all([loadBoardPeople(orgId), loadStores(orgId)]);
  const groups = Array.from(new Set(metrics.map((key) => GROUP_OF[key]).filter(Boolean)));
  const loaders: Record<string, () => Promise<GroupResult>> = {
    inbox: () => loadConversations(orgId, period.start, period.end, index, stores),
    calls: () => loadCalls(orgId, period.start, period.end, index, stores),
    reviews: () => loadReviews(orgId, period.start, period.end, index, stores),
    sales: () => loadSales(orgId, period.start, period.end, index, stores),
    leads: () => loadNewLeads(orgId, period.start, period.end, stores),
  };
  const results = await Promise.all(groups.map((group) => cachedGroup(orgId, group, period, loaders[group])));
  const merged: GroupResult = { people: {}, stores: {}, teamTotals: {}, storeTotals: {} };
  for (const result of results) {
    Object.assign(merged.people, result.people);
    Object.assign(merged.stores, result.stores);
    Object.assign(merged.teamTotals, result.teamTotals);
    Object.assign(merged.storeTotals, result.storeTotals);
  }
  const valueFor = (source: Record<string, Tally>, key: string, metric: MetricKey): number | null => {
    const value = source[metric]?.get(key);
    if (metricOf(metric)?.format === 'rating') return value === undefined ? null : value;
    return value ?? 0;
  };
  const periodView = { preset: period.preset, label: period.label, from: period.from, to: period.to, days: period.days, timezone: period.timezone };
  const totals: Record<string, number | null> = {};

  if (tab === 'employees') {
    const rows: BoardRow[] = [];
    for (const person of index.people.values()) {
      const values: Record<string, number | null> = {};
      for (const metric of metrics) values[metric] = valueFor(merged.people, person.key, metric);
      const busy = metrics.some((metric) => (values[metric] ?? 0) > 0);
      if ((!person.active || person.assistant) && !busy) continue;
      rows.push({
        id: person.key,
        name: person.name,
        subtitle: !person.active ? 'Former team member' : person.assistant ? 'Assistant' : person.title,
        avatar: person.avatar,
        former: !person.active,
        values,
      });
    }
    for (const metric of metrics) totals[metric] = merged.teamTotals[metric] ?? (metricOf(metric)?.format === 'rating' ? null : 0);
    return { tab, period: periodView, metrics, rows, unknown: null, totals, generatedAt: new Date().toISOString() };
  }

  const rows: BoardRow[] = stores.map((store) => {
    const values: Record<string, number | null> = {};
    for (const metric of metrics) values[metric] = valueFor(merged.stores, store.code, metric);
    return { id: store.code, name: store.name, subtitle: store.address, avatar: '', former: false, values };
  });
  const unknownValues: Record<string, number | null> = {};
  for (const metric of metrics) unknownValues[metric] = valueFor(merged.stores, UNKNOWN_LOCATION.id, metric);
  const unknownBusy = metrics.some((metric) => (unknownValues[metric] ?? 0) > 0);
  for (const metric of metrics) totals[metric] = merged.storeTotals[metric] ?? (metricOf(metric)?.format === 'rating' ? null : 0);
  return { tab, period: periodView, metrics, rows, unknown: unknownBusy ? { values: unknownValues } : null, totals, generatedAt: new Date().toISOString() };
}
