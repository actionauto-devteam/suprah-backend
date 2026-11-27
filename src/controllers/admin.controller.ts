import { Request, Response } from 'express';
import os from 'os';
import pidusage from 'pidusage';
import fs from 'fs';
import path from 'path';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import DriverProfile from '../models/DriverProfile.model';
import AuditLog from '../models/AuditLog.model';
import SyncLog from '../models/SyncLog.model';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { asyncHandler } from '../utils/asyncHandler';
import activityService from '../services/activity.service';
import logger from '../utils/logger';
import { SystemLog } from '../models/SystemLog.model';

import { metrics, getPercentile, driverTrackerMetrics, connectionMetrics } from '../utils/metrics';
import { traccarHealthSnapshot } from "../services/traccar.service";
import { googleGeocodingHealthSnapshot } from "../services/googleGeocoding.service";
import DriverTrackingDevice from "../models/DriverTrackingDevice.model";
import { isValidTier, TIER_SEAT_LIMITS, TIER_PRICES, TIER_LABELS } from '../config/subscriptionTiers';
import { refuseManualPlanOverCard } from '../services/planBilling.service';
import { forgetOrgTier } from '../services/planLimits.service';
import { invalidateActiveOrganizations } from '../services/activeOrganizations.service';
import { disconnectUserSockets } from '../utils/socketEmitter';
import { invalidateUserCache } from '../utils/cache.util';
import { cleanSearchText, escapeSearchRegex } from '../utils/searchText';

export const getAllOrganizations = asyncHandler(
  async (req: Request, res: Response) => {
    const { page = 1, limit = 10, search } = req.query;
    const pageNum = Number(page);
    const limitNum = Number(limit);
    const skip = (pageNum - 1) * limitNum;

    const filter: any = {};
    // Typed text is matched as plain text, never run as a search pattern (2026-11-20).
    const searchText = cleanSearchText(search, 100);
    if (searchText) {
      filter.name = { $regex: escapeSearchRegex(searchText), $options: "i" };
    }

    const [orgs, total] = await Promise.all([
      Organization.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .populate("ownerId", "name email"),
      Organization.countDocuments(filter),
    ]);

    const totalPages = Math.ceil(total / limitNum);

    res.json(
      new ApiResponse(
        200,
        {
          organizations: orgs,
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages,
          },
        },
        "Organizations fetched successfully",
      ),
    );
  },
);

