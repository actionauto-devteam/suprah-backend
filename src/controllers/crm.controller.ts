import crypto from "crypto";
import { cleanAiAgentName, identityFromMetadata, isValidAiAgentName } from "../utils/aiAgentIdentity";
import { Request, Response } from "express";
import { revokeRecordingMediaForLogin } from "../services/recordingMediaAuth.service";
import { asyncHandler } from "../utils/asyncHandler";
import { getCompanyToday } from "../utils/companyTimezone";
import { verifyCrmCredentials } from "../services/crmCredentials.service";
import { ApiResponse } from "../utils/ApiResponse";
import { ApiError } from "../utils/ApiError";
import CrmUser from "../models/CrmUser.model";
import Session from "../models/Session.model";
import User, { IUser } from "../models/User.model";
import TimeproofArchive from "../models/TimeproofArchive.model";
import { hasPayrollAccess } from "../utils/payrollAccess.util";
import { assistantSenders } from "../utils/assistantAccounts";
import { clearBoardCache } from "../services/leaderboardBoard.service";
import { clearLeaderboardCache } from "../services/leaderboardStats.service";
import {
  suspendLinkedMainAccount,
  restoreLinkedMainAccount,
} from "../services/offboardMainAccount.service";
import Organization from "../models/Organization.model";
import {
  hasConfiguredAiModes,
  storedModesFromMetadata,
} from "../services/aiOperatingMode.service";
import TimeLog from "../models/TimeLog.model";
import {
  issueCrmSessionToken,
  revokeCrmSession,
  renewCrmSessionToken,
  CRM_TOKEN_COOKIE,
} from "../middleware/crmAuth.middleware";
import { crmCookieOptions, crmCookieSetOptions } from "../utils/authCookies";
import emailService from "../services/email.service";
import { extensionMessagingServerEnabled } from "../utils/extensionMessagingSwitch";
import {
  getSocketIO,
  emitToShiftBoard,
  emitToUser,
} from "../utils/socketEmitter";
import { storageService } from "../services/storage.service";
import {
  deleteCrmAvatar,
  isCrmAvatarId,
  streamCrmAvatar,
  uploadCrmAvatar,
} from "../services/crmAvatar.service";
import { getIO as getSupraSpaceIO } from "../socket/supraspace.socket";
import CrmPushService from "../services/crmPush.service";
import Absence from "../models/Absence.model";
import { buildSessions, buildBreakSessions } from "../utils/timeLogEngine";
import {
  cascadeDepartmentToLinkedUser,
  cascadeEmailToLinkedUser,
} from "../utils/departmentSync.util";
import {
  normalizeDepartmentValue,
  getDefaultDepartmentKey,
} from "../services/department.service";
import {
  isMainMonitorOnlyDept,
  isLocationRequiredForUser,
  isIdleDetectionExemptDept,
  isMobileMonitoringDept,
  isIdleVideoProofEnabled,
  resolveMonitoringMode,
} from "../config/departmentMonitoring";
import { resolveScreenshotsRequired } from "../utils/monitoringMode.util";
import {
  clearShiftDevice,
  getDeviceSwitchView,
  initShiftDevice,
  recordAutoSwitchOverrideChange,
  recordDesktopLocationOverrideChange,
  recordDeviceSwitchOverrideChange,
} from "../services/monitoringDevice.service";
import {
  DEVICE_SWITCH_OVERRIDES,
  normalizeDeviceSwitchOverride,
} from "../utils/deviceSwitch.util";
import {
  AUTO_SWITCH_OVERRIDES,
  normalizeAutoSwitchOverride,
} from "../utils/autoSwitch.util";
import {
  DESKTOP_LOCATION_OVERRIDES,
  isDesktopPlatformAllowed,
  isLocationFeatureOnForUser,
  normalizeDesktopLocationOverride,
} from "../utils/locationFlags.util";
import { evaluateDesktopLocationEligibility } from "../utils/desktopPing.util";
import {
  isTrayDeviceAuthEnabledForUser,
  normalizeTrayDeviceAuthOverride,
  TRAY_DEVICE_AUTH_OVERRIDES,
} from "../utils/trayDevice.util";
import {
  recordTrayDeviceAuthOverrideChange,
  revokeUserTrayDevices,
} from "../services/trayDevice.service";
import { fireShiftAlert } from "../services/shiftAlerts.service";
import { findOpenShiftOnOtherIdentity, otherIdentityShiftMessage } from "../utils/crossIdentityShift.util";
import EmployeeLocation from "../models/EmployeeLocation.model";
import AgentHeartbeat from "../models/AgentHeartbeat.model";
import { resolveNextEmployeeId } from "../utils/employeeId.util";
import { invalidateUserCache } from "../utils/cache.util";
import CrmLeadGroup from "../models/CrmLeadGroup.model";
import { cleanAiHandoffTopicTeams } from "../constants/aiHandoffTopics";

const COOKIE_OPTIONS = crmCookieSetOptions();

const CRM_AVATAR_FILENAME = /^\d{13}-\d{1,10}\.(?:jpe?g|png|webp|gif)$/i;
const CRM_AVATAR_DATABASE_ID = /^db-([a-f\d]{24})$/i;
// Keep in sync with BREAK_LIMIT_SECONDS in crmTimeproof.controller.ts —
// same 1-hour allotment, enforced here as a hard cap on starting a new break.
const BREAK_LIMIT_SECONDS = 3600;

const normalizeEmail = (email?: string | null) =>
  email?.trim().toLowerCase() || "";

async function getMainPersonalInfoByEmail(email?: string | null) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return undefined;

  const user = await User.findOne({ email: normalizedEmail })
    .select("personalInfo")
    .lean();

  return user?.personalInfo;
}

async function getMainPersonalInfoMapByEmails(
  emails: Array<string | undefined | null>,
) {
  const normalizedEmails = Array.from(
    new Set(emails.map(normalizeEmail).filter(Boolean)),
  );
  if (normalizedEmails.length === 0) return new Map<string, unknown>();

  const users = await User.find({ email: { $in: normalizedEmails } })
    .select("email personalInfo")
    .lean();

  return new Map(
    users.map((user) => [normalizeEmail(user.email), user.personalInfo]),
  );
}

const login = asyncHandler(async (req: Request, res: Response) => {
  const { username, password } = req.body;
  const user = await verifyCrmCredentials(username, password);

  user.lastLoginAt = new Date();
  await user.save({ validateModifiedOnly: true });

  const token = await issueCrmSessionToken(user._id.toString());

  res.cookie(CRM_TOKEN_COOKIE, token, COOKIE_OPTIONS);

  const userData = {
    _id: user._id,
    fullName: user.fullName,
    username: user.username,
    email: user.email,
    avatar: user.avatar,
    role: user.role,
  };

  res.json(new ApiResponse(200, { user: userData, token }, "Login successful"));
});

const logout = asyncHandler(async (req: Request, res: Response) => {
  await revokeRecordingMediaForLogin(req);
  await revokeCrmSession(req, res);
  res.clearCookie(CRM_TOKEN_COOKIE, crmCookieOptions());

  res.json(new ApiResponse(200, null, "Logged out successfully"));
});

