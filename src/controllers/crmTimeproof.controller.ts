import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
// v1.4.0
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import TimeLog from '../models/TimeLog.model';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import TimeproofArchive from '../models/TimeproofArchive.model';
import AgentHeartbeat from '../models/AgentHeartbeat.model';
import ActivityInterval from '../models/ActivityInterval.model';
import { storageService, BucketType } from '../services/storage.service';
import { getSignedProofUrl } from '../utils/signedUrlCache';
import { emitToUser, emitToShiftBoard, isCrmUserOnline, getSocketIO } from '../utils/socketEmitter';
import CrmPushService from '../services/crmPush.service';
import { getVapidDiagnostics } from '../utils/vapidDiagnostics';
import ExcludedScreenshot from '../models/ExcludedScreenshot.model';
import ScreenshotDeduction from '../models/ScreenshotDeduction.model';
import AuditLog from '../models/AuditLog.model';
import { purgeArchivedTimeproof } from '../utils/timeproofArchivePurge.util';
import { checkTrayAccess, sendTrayActiveElsewhere } from '../services/trayClaim.service';
import { hasPayrollAccess } from '../utils/payrollAccess.util';
import { SystemLog } from '../models/SystemLog.model';
import { HourlyRateChangeLog } from '../models/HourlyRateChangeLog.model';
import { PayPeriodLock } from '../models/PayPeriodLock.model';
import { isTimeEditExempt, isIdleDetectionExemptDept, isIdleVideoProofEnabled } from '../config/departmentMonitoring';
import { resolveScreenshotsRequired } from '../utils/monitoringMode.util';
import { switchMonitoringDevice, getDeviceSwitchView } from '../services/monitoringDevice.service';
import { isDeviceSwitchEnabledForUser, isMonitoringDevice } from '../utils/deviceSwitch.util';
import { getAutoSwitchAwayMs, isAwayBlockActive } from '../utils/autoSwitch.util';
import { getActiveDevice } from '../utils/monitoringDeviceState.util';
import MonitoringDeviceState from '../models/MonitoringDeviceState.model';
import { COMPANY_TZ, getCompanyDayRange, getCompanyToday, isPayoutUnblurWindow } from '../utils/companyTimezone';
import { getPayPeriodBounds, getPayPeriodBoundsFor } from '../utils/payPeriod';
import { computeWeeklyOvertime, sumRegularSecondsInPeriod, WEEKLY_OT_THRESHOLD_SECONDS } from '../utils/payrollOvertime';
import { fireShiftAlert, postBatchedShiftAlertMessages } from '../services/shiftAlerts.service';
import { closeShiftForInactivity } from '../services/autoClockout.service';
import { isSeamlesslyResumableNote } from '../constants/autoClockoutNotes';
import { buildActivityLog, computePhonePeriods } from '../utils/activityLog.util';
import type { PhoneLocationUpdates } from '../utils/activityLog.util';
import LocationHistory from '../models/LocationHistory.model';
import notificationService from '../services/notification.service';
import sharp from 'sharp';
import logger from '../utils/logger';
import { getShiftStatusForActor } from '../utils/shiftStatus';
import { getLiveTrackingStartMs, looksLikeWrongClientClock, parseIntervalDate, saveActivityInterval } from '../utils/activityInterval.util';

const BREAK_LIMIT_SECONDS = 3600;
const BREAK_ADMIN_NOTIFY_SECONDS = BREAK_LIMIT_SECONDS + 5 * 60;

// Elapsed minutes since idleSince (itself anchored to the confirmed 10-min mark) that
// correspond to the "20 minutes real idle" (2nd warning) and "30 minutes real idle"
// (auto-end) stages of the staged idle escalation ladder.
const IDLE_STAGE2_ELAPSED_MIN = 10;
const IDLE_STAGE3_ELAPSED_MIN = 20;
const IDLE_ESCALATION_DEBUG_SCALE = Number(process.env.IDLE_ESCALATION_DEBUG_SCALE) || 1;
const IDLE_GRACE_WINDOW_MS = 3 * 60 * 1000;

const MAX_PUSH_SUBSCRIPTIONS = 6;

function dedupeUsersByEmail<T extends { email?: string; lastActive?: Date; updatedAt?: Date }>(users: T[]): T[] {
  const byEmail = new Map<string, T>();
  const noEmail: T[] = [];
  for (const u of users) {
    if (!u.email) { noEmail.push(u); continue; }
    const key = u.email.toLowerCase();
    const existing = byEmail.get(key);
    if (!existing) { byEmail.set(key, u); continue; }
    const activityOf = (x: T) => (x.lastActive ?? x.updatedAt)?.getTime() ?? 0;
    if (activityOf(u) > activityOf(existing)) byEmail.set(key, u);
  }
  return [...byEmail.values(), ...noEmail];
}

type ResolvedTargetUser = {
  _id: any;
  fullName: string;
  department?: string;
  organizationId?: any;
  userModel: 'CrmUser' | 'User';
};

async function resolveTargetUserAnyModel(userId: string, requestorOrgId: string | undefined): Promise<ResolvedTargetUser | null> {
  const crmTargetUser = await CrmUser.findOne({ _id: userId, organizationId: requestorOrgId }).select('department fullName organizationId').lean();
  if (crmTargetUser) {
    return {
      _id: crmTargetUser._id,
      fullName: crmTargetUser.fullName,
      department: crmTargetUser.department,
      organizationId: crmTargetUser.organizationId,
      userModel: 'CrmUser',
    };
  }
  const mainTargetUser = await User.findOne({ _id: userId }).lean();
  if (mainTargetUser) {
    return {
      _id: mainTargetUser._id,
      fullName: (mainTargetUser as any).name || (mainTargetUser as any).fullName || mainTargetUser.email || 'Employee',
      department: (mainTargetUser.personalInfo as any)?.department,
      organizationId: requestorOrgId,
      userModel: 'User',
    };
  }
  return null;
}

const MIN_ACTIVITY_COVERAGE = 0.65;

const HEARTBEAT_FRESH_MS = 15 * 60 * 1000;

/* ──────────────────────────────────────────────────────────────────────────
   Helpers — core session/calendar math now lives in utils/timeLogEngine.ts,
   shared with generalTimeclock.controller.ts and crm.controller.ts so the
   three no longer maintain separate copies of the same pairing logic.
────────────────────────────────────────────────────────────────────────── */
import {
  buildSessions, buildBreakSessions, buildCalendarMap, computeStreak,
  buildHourPattern, aggregateSummary, getWeekStart, toDateStr, toLocalDateStr,
  formatHours, buildIdleLog, attachWeekTotals, type CalendarDay,
} from '../utils/timeLogEngine';


export const getMyTimeproof = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const { range = '90' } = req.query;

  const startDate = new Date();
  startDate.setDate(startDate.getDate() - parseInt(range as string));
  startDate.setHours(0, 0, 0, 0);
  const endDate = new Date();
  endDate.setHours(23, 59, 59, 999);

  const logs = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: startDate, $lte: endDate },
  }).sort({ timestamp: 1 }).lean();

  const calendar = buildCalendarMap(logs, COMPANY_TZ);

  const todayStr = toLocalDateStr(new Date(), COMPANY_TZ);
  const allActivityIntervals = await ActivityInterval.find({
    userId: user._id,
    shiftDate: { $in: Object.keys(calendar) },
  }).lean();
  const activityByDate: Record<string, number> = {};
  for (const i of allActivityIntervals) {
    activityByDate[i.shiftDate] = (activityByDate[i.shiftDate] ?? 0) + i.durationSeconds;
  }


  for (const dateStr of Object.keys(calendar)) {
    if (dateStr === todayStr) continue;
    if ((activityByDate[dateStr] ?? 0) > 0) continue;

    const openSeconds = calendar[dateStr].sessions
      .filter(s => s.isOpen)
      .reduce((sum, s) => sum + s.duration, 0);

    if (openSeconds > 0) {
      calendar[dateStr].totalSeconds = Math.max(0, calendar[dateStr].totalSeconds - openSeconds);
    }
  }

  const deductions = await ScreenshotDeduction.find({
    userId: user._id,
    date: { $in: Object.keys(calendar) },
  }).select('date deductedSeconds').lean();
  for (const d of deductions) {
    if (calendar[d.date]) {
      calendar[d.date].totalSeconds = Math.max(0, calendar[d.date].totalSeconds - d.deductedSeconds);
    }
  }

  attachWeekTotals(calendar);

  const summary = aggregateSummary(calendar, COMPANY_TZ);
  const { streak, longestStreak } = computeStreak(calendar, COMPANY_TZ);
  const hourPattern = buildHourPattern(logs, COMPANY_TZ);

  const isLive = !!calendar[todayStr]?.sessions.find(s => s.isLive);

  res.json(
    new ApiResponse(200, {
      user: {
        _id: user._id,
        fullName: user.fullName,
        username: user.username,
        avatar: user.avatar,
        role: user.role,
      },
      calendar,
      summary,
      streak,
      longestStreak,
      hourPattern,
      isLive,
      range: { startDate, endDate },
    }, 'Timeproof data fetched')
  );
});

export const getMyIdleLog = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const { startDate: startDateStr, endDate: endDateStr } = req.query;
  if (!startDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(startDateStr as string)) {
    throw new ApiError(400, 'startDate is required (YYYY-MM-DD)');
  }
  if (!endDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(endDateStr as string)) {
    throw new ApiError(400, 'endDate is required (YYYY-MM-DD)');
  }

  const startDate = getCompanyDayRange(startDateStr as string).start;
  const endDate = new Date(getCompanyDayRange(endDateStr as string).end.getTime() - 1);

  const logs = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: startDate, $lte: endDate },
  }).sort({ timestamp: 1 }).lean();

  const activityIntervals = await ActivityInterval.find({
    userId: user._id,
    startAt: { $lte: endDate },
    endAt: { $gte: startDate },
  }).select('startAt endAt').lean();

  const idleExempt = await isIdleDetectionExemptDept(user.organizationId?.toString(), user.department);
  const idleLog = idleExempt ? [] : buildIdleLog(logs, activityIntervals, COMPANY_TZ, await getLiveTrackingStartMs(user._id));

  res.json(new ApiResponse(200, { idleLog, range: { startDate: startDateStr, endDate: endDateStr } }, 'Idle log fetched'));
});

export const getAllUsersTimeproof = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied — admin or manager role required');
  }

  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const todayMDTStr = getCompanyToday(now).todayStr;
  const weekStart = getWeekStart(now);
  const todayStr = todayMDTStr;

  const crmUsers = await CrmUser.find({ isActive: true, organizationId: requestor.organizationId }).select('-password').lean();

  const mainDeptByEmail = new Map<string, string>();
  try {
    const emails = crmUsers.map((u) => u.email).filter(Boolean) as string[];
    const mainUsersByEmail = await User.find({ email: { $in: emails } })
      .select('email personalInfo')
      .lean();
    mainUsersByEmail.forEach((mu) => {
      const dept = (mu.personalInfo as any)?.department;
      if (mu.email && dept && typeof dept === 'string' && dept.trim()) {
        mainDeptByEmail.set(mu.email, dept.trim());
      }
    });
  } catch {
  }

  const mainOnlyUsersRaw = await User.find({
    role: { $in: ['employee', 'admin', 'super_admin'] },
  }).select('fullName name email avatar role personalInfo lastActive updatedAt').lean();
  const mainOnlyUsers = dedupeUsersByEmail(mainOnlyUsersRaw);

  type TimeproofPerson = {
    _id: any;
    fullName: string;
    username?: string;
    avatar?: string;
    role: string;
    department?: string;
    email?: string;
    payrollLocation?: 'Utah' | 'Philippines';
  };

  const people: TimeproofPerson[] = [
    ...crmUsers.map((u): TimeproofPerson => ({
      _id: u._id,
      fullName: u.fullName,
      username: u.username,
      avatar: u.avatar,
      role: u.role,
      department: (u.department && u.department.trim()) || mainDeptByEmail.get(u.email) || undefined,
      email: u.email,
      payrollLocation: u.payrollLocation,
    })),
    ...mainOnlyUsers.map((u): TimeproofPerson => ({
      _id: u._id,
      fullName: (u as any).name || (u as any).fullName || u.email || 'Employee',
      avatar: u.avatar,
      role: u.role,
      department: (u.personalInfo as any)?.department,
      email: u.email,
    })),
  ];

  const allDeductions = await ScreenshotDeduction.find({
    userId: { $in: people.map((u) => u._id) },
  }).select('userId date deductedSeconds').lean();
  const deductionsByUser = new Map<string, Map<string, number>>();
  for (const d of allDeductions) {
    const uid = d.userId.toString();
    if (!deductionsByUser.has(uid)) deductionsByUser.set(uid, new Map());
    deductionsByUser.get(uid)!.set(d.date, d.deductedSeconds);
  }

  const allLogs = await TimeLog.find({
    userId: { $in: people.map((u) => u._id) },
    timestamp: { $gte: monthStart },
  }).sort({ timestamp: 1 }).lean();
  const logsByUser = new Map<string, typeof allLogs>();
  for (const log of allLogs) {
    const uid = log.userId.toString();
    if (!logsByUser.has(uid)) logsByUser.set(uid, []);
    logsByUser.get(uid)!.push(log);
  }

  const results = await Promise.all(
    people.map(async (u) => {
      const logs = logsByUser.get(u._id.toString()) ?? [];

      const calendar = buildCalendarMap(logs, COMPANY_TZ);
      const userDeductions = deductionsByUser.get(u._id.toString());
      if (userDeductions) {
        for (const [date, seconds] of userDeductions) {
          if (calendar[date]) calendar[date].totalSeconds = Math.max(0, calendar[date].totalSeconds - seconds);
        }
      }
      const summary = aggregateSummary(calendar, COMPANY_TZ);
      const { streak } = computeStreak(calendar, COMPANY_TZ);
      const isLive = !!calendar[todayStr]?.sessions.find(s => s.isLive);

      let isOnShift = false;
      let shiftStartedAt: string | null = null;
      for (const log of logs) {
        if (log.type === 'time-in') { isOnShift = true; shiftStartedAt = new Date(log.timestamp).toISOString(); }
        else if (log.type === 'time-out') { isOnShift = false; shiftStartedAt = null; }
      }

      const totalBreakSeconds = calendar[todayStr]?.breakSeconds ?? 0;
      const todayTotalWorkedSeconds = (calendar[todayStr]?.totalSeconds ?? 0) + totalBreakSeconds;
      const today = formatHours(calendar[todayStr]?.totalSeconds ?? 0);

      return {
        email: u.email,
        user: {
          _id: u._id,
          fullName: u.fullName,
          username: u.username,
          avatar: u.avatar,
          role: u.role,
          department: u.department,
          payrollLocation: u.payrollLocation,
        },
        today,
        thisWeek: summary.thisWeek,
        thisMonth: summary.thisMonth,
        streak,
        isLive,
        shiftStartedAt,
        todayTotalWorkedSeconds,
        totalBreakSeconds,
      };
    })
  );

  const byEmail = new Map<string, (typeof results)[number]>();
  const noEmail: typeof results = [];
  for (const r of results) {
    if (!r.email) { noEmail.push(r); continue; }
    const key = r.email.toLowerCase();
    const existing = byEmail.get(key);
    if (!existing) { byEmail.set(key, r); continue; }
    const payrollLocation = r.user.payrollLocation ?? existing.user.payrollLocation;
    const winner = r.thisMonth.totalSeconds > existing.thisMonth.totalSeconds ? r : existing;
    byEmail.set(key, { ...winner, user: { ...winner.user, payrollLocation } });
  }
  const dedupedResults = [...byEmail.values(), ...noEmail].map(({ email: _email, ...rest }) => rest);

  dedupedResults.sort((a, b) => b.thisMonth.totalSeconds - a.thisMonth.totalSeconds);

  res.json(new ApiResponse(200, { users: dedupedResults }, 'Team timeproof fetched'));
});