export const getAllUsers = asyncHandler(async (req: Request, res: Response) => {
  const { page = 1, limit = 10, search } = req.query;
  const pageNum = Number(page);
  const limitNum = Number(limit);
  const skip = (pageNum - 1) * limitNum;

  const filter: any = {};
  const searchText = cleanSearchText(search, 100);
  if (searchText) {
    const pattern = escapeSearchRegex(searchText);
    filter.$or = [
      { name: { $regex: pattern, $options: "i" } },
      { email: { $regex: pattern, $options: "i" } },
    ];
  }

  const [users, total] = await Promise.all([
    User.find(filter)
      .sort({ createdAt: -1 })
      .select("-password")
      .skip(skip)
      .limit(limitNum)
      .populate("organizationId", "name"),
    User.countDocuments(filter),
  ]);

  const totalPages = Math.ceil(total / limitNum);

  res.json(
    new ApiResponse(
      200,
      {
        users,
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

export const getSystemStats = asyncHandler(async (req: Request, res: Response) => {
  const [orgCount, userCount] = await Promise.all([
    Organization.countDocuments(),
    User.countDocuments(),
  ]);

  res.json(
    new ApiResponse(
      200,
      {
        organizations: orgCount,
        users: userCount,
      },
      "System stats fetched successfully",
    ),
  );
});


export const getProcessStats = asyncHandler(async (req: Request, res: Response) => {
  const stats = await pidusage(process.pid);

  const formattedStats = {
    performance: {
      cpu: Math.round(stats.cpu * 100) / 100,
      memory: Math.round((stats.memory / 1024 / 1024) * 100) / 100,
      memoryTotal: Math.round((os.totalmem() / 1024 / 1024) * 100) / 100,
      uptime: Math.round(stats.elapsed / 1000),
    },
    goldenSignals: {
      traffic: {
        requestsTotal: metrics.requestsTotal,
        requestsPerMinute: Math.round((metrics.requestsTotal / (process.uptime() / 60)) * 100) / 100
      },
      errors: {
        total: metrics.errorsTotal,
        rate: metrics.requestsTotal > 0
          ? Math.round((metrics.errorsTotal / metrics.requestsTotal) * 10000) / 100
          : 0,
        count4xx: metrics.errors4xx,
        count5xx: metrics.errors5xx
      },
      latency: {
        p50: getPercentile(metrics.latencies, 50),
        p95: getPercentile(metrics.latencies, 95),
        p99: getPercentile(metrics.latencies, 99)
      }
    },
    driverTracker: driverTrackerMetrics,
    connections: connectionMetrics,
    googleGeocoding: googleGeocodingHealthSnapshot(),
    traccar: {
      ...traccarHealthSnapshot(),
      phones: {
        waitingForApproval: await DriverTrackingDevice.countDocuments({ status: "pending" }),
        approved: await DriverTrackingDevice.countDocuments({ status: "active" }),
        traccarUpdateFailed: await DriverTrackingDevice.countDocuments({ traccarSyncStatus: "failed" }),
      },
    },
    timestamp: new Date().toISOString()
  };

  return res.status(200).json(
    new ApiResponse(200, formattedStats, "Process stats retrieved successfully")
  );
});

export const getSystemLogs = asyncHandler(async (req: Request, res: Response) => {
  const {
    level,
    search,
    from,
    to,
    page = 1,
    limit = 50,
    requestId,
    userId,
    organizationId
  } = req.query;

  const pageNum = Number(page);
  const limitNum = Number(limit);
  const skip = (pageNum - 1) * limitNum;

  const filter: any = {};

  if (level) {
    const levels = (level as string).split(',').map(l => l.trim().toUpperCase());
    filter.level = levels.length > 1 ? { $in: levels } : levels[0];
  }

  if (from || to) {
    filter.timestamp = {};
    if (from) filter.timestamp.$gte = new Date(from as string);
    if (to) filter.timestamp.$lte = new Date(to as string);
  }

  const searchTerm = cleanSearchText(search, 200);
  if (searchTerm) {
    if (searchTerm.includes('_') || searchTerm.length > 20) {
      filter.$or = [
        { 'req.id': searchTerm },
        { 'req.userId': searchTerm },
        { message: { $regex: escapeSearchRegex(searchTerm), $options: 'i' } }
      ];
    } else {
      filter.$text = { $search: searchTerm };
    }
  }

  if (requestId) filter['req.id'] = requestId;
  if (userId) filter['req.userId'] = userId;
  if (organizationId) filter['req.organizationId'] = organizationId;

  const [logs, total] = await Promise.all([
    SystemLog.find(filter)
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(limitNum),
    SystemLog.countDocuments(filter)
  ]);

  const totalPages = Math.ceil(total / limitNum);

  return res.status(200).json(
    new ApiResponse(200, {
      logs,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages
      }
    }, "Logs retrieved successfully")
  );
});

export const getLogStats = asyncHandler(async (req: Request, res: Response) => {
  const { from, to, interval = 'hour' } = req.query;

  const startTime = from ? new Date(from as string) : new Date(Date.now() - 24 * 60 * 60 * 1000);
  const endTime = to ? new Date(to as string) : new Date();

  const stats = await SystemLog.aggregate([
    {
      $match: {
        timestamp: { $gte: startTime, $lte: endTime }
      }
    },
    {
      $group: {
        _id: {
          $dateToString: {
            format: interval === 'day' ? "%Y-%m-%d" : "%Y-%m-%dT%H:00:00Z",
            date: "$timestamp"
          }
        },
        count: { $sum: 1 },
        errors: {
          $sum: { $cond: [{ $in: ["$level", ["ERROR", "FATAL"]] }, 1, 0] }
        },
        warnings: {
          $sum: { $cond: [{ $eq: ["$level", "WARN"] }, 1, 0] }
        }
      }
    },
    { $sort: { "_id": 1 } }
  ]);

  return res.status(200).json(
    new ApiResponse(200, stats, "Log stats retrieved successfully")
  );
});

export const clearSystemLogs = asyncHandler(async (req: Request, res: Response) => {
  const { confirm } = req.body;

  if (confirm !== true) {
    throw new ApiError(400, "Deletion aborted. You must provide {'confirm': true} in the request body to clear logs.");
  }

  const MONGODB_URI = process.env.MONGODB_URI || '';
  const isAtlas = MONGODB_URI.includes('mongodb+srv') || MONGODB_URI.includes('mongodb.net');

  if (isAtlas && process.env.ALLOW_WIPE !== 'true') {
    logger.error('Attempted to clear system logs on a Cloud Atlas instance without ALLOW_WIPE=true');
    throw new ApiError(403, "Database Protection: Bulk log deletion is blocked on live clusters. Set ALLOW_WIPE=true to override.");
  }

  const logPath = path.join(process.cwd(), 'logs', 'app.log');

  if (fs.existsSync(logPath)) {
    fs.writeFileSync(logPath, '');
  }

  await SystemLog.deleteMany({});

  const adminUser = req.user as any;
  if (adminUser) {
    await activityService.logAdminAction(
      adminUser._id.toString(),
      undefined,
      'logs_cleared',
      adminUser._id.toString(),
      'Admin cleared system-wide application logs'
    );

    logger.warn({ adminId: adminUser._id }, 'System application logs cleared by administrator');
  }

  return res.status(200).json(
    new ApiResponse(200, null, "Logs cleared successfully")
  );
});


export const suspendUser = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = await User.findByIdAndUpdate(
    id,
    { isActive: false },
    { new: true },
  );
  if (!user) throw new ApiError(404, "User not found");
  // Signed-in users are cached for up to a minute; drop the copy so the
  // suspension applies to their very next request.
  invalidateUserCache(String(user._id));

  const adminUser = req.user as any;
  await activityService.logAdminAction(
    adminUser._id.toString(),
    undefined,
    'user_suspended',
    user._id.toString(),
    `Suspended user: ${user.email}`
  );

  logger.warn({ adminId: adminUser._id, targetUserId: user._id, targetEmail: user.email }, 'User suspended by administrator');

  disconnectUserSockets(id);
  res.json(new ApiResponse(200, user, "User suspended successfully"));
});

export const activateUser = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const user = await User.findByIdAndUpdate(
    id,
    { isActive: true },
    { new: true },
  );
  if (!user) throw new ApiError(404, "User not found");
  invalidateUserCache(String(user._id));

  // Log activity
  const adminUser = req.user as any;
  await activityService.logAdminAction(
    adminUser._id.toString(),
    undefined,
    'user_activated',
    user._id.toString(),
    `Activated user: ${user.email}`
  );

  logger.info({ adminId: adminUser._id, targetUserId: user._id, targetEmail: user.email }, 'User activated by administrator');

  res.json(new ApiResponse(200, user, "User activated successfully"));
});