const getMe = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser;

  if (!user) {
    throw new ApiError(401, "Not authenticated");
  }

  const { start: today, end: tomorrow } = getCompanyToday();
  const todayMDTStartUTC = today.getTime();

  // Look back 2 days so a shift that started "yesterday" (crossed midnight,
  // e.g. an overnight shift) is still detected as an open time-in today —
  // same lookback + chronological walk getShiftState uses. Without this, an
  // open overnight shift's time-in is invisible here, so the web page shows
  // "Start Shift" while the backend/tray already consider the user clocked in.
  const lookbackStart = new Date(todayMDTStartUTC - 2 * 24 * 60 * 60 * 1000);
  const lookbackLogs = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: lookbackStart, $lt: tomorrow },
  }).sort({ timestamp: 1 });

  let isOnShiftWalk = false;
  let walkShiftStartedAt: Date | null = null;
  for (const log of lookbackLogs) {
    if (log.type === "time-in") {
      isOnShiftWalk = true;
      walkShiftStartedAt = log.timestamp;
    } else if (log.type === "time-out") {
      isOnShiftWalk = false;
      walkShiftStartedAt = null;
    }
  }

  const todayLogs = (
    isOnShiftWalk &&
    walkShiftStartedAt &&
    walkShiftStartedAt.getTime() < today.getTime()
      ? lookbackLogs.filter(
          (l) => l.timestamp.getTime() >= walkShiftStartedAt!.getTime(),
        )
      : lookbackLogs.filter((l) => l.timestamp.getTime() >= today.getTime())
  ).sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
  const [
    personalInfo,
    mainMonitorOnly,
    locationRequiredForTimeproof,
    idleDetectionExempt,
    mobileMonitoringDept,
    screenshotsRequired,
    idleVideoProofEnabled,
  ] = await Promise.all([
    getMainPersonalInfoByEmail(user.email),
    isMainMonitorOnlyDept(user.organizationId?.toString(), user.department),
    isLocationRequiredForUser(
      user.organizationId?.toString(),
      user.department,
      user.locationRequiredOverride,
    ),
    isIdleDetectionExemptDept(user.organizationId?.toString(), user.department),
    isMobileMonitoringDept(user.organizationId?.toString(), user.department),
    resolveScreenshotsRequired({
      userId: user._id.toString(),
      organizationId: user.organizationId?.toString(),
      department: user.department,
      monitoringModeOverride: user.monitoringModeOverride,
      screenshotExempt: user.screenshotExempt,
      deviceSwitchOverride: user.deviceSwitchOverride,
    }),
    isIdleVideoProofEnabled(user.organizationId?.toString(), user.department),
  ]);

  const requestedPlatform =
    typeof req.query.platform === "string" ? req.query.platform : null;
  const desktopLocationEnabled = isLocationFeatureOnForUser(
    "LOC_DESKTOP_CHANNEL",
    user,
  )
    ? evaluateDesktopLocationEligibility({
        flagOn: true,
        platformAllowed:
          requestedPlatform === null
            ? null
            : isDesktopPlatformAllowed(requestedPlatform),
        hasOrganization: !!user.organizationId,
        hasConsent: !!user.locationConsent?.granted,
        optedOut: !!user.locationSharingOptOut,
        locationRequired: locationRequiredForTimeproof,
        mode: await resolveMonitoringMode(
          user.organizationId?.toString(),
          user.department,
          user.monitoringModeOverride,
        ),
      }).eligible
    : false;

  const trayDeviceAuthEnabled = isTrayDeviceAuthEnabledForUser(user);
  const deviceSwitch = await getDeviceSwitchView(user).catch(() => ({
    enabled: false,
    activeDevice: null,
    autoSwitch: false,
  }));
  const monitoringMode = await resolveMonitoringMode(
    user.organizationId?.toString(),
    user.department,
    user.monitoringModeOverride,
  ).catch(() => undefined);

  const userData = {
    _id: user._id,
    fullName: user.fullName,
    username: user.username,
    email: user.email,
    avatar: user.avatar,
    role: user.role,
    organizationId: user.organizationId,
    department: user.department,
    screenshotExempt: user.screenshotExempt,
    screenshotBlurUntilPayout: user.screenshotBlurUntilPayout,
    isActive: user.isActive,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
    personalInfo,
    todayTimeLogs: todayLogs,
    // Tray-app reads this to decide whether to restrict screenshot capture to
    // the primary monitor only (Web Dev department) — see isMainMonitorOnlyDept.
    mainMonitorOnly,
    // Frontend reads this so the "Start Shift" flow can skip requesting a GPS
    // fix entirely for an exempted department — see requestLocationForShiftStart
    // in timeproof-clock/page.tsx. Without this, the client-side gate had no
    // way to know about the backend's per-department exemption and kept
    // blocking exempted users on a failed/denied location prompt.
    locationRequiredForTimeproof,
    // Tray-app reads this to skip idle detection entirely (Web Dev
    // department) — see isIdleDetectionExemptDept. Hidden field, no UI.
    idleDetectionExempt,
    isMobileMonitoringDept: mobileMonitoringDept,
    screenshotsRequired,
    idleVideoProofEnabled,
    desktopLocationEnabled,
    trayDeviceAuthEnabled,
    deviceSwitch,
    payrollAccess: hasPayrollAccess(user),
    ...(monitoringMode && { monitoringMode }),
  };

  res.json(new ApiResponse(200, userData, "User fetched successfully"));
});

const MESSAGE_TEXT_SIZES = new Set([
  "small",
  "default",
  "medium",
  "large",
  "extra-large",
]);

const getMySupraSpacePreferences = asyncHandler(
  async (req: Request, res: Response) => {
    const user = await CrmUser.findById(req.crmUser!._id)
      .select("supraSpacePreferences")
      .lean();
    if (!user) throw new ApiError(404, "CRM account not found");

    res.json(
      new ApiResponse(
        200,
        {
          messageTextSize:
            user.supraSpacePreferences?.messageTextSize || "default",
        },
        "SupraSpace preferences fetched",
      ),
    );
  },
);

const updateMySupraSpacePreferences = asyncHandler(
  async (req: Request, res: Response) => {
    const { messageTextSize } = req.body;
    if (!MESSAGE_TEXT_SIZES.has(messageTextSize)) {
      throw new ApiError(400, "Invalid message text size");
    }

    const user = await CrmUser.findByIdAndUpdate(
      req.crmUser!._id,
      { $set: { "supraSpacePreferences.messageTextSize": messageTextSize } },
      { new: true, runValidators: true },
    ).select("supraSpacePreferences");
    if (!user) throw new ApiError(404, "CRM account not found");

    res.json(
      new ApiResponse(
        200,
        {
          messageTextSize:
            user.supraSpacePreferences?.messageTextSize || "default",
        },
        "SupraSpace preferences updated",
      ),
    );
  },
);

const QUICK_ACTION_KEY = /^[a-z0-9-]{1,40}$/;
const MAX_QUICK_ACTIONS = 40;

const getMyQuickActions = asyncHandler(async (req: Request, res: Response) => {
  const user = await CrmUser.findById(req.crmUser!._id).select("quickActionOrder").lean();
  res.json(new ApiResponse(200, { order: user?.quickActionOrder || [] }, "Quick actions fetched"));
});

const updateMyQuickActions = asyncHandler(async (req: Request, res: Response) => {
  const raw = req.body?.order;
  if (!Array.isArray(raw)) throw new ApiError(400, "Send the quick actions in the order you want.");
  if (raw.length > MAX_QUICK_ACTIONS) throw new ApiError(400, "Too many quick actions.");
  if (!raw.every((key) => typeof key === "string" && QUICK_ACTION_KEY.test(key))) {
    throw new ApiError(400, "One of the quick actions is not valid.");
  }
  const order = Array.from(new Set(raw as string[]));
  const update = order.length ? { $set: { quickActionOrder: order } } : { $unset: { quickActionOrder: 1 } };
  const user = await CrmUser.findByIdAndUpdate(req.crmUser!._id, update, { new: true }).select("quickActionOrder");
  if (!user) throw new ApiError(404, "CRM account not found");
  res.json(new ApiResponse(200, { order: user.quickActionOrder || [] }, "Quick actions saved"));
});

const getOrgSettings = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId;
  if (!orgId) throw new ApiError(400, "Organization context missing");

  const org = await Organization.findById(orgId).select("metadata slug").lean();
  const metadata = (org?.metadata as any) || {};
  const webchatOrgKey = String((org as any)?.slug || "");
  const reviewLink = metadata.reviewLink || "";
  const reviewLinks = Array.isArray(metadata.reviewLinks)
    ? metadata.reviewLinks
    : [];
  const webchatEnabled = metadata.webchatEnabled !== false;
  const webchatGreeting = metadata.webchatGreeting || "";
  const webchatTextMode = metadata.webchatTextMode === true;
  const webchatColor = WEBCHAT_COLOR.test(String(metadata.webchatColor || "")) ? String(metadata.webchatColor) : "";
  const aiAgentEnabled = metadata.aiAgentEnabled === true;
  const aiAgentIdentity = identityFromMetadata(metadata);
  const aiAgentName = aiAgentIdentity.name || "";
  const aiHandoffFallbackGroupId = metadata.aiHandoffFallbackGroupId || "";
  const aiHandoffTopicTeams = cleanAiHandoffTopicTeams(metadata.aiHandoffTopicTeams);
  const FOLLOWUP_INTERVAL_OPTIONS_HOURS = [24, 48, 72];
  const parsedFollowUpInterval = parseInt(metadata.aiFollowUpIntervalHours, 10);
  const aiFollowUpIntervalHours = FOLLOWUP_INTERVAL_OPTIONS_HOURS.includes(
    parsedFollowUpInterval,
  )
    ? parsedFollowUpInterval
    : 24;
  const physicalMailingAddress = metadata.physicalMailingAddress || "";
  const extensionMessagingEnabled = metadata.extensionMessagingEnabled === true;
  const attemptedToContactEnabled = metadata.attemptedToContactEnabled === true;
  const storedModes = storedModesFromMetadata(metadata);

  res.json(
    new ApiResponse(
      200,
      {
        reviewLink,
        reviewLinks,
        webchatEnabled,
        webchatGreeting,
        webchatTextMode,
        webchatColor,
        webchatOrgKey,
        aiAgentEnabled,
        aiAgentName,
        aiHandoffFallbackGroupId,
        aiHandoffTopicTeams,
        aiFollowUpIntervalHours,
        physicalMailingAddress,
        extensionMessagingEnabled,
        extensionMessagingServerEnabled: extensionMessagingServerEnabled(),
        attemptedToContactEnabled,
        aiAgentModes: {
          sms: storedModes.sms,
          email: storedModes.email,
          webchat: storedModes.webchat,
        },
        aiAgentModeSource: storedModes.source,
      },
      "Organization settings fetched",
    ),
  );
});

