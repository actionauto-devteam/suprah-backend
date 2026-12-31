import mongoose from 'mongoose';
import { ICrmUser } from '../../models/CrmUser.model';
import EmployeeShiftSchedule, { WeeklyPattern } from '../../models/EmployeeShiftSchedule.model';
import EmployeeShiftOverride from '../../models/EmployeeShiftOverride.model';
import TimeOffRequest from '../../models/TimeOffRequest.model';
import { ApiError } from '../../utils/ApiError';
import { getActiveOrgDepartments } from '../department.service';
import { canManageTeamShifts, dealershipIdOf, requireDealershipMember, requireTeamShiftManager } from './access';
import {
  DEFAULT_TIMEZONE,
  addDays,
  eachDate,
  isValidTimezone,
  optionalTimeString,
  requireDateString,
  resolveTimezone,
  todayInTimezone,
} from './dates';
import { parseWeeklyPattern, toUiWeeklySchedule, weeklyPatternFromBody } from './pattern';
import { resolveEmployeeDay, TimeOffCover } from './resolve';
import {
  departmentMatches,
  loadActiveStaff,
  loadStaffMember,
  matchesSearch,
  resolveDepartment,
  toStaffMembers,
} from './staff';

const BOARD_STATUSES = new Set(['on_shift', 'day_off', 'time_off', 'unscheduled']);

function queryString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function pickTimezone(schedules: Array<{ timezone?: string }>): string {
  const counts = new Map<string, number>();
  for (const schedule of schedules) {
    const tz = resolveTimezone(schedule.timezone);
    counts.set(tz, (counts.get(tz) || 0) + 1);
  }
  let winner = DEFAULT_TIMEZONE;
  let best = 0;
  for (const [tz, count] of counts) {
    if (count > best) {
      winner = tz;
      best = count;
    }
  }
  return winner;
}

function coveringTimeOff(
  requests: Array<{
    _id: unknown;
    employeeUserId: unknown;
    type: TimeOffCover['type'];
    partialDay: TimeOffCover['partialDay'];
    startDate: string;
    endDate: string;
  }>,
  userId: string,
  date: string,
): TimeOffCover | null {
  const match = requests.find((request) =>
    String(request.employeeUserId) === userId
    && request.startDate <= date
    && request.endDate >= date,
  );
  if (!match) return null;
  return {
    id: String(match._id),
    type: match.type,
    partialDay: match.partialDay,
    startDate: match.startDate,
    endDate: match.endDate,
  };
}

async function loadBoardContext(dealershipId: string, dates: string[]) {
  const startDate = dates[0];
  const endDate = dates[dates.length - 1];
  const [users, schedules, overrides, timeOff] = await Promise.all([
    loadActiveStaff(dealershipId),
    EmployeeShiftSchedule.find({ dealershipId }).lean(),
    EmployeeShiftOverride.find({ dealershipId, date: { $in: dates } }).lean(),
    TimeOffRequest.find({
      dealershipId,
      status: 'approved',
      startDate: { $lte: endDate },
      endDate: { $gte: startDate },
    }).lean(),
  ]);
  const staff = await toStaffMembers(dealershipId, users);
  const scheduleByUser = new Map(schedules.map((row) => [String(row.userId), row]));
  const overrideByUserDate = new Map(overrides.map((row) => [`${row.userId}:${row.date}`, row]));
  return {
    staff,
    schedules,
    scheduleByUser,
    overrideByUserDate,
    timeOff,
    timezone: pickTimezone(schedules),
  };
}

async function pendingTimeOffCount(actor: ICrmUser, dealershipId: string, canManage: boolean): Promise<number> {
  if (canManage) {
    return TimeOffRequest.countDocuments({ dealershipId, status: 'pending' });
  }
  return TimeOffRequest.countDocuments({
    dealershipId,
    status: 'pending',
    employeeUserId: actor._id,
  });
}

function emptyDepartmentCounts() {
  return { onShift: 0, dayOff: 0, timeOff: 0, unscheduled: 0, total: 0 };
}