const PLATFORM_ROLES = ['customer', 'employee', 'admin', 'super_admin', 'driver'];

export const updateUserRole = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { organizationRole, role } = req.body;

  if (!organizationRole && !role) {
    throw new ApiError(400, "Provide a role or organizationRole to update");
  }

  const user = await User.findById(id);
  if (!user) throw new ApiError(404, "User not found");

  const actorId = String((req.user as any)?._id ?? "");

  if (role) {
    if (!PLATFORM_ROLES.includes(role)) {
      throw new ApiError(400, `Role must be one of: ${PLATFORM_ROLES.join(", ")}`);
    }
    if (actorId === String(user._id) && role !== "super_admin") {
      throw new ApiError(
        400,
        "You cannot remove your own super admin access — ask another super admin to do it.",
      );
    }
    if (user.role === "driver" && role !== "driver") {
      const activeDriverWork = await DriverProfile.exists({
        userId: user._id,
        operationalStatus: { $ne: "terminated" },
      });
      if (activeDriverWork) {
        logger.warn({ targetUserId: user._id }, "Platform role changed away from driver while a driver profile is still active");
      }
    }
    user.role = role;
  }

  if (organizationRole) {
    (user as any).organizationRole = organizationRole;
  }

  await user.save();
  // The new role applies to the user's very next request, not after the cache expires.
  invalidateUserCache(String(user._id));

  logger.info(
    { adminId: actorId, targetUserId: user._id, role, organizationRole },
    "User role updated",
  );

  disconnectUserSockets(user._id);
  res.json(new ApiResponse(200, user, "User role updated successfully"));
});

