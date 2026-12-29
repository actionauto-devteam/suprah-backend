import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';
import { safeCreateNotification, notifyOrgAdmins } from '../utils/safeNotification';
import mongoose from 'mongoose';
import logger from '../utils/logger';
import activityService from '../services/activity.service';
import { invalidateUserCache } from '../utils/cache.util';
import Load from '../models/Load.model';
import { disconnectUserSockets, emitToUser, getSocketIO } from '../utils/socketEmitter';
import { DRIVER_ACTIVE_LOAD_STATUSES } from '../services/driverReviewAccess.service';
import { revokeTrayDevicesForEmail } from '../services/trayDevice.service';
import { invalidateActiveOrganizations } from '../services/activeOrganizations.service';
import { removeMemberFromOrganization } from '../services/memberRemoval.service';
import { isValidTier, TIER_SEAT_LIMITS, TIER_LABELS } from '../config/subscriptionTiers';
import AuditLog from '../models/AuditLog.model';
import { owedByDealership } from '../services/dealershipPayouts.service';
import { refuseManualPlanOverCard } from '../services/planBilling.service';
import { forgetOrgTier } from '../services/planLimits.service';
import { staffTeamQuery } from '../utils/crmStaff';
import { manualOneRoomAccess, ONE_ROOM_FEATURES, ONE_ROOM_FEATURE_NAMES, oneRoomPeople, OneRoomFeature } from '../utils/oneRoomAccess';

export const listPublicOrganizations = asyncHandler(async (_req: Request, res: Response) => {
    const organizations = await Organization.find({ status: { $ne: 'suspended' }, isDemoWorkspace: { $ne: true } })
        .select('name slug logoUrl')
        .sort({ name: 1 });

    res.status(200).json({
        success: true,
        data: organizations,
    });
});

export const createOrganization = asyncHandler(async (req: Request, res: Response) => {
    const { name, slug } = req.body;
    const user = req.user;

    if (!user) {
        throw new ApiError(401, 'Unauthorized');
    }

    const { isDemoWorkspaceOrg } = await import('../services/demoWorkspace.service');
    if (await isDemoWorkspaceOrg(user.organizationId)) {
        throw new ApiError(403, 'This demo dealership cannot create another organization.');
    }

    const existingOrg = await Organization.findOne({ slug });
    if (existingOrg) {
        res.status(400).json({
            success: false,
            message: 'Organization with this name already exists',
        });
        return;
    }

    const org = await Organization.create({
        name,
        slug,
        ownerId: user._id,
    });

    await activityService.createActivity({
        userId: user._id.toString(),
        organizationId: org._id.toString(),
        type: 'other',
        title: 'Organization Created',
        description: `New organization registered: ${name}`,
        metadata: { slug }
    });

    logger.info({ orgId: org._id, ownerId: user._id }, 'New organization created');

    // Update user's organization
    user.organizationId = org._id as mongoose.Types.ObjectId;
    (user as any).organizationRole = 'admin';
    await user.save();

    // ← CACHE INVALIDATION FIX: Clear cache so next request fetches fresh user data with new organizationId
    invalidateUserCache(user._id.toString());

    res.status(201).json({
        success: true,
        data: org,
    });
});

export const getOrganization = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;

    // Ensure user has access to this org
    // This check might be redundant if we use org.middleware, but good for direct ID access
    // We check if the context (req.orgId) matches the requested ID, OR if the user is a super_admin
    if (req.orgId !== id && req.user?.role !== 'super_admin') {
        throw new ApiError(403, 'You do not have access to this organization');
    }

    const org = await Organization.findById(id);
    if (!org) {
        throw new ApiError(404, 'Organization not found');
    }

    res.status(200).json({
        success: true,
        data: org,
    });
});

