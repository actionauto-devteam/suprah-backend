import type { Request } from 'express';
import mongoose from 'mongoose';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import { safetyError, APP_SAFETY_ERROR } from '../utils/appSafetyErrors';

export type SafetyRole = 'staff' | 'driver' | 'customer' | 'visitor';

export interface SafetyActor {
  organizationId: string;
  actorKind: 'user' | 'crm';
  actorId: string;
  userId?: string;
  crmUserId?: string;
  role: SafetyRole;
  isAdmin: boolean;
  label?: string;
}

function roleFromUser(user: { role?: string }): SafetyRole {
  if (user.role === 'driver') return 'driver';
  if (user.role === 'customer') return 'customer';
  return 'staff';
}

function isOrgAdminUser(user: { role?: string; organizationRole?: string }): boolean {
  return user.role === 'admin' || user.role === 'super_admin' || user.organizationRole === 'admin';
}

function isCrmAdmin(crmUser: { role?: string }): boolean {
  const role = String(crmUser.role || '').toLowerCase();
  return role === 'admin' || role === 'manager' || role === 'owner' || role === 'super_admin';
}

export async function resolveSafetyActor(req: Request): Promise<SafetyActor> {
  const orgId = String(req.orgId || '');
  if (!orgId) {
    throw safetyError(403, 'Your account is not linked to an organization.', APP_SAFETY_ERROR.FORBIDDEN);
  }

  if (req.user?._id) {
    const user = req.user as any;
    const crm = await CrmUser.findOne({
      email: String(user.email || '').toLowerCase(),
      organizationId: orgId,
    }).select('_id role fullName').lean();
    return {
      organizationId: orgId,
      actorKind: 'user',
      actorId: String(user._id),
      userId: String(user._id),
      crmUserId: crm?._id ? String(crm._id) : undefined,
      role: roleFromUser(user),
      isAdmin: isOrgAdminUser(user) || (crm ? isCrmAdmin(crm) : false),
      label: user.name,
    };
  }

  if (req.crmUser?._id) {
    const crm = req.crmUser as any;
    const linked = crm.email
      ? await User.findOne({
          email: String(crm.email).toLowerCase(),
          organizationId: orgId,
        }).select('_id role organizationRole name').lean()
      : null;
    return {
      organizationId: orgId,
      actorKind: 'crm',
      actorId: String(crm._id),
      userId: linked?._id ? String(linked._id) : undefined,
      crmUserId: String(crm._id),
      role: 'staff',
      isAdmin: isCrmAdmin(crm) || (linked ? isOrgAdminUser(linked as any) : false),
      label: crm.fullName,
    };
  }

  throw safetyError(401, 'Please sign in to continue.', APP_SAFETY_ERROR.FORBIDDEN);
}

export function actorIdSet(actor: { userId?: string; crmUserId?: string; actorId?: string }): string[] {
  return [...new Set([actor.userId, actor.crmUserId, actor.actorId].filter(Boolean) as string[])];
}

export async function resolveTargetPerson(
  organizationId: string,
  targetId: string,
): Promise<{ actorId: string; userId?: string; crmUserId?: string; label?: string }> {
  if (!mongoose.isValidObjectId(targetId)) {
    throw safetyError(400, 'Choose a valid person to block.', APP_SAFETY_ERROR.VALIDATION);
  }

  const user = await User.findOne({ _id: targetId, organizationId }).select('_id name email').lean();
  if (user) {
    const crm = user.email
      ? await CrmUser.findOne({ email: String(user.email).toLowerCase(), organizationId }).select('_id fullName').lean()
      : null;
    return {
      actorId: String(user._id),
      userId: String(user._id),
      crmUserId: crm?._id ? String(crm._id) : undefined,
      label: user.name,
    };
  }

  const crm = await CrmUser.findOne({ _id: targetId, organizationId }).select('_id fullName email').lean();
  if (crm) {
    const linked = crm.email
      ? await User.findOne({ email: String(crm.email).toLowerCase(), organizationId }).select('_id name').lean()
      : null;
    return {
      actorId: String(crm._id),
      userId: linked?._id ? String(linked._id) : undefined,
      crmUserId: String(crm._id),
      label: crm.fullName,
    };
  }

  throw safetyError(404, 'That person is not in your organization.', APP_SAFETY_ERROR.NOT_FOUND);
}

export function requireAdminActor(actor: SafetyActor): void {
  if (!actor.isAdmin) {
    throw safetyError(403, 'Only organization admins can review reports.', APP_SAFETY_ERROR.FORBIDDEN);
  }
}