export const getUserTimeproof = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied');
  }

  const { userId } = req.params;
  const { range = '90' } = req.query;

  let targetPerson: {
    _id: any; fullName: string; username?: string; avatar?: string; role: string; department?: string;
    accountModel: 'CrmUser' | 'User' | 'Archived'; hourlyRate?: number | null;
    isOffboarded?: boolean; isArchived?: boolean; offboardedAt?: Date | null;
  } | null = null;
  const crmTargetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId }).select('-password').lean();
  if (crmTargetUser) {
    targetPerson = {
      _id: crmTargetUser._id,
      fullName: crmTargetUser.fullName,
      username: crmTargetUser.username,
      avatar: crmTargetUser.avatar,
      role: crmTargetUser.role,
      department: crmTargetUser.department,
      accountModel: 'CrmUser',
      hourlyRate: hasPayrollAccess(requestor) ? (crmTargetUser.hourlyRate ?? null) : null,
      isOffboarded: !!crmTargetUser.isOffboarded,
      isArchived: false,
      offboardedAt: crmTargetUser.offboardedAt ?? null,
    };
  } else {
    const mainTargetUser = await User.findOne({ _id: userId }).lean();
    if (mainTargetUser) {
      targetPerson = {
        _id: mainTargetUser._id,
        fullName: (mainTargetUser as any).name || (mainTargetUser as any).fullName || mainTargetUser.email || 'Employee',
        avatar: mainTargetUser.avatar,
        role: mainTargetUser.role,
        department: (mainTargetUser.personalInfo as any)?.department,
        accountModel: 'User',
        isArchived: false,
      };
    } else {
      const archived = await TimeproofArchive.findOne({ _id: userId, organizationId: requestor.organizationId }).lean();
      if (archived) {
        targetPerson = {
          _id: archived._id,
          fullName: archived.fullName,
          username: archived.username,
          avatar: archived.avatar,
          role: archived.role,
          department: archived.department,
          accountModel: 'Archived',
          isOffboarded: true,
          isArchived: true,
          offboardedAt: archived.offboardedAt,
        };
      }
    }
  }
  if (!targetPerson) throw new ApiError(404, 'User not found');

  const startDate = new Date();
  startDate.setDate(startDate.getDate() - parseInt(range as string));
  startDate.setHours(0, 0, 0, 0);
  const endDate = new Date();
  endDate.setHours(23, 59, 59, 999);

  const logs = await TimeLog.find({
    userId,
    timestamp: { $gte: startDate, $lte: endDate },
  }).sort({ timestamp: 1 }).lean();

  const calendar = buildCalendarMap(logs, COMPANY_TZ);

  const todayStr = toLocalDateStr(new Date(), COMPANY_TZ);
  const allUserIntervals = await ActivityInterval.find({
    userId,
    shiftDate: { $in: Object.keys(calendar) },
  }).lean();
  const userActivityByDate: Record<string, number> = {};
  for (const i of allUserIntervals) {
    userActivityByDate[i.shiftDate] = (userActivityByDate[i.shiftDate] ?? 0) + i.durationSeconds;
  }


  for (const dateStr of Object.keys(calendar)) {
    if (dateStr === todayStr) continue;
    if ((userActivityByDate[dateStr] ?? 0) > 0) continue;

    const openSeconds = calendar[dateStr].sessions
      .filter(s => s.isOpen)
      .reduce((sum, s) => sum + s.duration, 0);

    if (openSeconds > 0) {
      calendar[dateStr].totalSeconds = Math.max(0, calendar[dateStr].totalSeconds - openSeconds);
    }
  }

  // Apply self-deleted-screenshot deductions — must run after every other
  const userDeductions = await ScreenshotDeduction.find({
    userId,
    date: { $in: Object.keys(calendar) },
  }).select('date deductedSeconds').lean();
  for (const d of userDeductions) {
    if (calendar[d.date]) {
      calendar[d.date].totalSeconds = Math.max(0, calendar[d.date].totalSeconds - d.deductedSeconds);
    }
  }

  attachWeekTotals(calendar);

  const summary = aggregateSummary(calendar, COMPANY_TZ);
  const { streak, longestStreak } = computeStreak(calendar, COMPANY_TZ);
  const hourPattern = buildHourPattern(logs, COMPANY_TZ);

  const isLive = !!calendar[todayStr]?.sessions.find(s => s.isLive);

  res.json(
    new ApiResponse(200, {
      user: targetPerson,
      calendar,
      summary,
      streak,
      longestStreak,
      hourPattern,
      isLive,
      range: { startDate, endDate },
    }, 'User timeproof fetched')
  );
});

export const getFormerEmployees = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied');
  }
  const archives = await TimeproofArchive.find({ organizationId: requestor.organizationId })
    .sort({ offboardedAt: -1 })
    .lean();
  res.json(new ApiResponse(200, { users: archives }, 'Former employees fetched'));
});

export const deleteFormerEmployeeTimeproof = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (requestor.role !== 'admin' || !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins can permanently delete Timeproof records');
  }
  const { userId } = req.params;
  const { reason } = req.body as { reason?: string };
  if (!reason?.trim()) {
    throw new ApiError(400, 'A reason is required to permanently delete Timeproof records');
  }

  const archived = await TimeproofArchive.findOne({ _id: userId, organizationId: requestor.organizationId });
  if (!archived) {
    throw new ApiError(404, 'This user is not in the former-employees archive — only offboarded or deleted accounts can have their Timeproof records purged');
  }

  const result = await purgeArchivedTimeproof(archived, { reason: reason.trim(), performedBy: requestor._id });

  res.json(new ApiResponse(200, result, `Permanently deleted Timeproof records for ${archived.fullName}`));
});

export const getUserIdleLog = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied — admin or manager role required');
  }
  const { userId } = req.params;
  const { startDate: startDateStr, endDate: endDateStr } = req.query;
  if (!startDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(startDateStr as string)) {
    throw new ApiError(400, 'startDate is required (YYYY-MM-DD)');
  }
  if (!endDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(endDateStr as string)) {
    throw new ApiError(400, 'endDate is required (YYYY-MM-DD)');
  }

  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId }).select('_id department organizationId');
  if (!targetUser) throw new ApiError(404, 'User not found');

  const startDate = getCompanyDayRange(startDateStr as string).start;
  const endDate = new Date(getCompanyDayRange(endDateStr as string).end.getTime() - 1);

  const logs = await TimeLog.find({
    userId,
    timestamp: { $gte: startDate, $lte: endDate },
  }).sort({ timestamp: 1 }).lean();

  const activityIntervals = await ActivityInterval.find({
    userId,
    startAt: { $lte: endDate },
    endAt: { $gte: startDate },
  }).select('startAt endAt').lean();

  const idleExempt = await isIdleDetectionExemptDept(targetUser.organizationId?.toString(), targetUser.department);
  const idleLog = idleExempt ? [] : buildIdleLog(logs, activityIntervals, COMPANY_TZ, await getLiveTrackingStartMs(targetUser._id));

  res.json(new ApiResponse(200, { idleLog, range: { startDate: startDateStr, endDate: endDateStr } }, 'Idle log fetched'));
});

export const getUserActivityLog = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied — admin or manager role required');
  }
  const { userId } = req.params;
  const { date: dateStr } = req.query;
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr as string)) {
    throw new ApiError(400, 'date is required (YYYY-MM-DD)');
  }
  if (!mongoose.isValidObjectId(userId)) throw new ApiError(404, 'User not found');

  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId })
    .select('_id department organizationId email')
    .lean();
  if (!targetUser) throw new ApiError(404, 'User not found');

  const { start, end } = getCompanyDayRange(dateStr as string);
  const dayMs = 24 * 60 * 60 * 1000;
  const lookbackStart = new Date(start.getTime() - 2 * dayMs);
  const lookaheadEnd = new Date(end.getTime() + dayMs);

  const [logs, activityIntervals, diagnosticLogs, resumeLogs, switchLogs] = await Promise.all([
    TimeLog.find({ userId, timestamp: { $gte: lookbackStart, $lt: lookaheadEnd } })
      .sort({ timestamp: 1 })
      .select('type timestamp note startedVia createdAt')
      .lean(),
    ActivityInterval.find({ userId, startAt: { $lt: lookaheadEnd }, endAt: { $gte: lookbackStart } })
      .select('startAt endAt')
      .lean(),
    SystemLog.find({
      event: { $in: ['idle_detected', 'idle_stage_reached'] },
      'req.userId': userId,
      timestamp: { $gte: start, $lt: end },
    })
      .sort({ timestamp: 1 })
      .select('timestamp event meta')
      .lean(),
    AuditLog.find({
      action: 'RESUME_SHIFT',
      'changes.userId': userId,
      timestamp: { $gte: start, $lt: end },
    })
      .sort({ timestamp: 1 })
      .select('timestamp changes')
      .lean(),
    AuditLog.find({
      entityId: String(userId),
      reason: { $in: ['monitoring_device_switched', 'monitoring_device_switched_by_admin', 'monitoring_device_switched_auto'] },
      timestamp: { $gte: start, $lt: end },
    })
      .sort({ timestamp: 1 })
      .select('timestamp reason changes')
      .lean(),
  ]);

  const idleExempt = await isIdleDetectionExemptDept(targetUser.organizationId?.toString(), targetUser.department);
  const idlePeriods = idleExempt ? [] : buildIdleLog(logs, activityIntervals, COMPANY_TZ, await getLiveTrackingStartMs(targetUser._id));
  const idleDetected = idleExempt
    ? []
    : diagnosticLogs.filter((l) => l.event === 'idle_detected').map((l) => ({ at: l.timestamp }));
  const idleStages = idleExempt
    ? []
    : diagnosticLogs
        .filter((l) => l.event === 'idle_stage_reached')
        .map((l) => ({ at: l.timestamp, stage: Number(l.meta?.stage) }));
  const resumes = resumeLogs.map((l) => ({
    at: l.changes?.resumedAt ?? l.timestamp,
    removedTimeOutAt: l.changes?.removedTimeOutAt ?? null,
    removedTimeOutNote: l.changes?.removedTimeOutNote ?? null,
  }));

  const switchActorFor = (reason: string): 'user' | 'admin' | 'geofence' => {
    if (reason === 'monitoring_device_switched_by_admin') return 'admin';
    if (reason === 'monitoring_device_switched_auto') return 'geofence';
    return 'user';
  };
  const rawSwitches = switchLogs
    .map((entry: any) => ({
      at: entry.timestamp as Date,
      to: entry.changes?.activeDevice?.to as 'desktop' | 'mobile',
      by: switchActorFor(entry.reason),
      placeName: typeof entry.changes?.placeName === 'string' && entry.changes.placeName ? (entry.changes.placeName as string) : null,
    }))
    .filter((change) => change.to === 'desktop' || change.to === 'mobile');

  const mobileStarts = logs
    .filter((l) => l.type === 'time-in' && (l as any).startedVia === 'mobile' && new Date(l.timestamp) >= start && new Date(l.timestamp) < end)
    .map((l) => ({ at: l.timestamp as Date, to: 'mobile' as const }));
  const updatesByIndex = new Map<number, PhoneLocationUpdates>();
  const phonePeriods: Array<{
    start: string;
    end: string;
    endedBy: 'switch' | 'time-out' | 'open';
    startedBy: 'switch' | 'shift-start';
    changedBy: 'user' | 'admin' | 'geofence' | null;
    placeName: string | null;
    locationUpdates: PhoneLocationUpdates;
  }> = [];
  if (rawSwitches.length > 0 || mobileStarts.length > 0) {
    const linkedMain = targetUser.email
      ? await User.findOne({ email: String(targetUser.email).toLowerCase() }).select('_id').lean()
      : null;
    const historyIds = [new mongoose.Types.ObjectId(userId), ...(linkedMain ? [linkedMain._id] : [])];
    const periods = computePhonePeriods(
      [...rawSwitches, ...mobileStarts],
      logs.filter((l) => l.type === 'time-out').map((l) => new Date(l.timestamp).getTime()),
      Math.min(end.getTime(), Date.now()),
    );
    for (const period of periods) {
      const [row] = await LocationHistory.aggregate([
        { $match: { userId: { $in: historyIds }, recordedAt: { $gte: period.start, $lt: period.end } } },
        { $group: { _id: null, count: { $sum: 1 }, firstAt: { $min: '$recordedAt' }, lastAt: { $max: '$recordedAt' } } },
      ]);
      const locationUpdates: PhoneLocationUpdates = {
        count: row ? row.count : 0,
        firstAt: row?.firstAt ? new Date(row.firstAt).toISOString() : null,
        lastAt: row?.lastAt ? new Date(row.lastAt).toISOString() : null,
      };
      const source = period.index < rawSwitches.length ? rawSwitches[period.index] : null;
      if (source) updatesByIndex.set(period.index, locationUpdates);
      phonePeriods.push({
        start: period.start.toISOString(),
        end: period.end.toISOString(),
        endedBy: period.endedBy,
        startedBy: source ? 'switch' : 'shift-start',
        changedBy: source ? source.by : null,
        placeName: source ? source.placeName : null,
        locationUpdates,
      });
    }
    phonePeriods.sort((a, b) => a.start.localeCompare(b.start));
  }
  const deviceSwitches = rawSwitches.map((change, index) => ({ ...change, locationUpdates: updatesByIndex.get(index) ?? null }));

  const { events, summary } = buildActivityLog({
    timeLogs: logs,
    idlePeriods,
    idleDetected,
    idleStages,
    resumes,
    deviceSwitches,
    dayStart: start,
    dayEnd: end,
    now: new Date(),
  });

  res.json(new ApiResponse(200, { date: dateStr, events, summary, phonePeriods }, 'Activity log fetched'));
});