const WEBCHAT_COLOR = /^#[0-9a-f]{6}$/i;

const updateOrgSettings = asyncHandler(async (req: Request, res: Response) => {
  const orgId = req.orgId;
  const user = req.crmUser;
  if (!orgId || !user) throw new ApiError(401, "Please authenticate");
  if (user.role !== "admin")
    throw new ApiError(403, "Only admins can update organization settings");

  const {
    reviewLink,
    reviewLinks,
    webchatEnabled,
    webchatGreeting,
    webchatTextMode,
    webchatColor,
    aiAgentEnabled,
    aiAgentName,
    aiHandoffFallbackGroupId,
    aiHandoffTopicTeams,
    aiFollowUpIntervalHours,
    physicalMailingAddress,
    extensionMessagingEnabled,
    attemptedToContactEnabled,
  } = req.body;
  const org = await Organization.findById(orgId);
  if (!org) throw new ApiError(404, "Organization not found");

  // Partial update — only touch the fields this caller actually sent, so
  // e.g. the Webchat settings card saving can never wipe out the Review
  // Requests card's fields (and vice versa); each card only sends its own.
  const metadata: any = { ...(org.metadata || {}) };
  if (reviewLink !== undefined) {
    metadata.reviewLink = String(reviewLink || "").trim();
  }
  if (reviewLinks !== undefined) {
    metadata.reviewLinks = Array.isArray(reviewLinks)
      ? reviewLinks
          .map((row: any) => ({
            location: String(row?.location || "").trim(),
            url: String(row?.url || "").trim(),
          }))
          .filter(
            (row: { location: string; url: string }) => row.location && row.url,
          )
      : [];
  }
  if (webchatEnabled !== undefined) {
    metadata.webchatEnabled = webchatEnabled !== false;
  }
  if (webchatGreeting !== undefined) {
    metadata.webchatGreeting = String(webchatGreeting || "")
      .trim()
      .slice(0, 300);
  }
  if (webchatTextMode !== undefined) {
    metadata.webchatTextMode = webchatTextMode === true;
  }
  if (webchatColor !== undefined) {
    const color = String(webchatColor || "").trim().toLowerCase();
    if (color && !WEBCHAT_COLOR.test(color)) throw new ApiError(400, "Pick a chat color like #1e6fd9.");
    if (color) metadata.webchatColor = color;
    else delete metadata.webchatColor;
  }
  if (aiAgentEnabled === true) {
    throw new ApiError(
      409,
      "Turning on live AI replies now requires the AI operating mode controls. Refresh the page and use the AI Agent card.",
    );
  }
  if (aiAgentEnabled !== undefined && !hasConfiguredAiModes(metadata)) {
    metadata.aiAgentEnabled = false;
  }
  if (aiAgentName !== undefined) {
    const cleanedName = cleanAiAgentName(aiAgentName);
    if (cleanedName && !isValidAiAgentName(cleanedName)) {
      throw new ApiError(400, "The AI Agent name needs at least one letter.");
    }
    metadata.aiAgentName = cleanedName;
  }
  if (aiHandoffFallbackGroupId !== undefined) {
    metadata.aiHandoffFallbackGroupId = String(
      aiHandoffFallbackGroupId || "",
    ).trim();
  }
  if (aiHandoffTopicTeams !== undefined) {
    const requested = cleanAiHandoffTopicTeams(aiHandoffTopicTeams);
    const groupIds = Array.from(new Set(Object.values(requested)));
    const activeGroups = groupIds.length
      ? await CrmLeadGroup.find({ _id: { $in: groupIds }, organizationId: orgId, isActive: true }).select("_id").lean()
      : [];
    const activeIds = new Set(activeGroups.map((group: any) => String(group._id)));
    const unknown = groupIds.filter((id) => !activeIds.has(id));
    if (unknown.length) {
      throw new ApiError(400, "One of the chosen teams is no longer active. Refresh the page and pick again.");
    }
    metadata.aiHandoffTopicTeams = requested;
  }
  if (aiFollowUpIntervalHours !== undefined) {
    const parsed = parseInt(aiFollowUpIntervalHours, 10);
    metadata.aiFollowUpIntervalHours = [24, 48, 72].includes(parsed)
      ? parsed
      : 24;
  }
  if (physicalMailingAddress !== undefined) {
    metadata.physicalMailingAddress = String(physicalMailingAddress || "")
      .trim()
      .slice(0, 300);
  }
  if (attemptedToContactEnabled !== undefined) {
    metadata.attemptedToContactEnabled = attemptedToContactEnabled === true;
  }
  if (extensionMessagingEnabled !== undefined) {
    metadata.extensionMessagingEnabled = extensionMessagingEnabled === true;
  }

  org.metadata = metadata;
  await org.save();

  res.json(
    new ApiResponse(
      200,
      {
        reviewLink: org.metadata.reviewLink,
        reviewLinks: org.metadata.reviewLinks,
        webchatEnabled: org.metadata.webchatEnabled,
        webchatGreeting: org.metadata.webchatGreeting,
        webchatTextMode: org.metadata.webchatTextMode === true,
        aiAgentEnabled: org.metadata.aiAgentEnabled,
        aiAgentName: org.metadata.aiAgentName,
        aiHandoffFallbackGroupId: org.metadata.aiHandoffFallbackGroupId,
        aiHandoffTopicTeams: cleanAiHandoffTopicTeams(org.metadata.aiHandoffTopicTeams),
        aiFollowUpIntervalHours: org.metadata.aiFollowUpIntervalHours,
        physicalMailingAddress: org.metadata.physicalMailingAddress,
        extensionMessagingEnabled: org.metadata.extensionMessagingEnabled === true,
        attemptedToContactEnabled: org.metadata.attemptedToContactEnabled === true,
      },
      "Organization settings updated",
    ),
  );
});