export async function getShiftBoard(actorInput: ICrmUser | undefined, query: Record<string, unknown>, now: Date = new Date()) {
  const actor = requireDealershipMember(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const canManage = await canManageTeamShifts(actor);
  const previewTimezone = DEFAULT_TIMEZONE;
  const date = query.date ? requireDateString(query.date, 'date') : todayInTimezone(previewTimezone, now);
  const departmentId = queryString(query.departmentId);
  const status = queryString(query.status);
  const search = queryString(query.search);
  if (status && !BOARD_STATUSES.has(status)) {
    throw new ApiError(400, 'status must be on_shift, day_off, time_off, or unscheduled.');
  }

  const context = await loadBoardContext(dealershipId, [date]);
  const timezone = context.timezone;
  const resolvedDate = query.date ? date : todayInTimezone(timezone, now);
  const resolvedContext = resolvedDate === date ? context : await loadBoardContext(dealershipId, [resolvedDate]);
  const department = departmentId ? await resolveDepartment(dealershipId, departmentId) : undefined;

  const employees = resolvedContext.staff
    .filter((member) => departmentMatches(member, department, departmentId) && matchesSearch(member, search))
    .map((member) => {
      const schedule = resolvedContext.scheduleByUser.get(member.userId);
      const override = resolvedContext.overrideByUserDate.get(`${member.userId}:${resolvedDate}`);
      const resolved = resolveEmployeeDay({
        date: resolvedDate,
        timezone: resolveTimezone(schedule?.timezone || timezone),
        now,
        timeOff: coveringTimeOff(resolvedContext.timeOff, member.userId, resolvedDate),
        override: override ? {
          status: override.status,
          startTime: override.startTime,
          endTime: override.endTime,
          note: override.note,
        } : null,
        weeklyPattern: schedule?.weeklyPattern,
      });
      return {
        userId: member.userId,
        name: member.name,
        email: member.email,
        role: member.role,
        avatarUrl: member.avatarUrl,
        departmentId: member.departmentId,
        departmentName: member.departmentName,
        status: resolved.status,
        isOnShiftNow: resolved.isOnShiftNow,
        startTime: resolved.startTime,
        endTime: resolved.endTime,
        source: resolved.source,
        timeOff: resolved.timeOff,
        note: resolved.note,
      };
    });

  const summary = {
    totalEmployees: employees.length,
    onShift: employees.filter((row) => row.status === 'on_shift').length,
    onShiftNow: employees.filter((row) => row.isOnShiftNow).length,
    dayOff: employees.filter((row) => row.status === 'day_off').length,
    timeOff: employees.filter((row) => row.status === 'time_off').length,
    unscheduled: employees.filter((row) => row.status === 'unscheduled').length,
    pendingTimeOffRequests: await pendingTimeOffCount(actor, dealershipId, canManage),
  };

  const departmentsCatalog = await getActiveOrgDepartments(dealershipId);
  const departmentCounts = new Map<string, ReturnType<typeof emptyDepartmentCounts> & { id: string; name: string }>();
  for (const departmentEntry of departmentsCatalog) {
    departmentCounts.set(departmentEntry._id || departmentEntry.key, {
      id: departmentEntry._id || departmentEntry.key,
      name: departmentEntry.label,
      ...emptyDepartmentCounts(),
    });
  }
  for (const employee of employees) {
    const key = employee.departmentId || employee.departmentName || 'unassigned';
    if (!departmentCounts.has(key)) {
      departmentCounts.set(key, {
        id: employee.departmentId || key,
        name: employee.departmentName || 'Unassigned',
        ...emptyDepartmentCounts(),
      });
    }
    const bucket = departmentCounts.get(key)!;
    bucket.total += 1;
    if (employee.status === 'on_shift') bucket.onShift += 1;
    if (employee.status === 'day_off') bucket.dayOff += 1;
    if (employee.status === 'time_off') bucket.timeOff += 1;
    if (employee.status === 'unscheduled') bucket.unscheduled += 1;
  }

  const filteredEmployees = status ? employees.filter((row) => row.status === status) : employees;

  return {
    date: resolvedDate,
    timezone,
    summary,
    departments: [...departmentCounts.values()]
      .filter((row) => row.total > 0 || !departmentId)
      .map(({ unscheduled, ...row }) => row),
    employees: filteredEmployees,
  };
}

export async function getShiftWeek(actorInput: ICrmUser | undefined, query: Record<string, unknown>, now: Date = new Date()) {
  const actor = requireDealershipMember(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const startDate = query.startDate
    ? requireDateString(query.startDate, 'startDate')
    : todayInTimezone(DEFAULT_TIMEZONE, now);
  const dates = eachDate(startDate, addDays(startDate, 6));
  const departmentId = queryString(query.departmentId);
  const search = queryString(query.search);
  const context = await loadBoardContext(dealershipId, dates);
  const department = departmentId ? await resolveDepartment(dealershipId, departmentId) : undefined;
  const staff = context.staff.filter((member) => departmentMatches(member, department, departmentId) && matchesSearch(member, search));

  const dailySummary: Record<string, { onShift: number; dayOff: number; timeOff: number }> = {};
  for (const date of dates) dailySummary[date] = { onShift: 0, dayOff: 0, timeOff: 0 };

  const employees = staff.map((member) => {
    const schedule = context.scheduleByUser.get(member.userId);
    const days: Record<string, {
      status: string;
      startTime?: string;
      endTime?: string;
      source: string;
      timeOffType?: string;
      note?: string;
    }> = {};
    for (const date of dates) {
      const override = context.overrideByUserDate.get(`${member.userId}:${date}`);
      const timeOff = coveringTimeOff(context.timeOff, member.userId, date);
      const resolved = resolveEmployeeDay({
        date,
        timezone: resolveTimezone(schedule?.timezone || context.timezone),
        now,
        timeOff,
        override: override ? {
          status: override.status,
          startTime: override.startTime,
          endTime: override.endTime,
          note: override.note,
        } : null,
        weeklyPattern: schedule?.weeklyPattern,
      });
      days[date] = {
        status: resolved.status,
        startTime: resolved.startTime,
        endTime: resolved.endTime,
        source: resolved.source,
        timeOffType: resolved.timeOff?.type,
        note: resolved.note,
      };
      if (resolved.status === 'on_shift') dailySummary[date].onShift += 1;
      if (resolved.status === 'day_off') dailySummary[date].dayOff += 1;
      if (resolved.status === 'time_off') dailySummary[date].timeOff += 1;
    }
    return {
      userId: member.userId,
      name: member.name,
      email: member.email,
      role: member.role,
      avatarUrl: member.avatarUrl,
      departmentId: member.departmentId,
      departmentName: member.departmentName,
      days,
    };
  });

  return {
    startDate,
    dates,
    timezone: context.timezone,
    dailySummary,
    employees,
  };
}

export async function listShiftSchedules(actorInput: ICrmUser | undefined) {
  const actor = await requireTeamShiftManager(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const [users, schedules] = await Promise.all([
    loadActiveStaff(dealershipId),
    EmployeeShiftSchedule.find({ dealershipId }).lean(),
  ]);
  const staff = await toStaffMembers(dealershipId, users);
  const scheduleByUser = new Map(schedules.map((row) => [String(row.userId), row]));
  return {
    employees: staff.map((member) => {
      const schedule = scheduleByUser.get(member.userId);
      return {
        userId: member.userId,
        name: member.name,
        email: member.email,
        role: member.role,
        avatarUrl: member.avatarUrl,
        departmentId: member.departmentId,
        departmentName: member.departmentName,
        weeklyPattern: schedule?.weeklyPattern || null,
        weekly: toUiWeeklySchedule(schedule?.weeklyPattern) || null,
        timezone: schedule?.timezone || DEFAULT_TIMEZONE,
        configured: Boolean(schedule),
      };
    }),
  };
}

async function upsertSchedule(dealershipId: string, userId: string, weeklyPattern: WeeklyPattern, timezone: string, actorId: string) {
  return EmployeeShiftSchedule.findOneAndUpdate(
    { dealershipId, userId },
    {
      $set: {
        weeklyPattern,
        timezone,
        updatedByUserId: actorId,
      },
      $setOnInsert: { dealershipId, userId },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

export async function updateShiftSchedule(actorInput: ICrmUser | undefined, userId: string, body: Record<string, unknown>) {
  const actor = await requireTeamShiftManager(actorInput);
  const dealershipId = dealershipIdOf(actor);
  await loadStaffMember(dealershipId, userId);
  const weeklyPattern = parseWeeklyPattern(weeklyPatternFromBody(body));
  const timezone = body.timezone == null || body.timezone === ''
    ? DEFAULT_TIMEZONE
    : (isValidTimezone(body.timezone) ? String(body.timezone).trim() : (() => { throw new ApiError(400, 'timezone must be a valid IANA timezone.'); })());
  const schedule = await upsertSchedule(dealershipId, userId, weeklyPattern, timezone, String(actor._id));
  return {
    schedule: {
      userId,
      weeklyPattern: schedule?.weeklyPattern,
      weekly: toUiWeeklySchedule(schedule?.weeklyPattern),
      timezone: schedule?.timezone,
      updatedByUserId: String(actor._id),
    },
  };
}

async function resolveBulkUserIds(dealershipId: string, body: Record<string, unknown>): Promise<string[]> {
  const userIds = Array.isArray(body.userIds) ? body.userIds.map((id) => String(id)).filter(Boolean) : [];
  if (userIds.length) return [...new Set(userIds)];

  const departmentId = typeof body.departmentId === 'string' ? body.departmentId.trim() : '';
  if (!departmentId) throw new ApiError(400, 'userIds must include at least one employee.');

  const department = await resolveDepartment(dealershipId, departmentId);
  const staff = await toStaffMembers(dealershipId, await loadActiveStaff(dealershipId));
  const matched = staff
    .filter((member) => departmentMatches(member, department, departmentId))
    .map((member) => member.userId);
  if (!matched.length) throw new ApiError(400, 'No employees found for that department.');
  return matched;
}

export async function bulkUpdateShiftSchedules(actorInput: ICrmUser | undefined, body: Record<string, unknown>) {
  const actor = await requireTeamShiftManager(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const uniqueIds = await resolveBulkUserIds(dealershipId, body);
  for (const userId of uniqueIds) {
    if (!mongoose.isValidObjectId(userId)) throw new ApiError(400, 'Each userId must be a valid employee id.');
    await loadStaffMember(dealershipId, userId);
  }
  const weeklyPattern = parseWeeklyPattern(weeklyPatternFromBody(body));
  const timezone = body.timezone == null || body.timezone === ''
    ? DEFAULT_TIMEZONE
    : (isValidTimezone(body.timezone) ? String(body.timezone).trim() : (() => { throw new ApiError(400, 'timezone must be a valid IANA timezone.'); })());

  await Promise.all(uniqueIds.map((userId) => upsertSchedule(dealershipId, userId, weeklyPattern, timezone, String(actor._id))));
  return {
    updated: uniqueIds.length,
    userIds: uniqueIds,
    weeklyPattern,
    weekly: toUiWeeklySchedule(weeklyPattern),
    timezone,
  };
}

export async function upsertShiftOverride(actorInput: ICrmUser | undefined, body: Record<string, unknown>) {
  const actor = await requireTeamShiftManager(actorInput);
  const dealershipId = dealershipIdOf(actor);
  const userId = String(body.userId || '');
  const date = requireDateString(body.date, 'date');
  await loadStaffMember(dealershipId, userId);

  if (body.clear === true) {
    await EmployeeShiftOverride.deleteOne({ dealershipId, userId, date });
    return { cleared: true, userId, date };
  }

  if (body.status !== 'on_shift' && body.status !== 'day_off') {
    throw new ApiError(400, 'status must be on_shift or day_off.');
  }
  const startTime = optionalTimeString(body.startTime, 'startTime');
  const endTime = optionalTimeString(body.endTime, 'endTime');
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : undefined;

  const override = await EmployeeShiftOverride.findOneAndUpdate(
    { dealershipId, userId, date },
    {
      $set: {
        status: body.status,
        startTime,
        endTime,
        note,
        updatedByUserId: actor._id,
      },
      $setOnInsert: { dealershipId, userId, date },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  return {
    override: {
      id: String(override?._id),
      userId,
      date,
      status: override?.status,
      startTime: override?.startTime,
      endTime: override?.endTime,
      note: override?.note,
    },
  };
}