export const updateUserOrganization = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { organizationId } = req.body;

  if (!organizationId) throw new ApiError(400, "organizationId is required");

  const org = await Organization.findById(organizationId);
  if (!org) throw new ApiError(404, "Organization not found");

  const user = await User.findById(id);
  if (!user) throw new ApiError(404, "User not found");

  const previousOrgId = user.organizationId?.toString();
  user.organizationId = org._id as any;
  await user.save();
  invalidateUserCache(String(user._id));

  const adminUser = req.user as any;
  await activityService.logAdminAction(
    adminUser._id.toString(),
    undefined,
    'user_organization_changed',
    user._id.toString(),
    `Assigned ${user.email} to organization "${org.name}"${previousOrgId ? ` (previously ${previousOrgId})` : ' (previously none)'}`
  );

  logger.info(
    { adminId: adminUser._id, targetUserId: user._id, previousOrgId, newOrgId: org._id.toString() },
    'User organization changed by administrator'
  );

  const updated = await User.findById(user._id).select("-password").populate("organizationId", "name");
  disconnectUserSockets(id);
  res.json(new ApiResponse(200, updated, "User organization updated successfully"));
});

export const deleteUser = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const adminUser = req.user as any;

  if (adminUser._id.toString() === id) {
    throw new ApiError(400, "You cannot delete your own account");
  }

  const user = await User.findById(id);
  if (!user) throw new ApiError(404, "User not found");

  if (user.role === "super_admin") {
    throw new ApiError(403, "Cannot delete a super admin account");
  }

  await User.findByIdAndDelete(id);
  invalidateUserCache(String(id));
  disconnectUserSockets(id);

  res.json(new ApiResponse(200, null, "User deleted successfully"));
});


export const suspendOrganization = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const org = await Organization.findByIdAndUpdate(
      id,
      { status: "suspended" },
      { new: true },
    );
    if (!org) throw new ApiError(404, "Organization not found");
    invalidateActiveOrganizations();

    const adminUser = req.user as any;
    await activityService.logAdminAction(
      adminUser._id.toString(),
      undefined,
      'org_suspended',
      org.ownerId?.toString() || id,
      `Suspended organization: ${org.name}`
    );

    logger.warn({ adminId: adminUser._id, orgId: id, orgName: org.name }, 'Organization suspended by administrator');

    res.json(new ApiResponse(200, org, "Organization suspended successfully"));
  },
);

export const activateOrganization = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const org = await Organization.findByIdAndUpdate(
      id,
      { status: "active" },
      { new: true },
    );
    if (!org) throw new ApiError(404, "Organization not found");
    invalidateActiveOrganizations();
    res.json(new ApiResponse(200, org, "Organization activated successfully"));
  },
);

export const updateOrganizationSubscription = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = req.params;
    const { tier, status } = req.body;

    const org = await Organization.findById(id);
    if (!org) throw new ApiError(404, "Organization not found");

    if (tier && !isValidTier(tier)) {
      throw new ApiError(400, "Invalid subscription tier");
    }
    // Not over a plan the dealership pays for by card (2026-11-27).
    await refuseManualPlanOverCard(id);

    const previousTier = org.subscription?.tier;
    const adminUser = req.user as any;

    org.subscription = {
      tier: tier || org.subscription?.tier || 'suprah_go',
      status: status || org.subscription?.status || 'active',
      seatLimit: tier ? TIER_SEAT_LIMITS[tier as keyof typeof TIER_SEAT_LIMITS] : org.subscription?.seatLimit ?? null,
      startedAt: tier && tier !== previousTier ? new Date() : org.subscription?.startedAt ?? new Date(),
      updatedAt: new Date(),
      updatedBy: adminUser?._id,
    };

    await org.save();
    forgetOrgTier(org._id);

    // Log activity
    await activityService.logAdminAction(
      adminUser._id.toString(),
      undefined,
      'subscription_changed',
      org._id.toString(),
      `Changed subscription for ${org.name} to plan: ${tier ? TIER_LABELS[tier as keyof typeof TIER_LABELS] : previousTier}, status: ${status || org.subscription.status}`
    );

    res.json(
      new ApiResponse(
        200,
        org.subscription,
        "Subscription updated successfully",
      ),
    );
  },
);

// --- FINANCIALS ---