export const exportTimeproof = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  const { userId, range = '30' } = req.query;

  const targetId = userId ? (userId as string) : requestor._id.toString();
  if (targetId !== requestor._id.toString() && !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied');
  }

  const startDate = new Date();
  startDate.setDate(startDate.getDate() - parseInt(range as string));
  startDate.setHours(0, 0, 0, 0);

  const logs = await TimeLog.find({
    userId: targetId,
    timestamp: { $gte: startDate },
  }).sort({ timestamp: 1 }).lean();

  const calendar = buildCalendarMap(logs);

  const rows = ['Date,Work Sessions,Work Hours,Work Minutes,Break Sessions,Break Hours,Break Minutes'];
  for (const [date, data] of Object.entries(calendar).sort()) {
    const workSessions = data.sessions.map(s =>
      `${new Date(s.in).toLocaleTimeString()}→${s.out ? new Date(s.out).toLocaleTimeString() : 'ongoing'}`
    ).join(' | ');
    const wh = Math.floor(data.totalSeconds / 3600);
    const wm = Math.floor((data.totalSeconds % 3600) / 60);
    const breakSessions = data.breaks.map(b =>
      `${new Date(b.in).toLocaleTimeString()}→${b.out ? new Date(b.out).toLocaleTimeString() : 'ongoing'}`
    ).join(' | ');
    const bh = Math.floor(data.breakSeconds / 3600);
    const bm = Math.floor((data.breakSeconds % 3600) / 60);
    rows.push(`${date},"${workSessions}",${wh},${wm},"${breakSessions}",${bh},${bm}`);
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename=timeproof-${targetId}-${range}d.csv`);
  res.send(rows.join('\n'));
});

export const getShiftState = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;

  const lookbackStart = new Date();
  lookbackStart.setDate(lookbackStart.getDate() - 2);
  lookbackStart.setHours(0, 0, 0, 0);

  const logs = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: lookbackStart },
  }).sort({ timestamp: 1 }).lean();

  const timeIns  = logs.filter(l => l.type === 'time-in');
  const timeOuts = logs.filter(l => l.type === 'time-out');

  let isOnShiftWalk = false;
  let walkShiftStartedAt: string | null = null;
  for (const log of logs) {
    if (log.type === 'time-in') {
      isOnShiftWalk = true;
      walkShiftStartedAt = log.timestamp instanceof Date
        ? log.timestamp.toISOString()
        : String(log.timestamp);
    } else if (log.type === 'time-out') {
      isOnShiftWalk = false;
      walkShiftStartedAt = null;
    }
  }
  const isOnShift = isOnShiftWalk;

  const lastTimeIn = isOnShift && timeIns.length > 0
    ? new Date(timeIns[timeIns.length - 1].timestamp)
    : null;
  const sessionLogs = lastTimeIn
    ? logs.filter(l => new Date(l.timestamp) >= lastTimeIn!)
    : logs;
  const breakIns  = sessionLogs.filter(l => l.type === 'break-in');
  const breakOuts = sessionLogs.filter(l => l.type === 'break-out');

  const isOnBreak = breakIns.length > breakOuts.length;

  const shiftStartedAt = isOnShift ? timeIns.at(-1)!.timestamp : null;
  const breakStartedAt = isOnBreak ? breakIns.at(-1)!.timestamp : null;

  const currentSessionStart = isOnShift && shiftStartedAt ? new Date(shiftStartedAt) : null;
  const breakLogs = logs
    .filter(l =>
      (l.type === 'break-in' || l.type === 'break-out') &&
      (!currentSessionStart || new Date(l.timestamp) >= currentSessionStart)
    )
    .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  let totalBreakSeconds = 0;
  let currentBreakIn: Date | null = null;
  for (const log of breakLogs) {
    if (log.type === 'break-in') {
      currentBreakIn = new Date(log.timestamp);
    } else if (log.type === 'break-out' && currentBreakIn) {
      totalBreakSeconds += (new Date(log.timestamp).getTime() - currentBreakIn.getTime()) / 1000;
      currentBreakIn = null;
    }
  }

  const { todayStr: todayMDTStr, start: todayStartDate } = getCompanyToday();
  const todayMDTStartUTC = todayStartDate.getTime();

  const allSessions = buildSessions(logs);
  const todayTotalWorkedSeconds = allSessions
    .filter(s => !s.isLive && new Date(s.in).getTime() >= todayMDTStartUTC)
    .reduce((sum, s) => sum + s.duration, 0);

  const todayTotalWorkedSecondsIncludingLive = allSessions
    .filter(s => new Date(s.in).getTime() >= todayMDTStartUTC)
    .reduce((sum, s) => sum + s.duration, 0);

  const allBreakSessions = buildBreakSessions(logs);
  const todayBreakTotalSeconds = allBreakSessions
    .filter(b => new Date(b.in).getTime() >= todayMDTStartUTC)
    .reduce((sum, b) => sum + b.duration, 0);

  const wallClockRenderedSeconds = Math.max(0, todayTotalWorkedSecondsIncludingLive - todayBreakTotalSeconds);

  const currentSessionWorkedSeconds = lastTimeIn
    ? allSessions
        .filter(s => new Date(s.in).getTime() >= lastTimeIn.getTime())
        .reduce((sum, s) => sum + s.duration, 0)
    : 0;
  const currentSessionSeconds = Math.max(0, currentSessionWorkedSeconds - totalBreakSeconds);

  const activityIntervals = await ActivityInterval.find({
    userId: user._id,
    shiftDate: todayMDTStr,
  }).lean();
  const activityIntervalTotal = activityIntervals.reduce((sum, i) => sum + i.durationSeconds, 0);
  const wallClockNetSeconds = Math.max(0, todayTotalWorkedSeconds - todayBreakTotalSeconds);
  const trustActivityIntervals =
    activityIntervalTotal > 0 &&
    activityIntervalTotal < wallClockNetSeconds &&
    activityIntervalTotal / wallClockNetSeconds >= MIN_ACTIVITY_COVERAGE;
  const todayTotalActiveSeconds = trustActivityIntervals ? activityIntervalTotal : wallClockNetSeconds;
  const lastIntervalEndMs = activityIntervals.length
    ? Math.max(...activityIntervals.map((i) => new Date(i.endAt).getTime()))
    : null;

  const heartbeat = await AgentHeartbeat.findOne({ userId: user._id }).lean();
  const rawIntervalStart = heartbeat?.currentIntervalStartAt?.toISOString() ?? null;
  const isShiftFromToday = shiftStartedAt
    ? new Date(shiftStartedAt).getTime() >= todayMDTStartUTC
    : false;

  const heartbeatFresh = heartbeat
    ? Date.now() - new Date(heartbeat.lastSeenAt).getTime() < HEARTBEAT_FRESH_MS
    : false;
  const fallbackShiftedStart = isOnShift && !isOnBreak && isShiftFromToday && shiftStartedAt
    ? new Date(new Date(shiftStartedAt).getTime() + (totalBreakSeconds * 1000)).toISOString()
    : null;
  const currentIntervalStartAt = isOnBreak
    ? null
    : heartbeatFresh
      ? rawIntervalStart
      : trustActivityIntervals
        ? (lastIntervalEndMs !== null ? new Date(lastIntervalEndMs).toISOString() : null)
        : fallbackShiftedStart;

  const monitoringDevice = isDeviceSwitchEnabledForUser(user)
    ? await getActiveDevice(user._id, shiftStartedAt ? new Date(shiftStartedAt) : null).catch(() => null)
    : null;

  res.json(new ApiResponse(200, {
    isOnShift,
    isOnBreak,
    isShiftFromToday,
    shiftStartedAt,
    breakStartedAt,
    totalBreakSeconds,
    todayTotalWorkedSeconds,
    todayTotalActiveSeconds,
    currentIntervalStartAt,
    wallClockRenderedSeconds,
    currentSessionSeconds,
    monitoringDevice,
  }, 'Shift state fetched'));
});

export const getMyAgentStatus = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const OFFLINE_THRESHOLD_MS = 5 * 60 * 1000;

  const hb = await AgentHeartbeat.findOne({ userId: user._id }).lean();
  const isOnline = hb
    ? new Date().getTime() - new Date(hb.lastSeenAt).getTime() < OFFLINE_THRESHOLD_MS
    : false;

  res.json(new ApiResponse(200, {
    isOnline,
    isIdle: isOnline ? hb!.isIdle : false,
    lastSeenAt: hb?.lastSeenAt ?? null,
  }, 'Agent status fetched'));
});

export const postHeartbeat = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const {
    isIdle: rawIsIdle = false,
    platform = 'win32',
    isOnBreak = false,
    breakDurationSeconds = 0,
    isOnShift = false,
    currentIntervalStartAt,
    screenRecordingGranted = null,
    appVersion = null,
    inputAgeSec,
    unsentActivitySince,
  } = req.body;

  if (!(await checkTrayAccess({
    req,
    userId: user._id,
    userModel: 'CrmUser',
    organizationId: user.organizationId?.toString(),
    displayName: user.fullName,
    inputAgeSec,
  }))) {
    sendTrayActiveElsewhere(res);
    return;
  }

  const idleExempt = await isIdleDetectionExemptDept(user.organizationId?.toString(), user.department);
  const mobileMonitoringActive = isDeviceSwitchEnabledForUser(user)
    ? (await getActiveDevice(user._id).catch(() => null)) === 'mobile'
    : false;
  const isIdle = idleExempt || mobileMonitoringActive ? false : rawIsIdle;

  const screenshotsRequired = await resolveScreenshotsRequired({
    userId: user._id.toString(),
    organizationId: user.organizationId?.toString(),
    department: user.department,
    monitoringModeOverride: user.monitoringModeOverride,
    screenshotExempt: user.screenshotExempt,
    deviceSwitchOverride: user.deviceSwitchOverride,
  });

  const existing = await AgentHeartbeat.findOne({ userId: user._id });
  const wasIdle = existing?.isIdle ?? false;
  const wasOnBreak = existing?.isOnBreak ?? false;
  const hadBreakNotification = existing?.lastBreakNotifiedAt ?? null;

  let lastBreakNotifiedAt = hadBreakNotification;
  if (!isOnBreak && wasOnBreak) {
    lastBreakNotifiedAt = null;
  }

  const existingIdleBrokenAt = existing?.idleBrokenAt ?? null;
  const withinGraceWindow = !!existingIdleBrokenAt
    && Date.now() - existingIdleBrokenAt.getTime() <= IDLE_GRACE_WINDOW_MS;

  let idleSince = existing?.idleSince ?? null;
  let idleBrokenAt = existingIdleBrokenAt;
  let lastIdleChannelPostedAt = existing?.lastIdleChannelPostedAt ?? null;
  let lastIdleEscalationNotifiedAt = existing?.lastIdleEscalationNotifiedAt ?? null;
  let isGraceRestoration = false;

  if (isIdle && !wasIdle) {
    if (withinGraceWindow && idleSince) {
      isGraceRestoration = true;
      idleBrokenAt = null;
    } else {
      idleSince = new Date();
      idleBrokenAt = null;
      lastIdleChannelPostedAt = null;
      lastIdleEscalationNotifiedAt = null;
    }
  } else if (!isIdle && wasIdle) {
    idleBrokenAt = new Date();
  } else if (!isIdle && !wasIdle) {
    if (existingIdleBrokenAt && !withinGraceWindow) {
      idleSince = null;
      idleBrokenAt = null;
      lastIdleChannelPostedAt = null;
      lastIdleEscalationNotifiedAt = null;
    }
  }

  const existingIdleStage = existing?.idleStage ?? 0;
  let idleStage = existingIdleStage;
  if (!isIdle) {
    if (idleSince === null) idleStage = 0;
  } else if (idleSince) {
    const elapsedIdleMin = ((Date.now() - idleSince.getTime()) / 60_000) * IDLE_ESCALATION_DEBUG_SCALE;
    if (elapsedIdleMin >= IDLE_STAGE3_ELAPSED_MIN && existingIdleStage < 3) idleStage = 3;
    else if (elapsedIdleMin >= IDLE_STAGE2_ELAPSED_MIN && existingIdleStage < 2) idleStage = 2;
    else if (existingIdleStage < 1) idleStage = 1;
  }

  const wasScreenRecordingGranted = existing?.screenRecordingGranted ?? null;
  let lastScreenRecordingNotifiedAt = existing?.lastScreenRecordingNotifiedAt ?? null;
  if (screenRecordingGranted === true) lastScreenRecordingNotifiedAt = null;

  await AgentHeartbeat.findOneAndUpdate(
    { userId: user._id },
    {
      isIdle,
      idleSince,
      idleStage,
      idleBrokenAt,
      lastIdleEscalationNotifiedAt,
      lastIdleChannelPostedAt,
      isOnBreak,
      breakStartedAt: isOnBreak && !wasOnBreak ? new Date() : (isOnBreak ? existing?.breakStartedAt ?? null : null),
      lastBreakNotifiedAt,
      platform,
      screenRecordingGranted,
      lastScreenRecordingNotifiedAt,
      appVersion,
      unsentActivitySince: parseIntervalDate(unsentActivitySince),
      lastSeenAt: new Date(),
      ...(currentIntervalStartAt !== undefined && {
        currentIntervalStartAt: currentIntervalStartAt ? new Date(currentIntervalStartAt) : null,
      }),
    },
    { upsert: true, new: true }
  );

  // ── Notify: macOS Screen Recording permission is missing ──────────────────
  if (platform === 'darwin' && screenRecordingGranted === false && isOnShift) {
    const notifyCooldownMs = 24 * 60 * 60 * 1000;
    const dueForNotify = !lastScreenRecordingNotifiedAt
      || Date.now() - new Date(lastScreenRecordingNotifiedAt).getTime() > notifyCooldownMs;
    if (dueForNotify) {
      await AgentHeartbeat.updateOne({ userId: user._id }, { lastScreenRecordingNotifiedAt: new Date() });

      const title = '🔒 Screen Recording Permission Needed';
      const body = `${user.fullName}'s Mac needs Screen Recording permission re-granted for the tray app — screenshots have stopped.`;

      notificationService.createNotification({
        userId: user._id.toString(),
        organizationId: user.organizationId.toString(),
        type: 'screen_recording_missing',
        title: '🔒 Screen Recording Permission Needed',
        message: 'Your Mac needs Screen Recording permission re-granted for the tray app, or your screenshots will stop. Open System Settings → Privacy & Security → Screen Recording, enable it for the tray app, then relaunch the app.',
        metadata: { route: '/guide', selfNotify: true },
        dedupeKey: `screen-recording-self:${user._id}`,
        groupWindowMinutes: 60 * 24,
      }).catch(() => {});

      const admins = await CrmUser.find({ organizationId: user.organizationId, role: { $in: ['admin', 'manager'] }, isActive: true }).select('_id').lean();
      for (const admin of admins) {
        notificationService.createNotification({
          userId: admin._id.toString(),
          organizationId: user.organizationId.toString(),
          type: 'agent_screen_recording_missing',
          title,
          message: body,
          metadata: { route: `/crm/timeproof/users/${user._id}`, agentUserId: user._id },
          dedupeKey: `agent-screen-recording:${admin._id}:${user._id}`,
          groupWindowMinutes: 60 * 24,
        }).catch(() => {});
      }

      postBatchedShiftAlertMessages(user.organizationId.toString(), [`🔒 ${user.fullName}'s Mac needs Screen Recording permission re-granted — screenshots have stopped.`])
        .catch((err) => logger.error({ err, userId: user._id.toString() }, '[shiftAlerts] Failed to post screen-recording alert'));
    }
  } else if (platform === 'darwin' && screenRecordingGranted === true && wasScreenRecordingGranted === false) {
    postBatchedShiftAlertMessages(user.organizationId.toString(), [`✅ ${user.fullName} re-granted Screen Recording permission — screenshots resumed.`])
      .catch((err) => logger.error({ err, userId: user._id.toString() }, '[shiftAlerts] Failed to post screen-recording resolved alert'));
  }

  // ── Notify admins: agent went idle ────────────────────────────────────────
  if (!wasIdle && isIdle && isOnShift && !isGraceRestoration) {
    const admins = await CrmUser.find({ organizationId: user.organizationId, role: { $in: ['admin', 'manager'] }, isActive: true }).select('_id').lean();
    const idlePayload = { userId: user._id, fullName: user.fullName, isIdle: true, at: new Date() };
    for (const admin of admins) {
      emitToUser(admin._id.toString(), 'agent:idle', idlePayload);
    }
    emitToShiftBoard(user.organizationId?.toString(), 'agent:idle', idlePayload);

    for (const admin of admins) {
      notificationService.createNotification({
        userId: admin._id.toString(),
        organizationId: user.organizationId.toString(),
        type: 'agent_idle',
        title: '⚪ Agent Idle',
        message: `${user.fullName} has been idle for 10 minutes.`,
        metadata: { route: '/crm/timeproof/users', agentUserId: user._id },
        dedupeKey: `agent-idle:${admin._id}:${user._id}`,
        groupWindowMinutes: 30,
      }).catch(() => {});
    }

    // Self-notify the idle employee too (previously admin-only) — a heads-up so they
    // have a chance to become active again before the 20-min 2nd warning / 30-min auto-end.
    notificationService.createNotification({
      userId: user._id.toString(),
      organizationId: user.organizationId.toString(),
      type: 'crm_timeproof',
      title: '⚪ You went idle',
      message: "No activity detected for 10 minutes. Move your mouse or press a key to resume — your shift will auto-end at 30 minutes if this continues.",
      metadata: { route: '/crm/timeproof-clock', selfNotify: true },
      dedupeKey: `agent-idle-self:${user._id}`,
      groupWindowMinutes: 30,
    }).catch(() => {});

    const idleChannelCooldownMs = 5 * 60 * 1000;
    const dueForIdleChannelPost = !existing?.lastIdleChannelPostedAt
      || Date.now() - new Date(existing.lastIdleChannelPostedAt).getTime() > idleChannelCooldownMs;
    if (dueForIdleChannelPost) {
      await AgentHeartbeat.updateOne({ userId: user._id }, { lastIdleChannelPostedAt: new Date() });
      postBatchedShiftAlertMessages(user.organizationId.toString(), [`⚪ ${user.fullName} has been idle for 10 minutes.`])
        .catch((err) => logger.error({ err, userId: user._id.toString() }, '[shiftAlerts] Failed to post idle alert'));
    }
  }

  // ── Staged idle escalation: 20-min "2nd warning" and 30-min auto-end ──────
  // Gated on the transition (existingIdleStage < N && idleStage >= N), not the level — the
  // idempotency latch that prevents double-firing/double-closing on every subsequent ~60s
  // heartbeat while the tray keeps reporting isIdle:true at the same stage.
  const displayName = user.fullName || 'A user';
  const orgId = user.organizationId.toString();

  if (existingIdleStage < 2 && idleStage >= 2) {
    fireShiftAlert({
      organizationId: orgId,
      targetUserId: user._id.toString(),
      targetUserModel: 'CrmUser',
      chatMessage: `🟠 ${displayName} has been idle for 20 minutes.`,
      notifyTitle: '🟠 Agent Idle 20 Minutes — 2nd Warning',
      notifyBody: "You've been idle for 20 minutes. Your shift will auto-end at 30 minutes if this continues.",
      adminNotifyBody: `${displayName} has been idle for 20 minutes.`,
      adminNotifyType: 'agent_idle_stage2',
      notifyTag: `idle-stage2-${user._id}`,
    }).catch((err) => logger.error({ err, userId: user._id.toString() }, '[idle-escalation] Failed to fire stage-2 alert'));

    const admins = await CrmUser.find({ organizationId: user.organizationId, role: { $in: ['admin', 'manager'] }, isActive: true }).select('_id').lean();
    const stage2Payload = { userId: user._id, fullName: displayName, idleMinutes: 20, at: new Date() };
    for (const admin of admins) {
      emitToUser(admin._id.toString(), 'agent:idle', stage2Payload);
    }
    emitToShiftBoard(user.organizationId?.toString(), 'agent:idle', stage2Payload);
  }

  if (existingIdleStage < 3 && idleStage >= 3) {
    closeShiftForInactivity({
      userId: user._id.toString(),
      userModel: 'CrmUser',
      organizationId: orgId,
      displayName,
      closeNote: 'Auto clock-out — idle 30+ minutes (staged idle escalation)',
      chatMessage: `🔴 ${displayName}'s shift was auto-ended — idle for 30 minutes.`,
      notifyTitle: '🔴 Shift auto-ended — 30 minutes idle',
      notifyBody: "Your shift was automatically ended after 30 minutes of inactivity. Click Resume if you're still working.",
      adminNotifyBody: `${displayName}'s shift was auto-ended after 30 minutes of inactivity.`,
      adminNotifyType: 'agent_idle_stage3',
      notifyTag: `idle-stage3-${user._id}`,
    }).catch((err) => logger.error({ err, userId: user._id.toString() }, '[idle-escalation] Failed to auto-end shift at stage 3'));
  }

  // ── Notify admins: agent exceeded 1-hour break ────────────────────────────
  if (isOnBreak && isOnShift && breakDurationSeconds >= BREAK_ADMIN_NOTIFY_SECONDS && !lastBreakNotifiedAt) {
    logger.info({ userId: user._id.toString() }, '[break-escalation] threshold crossed — firing Shift Alert');
    await AgentHeartbeat.updateOne(
      { userId: user._id },
      { lastBreakNotifiedAt: new Date() }
    );

    const admins = await CrmUser.find({ organizationId: user.organizationId, role: { $in: ['admin', 'manager'] }, isActive: true }).select('_id').lean();
    const breakExceededPayload = {
      userId: user._id,
      fullName: user.fullName,
      breakDurationSeconds,
      at: new Date(),
    };
    for (const admin of admins) {
      emitToUser(admin._id.toString(), 'agent:break-exceeded', breakExceededPayload);
    }
    emitToShiftBoard(user.organizationId?.toString(), 'agent:break-exceeded', breakExceededPayload);

    fireShiftAlert({
      organizationId: user.organizationId.toString(),
      targetUserId: user._id.toString(),
      targetUserModel: 'CrmUser',
      chatMessage: `☕ ${user.fullName} has exceeded their 1-hour break.`,
      notifyTitle: '☕ Break Exceeded',
      notifyBody: `You've exceeded your 1-hour break — please wrap up.`,
      adminNotifyBody: `${user.fullName} exceeded their break time.`,
      notifyTag: `crm-break-${user._id}`,
      url: '/crm/timeproof/users',
    })
      .then(() => logger.info({ userId: user._id.toString() }, '[break-escalation] fireShiftAlert completed'))
      .catch((err) => logger.error({ err, userId: user._id.toString() }, '[break-escalation] fireShiftAlert failed'));
  }

  res.json(new ApiResponse(200, { received: true }, 'Heartbeat recorded'));
});