export const updateOrganization = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { name, logoUrl, metadata } = req.body;

    // Verify ownership or admin role
    const org = await Organization.findById(id);
    if (!org) {
        res.status(404).json({
            success: false,
            message: 'Organization not found',
        });
        return;
    }

    // Allow if Super Admin OR (Org Admin of this specific org)
    // Note: req.orgRole is forced to 'admin' when proxying
    const isSuperAdmin = req.user?.role === 'super_admin';
    const isOrgAdmin = req.orgId === id && req.orgRole === 'admin';
    const isOwner = org.ownerId.toString() === req.user?._id.toString();

    if (!isSuperAdmin && !isOrgAdmin && !isOwner) {
        res.status(403).json({
            success: false,
            message: 'Only the owner or admins can update the organization',
        });
        return;
    }

    org.name = name || org.name;
    org.logoUrl = logoUrl || org.logoUrl;
    if (metadata) org.metadata = { ...org.metadata, ...metadata };

    await org.save();

    await activityService.createActivity({
        userId: (req.user?._id as any).toString(),
        organizationId: org._id.toString(),
        type: 'settings_change',
        title: 'Organization Settings Updated',
        description: `Settings modified for ${org.name}`,
        metadata: { name, logoUrl }
    });

    logger.info({ orgId: org._id }, 'Organization settings updated');

    res.status(200).json({
        success: true,
        data: org,
    });
});

export const updateOwnOrganizationSubscription = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { tier } = req.body;

    // Plans aren't billed yet, so only Suprah super admins change a dealership's
    // plan (they do it from Admin, Organizations). Matches the website's Plans
    // page, which says switching isn't live (2026-11-20).
    if (req.user?.role !== 'super_admin') {
        throw new ApiError(403, "Plan changes aren't live yet. Ask your Suprah contact to change your plan.");
    }

    if (!isValidTier(tier)) {
        throw new ApiError(400, 'Invalid subscription tier');
    }
    // Not over a plan the dealership pays for by card (2026-11-27).
    await refuseManualPlanOverCard(id);

    const org = await Organization.findById(id);
    if (!org) {
        throw new ApiError(404, 'Organization not found');
    }

    const previousTier = org.subscription?.tier;

    org.subscription = {
        tier,
        status: 'active',
        seatLimit: TIER_SEAT_LIMITS[tier],
        startedAt: previousTier === tier ? org.subscription?.startedAt ?? new Date() : new Date(),
        updatedAt: new Date(),
        updatedBy: req.user?._id as any,
    };

    await org.save();
    forgetOrgTier(org._id);

    await activityService.createActivity({
        userId: (req.user?._id as any).toString(),
        organizationId: org._id.toString(),
        type: 'settings_change',
        title: 'Subscription Plan Changed',
        description: `${org.name} switched to ${TIER_LABELS[tier]}`,
        metadata: { previousTier, newTier: tier },
    });

    notifyOrgAdmins(
        id,
        'admin_broadcast',
        'Subscription Plan Changed',
        `Your organization is now on ${TIER_LABELS[tier]}.`,
        { previousTier, newTier: tier },
    );

    logger.info({ orgId: org._id, previousTier, newTier: tier }, 'Organization subscription changed');

    res.status(200).json({
        success: true,
        data: org.subscription,
    });
});