const timeClock = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser;

  if (!user) {
    throw new ApiError(401, "Not authenticated");
  }

  const { type, note, deviceHint } = req.body;

  const VALID_TYPES = ["time-in", "time-out", "break-in", "break-out"] as const;
  if (!type || !VALID_TYPES.includes(type)) {
    throw new ApiError(
      400,
      'Type must be "time-in", "time-out", "break-in", or "break-out"',
    );
  }

  const { start: today, end: tomorrow } = getCompanyToday();
  const todayMDTStartUTC = today.getTime();

  const lookbackStart = new Date();
  lookbackStart.setDate(lookbackStart.getDate() - 2);
  lookbackStart.setHours(0, 0, 0, 0);

  const recentLogsForState = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: lookbackStart },
  })
    .sort({ timestamp: 1 })
    .lean();

  let hasActiveSession = false;
  let hasActiveBreak = false;
  for (const log of recentLogsForState) {
    if (log.type === "time-in") {
      hasActiveSession = true;
    } else if (log.type === "time-out") {
      hasActiveSession = false;
      hasActiveBreak = false;
    } else if (log.type === "break-in") {
      hasActiveBreak = true;
    } else if (log.type === "break-out") {
      hasActiveBreak = false;
    }
  }

  if (type === "time-in" && hasActiveSession)
    throw new ApiError(400, "You are already clocked in");
  if (type === "time-out" && !hasActiveSession)
    throw new ApiError(400, "You must clock in before clocking out");
  if (type === "time-out" && hasActiveBreak)
    throw new ApiError(400, "Please end your break before clocking out");
  if (type === "break-in" && !hasActiveSession)
    throw new ApiError(400, "You must be clocked in to start a break");
  if (type === "break-in" && hasActiveBreak)
    throw new ApiError(400, "You are already on break");
  if (type === "break-out" && !hasActiveBreak)
    throw new ApiError(400, "No active break to end");

  // Prevent the same real person from having two concurrent open shifts across both identity
  // models (CrmUser here vs. the main User account, linked only by email) — previously nothing
  // stopped a second, parallel time-in from silently creating a "ghost" shift that never gets
  // manually clocked out, later force-closed at midnight with a confusing admin alert about a
  // shift nobody consciously started.
  if (type === "time-in" && user.email) {
    const otherShift = await findOpenShiftOnOtherIdentity(
      user.email,
      "CrmUser",
    );
    if (otherShift) {
      throw new ApiError(400, otherIdentityShiftMessage(otherShift.shiftStartedAt));
    }
  }

  // Location sharing is required to clock in — no more pre-shift opt-out. Mid-shift,
  // it can be paused/resumed freely from TimeProof itself (locator.controller.ts's
  // setLocationConsent/handleLocationTurnedOff) without affecting this gate, since
  // that only runs at the moment of time-in. Departments exempted via the "Require
  // Location for TimeProof" toggle (Settings → Departments) skip this entirely —
  // same switch that also silences the Shift Alerts triggers for them. A user's own
  // locationRequiredOverride can flip this either way regardless of their department.
  if (
    type === "time-in" &&
    !user.locationConsent?.granted &&
    (await isLocationRequiredForUser(
      user.organizationId?.toString(),
      user.department,
      user.locationRequiredOverride,
    ))
  ) {
    throw new ApiError(
      400,
      "Location sharing must be turned on before you can clock in.",
    );
  }

  // Cumulative 1-hour break cap per shift — once the total across all break
  // sessions since the current time-in reaches the limit (matches
  // BREAK_LIMIT_SECONDS in crmTimeproof.controller.ts), no further break-in
  // is allowed for the rest of this shift, however many short breaks it took
  // to get there.
  if (type === "break-in") {
    const lastTimeInLog = [...recentLogsForState]
      .reverse()
      .find((l) => l.type === "time-in");
    const sessionStart = lastTimeInLog?.timestamp ?? today;
    const sessionBreakLogs = recentLogsForState.filter(
      (l) =>
        (l.type === "break-in" || l.type === "break-out") &&
        l.timestamp >= sessionStart,
    );
    const usedBreakSeconds = buildBreakSessions(sessionBreakLogs).reduce(
      (sum, b) => sum + (b.out ? b.duration : 0),
      0,
    );
    if (usedBreakSeconds >= BREAK_LIMIT_SECONDS) {
      throw new ApiError(
        400,
        "You have already used your 1-hour break for this shift.",
      );
    }
  }

  const startedVia: "desktop" | "mobile" | undefined =
    type === "time-in"
      ? typeof deviceHint === "string" &&
        deviceHint !== "" &&
        deviceHint !== "desktop-web" &&
        deviceHint !== "desktop"
        ? "mobile"
        : "desktop"
      : undefined;

  const timeLog = await TimeLog.create({
    userId: user._id,
    type,
    timestamp: new Date(),
    note: note || undefined,
    ipAddress: req.ip || req.headers["x-forwarded-for"] || "unknown",
    ...(startedVia && { startedVia }),
  });

  if (type === "time-in") {
    initShiftDevice(user, timeLog.timestamp, deviceHint).catch(() => {});
  }

  // A fresh break resets the 1h05m admin-escalation "already notified" flag
  // (crmTimeproof.controller.ts's postHeartbeat) — that flag is normally
  // cleared by noticing an on-break→off-break TRANSITION across two
  // heartbeat snapshots, which can be missed (tray restart, quick back-to-
  // back breaks, a dropped heartbeat) and then stays stuck set forever,
  // silently disabling the escalation for every future break. Resetting it
  // here too, at the one guaranteed, unambiguous break-in event, closes
  // that gap regardless of what the heartbeat did or didn't catch.
  if (type === "break-in") {
    AgentHeartbeat.updateOne(
      { userId: user._id },
      { lastBreakNotifiedAt: null },
    ).catch(() => {});
  }

  // A fresh shift resets the connection-loss "already notified" flag — it's
  // meant to fire once per outage per shift, not stay suppressed forever
  // because of an alert from a previous, unrelated shift.
  if (type === "time-in") {
    EmployeeLocation.updateOne(
      { userId: user._id },
      { connectionLostNotifiedAt: null },
    ).catch(() => {});
  }

  // Per-department kill switch for the whole Shift Alerts location-monitoring
  // feature — admins can exempt a department entirely via the "Require
  // Location for TimeProof" toggle in Settings → Departments, or override it
  // for this one account specifically. Computed once and shared by both
  // triggers below.
  const locationMonitoringActive = user.organizationId
    ? await isLocationRequiredForUser(
        user.organizationId.toString(),
        user.department,
        user.locationRequiredOverride,
      )
    : true;

  // Shift Alerts: started a shift without location sharing on — fire-and-forget,
  // must not delay the clock-in response.
  if (
    type === "time-in" &&
    !user.locationConsent?.granted &&
    user.organizationId &&
    locationMonitoringActive
  ) {
    fireShiftAlert({
      organizationId: user.organizationId.toString(),
      targetUserId: user._id.toString(),
      targetUserModel: "CrmUser",
      chatMessage: `🟡 ${user.fullName} started their shift without location sharing turned on.`,
      notifyTitle: "📍 Location Not Shared",
      notifyBody: `You started your shift but location sharing is off — please turn it on.`,
      adminNotifyBody: `${user.fullName} started their shift but location sharing is off.`,
      notifyTag: `shift-alert-no-location-${user._id}`,
      url: `/crm/timeproof/users/${user._id}`,
    }).catch(() => {});
  }

  // Shift Alerts: resumed from break without turning location sharing back on.
  // Turning it off WHILE on break is expected/private (handled separately in
  // locator.controller.ts's handleLocationTurnedOff) — this only fires once
  // they're back to active work and it's still off.
  if (
    type === "break-out" &&
    !user.locationConsent?.granted &&
    user.organizationId &&
    locationMonitoringActive
  ) {
    fireShiftAlert({
      organizationId: user.organizationId.toString(),
      targetUserId: user._id.toString(),
      targetUserModel: "CrmUser",
      chatMessage: `🟡 ${user.fullName} returned from break but location sharing is still off.`,
      notifyTitle: "📍 Location Not Shared",
      notifyBody: `You're back from break but location sharing is still off — please turn it on.`,
      adminNotifyBody: `${user.fullName} is back from break but location sharing is off.`,
      notifyTag: `shift-alert-no-location-${user._id}`,
      url: `/crm/timeproof/users/${user._id}`,
    }).catch(() => {});
  }

  // Compute gross worked seconds for all completed sessions before this time-in
  // (uses the same session-pairing engine as crmTimeproof/generalTimeclock —
  // prevLogs never contains a trailing open time-in here since the "already
  // clocked in" check above already blocks that case, so every session
  // buildSessions() returns is closed and safe to sum).
  let todayTotalWorkedSeconds = 0;
  if (type === "time-in") {
    const prevLogs = await TimeLog.find({
      userId: user._id,
      type: { $in: ["time-in", "time-out"] },
      timestamp: { $gte: today, $lt: timeLog.timestamp },
    })
      .sort({ timestamp: 1 })
      .lean();
    todayTotalWorkedSeconds = buildSessions(prevLogs).reduce(
      (sum, s) => sum + (s.out ? s.duration : 0),
      0,
    );
  }

  let totalBreakSeconds = 0;
  if (type === "break-out") {
    const latestTimeIn = await TimeLog.findOne({
      userId: user._id,
      type: "time-in",
      timestamp: { $gte: today, $lt: tomorrow },
    })
      .sort({ timestamp: -1 })
      .lean();

    const sessionStart = latestTimeIn?.timestamp ?? today;
    const breakLogs = await TimeLog.find({
      userId: user._id,
      type: { $in: ["break-in", "break-out"] },
      timestamp: { $gte: sessionStart, $lt: tomorrow },
    })
      .sort({ timestamp: 1 })
      .lean();

    totalBreakSeconds = buildBreakSessions(breakLogs).reduce(
      (sum, b) => sum + (b.out ? b.duration : 0),
      0,
    );
  }

  try {
    const io = getSocketIO();
    const payload = {
      _id: timeLog._id,
      type: timeLog.type,
      timestamp: timeLog.timestamp,
      userId: user._id.toString(),
      ...(type === "time-in" && {
        shiftStartedAt: timeLog.timestamp,
        todayTotalWorkedSeconds,
      }),
      ...(type === "break-in" && { breakStartedAt: timeLog.timestamp }),
      ...(type === "break-out" && { totalBreakSeconds }),
    };
    if (io) {
      io.to(`user:${user._id.toString()}`).emit(type, {
        _id: timeLog._id,
        type: timeLog.type,
        timestamp: timeLog.timestamp,
        ...(type === "time-in" && {
          shiftStartedAt: timeLog.timestamp,
          todayTotalWorkedSeconds,
        }),
        ...(type === "break-in" && { breakStartedAt: timeLog.timestamp }),
        ...(type === "break-out" && { totalBreakSeconds }),
      });
    }
  } catch (error) {
    console.error("Failed to emit time log event:", error);
  }

  const todayLogs = await TimeLog.find({
    userId: user._id,
    timestamp: { $gte: today, $lt: tomorrow },
  }).sort({ timestamp: -1 });

  const typeLabel: Record<string, string> = {
    "time-in": "Clocked in",
    "time-out": "Clocked out",
    "break-in": "Break started",
    "break-out": "Break ended",
  };

  res
    .status(201)
    .json(
      new ApiResponse(
        201,
        { entry: timeLog, todayLogs },
        `${typeLabel[type]} successfully`,
      ),
    );
});