export const getAgentStatus = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied');
  }

  const OFFLINE_THRESHOLD_MS = 5 * 60 * 1000;
  const now = new Date();

  const crmUsers = await CrmUser.find({ isActive: true, organizationId: requestor.organizationId }).select('-password').lean();

  const mainOnlyUsersRaw = await User.find({
    role: { $in: ['employee', 'admin', 'super_admin'] },
  }).select('fullName name email avatar role onlineStatus lastActive updatedAt').lean();
  const mainOnlyUsers = dedupeUsersByEmail(mainOnlyUsersRaw);

  const heartbeats = await AgentHeartbeat.find({
    userId: { $in: crmUsers.map(u => u._id) },
  }).lean();
  const hbMap = new Map(heartbeats.map(h => [h.userId.toString(), h]));

  const crmAgents = crmUsers.map(u => {
    const hb = hbMap.get(u._id.toString());
    const isOnline = isCrmUserOnline(u._id.toString()) ||
      (hb ? now.getTime() - new Date(hb.lastSeenAt).getTime() < OFFLINE_THRESHOLD_MS : false);

    const isOnBreak = isOnline && (hb?.isOnBreak ?? false);
    return {
      email: u.email as string | undefined,
      user: { _id: u._id, fullName: u.fullName, username: u.username, avatar: u.avatar, role: u.role },
      isOnline,
      isIdle: isOnline ? (hb?.isIdle ?? false) : false,
      isOnBreak,
      breakStartedAt: isOnBreak ? (hb?.breakStartedAt?.toISOString() ?? null) : null,
      platform: hb?.platform ?? null,
      lastSeenAt: hb?.lastSeenAt ?? null,
      appVersion: hb?.appVersion ?? null,
    };
  });

  const mainAgents = await Promise.all(mainOnlyUsers.map(async (u) => {
    const lastActive = (u as any).lastActive ? new Date((u as any).lastActive).getTime() : 0;
    const isOnline = (u as any).onlineStatus === 'online' || (now.getTime() - lastActive < OFFLINE_THRESHOLD_MS);
    const { isOnBreak: onBreak } = isOnline ? await getShiftStatusForActor(u._id) : { isOnBreak: false };
    return {
      email: u.email as string | undefined,
      user: { _id: u._id, fullName: (u as any).name || (u as any).fullName || u.email || 'Employee', avatar: u.avatar, role: u.role },
      isOnline,
      isIdle: false,
      isOnBreak: isOnline && onBreak,
      breakStartedAt: null,
      platform: 'mobile',
      lastSeenAt: (u as any).lastActive ?? null,
      appVersion: null,
    };
  }));

  const combined = [...crmAgents, ...mainAgents];
  const byEmail = new Map<string, (typeof combined)[number]>();
  const noEmail: typeof combined = [];
  for (const a of combined) {
    if (!a.email) { noEmail.push(a); continue; }
    const key = a.email.toLowerCase();
    const existing = byEmail.get(key);
    if (!existing) { byEmail.set(key, a); continue; }
    const rank = (x: (typeof combined)[number]) =>
      (x.isOnline ? 1e15 : 0) + (x.lastSeenAt ? new Date(x.lastSeenAt).getTime() : 0);
    if (rank(a) > rank(existing)) byEmail.set(key, a);
  }
  const agents = [...byEmail.values(), ...noEmail];

  agents.sort((a, b) => {
    if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
    return a.user.fullName.localeCompare(b.user.fullName);
  });

  res.json(new ApiResponse(200, { agents }, 'Agent status fetched'));
});

export const submitScreenshot = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;

  if (!req.file) throw new ApiError(400, 'Screenshot file is required');
  if (!(await checkTrayAccess({
    req,
    userId: user._id,
    userModel: 'CrmUser',
    organizationId: user.organizationId?.toString(),
    displayName: user.fullName,
  }))) {
    sendTrayActiveElsewhere(res);
    return;
  }

  const { capturedAt, shiftDate, idleDetected = 'false', breakEvent, idleStage } = req.body;
  if (!shiftDate || !/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) {
    throw new ApiError(400, 'shiftDate is required (YYYY-MM-DD)');
  }
  if (breakEvent !== undefined && breakEvent !== 'break-in' && breakEvent !== 'break-out') {
    throw new ApiError(400, 'breakEvent must be break-in or break-out');
  }

  // idleStage (1|2|3, from the staged idle escalation ladder) maps to the real-minute
  // checkpoint it represents (10/20/30) — encoded straight into the flag so an old tray
  // build that never sends it keeps producing the plain 'idle'/'active' flags exactly
  // as before this feature existed.
  const idleStageNum = idleStage ? parseInt(String(idleStage), 10) : null;
  const idleStageMinutes = idleStageNum === 1 ? 10 : idleStageNum === 2 ? 20 : idleStageNum === 3 ? 30 : null;
  const capturedAtDate = capturedAt ? new Date(capturedAt) : new Date();
  const flag = breakEvent
    ? breakEvent
    : idleStageMinutes
      ? `idle-${idleStageMinutes}`
      : (idleDetected === 'true' ? 'idle' : 'active');
  const customFileName = `${capturedAtDate.getTime()}-${flag}.jpg`;
  const fileWithName: Express.Multer.File = { ...req.file, originalname: customFileName };

  const r2Key = await storageService.upload(
    fileWithName,
    `screenshots/${user._id.toString()}/${shiftDate}`,
    BucketType.PRIVATE,
    { allowLocalFallback: true, preserveFilename: true }
  );

  res.json(new ApiResponse(201, { r2Key }, 'Screenshot uploaded'));
});

/**
 * POST /api/crm/timeproof/screenshots/placeholder
 */
export const submitScreenshotPlaceholder = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  if (!(await checkTrayAccess({
    req,
    userId: user._id,
    userModel: 'CrmUser',
    organizationId: user.organizationId?.toString(),
    displayName: user.fullName,
  }))) {
    sendTrayActiveElsewhere(res);
    return;
  }
  const { capturedAt, shiftDate, reason } = req.body as { capturedAt?: string; shiftDate?: string; reason?: string };

  if (!shiftDate || !/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) {
    throw new ApiError(400, 'shiftDate is required (YYYY-MM-DD)');
  }
  if (reason !== 'screen-recording-permission-missing') {
    throw new ApiError(400, 'Unrecognized placeholder reason');
  }

  const capturedAtDate = capturedAt ? new Date(capturedAt) : new Date();
  const placeholderJpeg = await sharp({
    create: { width: 640, height: 360, channels: 3, background: { r: 39, g: 39, b: 42 } },
  }).jpeg({ quality: 60 }).toBuffer();

  const customFileName = `${capturedAtDate.getTime()}-noaccess.jpg`;
  const fileWithName = {
    buffer: placeholderJpeg,
    originalname: customFileName,
    mimetype: 'image/jpeg',
  } as Express.Multer.File;

  const r2Key = await storageService.upload(
    fileWithName,
    `screenshots/${user._id.toString()}/${shiftDate}`,
    BucketType.PRIVATE,
    { allowLocalFallback: true, preserveFilename: true }
  );

  res.json(new ApiResponse(201, { r2Key }, 'Placeholder recorded'));
});

/**
 * GET /api/crm/timeproof/screenshots?date=YYYY-MM-DD&userId=...
 */