export const deleteOrganization = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;

    const org = await Organization.findById(id);
    if (!org) {
        res.status(404).json({
            success: false,
            message: 'Organization not found',
        });
        return;
    }

    if (org.ownerId.toString() !== req.user?._id.toString()) {
        res.status(403).json({
            success: false,
            message: 'Only the owner can delete the organization',
        });
        return;
    }

    // Loads with a driver on them can't be orphaned: the driver would keep
    // sharing GPS with nobody able to dispatch or release them.
    const activeLoads: any[] = await Load.find({
        organizationId: id,
        assignedDriverId: { $ne: null },
        status: { $in: DRIVER_ACTIVE_LOAD_STATUSES },
    })
        .select('loadNumber status')
        .limit(10)
        .lean();
    if (activeLoads.length > 0) {
        const numbers = activeLoads.map((load) => load.loadNumber).filter(Boolean).join(', ');
        res.status(409).json({
            success: false,
            message: `You can't delete ${org.name} yet because ${activeLoads.length === 10 ? 'at least 10 loads' : activeLoads.length === 1 ? '1 load' : `${activeLoads.length} loads`} still ${activeLoads.length === 1 ? 'has' : 'have'} a driver: ${numbers}. Finish those loads, or remove or reassign their drivers in Driver Tracker, then try again.`,
        });
        return;
    }

    // SuprahPay (2026-11-23): warn before deleting a dealership Suprah still
    // owes money to. The super admin can confirm and delete anyway; that money
    // then has to be paid by hand in Stripe, so the amount is recorded.
    const owed = (await owedByDealership([{ _id: id, payoutsStartAt: org.suprahPay?.payoutsStartAt }], new Date())).get(String(id));
    const owedAmount = owed && owed.amount > 0 ? owed.amount : 0;
    const heldCount = owed?.heldCount ?? 0;
    const owedConfirmed = req.query.confirmOwed === 'true' || req.body?.confirmOwed === true;
    if ((owedAmount > 0 || heldCount > 0) && !owedConfirmed) {
        const parts = [
            owedAmount > 0 ? `$${owedAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} from SuprahPay card payments` : '',
            heldCount > 0 ? `${heldCount} payment${heldCount === 1 ? '' : 's'} on hold for a card dispute` : '',
        ].filter(Boolean);
        res.status(409).json({
            success: false,
            message: `Suprah still owes ${org.name} ${parts.join(', plus ')}. Send their payout first in Admin, SuprahPay. To delete anyway, send the request again with confirmOwed=true; that money then has to be paid to them by hand in Stripe.`,
            data: { owedAmount, heldCount },
        });
        return;
    }

    const affectedUserIds = await User.find({
        $or: [
            { organizationId: id },
            { dispatcherOrganizationIds: id },
            { financeOrganizationIds: id },
        ],
    }).distinct('_id');

    // Unassigned Draft/Posted loads leave the public board with the org.
    const boardLoads: any[] = await Load.find({
        organizationId: id,
        status: { $in: ['Draft', 'Posted'] },
        $or: [{ assignedDriverId: null }, { assignedDriverId: { $exists: false } }],
    })
        .select('_id driverRequests')
        .lean();
    if (boardLoads.length > 0) {
        await Load.deleteMany({
            _id: { $in: boardLoads.map((load) => load._id) },
            status: { $in: ['Draft', 'Posted'] },
            $or: [{ assignedDriverId: null }, { assignedDriverId: { $exists: false } }],
        });
    }

    await Organization.findByIdAndDelete(id);
    invalidateActiveOrganizations();
    if (owedAmount > 0 || heldCount > 0) {
        logger.warn({ orgId: id, owedAmount, heldCount }, 'Dealership deleted while SuprahPay still owed it money');
        AuditLog.create({
            entityType: 'Organization',
            entityId: String(id),
            organizationId: String(id),
            action: 'DELETE',
            reason: 'Dealership deleted while SuprahPay still owed it money: pay it by hand in Stripe',
            performedBy: req.user?._id ? String(req.user._id) : undefined,
            changes: { organizationName: org.name, owedAmount, heldCount },
        }).catch((error: unknown) => {
            logger.error({ error, orgId: id }, 'Non-fatal: failed to record the SuprahPay amount owed to a deleted dealership');
        });
    }

    // Drivers with a pending request on a removed load must see it disappear.
    const io = getSocketIO();
    if (io && boardLoads.length > 0) {
        const requesterIds = new Set<string>();
        for (const load of boardLoads) {
            for (const request of Array.isArray(load.driverRequests) ? load.driverRequests : []) {
                const driverId = String(request?.driverId ?? '').trim();
                if (driverId) requesterIds.add(driverId);
            }
        }
        for (const driverId of requesterIds) {
            io.to(`user:${driverId}`).emit('driver:loads_updated', { reason: 'organization_deleted' });
            io.to(`user:${driverId}`).emit('driver:load_request_updated', { reason: 'organization_deleted' });
        }
    }

    await activityService.createActivity({
        userId: (req.user?._id as any).toString(),
        organizationId: id,
        type: 'other',
        title: 'Organization Deleted',
        description: `Organization ${org.name} was removed from the system`
    });

    logger.warn({ orgId: id, performedBy: req.user?._id }, 'Organization deleted');

    // Detach all members
    await User.updateMany(
        { organizationId: id },
        {
            $unset: { organizationId: 1, organizationRole: 1 },
            $pull: { dispatcherOrganizationIds: id, financeOrganizationIds: id, oneRoomAccess: { organizationId: id } },
        }
    );

    // A user can be associated with more than one organization while only one
    // organizationId is active. Remove this deleted org from the scoped
    // Dispatcher capability even when it is not the user's current org.
    await User.updateMany(
        { dispatcherOrganizationIds: id },
        { $pull: { dispatcherOrganizationIds: id } }
    );
    await User.updateMany(
        { financeOrganizationIds: id },
        { $pull: { financeOrganizationIds: id } }
    );

    affectedUserIds.forEach((userId: any) => {
        invalidateUserCache(String(userId));
        disconnectUserSockets(userId);
    });

    res.status(200).json({
        success: true,
        message: 'Organization deleted',
    });
});