export const getFinancialStats = asyncHandler(async (req: Request, res: Response) => {
  const orgs = await Organization.find({ "subscription.status": "active" }).select(
    "subscription.tier",
  );

  let mrr = 0;
  orgs.forEach((o) => {
    const tier = o.subscription?.tier || "suprah_go";
    mrr += TIER_PRICES[tier] || 0;
  });

  res.json(
    new ApiResponse(
      200,
      {
        mrr,
        totalRevenue: mrr * 12,
        activeSubscriptions: orgs.length,
      },
      "Financial stats fetched successfully",
    ),
  );
});

// --- AUDIT LOGS & SYNC LOGS ---

export const getAuditLogs = asyncHandler(async (req: Request, res: Response) => {
  const {
    page = 1,
    limit = 20,
    entityType,
    action,
    userId,
    search,
  } = req.query;
  const pageNum = Number(page);
  const limitNum = Number(limit);
  const skip = (pageNum - 1) * limitNum;

  const filter: any = {};
  if (entityType) filter.entityType = entityType;
  if (action) filter.action = action;
  if (userId) filter.performedBy = userId;
  const searchText = cleanSearchText(search, 100);
  if (searchText) {
    filter.reason = { $regex: escapeSearchRegex(searchText), $options: "i" };
  }

  const [logs, total] = await Promise.all([
    AuditLog.find(filter)
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(limitNum)
      .populate("performedBy", "name email"),
    AuditLog.countDocuments(filter),
  ]);

  const totalPages = Math.ceil(total / limitNum);

  res.json(
    new ApiResponse(
      200,
      {
        logs,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages,
        },
      },
      "Audit logs fetched successfully",
    ),
  );
});

export const getAuditLogStats = asyncHandler(async (req: Request, res: Response) => {
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const stats = await AuditLog.aggregate([
    { $match: { timestamp: { $gte: thirtyDaysAgo } } },
    {
      $group: {
        _id: {
          date: { $dateToString: { format: "%Y-%m-%d", date: "$timestamp" } },
          type: "$entityType",
        },
        count: { $sum: 1 },
      },
    },
    {
      $group: {
        _id: "$_id.date",
        breakdown: {
          $push: {
            k: "$_id.type",
            v: "$count",
          },
        },
        total: { $sum: "$count" },
      },
    },
    {
      $project: {
        date: "$_id",
        _id: 0,
        breakdown: { $arrayToObject: "$breakdown" },
        total: 1,
      },
    },
    { $sort: { date: 1 } },
  ]);

  res.json(new ApiResponse(200, stats, "Audit log stats fetched successfully"));
});

export const getSyncLogs = asyncHandler(async (req: Request, res: Response) => {
  const { page = 1, limit = 10 } = req.query;
  const pageNum = Number(page);
  const limitNum = Number(limit);
  const skip = (pageNum - 1) * limitNum;

  const [logs, total] = await Promise.all([
    SyncLog.find().sort({ startTime: -1 }).skip(skip).limit(limitNum),
    SyncLog.countDocuments(),
  ]);

  const totalPages = Math.ceil(total / limitNum);

  res.json(
    new ApiResponse(
      200,
      {
        logs,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages,
        },
      },
      "Sync logs fetched successfully",
    ),
  );
});

export const getSyncStats = asyncHandler(async (req: Request, res: Response) => {
  const latestSync = await SyncLog.findOne().sort({ startTime: -1 });

  const last30Runs = await SyncLog.find().sort({ startTime: -1 }).limit(30);
  const successCount = last30Runs.filter(
    (run) => run.status === "COMPLETED",
  ).length;
  const successRate =
    last30Runs.length > 0 ? (successCount / last30Runs.length) * 100 : 100;

  res.json(
    new ApiResponse(
      200,
      {
        latestSync,
        successRate,
        totalRuns: await SyncLog.countDocuments(),
      },
      "Sync stats fetched successfully",
    ),
  );
});

export default {
  getAllOrganizations,
  getAllUsers,
  getSystemStats,
  getProcessStats,
  getSystemLogs,
  getLogStats,
  clearSystemLogs,
  suspendUser,
  activateUser,
  updateUserRole,
  updateUserOrganization,
  deleteUser,
  suspendOrganization,
  activateOrganization,
  updateOrganizationSubscription,
  getFinancialStats,
  getAuditLogs,
  getAuditLogStats,
  getSyncLogs,
  getSyncStats,
};