export const getScreenshots = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  const { date, userId } = req.query;

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date as string)) {
    throw new ApiError(400, 'date query param required (YYYY-MM-DD)');
  }

  const targetId = userId ? (userId as string) : requestor._id.toString();

  if (targetId !== requestor._id.toString() && !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied');
  }

  const isSelf = targetId === requestor._id.toString();
  let shouldBlur = false;
  if (!isSelf) {
    const targetUser = await CrmUser.findOne({ _id: targetId, organizationId: requestor.organizationId })
      .select('screenshotBlurUntilPayout').lean();
    if (!targetUser) throw new ApiError(404, 'User not found');
    shouldBlur = !!targetUser?.screenshotBlurUntilPayout && !isPayoutUnblurWindow(new Date());
  }
  const requestToken = req.cookies?.['crm_token']
    || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : '');

  const prefix = `screenshots/${targetId}/${date}/`;
  const [objects, excludedRows] = await Promise.all([
    storageService.list(prefix, BucketType.PRIVATE),
    ExcludedScreenshot.find({ userId: targetId, key: { $regex: `^${prefix}` } }).select('key').lean(),
  ]);
  const excludedKeys = new Set(excludedRows.map((r) => r.key));

  const parsed = objects
    .filter((obj) => !excludedKeys.has(obj.key))
    .map((obj) => {
      const tail = obj.key.slice(prefix.length).replace(/\.jpg$/i, '');
      const dashIdx = tail.indexOf('-');
      if (dashIdx < 0) return null;
      const msStr = tail.slice(0, dashIdx);
      const flag = tail.slice(dashIdx + 1);
      const ms = parseInt(msStr, 10);
      if (!Number.isFinite(ms)) return null;
      const idleStageMatch = /^idle-(\d+)$/.exec(flag);
      const idleStage = idleStageMatch ? parseInt(idleStageMatch[1], 10) : null;
      return {
        r2Key: obj.key,
        capturedAt: new Date(ms),
        idleDetected: flag === 'idle' || !!idleStageMatch,
        idleStage,
        isPlaceholder: flag === 'noaccess',
        breakEvent: (flag === 'break-in' || flag === 'break-out') ? flag as 'break-in' | 'break-out' : null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime());

  const withUrls = await Promise.all(
    parsed.map(async (s) => ({
      _id: s.r2Key,
      capturedAt: s.capturedAt,
      idleDetected: s.idleDetected,
      idleStage: s.idleStage,
      isPlaceholder: s.isPlaceholder,
      breakEvent: s.breakEvent,
      isBlurred: shouldBlur,
      url: shouldBlur
        ? `/api/crm/timeproof/screenshot-blurred?key=${encodeURIComponent(s.r2Key)}&t=${encodeURIComponent(requestToken)}`
        : await getSignedProofUrl(s.r2Key),
    }))
  );

  const deletionNotices = await AuditLog.find({
    entityType: 'Screenshot',
    action: 'ADMIN_DELETE_SCREENSHOT',
    'changes.userId': targetId,
    'changes.date': date,
  }).select('reason createdAt').sort({ createdAt: -1 }).lean();

  res.json(new ApiResponse(200, {
    screenshots: withUrls,
    deletionNotices: deletionNotices.map((n: any) => ({ reason: n.reason, at: n.createdAt })),
  }, 'Screenshots fetched'));
});

/**
 * POST /api/crm/timeproof/idle-recordings
 */
export const submitIdleRecording = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;

  if (!req.file) throw new ApiError(400, 'Recording file is required');
  if (!(await checkTrayAccess({
    req,
    userId: user._id,
    userModel: 'CrmUser',
    organizationId: user.organizationId?.toString(),
    displayName: user.fullName,
  }))) {
    sendTrayActiveElsewhere(res);
    return;
  }

  const { shiftDate, idleStartMs, chunkIndex, status } = req.body as { shiftDate?: string; idleStartMs?: string; chunkIndex?: string; status?: string };
  if (!shiftDate || !/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) {
    throw new ApiError(400, 'shiftDate is required (YYYY-MM-DD)');
  }
  if (status !== 'partial' && status !== 'confirmed') {
    throw new ApiError(400, 'status must be partial or confirmed');
  }
  const idleStartMsNum = parseInt(idleStartMs || '', 10);
  if (!Number.isFinite(idleStartMsNum)) {
    throw new ApiError(400, 'idleStartMs is required');
  }
  // Defaults to chunk 1 for an old tray build that predates chunking and never sends it.
  const chunkIndexNum = chunkIndex ? parseInt(chunkIndex, 10) : 1;
  if (![1, 2, 3].includes(chunkIndexNum)) {
    throw new ApiError(400, 'chunkIndex must be 1, 2, or 3');
  }

  if (!(await isIdleVideoProofEnabled(user.organizationId?.toString(), user.department))) {
    throw new ApiError(403, 'Idle video proof is not enabled for this account');
  }

  // Nested one path segment deeper than the pre-chunking scheme
  // ({idleStartMs}-{status}.webm) so all chunks of the same idle stretch group under one
  // folder — storageService.list is prefix-recursive (no Delimiter), so this needs no
  // storage-layer changes, only this key shape and getIdleRecordings's parsing.
  const customFileName = `${chunkIndexNum}-${status}.webm`;
  const fileWithName: Express.Multer.File = { ...req.file, originalname: customFileName };

  const r2Key = await storageService.upload(
    fileWithName,
    `idle-recordings/${user._id.toString()}/${shiftDate}/${idleStartMsNum}`,
    BucketType.PRIVATE,
    { allowLocalFallback: true, preserveFilename: true }
  );

  res.status(201).json(new ApiResponse(201, { r2Key }, 'Idle recording uploaded'));
});

/**
 * GET /api/crm/timeproof/idle-recordings?date=YYYY-MM-DD&userId=...
 */
export const getIdleRecordings = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  const { date, userId } = req.query;

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date as string)) {
    throw new ApiError(400, 'date query param required (YYYY-MM-DD)');
  }

  const targetId = userId ? (userId as string) : requestor._id.toString();

  if (targetId !== requestor._id.toString() && !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied');
  }

  const prefix = `idle-recordings/${targetId}/${date}/`;
  const objects = await storageService.list(prefix, BucketType.PRIVATE);

  const parsed = objects
    .map((obj) => {
      const tail = obj.key.slice(prefix.length).replace(/\.webm$/i, '');
      const slashIdx = tail.indexOf('/');

      if (slashIdx < 0) {
        // Legacy pre-chunking format: {idleStartMs}-{status}.webm, flat under the
        // shiftDate prefix — treat as chunk 1 so already-uploaded clips keep listing.
        const dashIdx = tail.indexOf('-');
        if (dashIdx < 0) return null;
        const ms = parseInt(tail.slice(0, dashIdx), 10);
        const status = tail.slice(dashIdx + 1);
        if (!Number.isFinite(ms) || (status !== 'partial' && status !== 'confirmed')) return null;
        return { r2Key: obj.key, idleStartMs: ms, chunkIndex: 1, status: status as 'partial' | 'confirmed' };
      }

      // Current nested format: {idleStartMs}/{chunkIndex}-{status}.webm
      const ms = parseInt(tail.slice(0, slashIdx), 10);
      const rest = tail.slice(slashIdx + 1);
      const dashIdx = rest.indexOf('-');
      if (!Number.isFinite(ms) || dashIdx < 0) return null;
      const chunkIndex = parseInt(rest.slice(0, dashIdx), 10);
      const status = rest.slice(dashIdx + 1);
      if (![1, 2, 3].includes(chunkIndex) || (status !== 'partial' && status !== 'confirmed')) return null;
      return { r2Key: obj.key, idleStartMs: ms, chunkIndex, status: status as 'partial' | 'confirmed' };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => b.idleStartMs - a.idleStartMs || a.chunkIndex - b.chunkIndex);

  const withUrls = await Promise.all(
    parsed.map(async (r) => ({
      _id: r.r2Key,
      idleStartMs: r.idleStartMs,
      chunkIndex: r.chunkIndex,
      status: r.status,
      url: await getSignedProofUrl(r.r2Key),
      downloadUrl: await storageService.getSignedUrl(
        r.r2Key,
        900,
        `attachment; filename="idle-proof-${r.idleStartMs}-chunk${r.chunkIndex}.webm"`
      ),
    }))
  );

  res.json(new ApiResponse(200, { recordings: withUrls }, 'Idle recordings fetched'));
});

/**
 * GET /api/crm/timeproof/idle-recordings/download-url?key=...
 *
 * The listing above embeds a signed downloadUrl per recording, but that signature expires in
 * 15 minutes — fine for an immediate click, but an admin reviewing evidence often opens the
 * page, looks at several videos, and only downloads one later, well past that window (the
 * browser then shows a raw "ExpiredRequest" XML error page). This endpoint mints a fresh
 * signature on demand at click-time instead, so the link never goes stale no matter how long
 * the page has been open.
 */
export const getIdleRecordingDownloadUrl = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  const { key } = req.query;

  if (!key || typeof key !== 'string' || !key.startsWith('idle-recordings/')) {
    throw new ApiError(400, 'Valid key query param required');
  }

  const targetUserId = key.split('/')[1];
  const isSelf = targetUserId === requestor._id.toString();
  if (!isSelf) {
    if (!hasPayrollAccess(requestor)) {
      throw new ApiError(403, 'Access denied');
    }
    const targetUser = await CrmUser.findOne({ _id: targetUserId, organizationId: requestor.organizationId }).select('_id').lean();
    if (!targetUser) throw new ApiError(404, 'Recording not found');
  }

  const fileName = key.split('/').pop() || 'idle-proof.webm';
  const downloadUrl = await storageService.getSignedUrl(key, 900, `attachment; filename="${fileName}"`);
  if (!downloadUrl) throw new ApiError(404, 'Recording not found');

  res.json(new ApiResponse(200, { downloadUrl }, 'Download URL generated'));
});

/**
 * GET /api/crm/timeproof/screenshot-blurred?key=...
 */
export const getBlurredScreenshot = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  const { key } = req.query;

  if (!key || typeof key !== 'string' || !key.startsWith('screenshots/')) {
    throw new ApiError(400, 'Valid key query param required');
  }

  const targetUserId = key.split('/')[1];
  const isSelf = targetUserId === requestor._id.toString();
  if (!isSelf) {
    if (!hasPayrollAccess(requestor)) {
      throw new ApiError(403, 'Access denied');
    }
    const targetUser = await CrmUser.findOne({ _id: targetUserId, organizationId: requestor.organizationId }).select('_id').lean();
    if (!targetUser) throw new ApiError(404, 'Screenshot not found');
  }

  const file = await storageService.streamPrivateFile(key);
  if (!file) throw new ApiError(404, 'Screenshot not found');

  const chunks: Buffer[] = [];
  for await (const chunk of file.stream) {
    chunks.push(chunk as Buffer);
  }
  const original = Buffer.concat(chunks);
  const blurred = await sharp(original).resize(480).blur(24).jpeg({ quality: 55 }).toBuffer();

  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(blurred);
});

const SCREENSHOT_DELETE_DEDUCTION_SECONDS = 10 * 60;

/**
 * DELETE /api/crm/timeproof/screenshots?key=...
 */
export const deleteMyScreenshot = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  const { key } = req.query;

  if (!key || typeof key !== 'string' || !key.startsWith('screenshots/')) {
    throw new ApiError(400, 'Valid key query param required');
  }

  const [, targetUserId, date] = key.split('/');
  const isSelf = targetUserId === requestor._id.toString();
  if (!isSelf) {
    if (!hasPayrollAccess(requestor)) {
      throw new ApiError(403, 'You can only delete your own screenshots');
    }
    const targetUser = await CrmUser.findOne({ _id: targetUserId, organizationId: requestor.organizationId }).select('_id').lean();
    if (!targetUser) throw new ApiError(404, 'User not found');
  }
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ApiError(400, 'Invalid screenshot key');
  }

  await storageService.delete(key, BucketType.PRIVATE);

  await ScreenshotDeduction.updateOne(
    { userId: targetUserId, date },
    { $inc: { deductedSeconds: SCREENSHOT_DELETE_DEDUCTION_SECONDS } },
    { upsert: true }
  );

  if (!isSelf) {
    await AuditLog.create({
      entityType: 'Screenshot',
      entityId: key,
      action: 'ADMIN_DELETE_SCREENSHOT',
      changes: { userId: targetUserId, date, deductedSeconds: SCREENSHOT_DELETE_DEDUCTION_SECONDS },
      reason: `${requestor.fullName} deleted a screenshot on behalf of another user`,
      performedBy: requestor._id,
      organizationId: requestor.organizationId?.toString(),
    });

    notificationService.createNotification({
      userId: targetUserId,
      organizationId: requestor.organizationId?.toString() || '',
      type: 'crm_timeproof',
      title: '🗑️ Screenshot Deleted by Admin',
      message: `${requestor.fullName} deleted one of your screenshots from ${date}. ${SCREENSHOT_DELETE_DEDUCTION_SECONDS / 60} minutes were deducted from that day's rendered hours.`,
      metadata: { route: `/crm/timeproof/${date}` },
    }).catch(() => {});
  }

  res.json(new ApiResponse(200, { deductedSeconds: SCREENSHOT_DELETE_DEDUCTION_SECONDS }, 'Screenshot deleted'));
});

/**
 * PATCH /api/crm/timeproof/correct-time
 */
async function getPeriodLockStatus(userId: string, date: Date): Promise<{
  locked: boolean;
  status: 'paid' | 'auto-locked' | 'unlocked' | 'open';
}> {
  const { periodStart, periodEnd, payDayDate } = getPayPeriodBounds(date);
  const lock = await PayPeriodLock.findOne({ userId, periodStart, periodEnd }).lean();
  if (lock) {
    return { locked: lock.status !== 'unlocked', status: lock.status };
  }
  const pastPayday = new Date() >= payDayDate;
  return { locked: pastPayday, status: pastPayday ? 'auto-locked' : 'open' };
}