export const getMembers = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const sortBy = (req.query.sortBy as string) || 'createdAt';
    const sortOrder = (req.query.sortOrder as string) === 'asc' ? 1 : -1;

    // Check if the current context matches the requested ID (or super_admin)
    if (req.orgId !== id && req.user?.role !== 'super_admin') {
        res.status(403).json({
            success: false,
            message: 'Unauthorized',
        });
        return;
    }

    const skip = (page - 1) * limit;

    const [members, total] = await Promise.all([
        User.find({ organizationId: id })
            .select('name email avatar role organizationRole dispatcherOrganizationIds financeOrganizationIds oneRoomAccess createdAt')
            .sort({ [sortBy]: sortOrder })
            .skip(skip)
            .limit(limit),
        User.countDocuments({ organizationId: id })
    ]);

    // Ensure global admins are displayed as organization admins
    const results = members.map(m => {
        const member: any = m.toObject();
        if (member.role === 'admin' || member.role === 'super_admin') {
            member.organizationRole = 'admin';
        }

        const dispatcherOrganizationIds = Array.isArray(member.dispatcherOrganizationIds)
            ? member.dispatcherOrganizationIds
            : [];
        member.isDispatcher = dispatcherOrganizationIds.some(
            (organizationId: any) => String(organizationId) === String(id),
        );
        delete member.dispatcherOrganizationIds;

        // Admins always have Finance access; staff only when given it here.
        const financeOrganizationIds = Array.isArray(member.financeOrganizationIds)
            ? member.financeOrganizationIds
            : [];
        member.hasFinanceAccess = member.organizationRole === 'admin' || financeOrganizationIds.some(
            (organizationId: any) => String(organizationId) === String(id),
        );
        delete member.financeOrganizationIds;
        member.oneRoomAccess = manualOneRoomAccess(member.oneRoomAccess, id);
        return member;
    });

    res.status(200).json({
        success: true,
        data: results,
        pagination: {
            total,
            page,
            limit,
            pages: Math.ceil(total / limit)
        }
    });
});