const getTimeLogs = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser;

  if (!user) {
    throw new ApiError(401, "Not authenticated");
  }

  const { startDate, endDate, limit = "30" } = req.query;

  const filter: any = { userId: user._id };

  if (startDate || endDate) {
    filter.timestamp = {};
    if (startDate) filter.timestamp.$gte = new Date(startDate as string);
    if (endDate) filter.timestamp.$lte = new Date(endDate as string);
  }

  const logs = await TimeLog.find(filter)
    .sort({ timestamp: -1 })
    .limit(parseInt(limit as string));

  res.json(
    new ApiResponse(200, { logs, total: logs.length }, "Time logs fetched"),
  );
});

const getNextEmployeeId = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor) {
    throw new ApiError(401, "Not authenticated");
  }

  if (!actor.organizationId) {
    throw new ApiError(
      403,
      "Your account is not linked to any organization. Contact your administrator.",
    );
  }

  const employeeId = await resolveNextEmployeeId(
    actor.organizationId?.toString(),
  );
  res.json(new ApiResponse(200, { employeeId }, "Next employee ID fetched"));
});

const createUser = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor || actor.role !== "admin") {
    throw new ApiError(403, "Only admins can create CRM users");
  }

  if (!actor.organizationId) {
    throw new ApiError(
      403,
      "Your account is not linked to any organization. Contact your administrator.",
    );
  }

  const {
    fullName,
    email,
    password,
    role,
    birthday,
    hireDate,
    gender,
    department,
  } = req.body;

  if (!fullName?.trim() || !email?.trim() || !password || !role) {
    throw new ApiError(400, "fullName, email, password, and role are required");
  }

  const emailTaken = await CrmUser.findOne({
    email: email.trim().toLowerCase(),
  });
  if (emailTaken) {
    throw new ApiError(409, "An account with that email already exists");
  }

  const employeeId = await resolveNextEmployeeId(
    actor.organizationId?.toString(),
  );

  const normalizedDepartment = department
    ? await normalizeDepartmentValue(
        actor.organizationId?.toString(),
        department,
      )
    : await getDefaultDepartmentKey(actor.organizationId?.toString());

  const user = await CrmUser.create({
    organizationId: actor.organizationId,
    fullName: fullName.trim(),
    username: employeeId,
    email: email.trim().toLowerCase(),
    password,
    role,
    isActive: true,
    birthday: birthday ? new Date(birthday) : undefined,
    hireDate: hireDate ? new Date(hireDate) : undefined,
    gender: gender && ["male", "female"].includes(gender) ? gender : undefined,
    department: normalizedDepartment,
    payrollAccess: false,
  });

  if (normalizedDepartment) {
    await cascadeDepartmentToLinkedUser({
      email: user.email,
      organizationId: user.organizationId,
      crmUserId: user._id,
      department: normalizedDepartment,
    });
  }

  res.status(201).json(
    new ApiResponse(
      201,
      {
        _id: user._id,
        fullName: user.fullName,
        username: user.username,
        email: user.email,
        role: user.role,
        isActive: user.isActive,
        createdAt: user.createdAt,
      },
      "User created successfully",
    ),
  );
});

const getUsers = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor) {
    throw new ApiError(401, "Authentication required");
  }

  if (!actor.organizationId) {
    throw new ApiError(
      403,
      "Your account is not linked to any organization. Contact your administrator.",
    );
  }

  const {
    page = "1",
    limit = "10",
    search,
    role,
    status,
    department,
    dateJoined,
    hourlyTrackingExempt,
    sortBy = "createdAt",
    sortOrder = "desc",
  } = req.query;

  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const skip = (pageNum - 1) * limitNum;

  const filter: any = {
    organizationId: actor.organizationId,
    isSystem: { $ne: true },
  };

  const searchValue = typeof search === "string" ? search.trim() : "";
  if (searchValue) {
    const escapedSearch = searchValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { fullName: { $regex: escapedSearch, $options: "i" } },
      { email: { $regex: escapedSearch, $options: "i" } },
      { username: { $regex: escapedSearch, $options: "i" } },
    ];
  }

  const roleValue = typeof role === "string" ? role.toLowerCase() : "";
  if (["employee", "manager", "admin"].includes(roleValue)) {
    filter.role = roleValue;
  }

  const statusValue = typeof status === "string" ? status.toLowerCase() : "";
  if (statusValue === "active") {
    filter.isActive = true;
  } else if (statusValue === "inactive") {
    filter.isActive = false;
  }

  const departmentValue =
    typeof department === "string" ? department.trim() : "";
  if (departmentValue && departmentValue !== "all") {
    filter.department = departmentValue;
  }

  if (hourlyTrackingExempt === "true") {
    filter.hourlyTrackingExempt = true;
  }

  const dateJoinedValue =
    typeof dateJoined === "string" ? dateJoined.toLowerCase() : "";
  if (dateJoinedValue && dateJoinedValue !== "all") {
    const now = new Date();
    let startDate: Date | null = null;

    if (dateJoinedValue === "7d") {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 7);
    } else if (dateJoinedValue === "30d") {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 30);
    } else if (dateJoinedValue === "90d") {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 90);
    } else if (dateJoinedValue === "year") {
      startDate = new Date(now.getFullYear(), 0, 1);
    }

    if (startDate) {
      filter.createdAt = { ...(filter.createdAt || {}), $gte: startDate };
    }
  }

  const sortFieldMap: Record<string, string> = {
    fullName: "fullName",
    username: "username",
    email: "email",
    role: "role",
    status: "isActive",
    isActive: "isActive",
    createdAt: "createdAt",
    joined: "createdAt",
    lastLoginAt: "lastLoginAt",
    hireDate: "hireDate",
    birthday: "birthday",
  };

  const resolvedSortBy =
    typeof sortBy === "string" && sortFieldMap[sortBy]
      ? sortFieldMap[sortBy]
      : "createdAt";
  const resolvedSortOrder = sortOrder === "asc" ? 1 : -1;

  const sortQuery: Record<string, 1 | -1> = {
    [resolvedSortBy]: resolvedSortOrder,
  };

  if (resolvedSortBy !== "createdAt") {
    sortQuery.createdAt = -1;
  }

  const [users, total] = await Promise.all([
    CrmUser.find(filter)
      .select(
        "fullName username email avatar role isActive lastLoginAt createdAt birthday hireDate gender department assignedLocationId screenshotExempt locationRequiredOverride monitoringModeOverride trayDeviceAuthOverride deviceSwitchOverride autoSwitchOverride desktopLocationOverride payrollLocation hourlyTrackingExempt isOffboarded offboardedAt payrollAccess leadReviewAccess isAssistant isSystem",
      )
      .sort(sortQuery)
      .skip(skip)
      .limit(limitNum)
      .lean(),
    CrmUser.countDocuments(filter),
  ]);
  const personalInfoByEmail = await getMainPersonalInfoMapByEmails(
    users.map((user) => user.email),
  );
  const enrichedUsers = users.map((user) => ({
    ...user,
    payrollAccess: hasPayrollAccess(user),
    personalInfo: personalInfoByEmail.get(normalizeEmail(user.email)),
  }));

  const totalPages = Math.ceil(total / limitNum);

  res.json(
    new ApiResponse(
      200,
      {
        users: enrichedUsers,
        total,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages,
        },
      },
      "Users fetched successfully",
    ),
  );
});

const getAssistantSenders = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor) {
    throw new ApiError(401, "Authentication required");
  }

  const senders = await assistantSenders(actor.organizationId);
  res.json(new ApiResponse(200, senders, "Assistant accounts fetched"));
});