export const correctTimeLog = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins/managers can correct time logs');
  }

  const { userId, date, correctedTimeOut, reason } = req.body as {
    userId?: string; date?: string; correctedTimeOut?: string; reason?: string;
  };
  if (!userId || !date || !correctedTimeOut || !reason?.trim()) {
    throw new ApiError(400, 'userId, date, correctedTimeOut and reason are all required');
  }

  const targetUser = await resolveTargetUserAnyModel(userId, requestor.organizationId?.toString());
  if (!targetUser) throw new ApiError(404, 'User not found');
  if (await isTimeEditExempt(targetUser.organizationId?.toString(), targetUser.department)) {
    throw new ApiError(403, `${targetUser.fullName}'s time logs are exempt from admin correction`);
  }

  const { start, end } = getCompanyDayRange(date);

  const { locked } = await getPeriodLockStatus(userId, start);
  if (locked) {
    throw new ApiError(403, 'This pay period has already been processed and is locked for corrections. Use the emergency unlock on the Payroll Status page if a correction is truly necessary.');
  }
  const correctedAt = new Date(correctedTimeOut);
  if (correctedAt < start || correctedAt >= new Date(end.getTime() + 12 * 60 * 60 * 1000)) {
    throw new ApiError(400, 'correctedTimeOut must fall on or shortly after the given date');
  }

  const dayLogs = await TimeLog.find({ userId, timestamp: { $gte: start, $lt: end } }).sort({ timestamp: 1 }).lean();
  const lastTimeIn = [...dayLogs].reverse().find((l) => l.type === 'time-in');
  if (!lastTimeIn) throw new ApiError(404, 'No time-in found for that date to correct');

  const existingTimeOut = dayLogs.find(
    (l) => l.type === 'time-out' && new Date(l.timestamp).getTime() >= new Date(lastTimeIn.timestamp).getTime(),
  );

  let before: Date | null = null;
  let logId: string;

  if (existingTimeOut) {
    before = existingTimeOut.timestamp;
    await TimeLog.updateOne({ _id: existingTimeOut._id }, { timestamp: correctedAt, note: `Corrected by ${requestor.fullName}: ${reason}` });
    logId = existingTimeOut._id.toString();
  } else {
    const created = await TimeLog.create({
      userId, userModel: targetUser.userModel, type: 'time-out',
      timestamp: correctedAt, note: `Added by ${requestor.fullName} (forgotten clock-out): ${reason}`,
    });
    logId = created._id.toString();
  }

  await AuditLog.create({
    entityType: 'TimeLog',
    entityId: logId,
    action: 'CORRECT_TIME_LOG',
    changes: { userId, date, before, after: correctedAt },
    reason,
    performedBy: requestor._id,
    organizationId: targetUser.organizationId?.toString(),
  });

  res.json(new ApiResponse(200, { logId, correctedTimeOut: correctedAt }, 'Time log corrected'));
});

/**
 * GET /api/crm/timeproof/admin/day-logs?userId=&date=
 */
export const getAdminDayLogs = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (requestor.role !== 'admin' || !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins can use the manual time-override tool');
  }
  if (!(await isTimeEditExempt(requestor.organizationId?.toString(), requestor.department))) {
    throw new ApiError(403, 'This tool is only available to admins in an exempt department');
  }
  const userId = req.query.userId as string;
  const date = req.query.date as string;
  if (!userId || !date) throw new ApiError(400, 'userId and date are required');

  const targetUser = await resolveTargetUserAnyModel(userId, requestor.organizationId?.toString());
  if (!targetUser) throw new ApiError(404, 'User not found');

  const { start, end } = getCompanyDayRange(date);
  const logs = await TimeLog.find({ userId, timestamp: { $gte: start, $lt: end } })
    .sort({ timestamp: 1 })
    .select('type timestamp note')
    .lean();

  res.json(new ApiResponse(200, { logs }, 'Day logs fetched'));
});

/**
 * POST /api/crm/timeproof/admin/time-override
 */
export const adminTimeOverride = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (requestor.role !== 'admin' || !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins can use the manual time-override tool');
  }
  if (!(await isTimeEditExempt(requestor.organizationId?.toString(), requestor.department))) {
    throw new ApiError(403, 'This tool is only available to admins in an exempt department');
  }

  const { userId, date, action, logId, type, timestamp, reason } = req.body as {
    userId?: string; date?: string; action?: 'edit' | 'delete' | 'create';
    logId?: string; type?: 'time-in' | 'time-out' | 'break-in' | 'break-out'; timestamp?: string; reason?: string;
  };
  if (action === 'create' && type && !['time-in', 'time-out', 'break-in', 'break-out'].includes(type)) {
    throw new ApiError(400, 'type must be time-in, time-out, break-in, or break-out');
  }
  if (!userId || !date || !action) {
    throw new ApiError(400, 'userId, date and action are all required');
  }
  const auditReason = reason?.trim() || '(no reason provided)';
  const noteSuffix = reason?.trim() ? `: ${reason.trim()}` : '';

  const targetUser = await resolveTargetUserAnyModel(userId, requestor.organizationId?.toString());
  if (!targetUser) throw new ApiError(404, 'User not found');

  const { start } = getCompanyDayRange(date);
  const { locked } = await getPeriodLockStatus(userId, start);
  if (locked) {
    throw new ApiError(403, 'This pay period has already been processed and is locked for corrections. Use the emergency unlock on the Payroll Status page if a correction is truly necessary.');
  }

  let logResultId: string;
  let before: unknown = null;
  let after: unknown = null;

  if (action === 'edit') {
    if (!logId || !timestamp) throw new ApiError(400, 'logId and timestamp are required to edit an entry');
    const existing = await TimeLog.findOne({ _id: logId, userId }).lean();
    if (!existing) throw new ApiError(404, 'Time log entry not found');
    before = existing.timestamp;
    after = new Date(timestamp);
    await TimeLog.updateOne({ _id: logId }, { timestamp: after, note: `Admin override by ${requestor.fullName}${noteSuffix}` });
    logResultId = logId;
  } else if (action === 'delete') {
    if (!logId) throw new ApiError(400, 'logId is required to delete an entry');
    const existing = await TimeLog.findOne({ _id: logId, userId }).lean();
    if (!existing) throw new ApiError(404, 'Time log entry not found');
    before = { type: existing.type, timestamp: existing.timestamp };
    await TimeLog.deleteOne({ _id: logId });
    logResultId = logId;
  } else if (action === 'create') {
    if (!type || !timestamp) throw new ApiError(400, 'type and timestamp are required to create an entry');
    const created = await TimeLog.create({
      userId, userModel: targetUser.userModel, type, timestamp: new Date(timestamp),
      note: `Added by ${requestor.fullName} (admin time-override)${noteSuffix}`,
    });
    after = created.timestamp;
    logResultId = created._id.toString();
  } else {
    throw new ApiError(400, 'action must be edit, delete, or create');
  }

  await AuditLog.create({
    entityType: 'TimeLog',
    entityId: logResultId,
    action: 'ADMIN_TIME_OVERRIDE',
    changes: { userId, date, action, type, before, after },
    reason: auditReason,
    performedBy: requestor._id,
    organizationId: targetUser.organizationId?.toString(),
  });

  res.json(new ApiResponse(200, { logId: logResultId }, 'Time override applied'));
});

/**
 * PATCH /api/crm/timeproof/user/:userId/hourly-rate
 */
export const updateHourlyRate = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'You do not have payroll access');
  }
  const { userId } = req.params;
  const { rate } = req.body as { rate?: number };
  if (rate === undefined || rate === null || isNaN(Number(rate)) || Number(rate) < 0) {
    throw new ApiError(400, 'A valid non-negative rate is required');
  }

  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId });
  if (!targetUser) throw new ApiError(404, 'User not found');

  const previousRate = targetUser.hourlyRate ?? null;
  targetUser.hourlyRate = Number(rate);
  await targetUser.save();

  await HourlyRateChangeLog.create({
    organizationId: targetUser.organizationId,
    userId: targetUser._id,
    previousRate,
    newRate: Number(rate),
    changedByAdminId: requestor._id,
    changedByAdminName: requestor.fullName,
  });

  res.json(new ApiResponse(200, { hourlyRate: targetUser.hourlyRate }, 'Hourly rate updated'));
});

/**
 * PATCH /api/crm/timeproof/user/:userId/payroll-location
 * Utah (ADP) vs Philippines/Online (PayPal) classification, admin-set.
 */
/**
 * GET /api/crm/timeproof/user/:userId/hourly-rate-history
 */
export const getHourlyRateHistory = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'You do not have payroll access');
  }
  const { userId } = req.params;
  const history = await HourlyRateChangeLog.find({ userId, organizationId: requestor.organizationId })
    .sort({ createdAt: -1 })
    .lean();
  res.json(new ApiResponse(200, { history }, 'Hourly rate history'));
});

/**
 * POST /api/crm/timeproof/user/:userId/mark-paid
 */
export const markPeriodPaid = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'You do not have payroll access');
  }
  const { userId } = req.params;
  const { year, month, periodNumber } = req.body as { year?: number; month?: number; periodNumber?: 1 | 2 };
  if (year === undefined || month === undefined || (periodNumber !== 1 && periodNumber !== 2)) {
    throw new ApiError(400, 'year, month, and periodNumber (1 or 2) are required');
  }

  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId }).select('organizationId fullName').lean();
  if (!targetUser) throw new ApiError(404, 'User not found');

  const { periodStart, periodEnd } = getPayPeriodBoundsFor(year, month, periodNumber);

  const lock = await PayPeriodLock.findOneAndUpdate(
    { userId, periodStart, periodEnd },
    {
      organizationId: targetUser.organizationId,
      userId,
      periodStart,
      periodEnd,
      status: 'paid',
      lockedAt: new Date(),
      lockedBy: requestor._id,
      lockedByName: requestor.fullName,
      unlockedAt: null,
      unlockedBy: null,
      unlockedByName: null,
      unlockReason: null,
    },
    { upsert: true, new: true },
  );

  res.json(new ApiResponse(200, { lock }, `Marked ${targetUser.fullName} as paid for this period`));
});

/**
 * POST /api/crm/timeproof/user/:userId/unlock-period
 */
export const unlockPayPeriod = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (requestor.role !== 'admin' || !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins with payroll access can use the emergency unlock');
  }
  const { userId } = req.params;
  const { year, month, periodNumber, reason } = req.body as {
    year?: number; month?: number; periodNumber?: 1 | 2; reason?: string;
  };
  if (year === undefined || month === undefined || (periodNumber !== 1 && periodNumber !== 2) || !reason?.trim()) {
    throw new ApiError(400, 'year, month, periodNumber (1 or 2), and reason are all required');
  }

  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId }).select('organizationId fullName').lean();
  if (!targetUser) throw new ApiError(404, 'User not found');

  const { periodStart, periodEnd, payDayDate } = getPayPeriodBoundsFor(year, month, periodNumber);

  let lock = await PayPeriodLock.findOne({ userId, periodStart, periodEnd });
  const wasAutoLockedOnly = !lock && new Date() >= payDayDate;
  if (!lock && !wasAutoLockedOnly) {
    throw new ApiError(400, 'This period is not currently locked');
  }
  if (lock && lock.status === 'unlocked') {
    throw new ApiError(400, 'This period is already unlocked');
  }

  if (!lock) {
    lock = new PayPeriodLock({ organizationId: targetUser.organizationId, userId, periodStart, periodEnd });
  }
  lock.status = 'unlocked';
  lock.unlockedAt = new Date();
  lock.unlockedBy = requestor._id as any;
  lock.unlockedByName = requestor.fullName;
  lock.unlockReason = reason.trim();
  await lock.save();

  await AuditLog.create({
    entityType: 'TimeLog',
    entityId: userId,
    action: 'UPDATE',
    changes: { periodStart, periodEnd, action: 'emergency-unlock-pay-period' },
    reason: reason.trim(),
    performedBy: requestor._id,
    organizationId: targetUser.organizationId?.toString(),
  });

  res.json(new ApiResponse(200, { lock }, `Unlocked ${targetUser.fullName}'s period for correction`));
});

const PAYROLL_DE_MINIMIS_SECONDS = 0;

function computeExactPayout(totalSeconds: number, hourlyRate: number): number {
  const wholeHourSeconds = Math.floor(totalSeconds / 3600) * 3600;
  const remainderSeconds = totalSeconds - wholeHourSeconds;
  const payableSeconds = wholeHourSeconds + (remainderSeconds < PAYROLL_DE_MINIMIS_SECONDS ? 0 : remainderSeconds);
  return (payableSeconds / 3600) * hourlyRate;
}

export const getPayrollStatus = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'You do not have payroll access');
  }
  const now = new Date();
  const year = req.query.year ? parseInt(req.query.year as string, 10) : now.getUTCFullYear();
  const month = req.query.month !== undefined ? parseInt(req.query.month as string, 10) : now.getUTCMonth();
  const periodNumber = (req.query.periodNumber === '2' ? 2 : 1) as 1 | 2;

  const { periodStart, periodEnd, payDayDate } = getPayPeriodBoundsFor(year, month, periodNumber);

  const users = await CrmUser.find({ organizationId: requestor.organizationId, isActive: true, hourlyTrackingExempt: { $ne: true } })
    .select('fullName username avatar role department hourlyRate payrollLocation otWarningExempt')
    .lean();
  const userIds = users.map((u) => u._id);

  const weeklyLookbackStart = new Date(periodStart.getTime() - 6 * 24 * 60 * 60 * 1000);

  const [logs, locks] = await Promise.all([
    TimeLog.find({ userId: { $in: userIds }, timestamp: { $gte: weeklyLookbackStart, $lt: periodEnd } }).sort({ timestamp: 1 }).lean(),
    PayPeriodLock.find({ userId: { $in: userIds }, periodStart, periodEnd }).lean(),
  ]);

  const logsByUser = new Map<string, typeof logs>();
  for (const log of logs) {
    const key = log.userId.toString();
    if (!logsByUser.has(key)) logsByUser.set(key, []);
    logsByUser.get(key)!.push(log);
  }
  const lockByUser = new Map(locks.map((l) => [l.userId.toString(), l]));
  const pastPayday = new Date() >= payDayDate;

  const results = users.map((u) => {
    const uLogs = logsByUser.get(u._id.toString()) || [];
    const calendar = buildCalendarMap(uLogs, COMPANY_TZ);
    const totalSeconds = sumRegularSecondsInPeriod(calendar, periodStart, periodEnd);
    const lock = lockByUser.get(u._id.toString());
    const rate = u.hourlyRate ?? null;
    const status = lock ? lock.status : pastPayday ? 'auto-locked' : 'open';

    const isUtah = u.payrollLocation === 'Utah';
    const { otPremiumSeconds, otPremiumPay, flaggedWeeks } = isUtah
      ? computeWeeklyOvertime(calendar, periodStart, periodEnd, rate, !!u.otWarningExempt)
      : { otPremiumSeconds: 0, otPremiumPay: 0, flaggedWeeks: [] };
    const basePay = rate ? computeExactPayout(totalSeconds, rate) : null;

    return {
      userId: u._id.toString(),
      fullName: u.fullName,
      username: u.username,
      avatar: u.avatar,
      role: u.role,
      department: u.department,
      payrollLocation: u.payrollLocation,
      totalSeconds,
      hourlyRate: rate,
      payout: basePay !== null ? basePay + otPremiumPay : null,
      otPremiumSeconds,
      otPremiumPay,
      flaggedWeeks,
      status,
      lockedAt: lock?.lockedAt ?? null,
      lockedByName: lock?.lockedByName ?? null,
      unlockReason: status === 'unlocked' ? lock?.unlockReason ?? null : null,
    };
  });

  res.json(new ApiResponse(200, { periodStart, periodEnd, payDayDate, users: results }, 'Payroll status'));
});

/**
 * GET /api/crm/timeproof/weekly-overtime-report?weekStart=YYYY-MM-DD
 */