export const removeMember = asyncHandler(async (req: Request, res: Response) => {
    const { id, userId } = req.params;

    const org = await Organization.findById(id);
    if (!org) {
        res.status(404).json({
            success: false,
            message: 'Organization not found',
        });
        return;
    }

    // Only admin/owner of THIS org (or a platform super admin) can remove
    const isOwner = req.user?._id && org.ownerId.toString() === req.user._id.toString();
    const isAdmin = req.orgRole === 'admin' && req.orgId === id;
    const isSuperAdmin = req.user?.role === 'super_admin';

    if (!isOwner && !isAdmin && !isSuperAdmin) {
        res.status(403).json({
            success: false,
            message: 'Unauthorized',
        });
        return;
    }

    // Cannot remove owner
    if (org.ownerId.toString() === userId) {
        res.status(400).json({
            success: false,
            message: 'Cannot remove the owner of the organization',
        });
        return;
    }

    // Target must actually belong to this org — otherwise an admin of org A could
    // de-org an arbitrary user from org B just by passing their id here.
    const targetBelongsToOrg = await User.exists({ _id: userId, organizationId: id });
    if (!targetBelongsToOrg) {
        res.status(404).json({
            success: false,
            message: 'User is not a member of this organization',
        });
        return;
    }

    // The shared removal steps (2026-11-12): also used when an admin
    // approves a staff member's account deletion request.
    const { transferredLoads } = await removeMemberFromOrganization({ orgId: id, userId, actingUserId: req.user?._id });

    await activityService.createActivity({
        userId: (req.user?._id as any).toString(),
        organizationId: id,
        type: 'other',
        title: 'Member Removed',
        description: 'Team member was removed from the organization',
        metadata: { removedUserId: userId }
    });

    logger.info({ orgId: id, removedUserId: userId }, 'Member removed from organization');

    const removedUser = await User.findById(userId);
    if (removedUser?.email) revokeTrayDevicesForEmail(removedUser.email, id, 'org_membership_removed').catch(() => {});
    if (removedUser) {
        safeCreateNotification({ userId: removedUser._id.toString(), organizationId: id, type: 'team_member_left', title: 'Removed from Organization', message: `You have been removed from ${org.name}.` });
    }
    notifyOrgAdmins(id, 'team_member_left', 'Member Removed', `A member has been removed from the organization.`, { removedUserId: userId });

    if (transferredLoads.length > 0) {
        logger.info(
            { orgId: id, removedUserId: userId, newOwnerId: req.user?._id, loadIds: transferredLoads.map((load) => String(load._id)) },
            'Transferred responsible-dispatcher ownership after member removal',
        );
    }

    const transferredNumbers = transferredLoads.map((load) => load.loadNumber).filter(Boolean);
    res.status(200).json({
        success: true,
        message: transferredNumbers.length
            ? `Member removed. You are now the responsible dispatcher for ${transferredNumbers.length === 1 ? 'load' : 'loads'} ${transferredNumbers.join(', ')}.`
            : 'Member removed',
        transferredLoadNumbers: transferredNumbers,
    });
});


/**
 * PATCH /api/organizations/:id/members/:userId/dispatcher-access
 *
 * Grants or removes only the Transportation / Driver Review dispatcher
 * capability for this organization. It deliberately does not change the
 * user's global role or organizationRole, so unrelated module access keeps
 * using the existing employee/member authorization model.
 */
export const updateMemberDispatcherAccess = asyncHandler(async (req: Request, res: Response) => {
    const { id, userId } = req.params;
    const enabled = req.body?.enabled;

    if (typeof enabled !== 'boolean') {
        throw new ApiError(400, 'enabled must be a boolean');
    }

    const org = await Organization.findById(id);
    if (!org) {
        throw new ApiError(404, 'Organization not found');
    }

    const isOwner = req.user?._id && org.ownerId.toString() === req.user._id.toString();
    const isAdmin = req.orgRole === 'admin' && req.orgId === id;
    const isSuperAdmin = req.user?.role === 'super_admin';
    if (!isOwner && !isAdmin && !isSuperAdmin) {
        throw new ApiError(403, 'Only the owner or admins can manage Dispatcher access');
    }

    if (org.ownerId.toString() === userId) {
        throw new ApiError(400, 'The organization owner already has administrative Driver Review access');
    }

    // Match the same active membership source used by getMembers. Do not allow
    // an admin to grant a capability to a user outside this organization.
    const target = await User.findOne({ _id: userId, organizationId: id });
    if (!target) {
        throw new ApiError(404, 'User is not a member of this organization');
    }

    if (target.role !== 'employee') {
        throw new ApiError(400, 'Dispatcher access can only be assigned to an employee member');
    }

    const currentlyEnabled = Array.isArray((target as any).dispatcherOrganizationIds) &&
        (target as any).dispatcherOrganizationIds.some(
            (organizationId: any) => String(organizationId) === String(id),
        );

    if (enabled !== currentlyEnabled) {
        if (enabled) {
            await User.updateOne(
                { _id: target._id },
                { $addToSet: { dispatcherOrganizationIds: id } },
            );
        } else {
            await User.updateOne(
                { _id: target._id },
                { $pull: { dispatcherOrganizationIds: id } },
            );
        }
        invalidateUserCache(target._id.toString());

        try {
            await activityService.createActivity({
                userId: (req.user?._id as any).toString(),
                organizationId: id,
                type: 'settings_change',
                title: enabled ? 'Dispatcher Access Granted' : 'Dispatcher Access Removed',
                description: `${target.name || target.email} ${enabled ? 'was granted Transportation Dispatcher access' : 'had Transportation Dispatcher access removed'}`,
                metadata: {
                    targetUserId: target._id.toString(),
                    dispatcherAccess: enabled,
                },
            });
        } catch (error) {
            logger.error(
                { error, orgId: id, targetUserId: target._id },
                'Non-fatal: failed to log Dispatcher access activity',
            );
        }

        await safeCreateNotification({
            userId: target._id.toString(),
            organizationId: id,
            type: 'admin_broadcast',
            title: enabled ? 'Dispatcher Access Granted' : 'Dispatcher Access Updated',
            message: enabled
                ? `You now have Dispatcher access for Transportation in ${org.name}. Your other organization permissions are unchanged.`
                : `Your Dispatcher access for Transportation in ${org.name} was removed. Your other organization permissions are unchanged.`,
            metadata: { dispatcherAccess: enabled },
        });
    }

    logger.info(
        { orgId: id, targetUserId: target._id, dispatcherAccess: enabled },
        'Organization member Dispatcher access updated',
    );

    res.status(200).json({
        success: true,
        data: {
            userId: target._id,
            organizationRole: target.organizationRole,
            isDispatcher: enabled,
        },
        message: enabled ? 'Dispatcher access granted' : 'Dispatcher access removed',
    });
});

