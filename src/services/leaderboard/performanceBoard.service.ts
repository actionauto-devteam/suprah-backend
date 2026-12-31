import mongoose from 'mongoose';
import Appointment from '../../models/Appointment.model';
import CrmLocation from '../../models/CrmLocation.model';
import CrmUser from '../../models/CrmUser.model';
import CustomerFeedback from '../../models/CustomerFeedback.model';
import CustomerPurchase from '../../models/CustomerPurchase.model';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskSettings } from '../../models/DealDeskSupport.model';
import EmployeeShiftOverride from '../../models/EmployeeShiftOverride.model';
import EmployeeShiftSchedule from '../../models/EmployeeShiftSchedule.model';
import Lead from '../../models/lead.model';
import TimeOffRequest from '../../models/TimeOffRequest.model';
import User from '../../models/User.model';
import Vehicle from '../../models/Vehicle.model';
import WebChatMessage from '../../models/WebChatMessage.model';
import { CallLog, CommunicationMessage } from '../../models/communication.model';
import LeadHandlingEvent from '../../models/LeadHandlingEvent.model';
import { LEAD_STATUS_CATEGORIES } from '../../constants/leadStatus';
import { isGenuineDemoLead } from '../../constants/leadSource';
import { COMPANY_TZ, addDaysToDateStr, isValidTimeZone, zoneDateStr, zoneDayRange } from '../../utils/companyTimezone';
import { normalizeLocationKey } from '../../utils/locationKey';
import { ApiError } from '../../utils/ApiError';
import { weekdayKeyForDate } from '../teamShifts/dates';
import { getBoardSettings } from '../leaderboardBoard.service';
import { eachDateInclusive, resolvePerformancePeriod } from './performancePeriod';
import { dedupeAppointments } from '../appointmentDedup';
import {
  ALL_STORES,
  FI_CLOSED_STAGES,
  FI_STAGES,
  ONLINE_STORE,
  SPEED_TO_LEAD_MINUTES,
  agedUnitBucket,
  assignRanks,
  avgOrNull,
  bottomRows,
  compareLaneDealsRank,
  comparePerformanceRank,
  daysOnLotAt,
  findBiggestClimber,
  isEligibleForBottom,
  isFinanceDepartment,
  isFinanceTitle,
  isOnDepartmentRoster,
  isOnlineDepartment,
  lotStoreCodeForSale,
  markLagging,
  moneyOrNull,
  redactPerformanceResponse,
  reviewMentionsName,
  roleLabelFor,
  saleIsOnline,
  scoreFinanceRep,
  scoreSalesRep,
  soldCreditSharesForLead,
  topRows,
} from './performanceScore';
import {
  bumpStoreBucket,
  dealerCityOf,
  parseStoreFilter,
  resolveFinanceStoreCode,
  resolveSalesStoreCode,
  stockNumberOf,
  storeCodeForLabel,
  storeLabelForCode,
  storeRowFromBucket,
  totalsFromBuckets,
  unassignedStoreRow,
  UNASSIGNED_STORE,
} from './performanceStore';
import { STANDINGS_NOTE, buildRuleMeta, mergeStoredScoringWeights } from './performanceWeights';
import DealersCloudEmployee from '../../models/DealersCloudEmployee.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import {
  dedupeContractedDeals,
  firstContractAt,
  inPeriod,
  isContractedState,
  matchDcDeal,
  pickBackendProfit,
  signingFinanceManager,
} from './financeContracted';
import {
  boardStoreCodeForDeal,
  isDealersCloudSalesLeaderboardEnabled,
  loadDealersCloudSalesCredits,
  shouldIncludeOnDealersCloudSalesRoster,
} from '../dealersCloudClosedDeals/salesLeaderboard';
import { normalizePersonName } from '../dealersCloudClosedDeals/staffMap';
import { PreferredLane, resolveOpeningLane } from './performancePreference';
import {
  LeaderboardRepRow,
  LeaderboardRepStore,
  PerformanceLane,
  PerformanceLeaderboardResponse,
  PerformanceStoreRow,
  ResolvedPerformancePeriod,
  TrackingStatus,
} from './performanceTypes';
import { EligibilityPerson, FinanceDealScoreInput, ReviewScoreInput, SalesScoreInput } from './performanceScore';

const STAFF_ROLES = ['employee', 'admin', 'super_admin'];
const SOLD_STATUSES = LEAD_STATUS_CATEGORIES.Sold;
const NOT_APPOINTMENTS = ['event', 'task', 'reminder'];
const UNWORKED_STATUSES = new Set(['New', 'Viewed']);
const UNWORKED_AFTER_MS = 24 * 60 * 60 * 1000;

interface PersonRecord {
  key: string;
  ids: string[];
  name: string;
  email: string;
  avatar: string;
  department: string | null;
  title: string;
  active: boolean;
  assistant: boolean;
  bot: boolean;
  system: boolean;
  offboarded: boolean;
  suspendedByOffboard: boolean;
  hireDate: Date | null;
}

interface PeopleIndex {
  people: Map<string, PersonRecord>;
  idToKey: Map<string, string>;
}

interface StoreRecord {
  code: string;
  name: string;
  keys: string[];
  stockPrefixes: string[];
}

const emailKey = (value: unknown): string => String(value || '').trim().toLowerCase();

function orgVariants(orgId: string): any[] {
  return mongoose.isValidObjectId(orgId) ? [orgId, new mongoose.Types.ObjectId(orgId)] : [orgId];
}

function inRange(date: Date, start: Date, end: Date): boolean {
  return date >= start && date < end;
}