export const getWeeklyOvertimeReport = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'You do not have payroll access');
  }

  const weekStartStr = req.query.weekStart as string | undefined;
  if (!weekStartStr || !/^\d{4}-\d{2}-\d{2}$/.test(weekStartStr)) {
    throw new ApiError(400, 'weekStart is required (YYYY-MM-DD, must be a Sunday)');
  }
  if (new Date(weekStartStr + 'T12:00:00Z').getUTCDay() !== 0) {
    throw new ApiError(400, 'weekStart must be a Sunday');
  }
  const weekStartDate = getCompanyDayRange(weekStartStr).start;
  const weekEndExclusive = new Date(weekStartDate.getTime() + 7 * 24 * 60 * 60 * 1000);
  const saturdayStr = toLocalDateStr(new Date(weekStartDate.getTime() + 6 * 24 * 60 * 60 * 1000), COMPANY_TZ);

  const crmUsersRaw = await CrmUser.find({ organizationId: requestor.organizationId, isActive: true, hourlyTrackingExempt: { $ne: true } })
    .select('fullName username department payrollLocation email')
    .lean();

  const mainOnlyUsersRaw = await User.find({
    role: { $in: ['employee', 'admin', 'super_admin'] },
  }).select('fullName name email personalInfo lastActive updatedAt').lean();
  const mainOnlyUsers = dedupeUsersByEmail(mainOnlyUsersRaw);

  type OvertimeReportPerson = {
    _id: any;
    fullName: string;
    username?: string;
    department?: string;
    payrollLocation?: 'Utah' | 'Philippines';
    email?: string;
  };

  const users: OvertimeReportPerson[] = [
    ...crmUsersRaw.map((u): OvertimeReportPerson => ({
      _id: u._id, fullName: u.fullName, username: u.username,
      department: u.department, payrollLocation: u.payrollLocation, email: u.email,
    })),
    ...mainOnlyUsers.map((u): OvertimeReportPerson => ({
      _id: u._id,
      fullName: (u as any).name || (u as any).fullName || u.email || 'Employee',
      department: (u.personalInfo as any)?.department,
      email: u.email,
    })),
  ];
  const userIds = users.map((u) => u._id);

  const logs = await TimeLog.find({ userId: { $in: userIds }, timestamp: { $gte: weekStartDate, $lt: weekEndExclusive } })
    .sort({ timestamp: 1 })
    .lean();
  const logsByUser = new Map<string, typeof logs>();
  for (const log of logs) {
    const key = log.userId.toString();
    if (!logsByUser.has(key)) logsByUser.set(key, []);
    logsByUser.get(key)!.push(log);
  }

  const allDeductions = await ScreenshotDeduction.find({
    userId: { $in: userIds },
    date: { $gte: weekStartStr, $lte: saturdayStr },
  }).select('userId date deductedSeconds').lean();
  const deductionsByUser = new Map<string, typeof allDeductions>();
  for (const d of allDeductions) {
    const key = d.userId.toString();
    if (!deductionsByUser.has(key)) deductionsByUser.set(key, []);
    deductionsByUser.get(key)!.push(d);
  }

  const employees = users.map((u) => {
    const uLogs = logsByUser.get(u._id.toString()) || [];
    const calendar = buildCalendarMap(uLogs, COMPANY_TZ);

    for (const d of deductionsByUser.get(u._id.toString()) || []) {
      if (calendar[d.date]) {
        calendar[d.date].totalSeconds = Math.max(0, calendar[d.date].totalSeconds - d.deductedSeconds);
      }
    }
    attachWeekTotals(calendar);

    const totalWorkedSeconds = calendar[saturdayStr]?.weekTotalSeconds ?? 0;
    const overtimeSeconds = Math.max(0, totalWorkedSeconds - WEEKLY_OT_THRESHOLD_SECONDS);

    return {
      userId: u._id.toString(),
      fullName: u.fullName,
      username: u.username,
      department: u.department,
      payrollLocation: u.payrollLocation,
      email: u.email,
      totalWorkedSeconds,
      overtimeSeconds,
    };
  });

  const byEmail = new Map<string, (typeof employees)[number]>();
  const noEmail: typeof employees = [];
  for (const e of employees) {
    if (!e.email) { noEmail.push(e); continue; }
    const key = e.email.toLowerCase();
    const existing = byEmail.get(key);
    if (!existing) { byEmail.set(key, e); continue; }
    const payrollLocation = e.payrollLocation ?? existing.payrollLocation;
    const winner = e.totalWorkedSeconds > existing.totalWorkedSeconds ? e : existing;
    byEmail.set(key, { ...winner, payrollLocation });
  }
  const dedupedEmployees = [...byEmail.values(), ...noEmail].map(({ email: _email, ...rest }) => rest);

  dedupedEmployees.sort((a, b) => b.totalWorkedSeconds - a.totalWorkedSeconds);

  res.json(new ApiResponse(200, {
    weekStart: weekStartStr,
    weekEnd: toLocalDateStr(new Date(weekEndExclusive.getTime() - 1), COMPANY_TZ),
    employees: dedupedEmployees,
  }, 'Weekly overtime report generated'));
});

/**
 * POST /api/crm/timeproof/users/:userId/clock-out
 */
export const clockOutUser = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins/managers can clock out other users');
  }

  const { userId } = req.params;
  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId }).select('fullName organizationId').lean();
  if (!targetUser) throw new ApiError(404, 'User not found');

  const logs = await TimeLog.find({ userId }).sort({ timestamp: 1 }).lean();
  let isOnShift = false;
  let openBreak = false;
  for (const log of logs) {
    if (log.type === 'time-in') { isOnShift = true; openBreak = false; }
    else if (log.type === 'time-out') { isOnShift = false; openBreak = false; }
    else if (log.type === 'break-in') { openBreak = true; }
    else if (log.type === 'break-out') { openBreak = false; }
  }
  if (!isOnShift) throw new ApiError(400, `${targetUser.fullName} is not currently clocked in`);

  const now = new Date();
  let breakOutLogId: string | null = null;
  if (openBreak) {
    const created = await TimeLog.create({
      userId, userModel: 'CrmUser', type: 'break-out', timestamp: now,
      note: `Break closed alongside manual clock-out by ${requestor.fullName}`,
    });
    breakOutLogId = created._id.toString();
  }

  const timeOutLog = await TimeLog.create({
    userId, userModel: 'CrmUser', type: 'time-out', timestamp: now,
    note: `Manually clocked out by ${requestor.fullName} (admin action — agent was idle)`,
  });

  await AgentHeartbeat.updateOne({ userId }, { isIdle: false, idleSince: null, idleBrokenAt: null, lastIdleEscalationNotifiedAt: null });

  await AuditLog.create({
    entityType: 'TimeLog',
    entityId: timeOutLog._id.toString(),
    action: 'MANUAL_CLOCK_OUT',
    changes: { userId, breakOutLogId, clockedOutAt: now },
    reason: 'Admin/manager manual clock-out from idle alert',
    performedBy: requestor._id,
    organizationId: targetUser.organizationId?.toString(),
  });

  emitToUser(userId, 'timeclock:force-clockout', { at: now, by: requestor.fullName });

  res.json(new ApiResponse(200, { clockedOutAt: now }, `${targetUser.fullName} has been clocked out`));
});

/**
 * POST /api/crm/timeproof/screenshots/exclude
 */
export const excludeScreenshots = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins/managers can exclude screenshots');
  }

  const { userId, date, after, reason } = req.body as {
    userId?: string; date?: string; after?: string; reason?: string;
  };
  if (!userId || !date || !after || !reason?.trim()) {
    throw new ApiError(400, 'userId, date, after and reason are all required');
  }

  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId }).select('department fullName organizationId').lean();
  if (!targetUser) throw new ApiError(404, 'User not found');
  if (await isTimeEditExempt(targetUser.organizationId?.toString(), targetUser.department)) {
    throw new ApiError(403, `${targetUser.fullName}'s screenshots are exempt from admin exclusion`);
  }

  const prefix = `screenshots/${userId}/${date}/`;
  const objects = await storageService.list(prefix, BucketType.PRIVATE);
  const afterMs = new Date(after).getTime();

  const toExclude = objects.filter((obj) => {
    const tail = obj.key.slice(prefix.length).replace(/\.jpg$/i, '');
    const ms = parseInt(tail.slice(0, tail.lastIndexOf('-')), 10);
    return Number.isFinite(ms) && ms > afterMs;
  });

  if (toExclude.length === 0) {
    return res.json(new ApiResponse(200, { excluded: 0 }, 'No screenshots after that time'));
  }

  await ExcludedScreenshot.insertMany(
    toExclude.map((obj) => ({
      organizationId: targetUser.organizationId,
      userId, key: obj.key, reason, excludedBy: requestor._id,
    })),
    { ordered: false },
  ).catch(() => {});

  await AuditLog.create({
    entityType: 'Screenshot',
    action: 'EXCLUDE_SCREENSHOT',
    changes: { userId, date, after, keys: toExclude.map((o) => o.key) },
    reason,
    performedBy: requestor._id,
    organizationId: targetUser.organizationId?.toString(),
  });

  res.json(new ApiResponse(200, { excluded: toExclude.length }, `${toExclude.length} screenshot(s) excluded`));
});

/**
 * POST /api/crm/timeproof/push/subscribe
 * Save a Web Push subscription for the authenticated CRM user (admin/manager only).
 */
export const subscribeCrmPush = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;

  const { subscription, deviceHint, appSource } = req.body;
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new ApiError(400, 'Invalid push subscription object');
  }
  const safeAppSource = appSource === 'supraspace' ? 'supraspace' : 'main';

  await Promise.all([
    CrmUser.updateMany(
      { _id: { $ne: user._id }, 'pushSubscriptions.endpoint': subscription.endpoint },
      { $pull: { pushSubscriptions: { endpoint: subscription.endpoint } } }
    ),
    User.updateMany(
      { email: { $ne: user.email }, 'pushSubscriptions.endpoint': subscription.endpoint },
      { $pull: { pushSubscriptions: { endpoint: subscription.endpoint } } }
    ),
  ]);
  // Upsert by endpoint — replace if it already exists, otherwise push
  await CrmUser.updateOne(
    { _id: user._id, 'pushSubscriptions.endpoint': subscription.endpoint },
    {
      $set: {
        'pushSubscriptions.$': {
          endpoint: subscription.endpoint,
          keys: subscription.keys,
          deviceHint: deviceHint ?? 'unknown',
          appSource: safeAppSource,
          createdAt: new Date(),
        },
      },
    }
  );

  await CrmUser.updateOne(
    { _id: user._id, 'pushSubscriptions.endpoint': { $ne: subscription.endpoint } },
    {
      $push: {
        pushSubscriptions: {
          $each: [{
            endpoint: subscription.endpoint,
            keys: subscription.keys,
            deviceHint: deviceHint ?? 'unknown',
            appSource: safeAppSource,
            createdAt: new Date(),
          }],
          $sort: { createdAt: -1 },
          $slice: MAX_PUSH_SUBSCRIPTIONS,
        },
      },
    }
  );

  res.json(new ApiResponse(200, { subscribed: true }, 'Push subscription saved'));
});

/**
 * DELETE /api/crm/timeproof/push/subscribe
 * Remove a Web Push subscription for the authenticated CRM user.
 */
export const unsubscribeCrmPush = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const { endpoint } = req.body;

  if (!endpoint) throw new ApiError(400, 'endpoint is required');

  await CrmUser.updateOne(
    { _id: user._id },
    { $pull: { pushSubscriptions: { endpoint } } }
  );

  res.json(new ApiResponse(200, { unsubscribed: true }, 'Push subscription removed'));
});

/**
 * GET /api/crm/timeproof/push/status
 */
export const getCrmPushStatus = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const fresh = await CrmUser.findById(user._id).select('pushSubscriptions').lean();
  const subscriptions = fresh?.pushSubscriptions || [];
  const vapid = getVapidDiagnostics();

  res.json(new ApiResponse(200, {
    subscribed: subscriptions.length > 0,
    vapidConfigured: vapid.vapidConfigured,
    vapidPublicKeyFingerprint: vapid.vapidPublicKeyFingerprint,
    vapidSubjectValid: vapid.vapidSubjectValid,
    devices: subscriptions.map((s: any) => ({
      deviceHint: s.deviceHint || 'unknown',
      createdAt: s.createdAt,
      lastSuccessAt: s.lastSuccessAt || null,
      failureCount: s.failureCount || 0,
      endpointFingerprint: crypto.createHash('sha256').update(s.endpoint).digest('hex').slice(0, 12),
    })),
  }, 'Push subscription status'));
});

const testPushCooldown = new Map<string, number>();

export const sendCrmTestPush = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const key = String(user._id);
  const last = testPushCooldown.get(key) || 0;
  if (Date.now() - last < 10_000) throw new ApiError(429, 'Wait a few seconds before sending another test.');
  testPushCooldown.set(key, Date.now());
  const result = await CrmPushService.sendTestWebPushToUser(key, {
    title: 'Suprah Space • Test Notification',
    body: 'Push notifications are working on this device.',
    tag: `push-test-${key}-${Date.now()}`,
    data: { url: '/' },
  });
  res.json(new ApiResponse(200, {
    ok: result.ok,
    attempted: result.attempted,
    sent: result.sent,
    failed: result.failed,
    pruned: result.pruned,
    vapidPublicKeyFingerprint: result.vapidPublicKeyFingerprint,
    results: result.results,
    // Kept so older clients that still read devices/removed continue to work.
    devices: result.attempted,
    removed: result.pruned,
  }, result.attempted === 0 ? 'No web push subscriptions on this account' : 'Test notification sent'));
});

/**
 * GET /api/crm/timeproof/push/org-health
 */