const updateUserAssignedLocation = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;
  const { locationAccess } = await import("../services/crmLocation.service");
  if (!actor || locationAccess(actor) !== "admin") {
    throw new ApiError(403, "Only admins can assign a staff store");
  }
  const { setStaffAssignedLocation } = await import("../services/staffStore.service");
  const data = await setStaffAssignedLocation({
    organizationId: String(actor.organizationId),
    crmUserId: String(req.params.id),
    locationId: req.body?.locationId ?? req.body?.assignedLocationId ?? null,
  });
  res.json(new ApiResponse(200, data, data.assignedLocationId ? "Staff store assigned" : "Staff store cleared"));
});

const updateUser = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor || actor.role !== "admin") {
    throw new ApiError(403, "Only admins can edit CRM users");
  }

  const { id } = req.params;
  const {
    fullName,
    email,
    role,
    birthday,
    hireDate,
    gender,
    department,
    screenshotExempt,
    locationRequiredOverride,
    monitoringModeOverride,
    trayDeviceAuthOverride,
    deviceSwitchOverride,
    autoSwitchOverride,
    desktopLocationOverride,
    payrollLocation,
    assignedLocationId,
    hourlyTrackingExempt,
    otWarningExempt,
    payrollAccess,
    leadReviewAccess,
    isAssistant,
  } = req.body;

  const user = await CrmUser.findOne({
    _id: id,
    organizationId: actor.organizationId,
  });
  if (!user) throw new ApiError(404, "User not found");

  // Capture the pre-edit email so a simultaneous email change does not make us
  // accidentally link the role update to a different main User account.
  const linkedCoreEmail = normalizeEmail(user.email);
  const requestedRole =
    typeof role === "string" && ["employee", "manager", "admin"].includes(role)
      ? (role as "employee" | "manager" | "admin")
      : undefined;

  if (fullName?.trim()) user.fullName = fullName.trim();

  if (email?.trim()) {
    const emailTaken = await CrmUser.findOne({
      email: email.trim().toLowerCase(),
      _id: { $ne: id },
    });
    if (emailTaken)
      throw new ApiError(409, "An account with that email already exists");
    user.email = email.trim().toLowerCase();
  }

  if (user.payrollAccess == null) {
    user.payrollAccess = hasPayrollAccess(user);
  }

  if (assignedLocationId !== undefined) {
    const { resolveAssignedLocationId } = await import("../services/staffStore.service");
    user.assignedLocationId = await resolveAssignedLocationId(
      String(user.organizationId),
      assignedLocationId,
    );
    const linkedEmail = normalizeEmail(user.email);
    if (linkedEmail) {
      await User.updateOne(
        { email: linkedEmail, organizationId: user.organizationId },
        { $set: { assignedLocationId: user.assignedLocationId } },
      );
    }
  }

  if (requestedRole) {
    user.role = requestedRole;
  }

  if (birthday !== undefined) {
    user.birthday = birthday ? new Date(birthday) : undefined;
    user.markModified("birthday");
  }

  if (hireDate !== undefined) {
    user.hireDate = hireDate ? new Date(hireDate) : undefined;
    user.markModified("hireDate");
  }

  if (gender !== undefined) {
    user.gender =
      gender && ["male", "female"].includes(gender) ? gender : undefined;
  }

  let normalizedDepartment: string | undefined;
  if (department !== undefined) {
    normalizedDepartment = await normalizeDepartmentValue(
      user.organizationId?.toString(),
      department,
    );
    user.department = normalizedDepartment;
  }

  if (screenshotExempt !== undefined) {
    user.screenshotExempt = !!screenshotExempt;
  }

  if (hourlyTrackingExempt !== undefined) {
    user.hourlyTrackingExempt = !!hourlyTrackingExempt;
  }

  if (otWarningExempt !== undefined) {
    user.otWarningExempt = !!otWarningExempt;
  }

  if (
    locationRequiredOverride !== undefined &&
    ["default", "required", "exempt"].includes(locationRequiredOverride)
  ) {
    user.locationRequiredOverride = locationRequiredOverride;
  }

  if (
    monitoringModeOverride !== undefined &&
    ["default", "off", "always", "switching"].includes(monitoringModeOverride)
  ) {
    user.monitoringModeOverride = monitoringModeOverride;
  }

  let trayDeviceAuthOverrideChange: { from: string; to: string } | null = null;
  if (
    trayDeviceAuthOverride !== undefined &&
    (TRAY_DEVICE_AUTH_OVERRIDES as readonly unknown[]).includes(
      trayDeviceAuthOverride,
    )
  ) {
    const previous = normalizeTrayDeviceAuthOverride(
      user.trayDeviceAuthOverride,
    );
    const next = normalizeTrayDeviceAuthOverride(trayDeviceAuthOverride);
    if (previous !== next) {
      user.trayDeviceAuthOverride = next;
      trayDeviceAuthOverrideChange = { from: previous, to: next };
    }
  }

  let deviceSwitchOverrideChange: { from: string; to: string } | null = null;
  if (
    deviceSwitchOverride !== undefined &&
    (DEVICE_SWITCH_OVERRIDES as readonly unknown[]).includes(
      deviceSwitchOverride,
    )
  ) {
    const previous = normalizeDeviceSwitchOverride(user.deviceSwitchOverride);
    const next = normalizeDeviceSwitchOverride(deviceSwitchOverride);
    if (previous !== next) {
      user.deviceSwitchOverride = next;
      deviceSwitchOverrideChange = { from: previous, to: next };
    }
  }

  let autoSwitchOverrideChange: { from: string; to: string } | null = null;
  if (
    autoSwitchOverride !== undefined &&
    (AUTO_SWITCH_OVERRIDES as readonly unknown[]).includes(autoSwitchOverride)
  ) {
    const previous = normalizeAutoSwitchOverride(user.autoSwitchOverride);
    const next = normalizeAutoSwitchOverride(autoSwitchOverride);
    if (previous !== next) {
      user.autoSwitchOverride = next;
      autoSwitchOverrideChange = { from: previous, to: next };
    }
  }

  let desktopLocationOverrideChange: { from: string; to: string } | null = null;
  if (
    desktopLocationOverride !== undefined &&
    (DESKTOP_LOCATION_OVERRIDES as readonly unknown[]).includes(
      desktopLocationOverride,
    )
  ) {
    const previous = normalizeDesktopLocationOverride(
      user.desktopLocationOverride,
    );
    const next = normalizeDesktopLocationOverride(desktopLocationOverride);
    if (previous !== next) {
      user.desktopLocationOverride = next;
      desktopLocationOverrideChange = { from: previous, to: next };
    }
  }

  if (payrollLocation !== undefined) {
    if (
      payrollLocation !== null &&
      !["Utah", "Philippines"].includes(payrollLocation)
    ) {
      throw new ApiError(
        400,
        'payrollLocation must be "Utah" or "Philippines"',
      );
    }
    user.payrollLocation = payrollLocation ?? undefined;
  }

  if (
    payrollAccess !== undefined &&
    hasPayrollAccess(actor) &&
    user.payrollAccess !== !!payrollAccess
  ) {
    if (user._id.toString() === actor._id.toString()) {
      throw new ApiError(400, "You cannot change your own payroll access");
    }
    user.payrollAccess = !!payrollAccess;
  }

  if (leadReviewAccess !== undefined) {
    user.leadReviewAccess = !!leadReviewAccess;
  }

  const assistantChanged =
    isAssistant !== undefined && !!user.isAssistant !== !!isAssistant;
  if (assistantChanged) {
    user.isAssistant = !!isAssistant;
  }

  // Validate the CRM document before touching the main User record. This keeps
  // ordinary validation failures from partially changing the user's main-app
  // authorization state.
  await user.validate();

  let linkedCoreUser: IUser | null = null;
  let previousCoreRole: IUser["role"] | undefined;
  let previousOrganizationRole: string | undefined;
  let coreAuthorizationChanged = false;

  // CRM roles and main-app roles are separate models. The security-sensitive
  // case is a CRM downgrade (Admin -> Employee/Manager) leaving the linked main
  // User as admin. Reconcile only that downgrade here. We intentionally DO NOT
  // allow this CRM endpoint to promote an employee into a main-app/global admin;
  // that broader privilege grant must continue through the main admin workflow.
  if (
    requestedRole &&
    requestedRole !== "admin" &&
    linkedCoreEmail &&
    user.organizationId
  ) {
    linkedCoreUser = await User.findOne({
      email: linkedCoreEmail,
      organizationId: user.organizationId,
    });

    if (linkedCoreUser) {
      if (linkedCoreUser.role === "super_admin") {
        throw new ApiError(
          409,
          "This CRM account is linked to a Super Admin and cannot be downgraded here.",
        );
      }

      const hasAdminAuthority =
        linkedCoreUser.role === "admin" ||
        linkedCoreUser.organizationRole === "admin";

      if (hasAdminAuthority) {
        const isOrganizationOwner = await Organization.exists({
          _id: user.organizationId,
          ownerId: linkedCoreUser._id,
        });

        if (isOrganizationOwner) {
          throw new ApiError(
            409,
            "The organization owner cannot be downgraded to Employee or Manager from CRM User Management.",
          );
        }

        previousCoreRole = linkedCoreUser.role;
        previousOrganizationRole = linkedCoreUser.organizationRole;

        if (linkedCoreUser.role === "admin") {
          linkedCoreUser.role = "employee";
          coreAuthorizationChanged = true;
        }

        if (linkedCoreUser.organizationRole === "admin") {
          linkedCoreUser.organizationRole = "member";
          coreAuthorizationChanged = true;
        }
      }
    }
  }

  if (coreAuthorizationChanged && linkedCoreUser) {
    await linkedCoreUser.save({ validateModifiedOnly: true });
    invalidateUserCache(linkedCoreUser._id.toString());
  }

  try {
    await user.save({ validateModifiedOnly: true });
  } catch (error) {
    // Best-effort compensation: if the CRM save fails after the main User was
    // downgraded, restore the previous main-app authorization values so this
    // endpoint does not silently leave the two account records inconsistent.
    if (coreAuthorizationChanged && linkedCoreUser && previousCoreRole) {
      try {
        linkedCoreUser.role = previousCoreRole;
        linkedCoreUser.organizationRole = previousOrganizationRole;
        await linkedCoreUser.save({ validateModifiedOnly: true });
        invalidateUserCache(linkedCoreUser._id.toString());
      } catch (rollbackError) {
        console.error(
          "Failed to roll back linked main User role after CRM update failure",
          rollbackError,
        );
      }
    }
    throw error;
  }

  if (trayDeviceAuthOverrideChange) {
    recordTrayDeviceAuthOverrideChange(
      user,
      trayDeviceAuthOverrideChange.from,
      trayDeviceAuthOverrideChange.to,
      actor._id,
    );
  }

  if (desktopLocationOverrideChange) {
    recordDesktopLocationOverrideChange(
      user,
      desktopLocationOverrideChange.from,
      desktopLocationOverrideChange.to,
      actor._id,
    );
  }

  if (autoSwitchOverrideChange) {
    recordAutoSwitchOverrideChange(
      user,
      autoSwitchOverrideChange.from,
      autoSwitchOverrideChange.to,
      actor._id,
    );
  }

  if (deviceSwitchOverrideChange) {
    recordDeviceSwitchOverrideChange(
      user,
      deviceSwitchOverrideChange.from,
      deviceSwitchOverrideChange.to,
      actor._id,
    );
    if (deviceSwitchOverrideChange.to === "off") clearShiftDevice(user._id);
  }

  if (normalizeEmail(user.email) !== linkedCoreEmail) {
    await cascadeEmailToLinkedUser({
      previousEmail: linkedCoreEmail,
      nextEmail: user.email,
      organizationId: user.organizationId,
    });
  }

  if (department !== undefined) {
    await cascadeDepartmentToLinkedUser({
      email: user.email,
      organizationId: user.organizationId,
      crmUserId: user._id,
      department: normalizedDepartment,
    });
  }

  if (assistantChanged || (user.isAssistant && normalizeEmail(user.email) !== linkedCoreEmail)) {
    clearBoardCache(user.organizationId ? String(user.organizationId) : undefined);
    clearLeaderboardCache();
  }

  res.json(
    new ApiResponse(
      200,
      {
        _id: user._id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        isAssistant: !!user.isAssistant,
      },
      "User updated successfully",
    ),
  );
});