async function loadPeople(orgId: string): Promise<PeopleIndex> {
  const orgObjectId = new mongoose.Types.ObjectId(orgId);
  const [users, crmUsers] = await Promise.all([
    User.find({ organizationId: orgObjectId, role: { $in: STAFF_ROLES } })
      .select('name email avatar isActive suspendedByOffboard personalInfo.jobTitle personalInfo.department')
      .lean(),
    CrmUser.find({ organizationId: orgObjectId })
      .select('fullName email avatar isActive isOffboarded department isAssistant isBot isSystem hireDate')
      .lean(),
  ]);
  const people = new Map<string, PersonRecord>();
  const idToKey = new Map<string, string>();
  for (const user of users as any[]) {
    const id = String(user._id);
    const key = emailKey(user.email) || `user:${id}`;
    idToKey.set(id, key);
    people.set(key, {
      key,
      ids: [id],
      name: String(user.name || user.email || 'Team member').trim(),
      email: emailKey(user.email),
      avatar: String(user.avatar || ''),
      department: String(user.personalInfo?.department || '').trim() || null,
      title: String(user.personalInfo?.jobTitle || '').trim(),
      active: user.isActive !== false,
      assistant: false,
      bot: false,
      system: false,
      offboarded: false,
      suspendedByOffboard: user.suspendedByOffboard === true,
      hireDate: null,
    });
  }
  for (const crm of crmUsers as any[]) {
    const id = String(crm._id);
    const key = emailKey(crm.email) || `crm:${id}`;
    idToKey.set(id, key);
    const existing = people.get(key);
    const active = crm.isActive !== false && crm.isOffboarded !== true;
    if (existing) {
      existing.ids.push(id);
      if (!existing.department) existing.department = String(crm.department || '').trim() || null;
      if (!existing.avatar) existing.avatar = String(crm.avatar || '');
      existing.active = existing.active && active;
      existing.assistant = existing.assistant || crm.isAssistant === true;
      existing.bot = existing.bot || crm.isBot === true;
      existing.system = existing.system || crm.isSystem === true;
      existing.offboarded = existing.offboarded || crm.isOffboarded === true;
      existing.hireDate = crm.hireDate ? new Date(crm.hireDate) : existing.hireDate;
      continue;
    }
    people.set(key, {
      key,
      ids: [id],
      name: String(crm.fullName || crm.email || 'Team member').trim(),
      email: emailKey(crm.email),
      avatar: String(crm.avatar || ''),
      department: String(crm.department || '').trim() || null,
      title: '',
      active,
      assistant: crm.isAssistant === true,
      bot: crm.isBot === true,
      system: crm.isSystem === true,
      offboarded: crm.isOffboarded === true,
      suspendedByOffboard: false,
      hireDate: crm.hireDate ? new Date(crm.hireDate) : null,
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

async function loadStores(orgId: string): Promise<StoreRecord[]> {
  const locations = await CrmLocation.find({ organizationId: String(orgId), status: 'active' })
    .select('code name aliasKeys stockPrefixes')
    .sort({ name: 1, _id: 1 })
    .lean();
  return (locations as any[]).map((location) => ({
    code: String(location.code || '').toLowerCase(),
    name: String(location.name || '').trim(),
    keys: Array.from(new Set([
      normalizeLocationKey(location.name),
      normalizeLocationKey(location.code),
      ...((location.aliasKeys || []) as string[]),
    ].filter(Boolean))),
    stockPrefixes: ((location.stockPrefixes || []) as string[])
      .map((prefix) => String(prefix).trim().toUpperCase())
      .filter(Boolean),
  }));
}

function parseLane(value: unknown, store?: unknown): PerformanceLane {
  const lane = String(value || 'sales').trim().toLowerCase();
  const storeKey = String(store || '').trim().toLowerCase();
  // Older clients still send lane=sales&store=online for the Online team.
  if (lane === 'sales' && storeKey === 'online') return 'online';
  if (lane === 'sales' || lane === 'online' || lane === 'finance') return lane;
  throw new ApiError(400, 'lane must be sales, online, or finance');
}

function personOnSalesLane(
  lane: 'sales' | 'online',
  person: PersonRecord,
): boolean {
  return isOnDepartmentRoster({
    lane,
    name: person.name,
    email: person.email,
    department: person.department,
    title: person.title,
    assistant: person.assistant,
    bot: person.bot,
    system: person.system,
  });
}

function previousPeriod(period: ResolvedPerformancePeriod): { start: Date; end: Date; from: string; to: string } {
  let from: string;
  let to: string;
  if (period.key === 'last_pay_period') {
    if (period.from.slice(8, 10) === '01') {
      to = addDaysToDateStr(period.from, -1);
      from = `${to.slice(0, 8)}16`;
    } else {
      from = `${period.from.slice(0, 8)}01`;
      to = `${period.from.slice(0, 8)}15`;
    }
  } else {
    to = addDaysToDateStr(period.from, -1);
    from = addDaysToDateStr(to, -(period.days - 1));
  }
  return {
    from,
    to,
    start: zoneDayRange(from, period.timezone).start,
    end: zoneDayRange(to, period.timezone).end,
  };
}

async function scheduledDaysByPerson(
  orgId: string,
  index: PeopleIndex,
  period: ResolvedPerformancePeriod,
  dataNotes: string[],
): Promise<Map<string, { days: number | null; roleHasScheduleData: boolean }>> {
  const orgObjectId = new mongoose.Types.ObjectId(orgId);
  const [schedules, overrides, timeOff] = await Promise.all([
    EmployeeShiftSchedule.find({ dealershipId: orgObjectId }).select('userId weeklyPattern').lean(),
    EmployeeShiftOverride.find({ dealershipId: orgObjectId, date: { $gte: period.from, $lte: period.to } }).select('userId date status').lean(),
    TimeOffRequest.find({ dealershipId: orgObjectId, status: 'approved', startDate: { $lte: period.to }, endDate: { $gte: period.from } })
      .select('employeeUserId startDate endDate')
      .lean(),
  ]);
  const result = new Map<string, { days: number | null; roleHasScheduleData: boolean }>();
  if (!(schedules as any[]).length) {
    dataNotes.push('No shift schedules are stored for this dealership, so zero-shift exclusions are paused.');
    for (const person of index.people.values()) result.set(person.key, { days: null, roleHasScheduleData: false });
    return result;
  }

  const scheduleByUser = new Map((schedules as any[]).map((row) => [String(row.userId), row.weeklyPattern || {}]));
  const overrideByUserDate = new Map((overrides as any[]).map((row) => [`${row.userId}:${row.date}`, row.status]));
  const dates = eachDateInclusive(period.from, period.to);
  const departmentsWithSchedules = new Set<string>();
  for (const person of index.people.values()) {
    if (person.ids.some((id) => scheduleByUser.has(id))) {
      departmentsWithSchedules.add(String(person.department || '').toLowerCase() || '_none');
    }
  }

  for (const person of index.people.values()) {
    const scheduleId = person.ids.find((id) => scheduleByUser.has(id));
    const roleKey = String(person.department || '').toLowerCase() || '_none';
    const roleHasScheduleData = departmentsWithSchedules.has(roleKey);
    if (!scheduleId) {
      result.set(person.key, { days: null, roleHasScheduleData: false });
      if (roleHasScheduleData) {
        dataNotes.push(`${person.name} has no personal shift schedule; zero-shift exclusion failed open for that person.`);
      }
      continue;
    }
    const pattern = scheduleByUser.get(scheduleId) || {};
    let days = 0;
    for (const date of dates) {
      const off = (timeOff as any[]).some((row) => String(row.employeeUserId) === scheduleId && row.startDate <= date && row.endDate >= date);
      if (off) continue;
      const override = overrideByUserDate.get(`${scheduleId}:${date}`);
      const weekday = weekdayKeyForDate(date);
      const status = override || pattern?.[weekday]?.status;
      if (status === 'on_shift') days += 1;
    }
    result.set(person.key, { days, roleHasScheduleData: true });
  }
  return result;
}

function emptySalesInput(): SalesScoreInput {
  return {
    inStoreCredits: [],
    onlineApptSet: 0,
    onlineApptSold: 0,
    speedToLeadUnder10Min: 0,
    apptShow: 0,
    doubleConfirmAppt: 0,
    agedUnit60To89: 0,
    agedUnit90Plus: 0,
    reviews: [],
    hustleByDay: {},
    carUnwinds: 0,
    unworkedLeads: 0,
    tracking: {},
  };
}

function addHustle(input: SalesScoreInput, day: string, field: 'calls' | 'texts' | 'conversions', amount = 1) {
  if (!input.hustleByDay[day]) input.hustleByDay[day] = { calls: 0, texts: 0, conversions: 0 };
  input.hustleByDay[day][field] += amount;
}

function addStore(map: Map<string, LeaderboardRepStore>, code: string, label: string, units: number, revenue: number | null) {
  const current = map.get(code) || { code, label, units: 0, revenue: null };
  current.units += units;
  if (revenue != null) current.revenue = (current.revenue || 0) + revenue;
  map.set(code, current);
}

interface BuiltLane {
  rows: LeaderboardRepRow[];
  stores: PerformanceStoreRow[];
  totals: PerformanceLeaderboardResponse['totals'];
  eligibleKeys: Set<string>;
}

async function buildSalesLane(
  orgId: string,
  period: ResolvedPerformancePeriod,
  storeFilter: string,
  index: PeopleIndex,
  stores: StoreRecord[],
  weights: ReturnType<typeof mergeStoredScoringWeights>,
  dataNotes: string[],
  lane: 'sales' | 'online',
): Promise<BuiltLane> {
  const orgObjectId = new mongoose.Types.ObjectId(orgId);
  const orgIds = orgVariants(orgId);
  const range = { $gte: period.start, $lt: period.end };
  const salesInputs = new Map<string, SalesScoreInput>();
  const storeBuckets = new Map<string, { units: number; dealCount: number; revenues: number[]; backends: number[] }>();
  const ensure = (key: string) => {
    if (!salesInputs.has(key)) salesInputs.set(key, emptySalesInput());
    return salesInputs.get(key)!;
  };

  const [soldLeads, unwindLeads, appointments, texts, chats, emails, calls, purchases, deals, feedback, assignedLeads] = await Promise.all([
    Lead.find({
      organizationId: orgObjectId,
      statusHistory: { $elemMatch: { to: { $in: SOLD_STATUSES }, changedAt: range } },
    }).select('status source phone location assignedTo splitRep onlineRep soldCredit combinedInto statusHistory vehicleId vehicle').lean(),
    Lead.find({
      organizationId: orgObjectId,
      statusHistory: { $elemMatch: { from: { $in: SOLD_STATUSES }, changedAt: range } },
    }).select('status source phone assignedTo splitRep onlineRep soldCredit statusHistory').lean(),
    Appointment.find({
      organizationId: { $in: orgIds.map(String) },
      entryType: { $nin: NOT_APPOINTMENTS },
      $or: [{ createdAt: range }, { startTime: range }],
    }).select('salesperson createdBy createdAt startTime status leadId confirmationRequestedAt confirmedReplyAt location storeCode').lean(),
    CommunicationMessage.find({ orgId: { $in: orgIds }, direction: 'outbound', createdAt: range, status: { $ne: 'failed' } })
      .select('sentBy createdAt leadId').lean(),
    WebChatMessage.find({ organizationId: { $in: orgIds.map(String) }, direction: 'outbound', createdAt: range })
      .select('sentBy createdAt leadId').lean(),
    LeadHandlingEvent.find({ organizationId: orgId, action: 'email_sent', at: range }).select('actor at leadId').lean(),
    CallLog.find({ orgId: { $in: orgIds }, createdAt: range }).select('direction placedBy answeredBy answeredAt createdAt leadId').lean(),
    CustomerPurchase.find({ organizationId: { $in: orgIds.map(String) }, soldAt: range }).select('leadId salePrice vehicle').lean(),
    DealDeskDeal.find({ organizationId: orgObjectId, 'customer.leadId': { $exists: true }, 'duplicateOf.at': null })
      .select('customer.leadId fourSquare.salePrice fourSquare.backendProducts vehicle.vin vehicle.stockNumber vehicle.dealerCity').lean(),
    CustomerFeedback.find({ organizationId: orgId, status: 'answered', answeredAt: range, rating: { $ne: null } })
      .select('leadId appointmentId rating comment').lean(),
    Lead.find({
      organizationId: orgObjectId,
      createdAt: range,
      assignedTo: { $exists: true, $ne: null },
      status: { $in: [...UNWORKED_STATUSES] },
      'combinedInto.leadId': { $exists: false },
    }).select('assignedTo createdAt status source phone').lean(),
  ]);

  const purchaseByLead = new Map((purchases as any[]).filter((row) => row.leadId).map((row) => [String(row.leadId), row]));
  const dealByLead = new Map((deals as any[]).filter((row) => row.customer?.leadId).map((row) => [String(row.customer.leadId), row]));
  const vehicleIds = (soldLeads as any[]).map((lead) => lead.vehicleId).filter(Boolean);
  const vehicles = vehicleIds.length
    ? await Vehicle.find({ _id: { $in: vehicleIds } }).select('daysOnLot dateAdded dealerCity stockNumber').lean()
    : [];
  const vehicleById = new Map((vehicles as any[]).map((row) => [String(row._id), row]));

  let dealDeskLinkedCount = 0;
  let missingAged = 0;
  const personStores = new Map<string, Map<string, LeaderboardRepStore>>();
  const personRevenue = new Map<string, number[]>();
  const personUnits = new Map<string, number>();
  const personDeals = new Map<string, number>();
  const dcSalesEnabled = isDealersCloudSalesLeaderboardEnabled();
  let dcCredits: Awaited<ReturnType<typeof loadDealersCloudSalesCredits>> | null = null;

  if (!dcSalesEnabled) for (const lead of soldLeads as any[]) {
    if (lead.combinedInto?.leadId || !SOLD_STATUSES.includes(String(lead.status || ''))) continue;
    if (isGenuineDemoLead(lead.source, lead.phone)) continue;
    const firstSold = (lead.statusHistory || [])
      .filter((entry: any) => SOLD_STATUSES.includes(entry?.to) && entry?.changedAt)
      .sort((a: any, b: any) => new Date(a.changedAt).getTime() - new Date(b.changedAt).getTime())[0];
    if (!firstSold) continue;
    const soldAt = new Date(firstSold.changedAt);
    if (!inRange(soldAt, period.start, period.end)) continue;

    const shares = soldCreditSharesForLead(lead);
    const sellerDepartments = shares.map((share) => index.people.get(personKey(index, share.userId) || '')?.department);
    const online = saleIsOnline({ onlineRep: lead.onlineRep, sellerDepartments });
    const deal = dealByLead.get(String(lead._id));
    const purchase = purchaseByLead.get(String(lead._id));
    const vehicle = lead.vehicleId ? vehicleById.get(String(lead.vehicleId)) : null;
    const locationCode = resolveSalesStoreCode(stores, {
      online: false,
      location: lead.location,
      leadDealerCity: dealerCityOf(lead.vehicle),
      inventoryDealerCity: vehicle?.dealerCity,
      dealDealerCity: deal?.vehicle?.dealerCity,
      leadStock: stockNumberOf(lead.vehicle),
      inventoryStock: vehicle?.stockNumber,
      dealStock: deal?.vehicle?.stockNumber,
      purchaseStock: purchase?.vehicle?.stock,
    });
    const lotStoreCode = lotStoreCodeForSale({ online, locationStoreCode: locationCode === UNASSIGNED_STORE.code ? null : locationCode });
    const storeCode = lane === 'online' ? ONLINE_STORE.code : (lotStoreCode === ONLINE_STORE.code
      ? (locationCode === UNASSIGNED_STORE.code ? UNASSIGNED_STORE.code : locationCode)
      : lotStoreCode);
    if (storeFilter !== 'all' && storeFilter !== 'online' && storeCode !== storeFilter) continue;
    if (lane === 'sales' && storeFilter === 'online') continue;
    if (lane === 'online' && storeFilter !== 'all' && storeFilter !== 'online' && locationCode !== storeFilter && lotStoreCode !== storeFilter) continue;

    const laneShares = shares.filter((share) => {
      const key = personKey(index, share.userId);
      const person = key ? index.people.get(key) : null;
      return Boolean(person && personOnSalesLane(lane, person));
    });
    const onlineKey = lead.onlineRep ? personKey(index, lead.onlineRep) : null;
    const onlinePerson = onlineKey ? index.people.get(onlineKey) : null;
    const creditOnlineSetter = lane === 'online'
      && Boolean(onlineKey && onlinePerson && personOnSalesLane('online', onlinePerson))
      && !laneShares.some((share) => personKey(index, share.userId) === onlineKey);
    if (!laneShares.length && !creditOnlineSetter) continue;

    const revenue = typeof deal?.fourSquare?.salePrice === 'number' ? deal.fourSquare.salePrice
      : typeof purchase?.salePrice === 'number' ? purchase.salePrice : null;
    const backend = typeof deal?.fourSquare?.backendProducts === 'number' ? deal.fourSquare.backendProducts : null;
    if (deal) dealDeskLinkedCount += 1;
    bumpStoreBucket(storeBuckets, storeCode, revenue, backend);
    const days = daysOnLotAt({ daysOnLot: vehicle?.daysOnLot, dateAdded: vehicle?.dateAdded, soldAt });
    const aged = agedUnitBucket(days);
    if (days == null) missingAged += 1;

    const storeLabel = storeLabelForCode(stores, storeCode);
    for (const share of laneShares) {
      const key = personKey(index, share.userId);
      if (!key) continue;
      const input = ensure(key);
      if (lane === 'online' && online && lead.onlineRep && personKey(index, lead.onlineRep) === key) {
        input.onlineApptSold += share.credit;
      } else if (lane === 'online') {
        input.onlineApptSold += share.credit;
      } else {
        input.inStoreCredits.push(share.credit);
      }
      if (aged === '60to89') input.agedUnit60To89 += share.credit;
      if (aged === '90plus') input.agedUnit90Plus += share.credit;
      addHustle(input, zoneDateStr(soldAt, period.timezone), 'conversions', share.credit);
      personUnits.set(key, (personUnits.get(key) || 0) + share.credit);
      personDeals.set(key, (personDeals.get(key) || 0) + 1);
      if (revenue != null) {
        if (!personRevenue.has(key)) personRevenue.set(key, []);
        personRevenue.get(key)!.push(revenue * share.credit);
      }
      if (!personStores.has(key)) personStores.set(key, new Map());
      addStore(personStores.get(key)!, storeCode, storeLabel, share.credit, revenue == null ? null : revenue * share.credit);
    }

    if (creditOnlineSetter && onlineKey) {
      const input = ensure(onlineKey);
      input.onlineApptSold += 1;
      addHustle(input, zoneDateStr(soldAt, period.timezone), 'conversions', 1);
      personUnits.set(onlineKey, (personUnits.get(onlineKey) || 0) + 1);
      personDeals.set(onlineKey, (personDeals.get(onlineKey) || 0) + 1);
    }
  }

  if (dcSalesEnabled) {
    const people = Array.from(index.people.values()).map((person) => ({
      key: person.key,
      ids: person.ids,
      name: person.name,
      email: person.email,
      department: person.department,
      title: person.title,
      active: person.active,
    }));
    dcCredits = await loadDealersCloudSalesCredits({
      organizationId: orgId,
      start: period.start,
      end: period.end,
      people,
      roster: lane,
    });
    const vins = dcCredits.credits.map((row) => row.vin).filter(Boolean);
    const stocks = dcCredits.credits.map((row) => row.stockNumber).filter(Boolean);
    const dcVehicles = (vins.length || stocks.length)
      ? await Vehicle.find({
        $or: [
          ...(vins.length ? [{ vin: { $in: vins } }] : []),
          ...(stocks.length ? [{ stockNumber: { $in: stocks } }] : []),
        ],
      }).select('vin stockNumber daysOnLot dateAdded').lean()
      : [];
    const vehicleByVin = new Map((dcVehicles as any[]).filter((row) => row.vin).map((row) => [String(row.vin), row]));
    const vehicleByStock = new Map((dcVehicles as any[]).filter((row) => row.stockNumber).map((row) => [String(row.stockNumber), row]));
    const creditedDeals = new Set<string>();
    for (const credit of dcCredits!.credits) {
      const lotStoreCode = boardStoreCodeForDeal(credit.storeCode, stores);
      const storeCode = lane === 'online' ? ONLINE_STORE.code : lotStoreCode;
      if (storeFilter !== 'all' && storeFilter !== 'online' && storeCode !== storeFilter && lotStoreCode !== storeFilter) continue;
      const person = index.people.get(credit.personKey);
      if (!person || !personOnSalesLane(lane, person)) continue;
      const input = ensure(credit.personKey);
      input.inStoreCredits.push(credit.credit);
      const soldAt = credit.soldAt || period.start;
      const vehicle = (credit.vin && vehicleByVin.get(credit.vin)) || (credit.stockNumber && vehicleByStock.get(credit.stockNumber)) || null;
      const days = daysOnLotAt({ daysOnLot: vehicle?.daysOnLot, dateAdded: vehicle?.dateAdded, soldAt });
      const aged = agedUnitBucket(days);
      if (days == null) missingAged += 1;
      if (aged === '60to89') input.agedUnit60To89 += credit.credit;
      if (aged === '90plus') input.agedUnit90Plus += credit.credit;
      addHustle(input, zoneDateStr(soldAt, period.timezone), 'conversions', credit.credit);
      personUnits.set(credit.personKey, (personUnits.get(credit.personKey) || 0) + credit.credit);
      personDeals.set(credit.personKey, (personDeals.get(credit.personKey) || 0) + 1);
      if (credit.revenue != null) {
        if (!personRevenue.has(credit.personKey)) personRevenue.set(credit.personKey, []);
        personRevenue.get(credit.personKey)!.push(credit.revenue);
      }
      if (!personStores.has(credit.personKey)) personStores.set(credit.personKey, new Map());
      addStore(
        personStores.get(credit.personKey)!,
        storeCode,
        storeLabelForCode(stores, storeCode),
        credit.credit,
        credit.revenue,
      );
      if (!creditedDeals.has(credit.dealId)) {
        creditedDeals.add(credit.dealId);
        bumpStoreBucket(storeBuckets, storeCode, credit.revenue == null ? null : credit.revenue / credit.credit, null);
      }
    }
    dataNotes.push('Sales closed units, deals, and revenue come from DealersCloud SellerName / SecondSellerName retail deals. SignerName is stored as the finance manager and is never used for Sales credit.');
    dataNotes.push(lane === 'online'
      ? 'Online Sales closed units come from DealersCloud retail deals credited to OnlineTeam sellers.'
      : 'Online Team sellers are ranked on the Online Sales lane and are not mixed into in-person Sales totals.');
    if (dcCredits.unmatchedSellerNames.length) {
      dataNotes.push(`Unmatched DealersCloud seller names: ${dcCredits.unmatchedSellerNames.join(', ')}.`);
    }
  }

  for (const lead of unwindLeads as any[]) {
    const leftSold = (lead.statusHistory || []).some((entry: any) =>
      SOLD_STATUSES.includes(entry?.from) && !SOLD_STATUSES.includes(entry?.to) && entry?.changedAt && inRange(new Date(entry.changedAt), period.start, period.end),
    );
    if (!leftSold) continue;
    for (const share of soldCreditSharesForLead(lead)) {
      const key = personKey(index, share.userId);
      if (key) ensure(key).carUnwinds += share.credit;
    }
  }

  const uniqueAppointments = dedupeAppointments(appointments as any[]);
  const appointmentById = new Map(uniqueAppointments.map((row) => [String(row._id), row]));
  for (const appointment of uniqueAppointments) {
    const key = (appointment.salesperson?.crmUserId && personKey(index, appointment.salesperson.crmUserId))
      || (appointment.salesperson?.userId && personKey(index, appointment.salesperson.userId))
      || personKey(index, appointment.createdBy);
    if (!key) continue;
    const person = index.people.get(key);
    if (!person || !personOnSalesLane(lane, person)) continue;
    const online = isOnlineDepartment(person.department);
    const locationCode = appointment.storeCode || storeCodeForLabel(stores, appointment.location);
    const code = lane === 'online' || online ? ONLINE_STORE.code : (locationCode || UNASSIGNED_STORE.code);
    if (storeFilter !== 'all' && storeFilter !== 'online' && code !== storeFilter && locationCode !== storeFilter) continue;
    const input = ensure(key);
    const createdAt = new Date(appointment.createdAt);
    if (inRange(createdAt, period.start, period.end) && appointment.status !== 'cancelled') {
      if (lane === 'online' || online) input.onlineApptSet += 1;
    }
    if (appointment.status === 'completed' && appointment.startTime && inRange(new Date(appointment.startTime), period.start, period.end)) {
      input.apptShow += 1;
    }
    if (appointment.confirmationRequestedAt && appointment.confirmedReplyAt && inRange(new Date(appointment.confirmedReplyAt), period.start, period.end)) {
      input.doubleConfirmAppt += 1;
    }
  }

  const firstTouch = new Map<string, { at: Date; key: string }>();
  const noteTouch = (leadId: unknown, at: Date, key: string | null) => {
    if (!leadId || !key) return;
    const id = String(leadId);
    const current = firstTouch.get(id);
    if (!current || at < current.at) firstTouch.set(id, { at, key });
  };

  for (const text of texts as any[]) {
    const key = personKey(index, text.sentBy?.userId, text.sentBy?.email);
    if (!key) continue;
    const at = new Date(text.createdAt);
    ensure(key);
    addHustle(salesInputs.get(key)!, zoneDateStr(at, period.timezone), 'texts');
    noteTouch(text.leadId, at, key);
  }
  for (const chat of chats as any[]) {
    const key = personKey(index, chat.sentBy?.userId);
    if (!key) continue;
    const at = new Date(chat.createdAt);
    addHustle(ensure(key), zoneDateStr(at, period.timezone), 'texts');
    noteTouch(chat.leadId, at, key);
  }
  for (const email of emails as any[]) {
    const key = personKey(index, email.actor?.userId);
    if (!key) continue;
    const at = new Date(email.at);
    addHustle(ensure(key), zoneDateStr(at, period.timezone), 'texts');
    noteTouch(email.leadId, at, key);
  }
  for (const call of calls as any[]) {
    const key = call.direction === 'outbound'
      ? personKey(index, call.placedBy?.userId, call.placedBy?.email)
      : call.answeredAt ? personKey(index, call.answeredBy?.userId, call.answeredBy?.email) : null;
    if (!key) continue;
    const at = new Date(call.createdAt);
    addHustle(ensure(key), zoneDateStr(at, period.timezone), 'calls');
    noteTouch(call.leadId, at, key);
  }

  const touchedLeadIds = Array.from(firstTouch.keys());
  const touchedLeads = touchedLeadIds.length
    ? await Lead.find({ _id: { $in: touchedLeadIds }, organizationId: orgObjectId }).select('createdAt assignedTo').lean()
    : [];
  for (const lead of touchedLeads as any[]) {
    const touch = firstTouch.get(String(lead._id));
    if (!touch) continue;
    const minutes = (touch.at.getTime() - new Date(lead.createdAt).getTime()) / 60000;
    if (minutes >= 0 && minutes < SPEED_TO_LEAD_MINUTES) ensure(touch.key).speedToLeadUnder10Min += 1;
  }

  const contactedLeadIds = new Set(touchedLeadIds);
  for (const appointment of appointments as any[]) if (appointment.leadId) contactedLeadIds.add(String(appointment.leadId));
  const now = new Date();
  for (const lead of assignedLeads as any[]) {
    if (isGenuineDemoLead(lead.source, lead.phone)) continue;
    if (!UNWORKED_STATUSES.has(String(lead.status || ''))) continue;
    if (contactedLeadIds.has(String(lead._id))) continue;
    if (now.getTime() - new Date(lead.createdAt).getTime() < UNWORKED_AFTER_MS) continue;
    const key = personKey(index, lead.assignedTo);
    if (key) ensure(key).unworkedLeads += 1;
  }

  for (const review of feedback as any[]) {
    const appointment = review.appointmentId ? appointmentById.get(String(review.appointmentId)) : null;
    const key = (appointment?.salesperson?.crmUserId && personKey(index, appointment.salesperson.crmUserId))
      || (appointment?.salesperson?.userId && personKey(index, appointment.salesperson.userId))
      || null;
    if (!key) continue;
    const person = index.people.get(key);
    ensure(key).reviews.push({
      rating: Number(review.rating),
      named: reviewMentionsName(review.comment, person?.name || ''),
    });
  }

  if (missingAged) dataNotes.push(`${missingAged} sold unit(s) had no days-on-lot or dateAdded, so aged-unit points were left at 0 for those deals.`);
  dataNotes.push('Car unwind is counted only when a lead leaves the sold group after previously entering it. No dedicated unwind flag exists.');
  dataNotes.push('Named review bonuses use CustomerFeedback comments that mention the rep name. Dealership Google/Yelp reviews are not linked to a salesperson.');
  dataNotes.push('Unworked-lead penalties apply only to assigned New/Viewed leads older than 24 hours with no call, text, email, chat, or appointment.');

  const tracking: Partial<Record<string, TrackingStatus>> = {
    agedUnit60To89: missingAged ? 'live' : 'live',
    carUnwind: 'live',
    unworkedLeadPenalty: 'live',
  };

  const dcEmployees = dcSalesEnabled
    ? await DealersCloudEmployee.find({ organizationId: orgObjectId }).select('name isSalesRep isFinanceRep').lean()
    : [];
  const dcEmployeeByName = new Map((dcEmployees as any[]).map((row) => [normalizePersonName(row.name), row]));
  const wholesaleNames = new Set(dcCredits?.wholesaleSellerNames || []);
  const salesRepNames = new Set(dcCredits?.salesRepNames || []);
  const financeSignerNames = new Set(dcCredits?.financeSignerNames || []);

  const roster = Array.from(index.people.values()).filter((person) => {
    if (!personOnSalesLane(lane, person)) return false;
    if (dcSalesEnabled && lane === 'sales') {
      const nameKey = normalizePersonName(person.name);
      const employee = dcEmployeeByName.get(nameKey);
      return shouldIncludeOnDealersCloudSalesRoster({
        person: {
          key: person.key,
          ids: person.ids,
          name: person.name,
          email: person.email,
          department: person.department,
          title: person.title,
          active: person.active,
        },
        hasClosedRetailCredit: personUnits.has(person.key),
        employeeIsSalesRep: employee?.isSalesRep === true || salesRepNames.has(nameKey),
        employeeIsFinanceRep: employee?.isFinanceRep === true || financeSignerNames.has(nameKey),
        staffMapSalesRep: salesRepNames.has(nameKey),
        wholesaleOnly: wholesaleNames.has(nameKey) && !personUnits.has(person.key),
      });
    }
    if (storeFilter !== 'all' && storeFilter !== 'online' && lane === 'sales' && isOnlineDepartment(person.department)) return false;
    return true;
  });

  const rows: LeaderboardRepRow[] = roster.map((person) => {
    const input = salesInputs.get(person.key) || emptySalesInput();
    input.tracking = tracking;
    const scored = scoreSalesRep(input, weights.sales);
    const revenue = moneyOrNull(personRevenue.get(person.key) || []);
    const units = personUnits.get(person.key) || 0;
    return {
      personKey: person.key,
      name: person.name,
      avatarUrl: person.avatar || null,
      roleLabel: roleLabelFor(lane, person.department, isOnlineDepartment(person.department)),
      department: person.department,
      stores: Array.from((personStores.get(person.key) || new Map()).values()),
      primaryMetric: units,
      units,
      rawDeals: personDeals.get(person.key) || 0,
      revenue,
      backendTotal: null,
      avgBackendPerDeal: null,
      salesRank: 0,
      performanceRank: 0,
      score: scored.score,
      isLagging: false,
      breakdown: scored.breakdown,
    };
  });

  const unassignedRow = unassignedStoreRow(storeBuckets);
  const storeRows: PerformanceStoreRow[] = lane === 'online'
    ? [storeRowFromBucket(ONLINE_STORE.code, ONLINE_STORE.label, storeBuckets.get(ONLINE_STORE.code))]
    : [
      ...stores.map((store) => storeRowFromBucket(store.code, store.name, storeBuckets.get(store.code))),
      ...(unassignedRow ? [unassignedRow] : []),
    ];

  const totalsStoreFilter = lane === 'online' && (storeFilter === 'all' || storeFilter === 'online')
    ? ONLINE_STORE.code
    : storeFilter;
  const laneTotals = totalsFromBuckets(storeBuckets, totalsStoreFilter);
  return {
    rows,
    stores: [{
      code: ALL_STORES.code,
      label: ALL_STORES.label,
      units: laneTotals.units,
      dealCount: laneTotals.dealCount,
      revenue: laneTotals.revenue,
      backendTotal: laneTotals.backendTotal,
      avgBackendPerDeal: laneTotals.avgBackendPerDeal,
    }, ...storeRows],
    totals: {
      units: laneTotals.units,
      revenue: laneTotals.revenue,
      backendTotal: laneTotals.backendTotal,
      avgBackendPerDeal: laneTotals.avgBackendPerDeal,
      activeRepCount: rows.filter((row) => index.people.get(row.personKey)?.active).length,
      dealDeskLinkedCount,
      dataNotes,
    },
    eligibleKeys: new Set(),
  };
}

function dealClosedInPeriod(deal: any, period: ResolvedPerformancePeriod): boolean {
  const signedAt = deal.timestamps?.signedAt ? new Date(deal.timestamps.signedAt) : null;
  const fundedAt = deal.timestamps?.fundedAt ? new Date(deal.timestamps.fundedAt) : null;
  if (signedAt && inRange(signedAt, period.start, period.end)) return true;
  if (fundedAt && inRange(fundedAt, period.start, period.end)) return true;
  if (FI_CLOSED_STAGES.includes(deal.stage) && deal.stageEnteredAt && inRange(new Date(deal.stageEnteredAt), period.start, period.end)) return true;
  return false;
}

function dealTouchedInPeriod(deal: any, period: ResolvedPerformancePeriod): boolean {
  if (dealClosedInPeriod(deal, period)) return true;
  if (deal.stageEnteredAt && inRange(new Date(deal.stageEnteredAt), period.start, period.end) && FI_STAGES.includes(deal.stage)) return true;
  return (deal.stageHistory || []).some((entry: any) => entry?.enteredAt && inRange(new Date(entry.enteredAt), period.start, period.end) && FI_STAGES.includes(entry.stage));
}

function readyForFiAt(deal: any): Date | null {
  const entry = (deal.stageHistory || []).find((row: any) => row?.stage === 'ready_for_fi' && row?.enteredAt);
  return entry?.enteredAt ? new Date(entry.enteredAt) : null;
}

function isOutOfState(deal: any): boolean {
  if (deal.worksheet?.outOfState === true) return true;
  const state = String(deal.customer?.address?.state || '').trim().toUpperCase();
  return Boolean(state && state !== 'UT' && state !== 'UTAH');
}

async function buildFinanceLane(
  orgId: string,
  period: ResolvedPerformancePeriod,
  storeFilter: string,
  index: PeopleIndex,
  stores: StoreRecord[],
  weights: ReturnType<typeof mergeStoredScoringWeights>,
  dataNotes: string[],
): Promise<BuiltLane> {
  const orgObjectId = new mongoose.Types.ObjectId(orgId);
  const [deals, deskSettings, dcDeals] = await Promise.all([
    DealDeskDeal.find({
      organizationId: orgObjectId,
      'dead.at': null,
      stage: { $in: [...FI_STAGES, 'cancelled', 'follow_up'] },
      'duplicateOf.at': null,
    }).select('dealNumber stage followUpFromStatus stageEnteredAt stageHistory financeManager signedFinanceManager signedConfirmation salesperson fourSquare customer worksheet vehicle timestamps dead duplicateOf dcDealNumber externalRefs dcHandoff').lean(),
    DealDeskSettings.findOne({ organizationId: orgObjectId }).select('financeManagerIds').lean(),
    DealersCloudClosedDeal.find({ organizationId: orgObjectId })
      .select('dealId stockNumber vin buyerName dealStatusText backendProfit backendGross productProfit financeReserve reserve amPrice vscPrice vtrPrice')
      .lean(),
  ]);
  const listedFinanceManagerKeys = new Set<string>();
  for (const id of ((deskSettings as any)?.financeManagerIds || [])) {
    const key = personKey(index, id);
    if (key) listedFinanceManagerKeys.add(key);
  }

  const leadIds = (deals as any[]).map((deal) => deal.customer?.leadId).filter(Boolean);
  const linkedLeads = leadIds.length
    ? await Lead.find({ _id: { $in: leadIds }, organizationId: orgObjectId }).select('location vehicle vehicleId').lean()
    : [];
  const leadById = new Map((linkedLeads as any[]).map((lead) => [String(lead._id), lead]));
  const leadVehicleIds = (linkedLeads as any[]).map((lead) => lead.vehicleId).filter(Boolean);
  const leadVehicles = leadVehicleIds.length
    ? await Vehicle.find({ _id: { $in: leadVehicleIds } }).select('dealerCity stockNumber').lean()
    : [];
  const leadVehicleById = new Map((leadVehicles as any[]).map((row) => [String(row._id), row]));

  const feedback = await CustomerFeedback.find({
    organizationId: orgId,
    status: 'answered',
    answeredAt: { $gte: period.start, $lt: period.end },
    rating: { $ne: null },
  }).select('leadId appointmentId rating comment').lean();

  const appointments = await Appointment.find({
    organizationId: { $in: orgVariants(orgId).map(String) },
    _id: { $in: (feedback as any[]).map((row) => row.appointmentId).filter(Boolean) },
  }).select('salesperson').lean();
  const appointmentById = new Map((appointments as any[]).map((row) => [String(row._id), row]));

  const financeInputs = new Map<string, { deals: FinanceDealScoreInput[]; touched: number; reviews: ReviewScoreInput[]; stores: Map<string, LeaderboardRepStore>; revenues: number[]; backends: number[]; missingBackend: number; source: { dc: number; desk: number; missing: number }; retail: number }>();
  const ensure = (key: string) => {
    if (!financeInputs.has(key)) {
      financeInputs.set(key, { deals: [], touched: 0, reviews: [], stores: new Map(), revenues: [], backends: [], missingBackend: 0, source: { dc: 0, desk: 0, missing: 0 }, retail: 0 });
    }
    return financeInputs.get(key)!;
  };

  const storeBuckets = new Map<string, { units: number; dealCount: number; revenues: number[]; backends: number[] }>();
  let missingTurn = 0;
  let dealDeskLinkedCount = 0;
  const laneSource = { dc: 0, desk: 0, missing: 0 };
  let laneMissingBackend = 0;

  const storeCodeFor = (deal: any) => {
    const linkedLead = deal.customer?.leadId ? leadById.get(String(deal.customer.leadId)) : null;
    const linkedVehicle = linkedLead?.vehicleId ? leadVehicleById.get(String(linkedLead.vehicleId)) : null;
    return resolveFinanceStoreCode(stores, {
      dealDealerCity: deal.vehicle?.dealerCity,
      dealStock: deal.vehicle?.stockNumber,
      leadLocation: linkedLead?.location,
      leadDealerCity: dealerCityOf(linkedLead?.vehicle),
      inventoryDealerCity: linkedVehicle?.dealerCity,
      leadStock: stockNumberOf(linkedLead?.vehicle),
      inventoryStock: linkedVehicle?.stockNumber,
    });
  };
  const storeAllowed = (storeCode: string) => {
    if (storeFilter === 'online') return false;
    if (storeFilter !== 'all' && storeCode !== storeFilter) return false;
    return true;
  };

  const contracted = dedupeContractedDeals((deals as any[]).filter((deal) => isContractedState(deal)))
    .filter((deal) => inPeriod(firstContractAt(deal), period.start, period.end));
  const contractedIds = new Set(contracted.map((deal) => String(deal._id)));

  for (const deal of deals as any[]) {
    const contractedNow = contractedIds.has(String(deal._id));
    if (isContractedState(deal) && !contractedNow) continue;
    const unwound = deal.stage === 'cancelled' && Boolean(firstContractAt(deal)) && inPeriod(
      deal.timestamps?.cancelledAt ? new Date(deal.timestamps.cancelledAt) : (deal.stageEnteredAt ? new Date(deal.stageEnteredAt) : null),
      period.start,
      period.end,
    );
    if (!contractedNow && !unwound && !dealTouchedInPeriod(deal, period)) continue;
    const fm = signingFinanceManager(deal);
    const fmKey = fm?.id ? personKey(index, fm.id) : null;
    if (!fmKey) continue;
    const storeCode = storeCodeFor(deal);
    if (!storeAllowed(storeCode)) continue;

    const signedAt = firstContractAt(deal);
    const readyAt = readyForFiAt(deal);
    if (contractedNow && (!readyAt || !signedAt)) missingTurn += 1;
    const dcMatch = contractedNow ? matchDcDeal(deal, dcDeals as any[]) : null;
    const profit = contractedNow ? pickBackendProfit(deal, dcMatch) : { amount: null, source: 'missing' as const, missing: true };
    const input = ensure(fmKey);
    input.touched += 1;
    input.deals.push({
      closed: contractedNow,
      purchaseType: deal.fourSquare?.purchaseType || null,
      backendProducts: contractedNow ? (profit.amount ?? 0) : null,
      outOfState: isOutOfState(deal),
      readyForFiAt: readyAt,
      signedAt,
      unwound: Boolean(unwound),
    });
    if (contractedNow) {
      dealDeskLinkedCount += 1;
      const revenue = typeof deal.fourSquare?.salePrice === 'number' ? deal.fourSquare.salePrice : null;
      const backend = profit.amount ?? 0;
      if (revenue != null) input.revenues.push(revenue);
      input.backends.push(backend);
      if (profit.missing) input.missingBackend += 1;
      input.source[profit.source] += 1;
      laneSource[profit.source] += 1;
      if (profit.missing) laneMissingBackend += 1;
      const retail = typeof dcMatch?.amPrice === 'number' && Number.isFinite(dcMatch.amPrice) ? dcMatch.amPrice : null;
      if (retail != null) input.retail += retail;
      const label = storeLabelForCode(stores, storeCode);
      addStore(input.stores, storeCode, label, 1, revenue);
      bumpStoreBucket(storeBuckets, storeCode, revenue, backend);
    }
  }

  for (const review of feedback as any[]) {
    const appointment = review.appointmentId ? appointmentById.get(String(review.appointmentId)) : null;
    const key = (appointment?.salesperson?.crmUserId && personKey(index, appointment.salesperson.crmUserId))
      || (appointment?.salesperson?.userId && personKey(index, appointment.salesperson.userId))
      || null;
    if (!key || !financeInputs.has(key)) continue;
    const person = index.people.get(key);
    financeInputs.get(key)!.reviews.push({
      rating: Number(review.rating),
      named: reviewMentionsName(review.comment, person?.name || ''),
    });
  }

  if (missingTurn) dataNotes.push(`${missingTurn} contracted deal(s) were missing ready_for_fi or a first contract date, so fast-turnaround stayed unavailable for those deals.`);
  dataNotes.push('F&I deals count once, on the first contract date. Dead, cancelled, and never-signed deals are excluded. Back-end profit uses DealersCloud deal-detail product price minus cost plus finance reserve when that profit is stored, then the amount confirmed at signing, then Deal Desk Products. Deal-list retail prices are not profit.');
  dataNotes.push('Deal Desk Penalties are paused by default, matching the F&I playbook.');
  dataNotes.push('We Owe and hire/retain 60+ days are not stored as Deal Desk events, so those lines stay unavailable or manual.');
  dataNotes.push('Front-end discount is paused and also lacks a reliable sold-discount amount.');

  const roster = Array.from(index.people.values()).filter((person) => isOnDepartmentRoster({
    lane: 'finance',
    name: person.name,
    email: person.email,
    department: person.department,
    title: person.title,
    assistant: person.assistant,
    bot: person.bot,
    system: person.system,
    hasLaneActivity: financeInputs.has(person.key),
    listedForLane: listedFinanceManagerKeys.has(person.key),
  }));
  const offTeamAssignees = roster.filter((person) => (
    financeInputs.has(person.key)
    && !isFinanceDepartment(person.department)
    && !isFinanceTitle(person.title)
    && !listedFinanceManagerKeys.has(person.key)
  ));
  if (offTeamAssignees.length) {
    dataNotes.push(`${offTeamAssignees.length} F&I deal assignee(s) are not on the Finance team by department, title, or Deal Desk finance-manager list; they stay on the board so their deals are not dropped.`);
  }

  const rows: LeaderboardRepRow[] = roster.map((person) => {
    const input = financeInputs.get(person.key) || { deals: [], touched: 0, reviews: [], stores: new Map(), revenues: [], backends: [], missingBackend: 0, source: { dc: 0, desk: 0, missing: 0 }, retail: 0 };
    const scored = scoreFinanceRep({
      deals: input.deals,
      fiDealsTouched: input.touched,
      reviews: input.reviews,
      hireAndRetain: 0,
      tracking: {},
    }, weights.finance, weights.dealDeskPenaltiesPaused);
    const closedCount = input.deals.filter((deal) => deal.closed).length;
    const revenue = moneyOrNull(input.revenues);
    const backendTotal = moneyOrNull(input.backends);
    return {
      personKey: person.key,
      name: person.name,
      avatarUrl: person.avatar || null,
      roleLabel: 'Finance',
      department: person.department,
      stores: Array.from(input.stores.values()),
      primaryMetric: closedCount,
      units: closedCount,
      rawDeals: input.deals.length,
      revenue,
      backendTotal,
      avgBackendPerDeal: avgOrNull(backendTotal, closedCount),
      contractedDeals: closedCount,
      backendProfit: backendTotal,
      pvr: avgOrNull(backendTotal, closedCount),
      missingBackendCount: input.missingBackend,
      backendSource: input.source,
      dcAftermarketRetail: input.retail || null,
      salesRank: 0,
      performanceRank: 0,
      score: scored.score,
      isLagging: false,
      breakdown: scored.breakdown,
    };
  });

  const unassignedRow = unassignedStoreRow(storeBuckets);
  const storeRows: PerformanceStoreRow[] = [
    ...stores.map((store) => storeRowFromBucket(store.code, store.name, storeBuckets.get(store.code))),
    ...(unassignedRow ? [unassignedRow] : []),
  ];
  const laneTotals = totalsFromBuckets(storeBuckets, storeFilter, { financeOnlineEmpty: true });
  return {
    rows,
    stores: [{
      code: ALL_STORES.code,
      label: ALL_STORES.label,
      units: laneTotals.units,
      dealCount: laneTotals.dealCount,
      revenue: laneTotals.revenue,
      backendTotal: laneTotals.backendTotal,
      avgBackendPerDeal: laneTotals.avgBackendPerDeal,
    }, ...storeRows],
    totals: {
      units: laneTotals.units,
      revenue: laneTotals.revenue,
      backendTotal: laneTotals.backendTotal,
      avgBackendPerDeal: laneTotals.avgBackendPerDeal,
      contractedDeals: laneTotals.dealCount,
      backendProfit: laneTotals.backendTotal,
      pvr: laneTotals.avgBackendPerDeal,
      missingBackendCount: laneMissingBackend,
      backendSource: laneSource,
      activeRepCount: rows.filter((row) => index.people.get(row.personKey)?.active).length,
      dealDeskLinkedCount,
      dataNotes,
    },
    eligibleKeys: new Set(),
  };
}

async function assembleLane(
  orgId: string,
  lane: PerformanceLane,
  period: ResolvedPerformancePeriod,
  storeFilter: string,
  index: PeopleIndex,
  stores: StoreRecord[],
  weights: ReturnType<typeof mergeStoredScoringWeights>,
  dataNotes: string[],
): Promise<{ ranked: LeaderboardRepRow[]; built: BuiltLane; eligibleKeys: Set<string> }> {
  const built = lane === 'finance'
    ? await buildFinanceLane(orgId, period, storeFilter, index, stores, weights, dataNotes)
    : await buildSalesLane(orgId, period, storeFilter, index, stores, weights, dataNotes, lane);
  const shifts = await scheduledDaysByPerson(orgId, index, period, dataNotes);
  const eligibleKeys = new Set<string>();
  for (const row of built.rows) {
    const person = index.people.get(row.personKey);
    if (!person) continue;
    const shift = shifts.get(person.key) || { days: null, roleHasScheduleData: false };
    const eligibility: EligibilityPerson = {
      personKey: person.key,
      assistant: person.assistant,
      bot: person.bot,
      system: person.system,
      active: person.active,
      offboarded: person.offboarded,
      suspendedByOffboard: person.suspendedByOffboard,
      department: person.department,
      scheduledShiftDays: shift.days,
      roleHasScheduleData: shift.roleHasScheduleData,
    };
    if (isEligibleForBottom(eligibility) && person.active) eligibleKeys.add(person.key);
  }
  const ranked = assignRanks(built.rows, lane);
  return { ranked, built, eligibleKeys };
}

export async function buildPerformanceLeaderboard(
  orgId: string,
  query: { lane?: unknown; period?: unknown; from?: unknown; to?: unknown; store?: unknown },
  viewer: {
    canViewBottom: boolean;
    canEditWeights: boolean;
    selfIds: string[];
    selfEmail: string;
    department?: string | null;
    title?: string | null;
    preferredLane?: PreferredLane;
  },
  now: Date = new Date(),
): Promise<PerformanceLeaderboardResponse> {
  if (!mongoose.isValidObjectId(orgId)) throw new ApiError(400, 'Organization context missing');
  const settings = await getBoardSettings(orgId);
  const weights = mergeStoredScoringWeights((settings as any).scoringWeights);
  const timezone = isValidTimeZone(settings.timezone) ? settings.timezone : COMPANY_TZ;
  const period = resolvePerformancePeriod(query, timezone, now);
  const lane = parseLane(query.lane, query.store);
  const [index, stores] = await Promise.all([loadPeople(orgId), loadStores(orgId)]);
  const storeFilter = parseStoreFilter(query.store, stores);
  const dataNotes: string[] = [];
  const current = await assembleLane(orgId, lane, period, storeFilter, index, stores, weights, dataNotes);

  let previousRanked: LeaderboardRepRow[] = [];
  try {
    const prev = previousPeriod(period);
    const prevPeriod: ResolvedPerformancePeriod = {
      key: 'custom',
      label: 'Previous',
      from: prev.from,
      to: prev.to,
      timezone,
      start: prev.start,
      end: prev.end,
      days: period.days,
    };
    previousRanked = (await assembleLane(orgId, lane, prevPeriod, storeFilter, index, stores, weights, [])).ranked;
  } catch {
    previousRanked = [];
  }

  const compareDealsRank = (a: LeaderboardRepRow, b: LeaderboardRepRow) => compareLaneDealsRank(lane, a, b);
  const salesBottom = bottomRows(current.ranked, current.eligibleKeys, compareDealsRank);
  const performanceBottom = bottomRows(current.ranked, current.eligibleKeys, comparePerformanceRank);
  const laggingKeys = new Set([...salesBottom, ...performanceBottom].map((row) => row.personKey));
  const ranked = markLagging(current.ranked, laggingKeys);
  const selfKey = viewer.selfIds.map((id) => index.idToKey.get(id)).find(Boolean)
    || (viewer.selfEmail ? (index.people.has(emailKey(viewer.selfEmail)) ? emailKey(viewer.selfEmail) : null) : null);

  const payload: PerformanceLeaderboardResponse = {
    lane,
    preferredLane: viewer.preferredLane || 'auto',
    defaultLane: resolveOpeningLane(viewer.preferredLane || 'auto', { department: viewer.department, title: viewer.title }),
    period: { key: period.key, label: period.label, from: period.from, to: period.to, timezone: period.timezone },
    standingsNote: STANDINGS_NOTE,
    storeFilter,
    stores: current.built.stores,
    totals: { ...current.built.totals, dataNotes: Array.from(new Set(current.built.totals.dataNotes)) },
    weights,
    ruleMeta: buildRuleMeta(weights),
    dealDeskPenaltiesPaused: weights.dealDeskPenaltiesPaused,
    canViewBottom: viewer.canViewBottom,
    canEditWeights: viewer.canEditWeights,
    salesTop: topRows(ranked, compareDealsRank),
    salesBottom,
    performanceTop: topRows(ranked, comparePerformanceRank),
    performanceBottom,
    rows: ranked,
    self: selfKey ? ranked.find((row) => row.personKey === selfKey) || null : null,
    biggestClimber: findBiggestClimber(ranked, previousRanked),
  };
  return redactPerformanceResponse(payload, { canViewBottom: viewer.canViewBottom, selfKey });
}