export const getOrgPushHealth = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!['admin', 'manager'].includes(requestor.role)) {
    throw new ApiError(403, 'Only admins/managers can view org push health');
  }

  const users = await CrmUser.find({
    organizationId: requestor.organizationId,
    isActive: true,
    isSystem: { $ne: true },
    isBot: { $ne: true },
  })
    .select('fullName username role pushSubscriptions nativePushDevices')
    .sort({ fullName: 1 })
    .lean();

  const STALE_DAYS = 7;
  const staleThreshold = Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000;
  const vapid = getVapidDiagnostics();

  const totals = {
    activeStaff: users.length,
    subscribed: 0,
    unsubscribed: 0,
    webSubscriptions: 0,
    nativeDevices: 0,
    supraSpaceWeb: 0,
    mainAppWeb: 0,
    supraSpaceNative: 0,
    mainAppNative: 0,
  };

  const rows = users.map((u: any) => {
    const subs = u.pushSubscriptions || [];
    const nativeDevices = Array.isArray(u.nativePushDevices) ? u.nativePushDevices : [];
    const devices = subs.map((s: any) => {
      const lastSuccessMs = s.lastSuccessAt ? new Date(s.lastSuccessAt).getTime() : null;
      const createdMs = s.createdAt ? new Date(s.createdAt).getTime() : null;
      const neverConfirmed = !lastSuccessMs && createdMs !== null && createdMs < staleThreshold;
      const stale = !!lastSuccessMs && lastSuccessMs < staleThreshold;
      const appSource = s.appSource === 'supraspace' ? 'supraspace' : 'main';
      return {
        deviceHint: s.deviceHint || 'unknown',
        appSource,
        endpointHost: (() => { try { return new URL(s.endpoint).host; } catch { return 'invalid'; } })(),
        createdAt: s.createdAt,
        lastSuccessAt: s.lastSuccessAt || null,
        failureCount: s.failureCount || 0,
        status: (s.failureCount || 0) > 0 ? 'failing' : neverConfirmed ? 'never-confirmed' : stale ? 'stale' : 'healthy',
      };
    });
    const native = nativeDevices.map((device: any) => ({
      platform: device.platform || 'ios',
      appSource: device.appSource === 'supraspace' ? 'supraspace' : 'main',
      environment: device.environment || null,
    }));
    const supraSpaceWeb = devices.filter((d: { appSource: string }) => d.appSource === 'supraspace').length;
    const mainAppWeb = devices.length - supraSpaceWeb;
    const supraSpaceNative = native.filter((d: { appSource: string }) => d.appSource === 'supraspace').length;
    const mainAppNative = native.length - supraSpaceNative;
    const subscriptionCount = devices.length + native.length;
    const subscribed = subscriptionCount > 0;

    totals.webSubscriptions += devices.length;
    totals.nativeDevices += native.length;
    totals.supraSpaceWeb += supraSpaceWeb;
    totals.mainAppWeb += mainAppWeb;
    totals.supraSpaceNative += supraSpaceNative;
    totals.mainAppNative += mainAppNative;
    if (subscribed) totals.subscribed += 1;
    else totals.unsubscribed += 1;

    return {
      userId: u._id,
      fullName: u.fullName,
      username: u.username,
      role: u.role,
      subscribed,
      subscriptionCount,
      webSubscriptionCount: devices.length,
      nativeDeviceCount: native.length,
      supraSpaceWebCount: supraSpaceWeb,
      mainAppWebCount: mainAppWeb,
      supraSpaceNativeCount: supraSpaceNative,
      mainAppNativeCount: mainAppNative,
      devices,
      nativeDevices: native,
    };
  });

  res.json(new ApiResponse(200, {
    vapidConfigured: vapid.vapidConfigured,
    vapidPublicKeyFingerprint: vapid.vapidPublicKeyFingerprint,
    vapidSubjectValid: vapid.vapidSubjectValid,
    staleDaysThreshold: STALE_DAYS,
    totals,
    activeStaff: totals.activeStaff,
    subscribedCount: totals.subscribed,
    unsubscribedCount: totals.unsubscribed,
    users: rows,
  }, 'Org push health'));
});

/**
 * POST /api/crm/timeproof/push/nudge/:userId
 */
export const nudgeEnableNotifications = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!['admin', 'manager'].includes(requestor.role)) {
    throw new ApiError(403, 'Only admins/managers can send this reminder');
  }

  const { userId } = req.params;
  const target = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId, isActive: true })
    .select('fullName')
    .lean();
  if (!target) throw new ApiError(404, 'User not found in your organization');

  await notificationService.createNotification({
    userId,
    organizationId: requestor.organizationId.toString(),
    type: 'reminder',
    title: 'Please check your notification settings',
    message: `Hi ${target.fullName}, we noticed you may not be receiving push notifications. Please check your device/browser notification permissions and re-enable them so you don't miss important messages.`,
    metadata: { route: '/crm/settings', pushSource: 'Suprah' },
    dedupeKey: `push-nudge:${userId}`,
    groupWindowMinutes: 60,
  });

  res.json(new ApiResponse(200, { sent: true }, `Reminder sent to ${target.fullName}`));
});

/**
 * POST /api/crm/timeproof/activity-interval
 */
export const postActivityInterval = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const { startAt, endAt, resent } = req.body;

  if (!startAt || !endAt) throw new ApiError(400, 'startAt and endAt are required');
  const start = parseIntervalDate(startAt);
  const end = parseIntervalDate(endAt);
  if (!start || !end) throw new ApiError(400, 'startAt and endAt must be valid dates');
  if (!(await checkTrayAccess({
    req,
    userId: user._id,
    userModel: 'CrmUser',
    organizationId: user.organizationId?.toString(),
    displayName: user.fullName,
  }))) {
    sendTrayActiveElsewhere(res);
    return;
  }

  const durationSeconds = Math.round((end.getTime() - start.getTime()) / 1000);

  if (durationSeconds < 30) {
    return res.json(new ApiResponse(200, { durationSeconds: 0 }, 'Interval too short, skipped'));
  }

  const serverNow = new Date();
  const clientClockLooksWrong = looksLikeWrongClientClock(end, serverNow, resent === true);
  const shiftDate = toLocalDateStr(clientClockLooksWrong ? serverNow : start, COMPANY_TZ);

  const saved = await saveActivityInterval({ userId: user._id, shiftDate, start, end });
  if (saved.outcome === 'duplicate') {
    return res.json(new ApiResponse(200, { durationSeconds: 0 }, 'Activity interval already saved'));
  }

  res.json(new ApiResponse(201, { durationSeconds: saved.durationSeconds }, 'Activity interval saved'));
});

/**
 * POST /api/crm/timeproof/client-diagnostics
 */
export const postClientDiagnostic = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const { event, message, meta } = req.body;

  if (!event || typeof event !== 'string') {
    throw new ApiError(400, 'event is required');
  }

  const isIdleDiagnosticEvent = event === 'idle_detected' || event === 'idle_periodic_check';
  if (isIdleDiagnosticEvent && await isIdleDetectionExemptDept(user.organizationId?.toString(), user.department)) {
    res.json(new ApiResponse(200, {}, 'Skipped (idle-detection-exempt department)'));
    return;
  }

  logger.warn(
    {
      context: 'tray-client-diagnostic',
      req: { userId: user._id.toString(), organizationId: user.organizationId?.toString() },
      event,
      meta,
    },
    message || event,
  );

  res.json(new ApiResponse(200, {}, 'Logged'));
});

/**
 * GET /api/crm/timeproof/user/:userId/idle-diagnostics?date=YYYY-MM-DD
 */
export const getUserIdleDiagnostics = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (!hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Access denied — admin or manager role required');
  }
  const { userId } = req.params;
  const { date: dateStr } = req.query;
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr as string)) {
    throw new ApiError(400, 'date is required (YYYY-MM-DD)');
  }

  const targetUser = await CrmUser.findOne({ _id: userId, organizationId: requestor.organizationId }).select('department organizationId').lean();
  if (!targetUser) throw new ApiError(404, 'User not found');

  const { start, end } = getCompanyDayRange(dateStr as string);

  const logs = await SystemLog.find({
    event: { $in: ['idle_detected', 'idle_periodic_check'] },
    'req.userId': userId,
    timestamp: { $gte: start, $lte: end },
  })
    .sort({ timestamp: -1 })
    .select('timestamp event meta')
    .lean();

  const entries = logs.map((l) => ({
    at: l.timestamp,
    event: l.event,
    idleSeconds: l.meta?.idleSeconds ?? null,
    idleSecondsHistory: l.meta?.idleSecondsHistory ?? [],
    idleDetectionExempt: l.meta?.idleDetectionExempt ?? null,
    platform: l.meta?.platform ?? null,
    wasTracking: l.meta?.wasTracking ?? null,
  }));

  const idleExempt = await isIdleDetectionExemptDept(targetUser.organizationId?.toString(), targetUser.department);
  const filteredEntries = idleExempt ? [] : entries;

  res.json(new ApiResponse(200, { entries: filteredEntries }, 'Idle diagnostics fetched'));
});

export const wipeAllScreenshotsHandler = asyncHandler(async (req: Request, res: Response) => {
  const requestor = req.crmUser!;
  if (requestor.role !== 'admin' || !hasPayrollAccess(requestor)) {
    throw new ApiError(403, 'Only admins can wipe all screenshots');
  }
  const orgUsers = await CrmUser.find({ organizationId: requestor.organizationId }).select('_id').lean();
  const allowedUserIds = new Set(orgUsers.map((u) => u._id.toString()));
  const { wipeAllScreenshots } = await import('../schedulers/screenshotRetention.scheduler');
  const result = await wipeAllScreenshots(allowedUserIds);
  res.json(new ApiResponse(200, result, `Wiped ${result.deleted} screenshot record(s)`));
});

export const getResumableShift = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;

  const { todayStr: todayMDTStr, start: todayStartDate } = getCompanyToday();
  const todayMDTStartUTC = todayStartDate.getTime();

  const todayLogs = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: new Date(todayMDTStartUTC) },
  }).sort({ timestamp: 1 }).lean();

  const timeIns  = todayLogs.filter(l => l.type === 'time-in');
  const timeOuts = todayLogs.filter(l => l.type === 'time-out');

  const isOnShift = timeIns.length > timeOuts.length;
  const hasClockOutToday = timeOuts.length > 0;
  const lastTimeOut = timeOuts.length > 0 ? timeOuts[timeOuts.length - 1] : null;
  const resumable = !isOnShift && hasClockOutToday && isSeamlesslyResumableNote(lastTimeOut?.note);

  const originalClockIn = resumable && timeIns.length > 0
    ? new Date(timeIns[0].timestamp).toISOString()
    : null;

  const canSeamlessResume = resumable;

  res.json(new ApiResponse(200, { resumable, originalClockIn, canSeamlessResume }, 'Resumable shift checked'));
});

export const resumeShift = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;

  const { todayStr: todayMDTStr, start: todayStartDate } = getCompanyToday();
  const todayMDTStartUTC = todayStartDate.getTime();

  const todayLogs = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: new Date(todayMDTStartUTC) },
  }).sort({ timestamp: 1 }).lean();

  const timeIns  = todayLogs.filter(l => l.type === 'time-in');
  const timeOuts = todayLogs.filter(l => l.type === 'time-out');
  const isOnShift = timeIns.length > timeOuts.length;
  if (isOnShift) throw new ApiError(400, 'Already on shift');
  if (timeOuts.length === 0) throw new ApiError(400, 'No shift to resume today');

  const lastTimeOut = todayLogs[todayLogs.length - 1];
  if (lastTimeOut.type !== 'time-out') {
    throw new ApiError(400, 'No shift to resume today');
  }
  if (!isSeamlesslyResumableNote(lastTimeOut.note)) {
    throw new ApiError(400, 'This shift was deliberately ended and cannot be resumed — start a new shift instead');
  }

  await TimeLog.deleteOne({ _id: lastTimeOut._id });

  const originalTimeIn = timeIns[timeIns.length - 1];

  try {
    await AuditLog.create({
      entityType: 'TimeLog',
      entityId: lastTimeOut._id.toString(),
      action: 'RESUME_SHIFT',
      changes: {
        userId: user._id.toString(),
        resumedAt: new Date(),
        removedTimeOutId: lastTimeOut._id.toString(),
        removedTimeOutAt: lastTimeOut.timestamp,
        removedTimeOutNote: lastTimeOut.note ?? null,
        shiftStartedAt: originalTimeIn.timestamp,
      },
      reason: 'Employee resumed shift',
      performedBy: user._id,
      organizationId: user.organizationId?.toString(),
    });
  } catch (err) {
    logger.warn({ err, userId: user._id.toString() }, '[resumeShift] Failed to write resume audit entry');
  }

  try {
    getSocketIO()?.to(`user:${user._id.toString()}`).emit('time-in', {
      _id: originalTimeIn._id,
      type: 'time-in',
      timestamp: originalTimeIn.timestamp,
      shiftStartedAt: originalTimeIn.timestamp,
    });
  } catch {
  }

  res.json(new ApiResponse(200, { resumed: true, shiftStartedAt: originalTimeIn.timestamp }, 'Shift resumed'));
});


export const switchMyMonitoringDevice = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const result = await switchMonitoringDevice({ user, to: req.body?.to, actor: 'user', actorId: user._id });
  if (!result.ok) {
    res.status(result.status).json({ success: false, code: result.code, message: result.message });
    return;
  }
  res.json(new ApiResponse(200, {
    activeDevice: result.activeDevice,
    switchedAt: result.switchedAt,
    unchanged: result.unchanged,
  }, 'Monitoring device updated'));
});

const findTargetInOrg = async (actor: any, rawId: unknown) => {
  const id = typeof rawId === 'string' ? rawId : '';
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'User not found');
  const target = await CrmUser.findOne({ _id: id, organizationId: actor.organizationId })
    .select('organizationId department monitoringModeOverride deviceSwitchOverride autoSwitchOverride');
  if (!target) throw new ApiError(404, 'User not found');
  return target;
};

export const getUserMonitoringDevice = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser!;
  if (!hasPayrollAccess(actor)) throw new ApiError(403, 'Only admins and managers can view this');
  const target = await findTargetInOrg(actor, req.params.userId);
  const view = await getDeviceSwitchView(target);
  const state: any = view.enabled
    ? await MonitoringDeviceState.findById(target._id).select('switchedAt history awaySince awayLastPingAt awaySiteName').lean()
    : null;
  const away = view.activeDevice && state && isAwayBlockActive(state, Date.now(), getAutoSwitchAwayMs())
    ? { since: state.awaySince, siteName: state.awaySiteName ?? null }
    : null;
  res.json(new ApiResponse(200, {
    enabled: view.enabled,
    autoSwitch: view.autoSwitch,
    activeDevice: view.activeDevice,
    switchedAt: view.activeDevice && state ? state.switchedAt : null,
    history: view.activeDevice && state && Array.isArray(state.history) ? state.history.slice(-10) : [],
    away,
  }, 'Monitoring device fetched'));
});

export const adminSetMonitoringDevice = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser!;
  if (actor.role !== 'admin' || !hasPayrollAccess(actor)) throw new ApiError(403, 'Only admins can change the monitoring device');
  if (!isMonitoringDevice(req.body?.to)) throw new ApiError(400, 'Choose either desktop or mobile');
  const target = await findTargetInOrg(actor, req.params.userId);
  const result = await switchMonitoringDevice({ user: target, to: req.body.to, actor: 'admin', actorId: actor._id });
  if (!result.ok) {
    res.status(result.status).json({ success: false, code: result.code, message: result.message });
    return;
  }
  res.json(new ApiResponse(200, {
    activeDevice: result.activeDevice,
    switchedAt: result.switchedAt,
    unchanged: result.unchanged,
  }, 'Monitoring device updated'));
});


export default {
  getMyTimeproof,
  getAllUsersTimeproof,
  getUserTimeproof,
  exportTimeproof,
  postHeartbeat,
  postActivityInterval,
  getAgentStatus,
  getResumableShift,
  resumeShift,
  getAdminDayLogs,
  adminTimeOverride,
  submitScreenshot,
  getScreenshots,
  submitIdleRecording,
  getIdleRecordings,
  getBlurredScreenshot,
  deleteMyScreenshot,
  wipeAllScreenshotsHandler,
  getFormerEmployees,
  deleteFormerEmployeeTimeproof,
  subscribeCrmPush,
  unsubscribeCrmPush,
  getCrmPushStatus,
  sendCrmTestPush,
};