const toggleUserStatus = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor || actor.role !== "admin") {
    throw new ApiError(403, "Only admins can change user status");
  }

  const { id } = req.params;

  if (id === actor._id.toString()) {
    throw new ApiError(400, "You cannot deactivate your own account");
  }

  const user = await CrmUser.findOne({
    _id: id,
    organizationId: actor.organizationId,
  });
  if (!user) throw new ApiError(404, "User not found");

  user.isActive = !user.isActive;
  await user.save({ validateModifiedOnly: true });
  if (!user.isActive)
    revokeUserTrayDevices(user._id, "user_deactivated").catch(() => {});

  // Deactivate used to leave the linked main login open, so a deactivated
  // employee could still see inventory and payments. Suspend that main
  // account the same way offboard does. Owners and super admins stay
  // protected inside suspendLinkedMainAccount. Reactivation restores only
  // an account this path suspended.
  let mainAccount: string | undefined;
  if (!user.isActive) {
    await Session.deleteMany({ authKind: "crm", crmUserId: user._id });
    mainAccount = await suspendLinkedMainAccount(user).catch(() => "none");
  } else {
    const restored = await restoreLinkedMainAccount(user).catch(() => false);
    mainAccount = restored ? "restored" : "unchanged";
  }

  res.json(
    new ApiResponse(
      200,
      { isActive: user.isActive, mainAccount },
      `User ${user.isActive ? "reactivated" : "deactivated"} successfully`,
    ),
  );
});

const deleteUser = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor || actor.role !== "admin") {
    throw new ApiError(403, "Only admins can delete CRM users");
  }

  const { id } = req.params;

  if (id === actor._id.toString()) {
    throw new ApiError(400, "You cannot delete your own account");
  }

  const user = await CrmUser.findOne({
    _id: id,
    organizationId: actor.organizationId,
  });
  if (!user) throw new ApiError(404, "User not found");

  const deletedAt = new Date();
  await TimeproofArchive.findByIdAndUpdate(
    user._id,
    {
      $setOnInsert: {
        _id: user._id,
        organizationId: user.organizationId,
        fullName: user.fullName,
        username: user.username,
        email: user.email,
        avatar: user.avatar,
        role: user.role,
        department: user.department,
        hireDate: user.hireDate,
        offboardedAt: user.offboardedAt ?? deletedAt,
        archivedBy: actor._id,
        autoDeleteEligible: true,
      },
      $set: { accountDeletedAt: deletedAt },
    },
    { upsert: true },
  ).catch(() => {});

  await CrmUser.deleteOne({ _id: user._id });

  res.json(new ApiResponse(200, null, "User deleted successfully"));
});

const forgotPassword = asyncHandler(async (req: Request, res: Response) => {
  const { email } = req.body;

  if (!email?.trim()) {
    throw new ApiError(400, "Email is required");
  }

  const user = await CrmUser.findOne({
    email: email.trim().toLowerCase(),
  }).select("+resetOtp +resetOtpExpiry");

  if (!user) {
    return res.json(
      new ApiResponse(
        200,
        null,
        "If that email exists, a reset code has been sent.",
      ),
    );
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  user.resetOtp = otp;
  user.resetOtpExpiry = new Date(Date.now() + 15 * 60 * 1000);
  await user.save({ validateModifiedOnly: true });

  await emailService.sendCrmPasswordResetEmail(
    user.email,
    user.fullName,
    otp,
    user.organizationId?.toString(),
  );

  res.json(
    new ApiResponse(
      200,
      null,
      "If that email exists, a reset code has been sent.",
    ),
  );
});

const confirmResetPassword = asyncHandler(
  async (req: Request, res: Response) => {
    const { email, otp, newPassword } = req.body;

    if (!email?.trim() || !otp?.trim() || !newPassword) {
      throw new ApiError(400, "Email, OTP, and new password are required");
    }

    if (newPassword.length < 8) {
      throw new ApiError(400, "Password must be at least 8 characters");
    }

    const user = await CrmUser.findOne({
      email: email.trim().toLowerCase(),
    }).select("+resetOtp +resetOtpExpiry +password");

    if (!user || !user.resetOtp || !user.resetOtpExpiry) {
      throw new ApiError(400, "Invalid or expired reset code");
    }

    if (new Date() > user.resetOtpExpiry) {
      throw new ApiError(
        400,
        "Reset code has expired. Please request a new one.",
      );
    }

    if (user.resetOtp !== otp.trim()) {
      throw new ApiError(400, "Invalid reset code");
    }

    user.password = newPassword;
    user.resetOtp = undefined;
    user.resetOtpExpiry = undefined;
    await user.save({ validateModifiedOnly: true });

    try {
      const { syncDemoReviewerPassword } = await import("../services/demoReviewerProvision.service");
      await syncDemoReviewerPassword(user.email, newPassword);
    } catch {
      // A demo-only sync failure must not change a completed password reset.
    }

    res.json(new ApiResponse(200, null, "Password reset successfully"));
  },
);

const resetPassword = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor || actor.role !== "admin") {
    throw new ApiError(403, "Only admins can reset user passwords");
  }

  const { id } = req.params;
  const { newPassword } = req.body;

  if (!newPassword || newPassword.length < 8) {
    throw new ApiError(400, "Password must be at least 8 characters");
  }

  if (id === actor._id.toString()) {
    throw new ApiError(
      400,
      "Use the change password feature to update your own password",
    );
  }

  const user = await CrmUser.findOne({
    _id: id,
    organizationId: actor.organizationId,
  }).select("+password");
  if (!user) throw new ApiError(404, "User not found");

  user.password = newPassword;
  await user.save({ validateModifiedOnly: true });

  res.json(new ApiResponse(200, null, "Password reset successfully"));
});