/**
 * PATCH /api/organizations/:id/members/:userId/finance-access
 *
 * Gives or removes Finance access (2026-11-21): the staff member can send
 * payment requests and invoices, edit, cancel and refund payments in this
 * dealership. It changes nothing else about the member. Admins always have it.
 */
export const updateMemberFinanceAccess = asyncHandler(async (req: Request, res: Response) => {
    const { id, userId } = req.params;
    const enabled = req.body?.enabled;

    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(userId)) {
        throw new ApiError(400, "That member couldn't be found.");
    }
    if (typeof enabled !== 'boolean') {
        throw new ApiError(400, 'Choose whether Finance access is on or off.');
    }

    const org = await Organization.findById(id).select('name ownerId');
    if (!org) {
        throw new ApiError(404, 'Organization not found');
    }

    const isOwner = !!req.user?._id && !!org.ownerId && org.ownerId.toString() === req.user._id.toString();
    const isAdmin = req.orgRole === 'admin' && req.orgId === id;
    const isSuperAdmin = req.user?.role === 'super_admin';
    if (!isOwner && !isAdmin && !isSuperAdmin) {
        throw new ApiError(403, 'Only the owner or admins can manage Finance access');
    }

    // Only a current member of this dealership, and only staff: admins already have it.
    const target = await User.findOne({ _id: userId, organizationId: id }).select('name email role organizationRole financeOrganizationIds');
    if (!target) {
        throw new ApiError(404, 'User is not a member of this organization');
    }
    if (target.role !== 'employee' || (target as any).organizationRole === 'admin') {
        throw new ApiError(400, 'Admins already have Finance access. It can only be given to staff members.');
    }

    const currentlyEnabled = Array.isArray((target as any).financeOrganizationIds) &&
        (target as any).financeOrganizationIds.some((organizationId: any) => String(organizationId) === String(id));

    if (enabled !== currentlyEnabled) {
        await User.updateOne(
            { _id: target._id, organizationId: id },
            enabled ? { $addToSet: { financeOrganizationIds: id } } : { $pull: { financeOrganizationIds: id } },
        );
        invalidateUserCache(target._id.toString());

        activityService.createActivity({
            userId: (req.user?._id as any).toString(),
            organizationId: id,
            type: 'settings_change',
            title: enabled ? 'Finance Access Granted' : 'Finance Access Removed',
            description: `${target.name || 'A staff member'} ${enabled ? 'was given Finance access' : 'had Finance access removed'}`,
            metadata: { targetUserId: target._id.toString(), financeAccess: enabled },
        }).catch((error: unknown) => {
            logger.error({ error, orgId: id, targetUserId: target._id }, 'Non-fatal: failed to log Finance access activity');
        });

        await safeCreateNotification({
            userId: target._id.toString(),
            organizationId: id,
            type: 'admin_broadcast',
            title: enabled ? 'Finance Access Granted' : 'Finance Access Removed',
            message: enabled
                ? `You can now send payment requests and invoices, cancel and refund payments in SuprahPay for ${org.name}. Your other permissions are unchanged.`
                : `Your Finance access in SuprahPay for ${org.name} was removed. You can still view payments. Your other permissions are unchanged.`,
            metadata: { financeAccess: enabled, route: '/billing' },
        });
    }

    logger.info({ orgId: id, targetUserId: target._id, financeAccess: enabled }, 'Organization member Finance access updated');

    res.status(200).json({
        success: true,
        data: { userId: target._id, organizationRole: (target as any).organizationRole, hasFinanceAccess: enabled },
        message: enabled ? 'Finance access given' : 'Finance access removed',
    });
});

/**
 * One Room access for one person (2026-12-04): give or remove a feature by
 * hand, or go back to what their role gives them. Same rules as Finance access.
 */
export const updateMemberOneRoomAccess = asyncHandler(async (req: Request, res: Response) => {
    const { id, userId } = req.params;
    const { feature, access } = req.body || {};

    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(userId)) {
        throw new ApiError(400, "That member couldn't be found.");
    }
    if (!ONE_ROOM_FEATURES.includes(feature) || !['role', 'allowed', 'removed'].includes(access)) {
        throw new ApiError(400, 'Choose a One Room feature and who can use it.');
    }

    const org = await Organization.findById(id).select('name ownerId');
    if (!org) {
        throw new ApiError(404, 'Organization not found');
    }

    const isOwner = !!req.user?._id && !!org.ownerId && org.ownerId.toString() === req.user._id.toString();
    const isAdmin = req.orgRole === 'admin' && req.orgId === id;
    if (!isOwner && !isAdmin && req.user?.role !== 'super_admin') {
        throw new ApiError(403, 'Only the owner or admins can manage One Room access');
    }

    const target = await User.findOne({ _id: userId, ...staffTeamQuery(id) }).select('name oneRoomAccess');
    if (!target) {
        throw new ApiError(404, "That person isn't on this dealership's staff.");
    }

    const [before] = await oneRoomPeople(id, userId);
    await User.updateOne({ _id: userId, organizationId: id }, { $pull: { oneRoomAccess: { organizationId: id, feature } } });
    if (access !== 'role') {
        await User.updateOne(
            { _id: userId, organizationId: id },
            { $push: { oneRoomAccess: { organizationId: id, feature, allowed: access === 'allowed' } } },
        );
    }
    invalidateUserCache(userId);
    const [after] = await oneRoomPeople(id, userId);

    const had = Boolean(before?.features.includes(feature));
    const has = Boolean(after?.features.includes(feature));
    if (had !== has) {
        const name = ONE_ROOM_FEATURE_NAMES[feature as OneRoomFeature];
        emitToUser(userId, 'one_room:changed', {});
        activityService.createActivity({
            userId: (req.user?._id as any).toString(),
            organizationId: id,
            type: 'settings_change',
            title: has ? 'One Room Access Granted' : 'One Room Access Removed',
            description: `${target.name || 'A staff member'} ${has ? 'was given' : 'no longer has'} ${name} in One Room`,
            metadata: { targetUserId: userId, feature, access },
        }).catch((error: unknown) => {
            logger.error({ error, orgId: id, targetUserId: userId }, 'Non-fatal: failed to log One Room access activity');
        });
        await safeCreateNotification({
            userId,
            organizationId: id,
            type: 'admin_broadcast',
            title: has ? 'One Room Access Granted' : 'One Room Access Removed',
            message: has
                ? `You can now use ${name} in One Room for ${org.name}. Your other permissions are unchanged.`
                : `Your access to ${name} in One Room for ${org.name} was removed. Your other permissions are unchanged.`,
            metadata: { feature, access, ...(after ? { route: '/crm/one-room' } : {}) },
        });
    }

    res.status(200).json({ success: true, data: { userId, feature, access }, message: 'One Room access updated' });
});

export default {
    listPublicOrganizations,
    createOrganization,
    getOrganization,
    updateOrganization,
    updateOwnOrganizationSubscription,
    deleteOrganization,
    getMembers,
    removeMember,
    updateMemberDispatcherAccess,
    updateMemberFinanceAccess,
};