const offboardUser = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor || actor.role !== "admin") {
    throw new ApiError(403, "Only admins can offboard users");
  }

  const { id } = req.params;

  if (id === actor._id.toString()) {
    throw new ApiError(400, "You cannot offboard your own account");
  }

  const user = await CrmUser.findOne({
    _id: id,
    organizationId: actor.organizationId,
  });
  if (!user) throw new ApiError(404, "User not found");

  if (user.isOffboarded) {
    throw new ApiError(409, "User is already offboarded");
  }

  user.isActive = false;
  user.isOffboarded = true;
  user.offboardedAt = new Date();
  await user.save({ validateModifiedOnly: true });
  revokeUserTrayDevices(user._id, "user_offboarded").catch(() => {});

  await TimeproofArchive.findByIdAndUpdate(
    user._id,
    {
      _id: user._id,
      organizationId: user.organizationId,
      fullName: user.fullName,
      username: user.username,
      email: user.email,
      avatar: user.avatar,
      role: user.role,
      department: user.department,
      hireDate: user.hireDate,
      offboardedAt: user.offboardedAt,
      archivedBy: actor._id,
      autoDeleteEligible: true,
    },
    { upsert: true },
  ).catch(() => {});

  const mainAccount = await suspendLinkedMainAccount(user).catch(
    () => "none" as const,
  );

  res.json(
    new ApiResponse(
      200,
      { mainAccount },
      mainAccount === "protected"
        ? "User offboarded. Their Suprah AI account was NOT locked because it is a super admin or organization owner."
        : mainAccount === "other_organization"
          ? "User offboarded. Their Suprah AI account was NOT locked because it belongs to another organization."
          : "User offboarded successfully",
    ),
  );
});

const undoOffboardUser = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.crmUser;

  if (!actor || actor.role !== "admin") {
    throw new ApiError(403, "Only admins can undo an offboard");
  }

  const { id } = req.params;

  const user = await CrmUser.findOne({
    _id: id,
    organizationId: actor.organizationId,
  });
  if (!user) throw new ApiError(404, "User not found");

  if (!user.isOffboarded) {
    throw new ApiError(409, "User is not offboarded");
  }

  user.isActive = true;
  user.isOffboarded = false;
  user.offboardedAt = undefined;
  await user.save({ validateModifiedOnly: true });

  await TimeproofArchive.deleteOne({ _id: user._id }).catch(() => {});
  const mainAccountRestored = await restoreLinkedMainAccount(user).catch(
    () => false,
  );

  res.json(
    new ApiResponse(
      200,
      { mainAccountRestored },
      "Offboard undone successfully",
    ),
  );
});

const updateMeAvatar = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) throw new ApiError(400, "Avatar image file is required");

  let avatarId: string;
  try {
    avatarId = await uploadCrmAvatar(file);
  } catch {
    throw new ApiError(503, "Profile image storage is temporarily unavailable");
  }
  const avatarReference = `db:${avatarId}`;
  const avatarUrl = `/api/crm/avatars/db-${avatarId}`;

  let updated: { _id: unknown; fullName: string; avatar?: string } | null;
  try {
    updated = await CrmUser.findByIdAndUpdate(
      user._id,
      { $set: { avatar: avatarReference } },
      { new: true },
    )
      .select("_id fullName avatar")
      .lean();
  } catch (error) {
    await deleteCrmAvatar(avatarId).catch(() => undefined);
    throw error;
  }

  if (!updated) {
    await deleteCrmAvatar(avatarId).catch(() => undefined);
    throw new ApiError(404, "CRM user not found");
  }

  if (user.avatar) {
    try {
      const previousDatabaseId = user.avatar.startsWith("db:")
        ? user.avatar.slice(3)
        : "";
      if (isCrmAvatarId(previousDatabaseId))
        await deleteCrmAvatar(previousDatabaseId);
      else await storageService.delete(user.avatar);
    } catch {}
  }

  try {
    const io = getSupraSpaceIO();
    io.emit("user:profile:updated", {
      userId: user._id.toString(),
      avatar: avatarUrl,
      fullName: (updated as any).fullName,
    });
  } catch {
    /* socket may not be initialised — best effort */
  }

  res.json(new ApiResponse(200, { avatar: avatarUrl }, "Avatar updated"));
});

const getAvatar = asyncHandler(async (req: Request, res: Response) => {
  const identifier = String(req.params.filename || "");
  const databaseMatch = identifier.match(CRM_AVATAR_DATABASE_ID);
  const avatar = databaseMatch
    ? (await CrmUser.exists({ avatar: `db:${databaseMatch[1]}` }))
      ? await streamCrmAvatar(databaseMatch[1])
      : null
    : CRM_AVATAR_FILENAME.test(identifier)
      ? await storageService.streamPublicFile(`avatars/${identifier}`)
      : null;
  if (!avatar) throw new ApiError(404, "Avatar not found");

  res.setHeader(
    "Cache-Control",
    "public, max-age=86400, stale-while-revalidate=604800",
  );
  res.type(avatar.contentType);
  avatar.stream.on("error", () => res.destroy());
  avatar.stream.pipe(res);
});

// Allowlist exception — intentionally not a general-purpose feature. Only
// accounts listed here may ever have screenshotBlurUntilPayout set to true.
// Add more emails here (lowercase) to extend access — no code changes needed
// beyond this list.
const SCREENSHOT_PRIVACY_ALLOWED_EMAILS = ["charl@suprahai.com"];

/**
 * PATCH /api/crm/me/screenshot-privacy
 * Self-service only, and restricted to SCREENSHOT_PRIVACY_ALLOWED_EMAILS —
 * no one else can see or change this setting for themselves, and there is no
 * admin-controlled equivalent.
 */
const updateMyScreenshotPrivacy = asyncHandler(
  async (req: Request, res: Response) => {
    const user = req.crmUser!;

    if (
      !SCREENSHOT_PRIVACY_ALLOWED_EMAILS.includes(
        user.email?.toLowerCase() ?? "",
      )
    ) {
      throw new ApiError(403, "This setting is not available for your account");
    }

    const { screenshotBlurUntilPayout } = req.body;

    if (typeof screenshotBlurUntilPayout !== "boolean") {
      throw new ApiError(400, "screenshotBlurUntilPayout must be a boolean");
    }

    await CrmUser.updateOne(
      { _id: user._id },
      { $set: { screenshotBlurUntilPayout } },
    );

    res.json(
      new ApiResponse(
        200,
        { screenshotBlurUntilPayout },
        "Privacy setting updated",
      ),
    );
  },
);

/**
 * POST /api/crm/token-refresh
 * Renews the CRM JWT token. Requires a valid (not yet expired) token.
 * Tray app calls this on startup and whenever it receives a 401.
 */
const tokenRefresh = asyncHandler(async (req: Request, res: Response) => {
  const user = req.crmUser!;
  const newToken = req.crmAuthToken
    ? await renewCrmSessionToken(req.crmAuthToken, user._id.toString())
    : await issueCrmSessionToken(user._id.toString());
  res.cookie(CRM_TOKEN_COOKIE, newToken, COOKIE_OPTIONS);
  res.json(new ApiResponse(200, { token: newToken }, "Token refreshed"));
});

export default {
  login,
  logout,
  forgotPassword,
  confirmResetPassword,
  getMe,
  getMySupraSpacePreferences,
  updateMySupraSpacePreferences,
  getMyQuickActions,
  updateMyQuickActions,
  getOrgSettings,
  updateOrgSettings,
  timeClock,
  getTimeLogs,
  getNextEmployeeId,
  createUser,
  getUsers,
  getAssistantSenders,
  updateUser,
  updateUserAssignedLocation,
  toggleUserStatus,
  deleteUser,
  resetPassword,
  offboardUser,
  undoOffboardUser,
  tokenRefresh,
  updateMeAvatar,
  getAvatar,
  updateMyScreenshotPrivacy,
};
