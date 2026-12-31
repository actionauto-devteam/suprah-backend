import { Request } from 'express';
import mongoose from 'mongoose';
import CrmUser, { ICrmUser } from '../../models/CrmUser.model';
import EmployeeDocumentAssignment, { IEmployeeDocumentAssignment } from '../../models/EmployeeDocumentAssignment.model';
import StaffCallPhone from '../../models/StaffCallPhone.model';
import User from '../../models/User.model';
import { ApiError } from '../../utils/ApiError';
import { isHrManagerOrAdmin, isDealershipOwnerOrAdmin } from './access';
import { notifyEmployeeDocument } from './notify';
import {
  decryptPublicToken,
  encryptPublicToken,
  generatePublicToken,
  hashPublicToken,
  isPublicTokenExpired,
  managerApprovalUrlForToken,
  publicTokenExpiry,
} from './publicToken';
import {
  buildManagerApprovalSmsBody,
  normalizeRecipientPhone,
  sendOnboardingDocumentSms,
} from './sms';
import Organization from '../../models/Organization.model';

export async function resolveStaffPhone(user: { _id?: unknown; email?: string; organizationId?: unknown }): Promise<string | undefined> {
  const orgId = user.organizationId ? String(user.organizationId) : '';
  if (user._id && orgId) {
    const staffPhone = await StaffCallPhone.findOne({
      organizationId: orgId,
      userId: String(user._id),
    }).select('phone').lean();
    const fromStaff = normalizeRecipientPhone(staffPhone?.phone);
    if (fromStaff) return fromStaff;
  }
  if (user.email) {
    const email = String(user.email).toLowerCase();
    const main = await User.findOne({
      email,
      ...(orgId ? { organizationId: orgId } : {}),
    }).select('phone').lean<{ phone?: string } | null>()
      || await User.findOne({ email }).select('phone').lean<{ phone?: string } | null>();
    const fromUser = normalizeRecipientPhone(main?.phone);
    if (fromUser) return fromUser;
  }
  return undefined;
}

export async function resolveApprovingManager(
  organizationId: string,
  managerId: unknown,
  phoneOverride?: unknown,
) {
  if (!managerId || !mongoose.isValidObjectId(String(managerId))) {
    throw new ApiError(400, 'Choose the manager who will approve this packet.');
  }
  const manager = await CrmUser.findOne({
    _id: managerId,
    organizationId,
    isActive: true,
    isOffboarded: { $ne: true },
  });
  if (!manager) throw new ApiError(400, 'The approving manager must be an active person in this dealership.');
  if (!['manager', 'admin'].includes(manager.role)) {
    throw new ApiError(400, 'The approving manager must be a manager or admin.');
  }
  const phone = normalizeRecipientPhone(phoneOverride) || await resolveStaffPhone(manager);
  return { manager, phone };
}

export async function issueManagerApprovalToken(assignment: IEmployeeDocumentAssignment, expiresInDays = 14) {
  const existing = assignment.managerApprovalTokenEncrypted && !isPublicTokenExpired(assignment.managerApprovalTokenExpiresAt)
    ? await decryptPublicToken(assignment.managerApprovalTokenEncrypted)
    : null;
  if (existing) return existing;
  const token = generatePublicToken();
  assignment.managerApprovalTokenHash = hashPublicToken(token);
  assignment.managerApprovalTokenEncrypted = await encryptPublicToken(token);
  assignment.managerApprovalTokenExpiresAt = publicTokenExpiry(expiresInDays);
  await assignment.save();
  return token;
}

export async function sendManagerApprovalSms(assignment: IEmployeeDocumentAssignment) {
  if (!assignment.approvingManagerId) {
    assignment.managerApprovalSms = {
      status: 'failed',
      sendCount: assignment.managerApprovalSms?.sendCount || 0,
      lastError: 'No approving manager is assigned.',
    };
    await assignment.save();
    return assignment.managerApprovalSms;
  }
  const token = await issueManagerApprovalToken(assignment);
  const approvalUrl = managerApprovalUrlForToken(token);
  if (!assignment.approvingManagerPhone && assignment.approvingManagerId) {
    const manager = await CrmUser.findById(assignment.approvingManagerId);
    if (manager) assignment.approvingManagerPhone = await resolveStaffPhone(manager);
  }
  const phone = normalizeRecipientPhone(assignment.approvingManagerPhone);
  if (!phone) {
    assignment.managerApprovalSms = {
      status: 'failed',
      sendCount: assignment.managerApprovalSms?.sendCount || 0,
      lastError: 'The approving manager does not have a phone number on file.',
    };
    await assignment.save();
    await notifyEmployeeDocument(
      String(assignment.approvingManagerId),
      String(assignment.organizationId),
      'employee_document_manager_approval',
      'Manager Approval needed',
      `${assignment.recipientName || assignment.employeeName} finished their onboarding packet and needs Manager Approval.`,
      String(assignment._id),
    );
    return assignment.managerApprovalSms;
  }

  const org = await Organization.findById(assignment.organizationId).select('name').lean();
  const body = buildManagerApprovalSmsBody({
    managerName: assignment.approvingManagerName || 'there',
    employeeName: assignment.recipientName || assignment.employeeName,
    dealershipName: org?.name || 'Your dealership',
    approvalUrl,
  });
  const smsResult = await sendOnboardingDocumentSms({
    organizationId: String(assignment.organizationId),
    toPhone: phone,
    body,
  });
  assignment.managerApprovalSms = {
    status: smsResult.status,
    lastSentAt: smsResult.sent ? new Date() : assignment.managerApprovalSms?.lastSentAt,
    sendCount: (assignment.managerApprovalSms?.sendCount || 0) + (smsResult.sent ? 1 : 0),
    lastError: smsResult.sent ? undefined : smsResult.error,
    providerMessageId: smsResult.providerMessageId,
    toPhone: phone,
  };
  assignment.markModified('managerApprovalSms');
  await assignment.save();
  await notifyEmployeeDocument(
    String(assignment.approvingManagerId),
    String(assignment.organizationId),
    'employee_document_manager_approval',
    'Manager Approval needed',
    `${assignment.recipientName || assignment.employeeName} finished their onboarding packet and needs Manager Approval.`,
    String(assignment._id),
  );
  return assignment.managerApprovalSms;
}

export async function loadByManagerApprovalToken(token: string) {
  const raw = String(token || '').trim();
  if (!raw) throw new ApiError(404, 'This Manager Approval link is invalid.');
  const assignment = await EmployeeDocumentAssignment.findOne({ managerApprovalTokenHash: hashPublicToken(raw) });
  if (!assignment) throw new ApiError(404, 'This Manager Approval link is invalid.');
  if (assignment.status === 'voided') throw new ApiError(410, 'This document was voided and can no longer be approved.');
  if (isPublicTokenExpired(assignment.managerApprovalTokenExpiresAt)) {
    throw new ApiError(410, 'This Manager Approval link has expired. Ask HR to send a new one.');
  }
  return assignment;
}

export async function actorCanApproveAssignment(
  actor: ICrmUser,
  assignment: IEmployeeDocumentAssignment,
  canManage: boolean,
) {
  if (assignment.approvingManagerId) {
    if (String(assignment.approvingManagerId) === String(actor._id)) return true;
    if (isHrManagerOrAdmin(actor)) return true;
    return isDealershipOwnerOrAdmin(actor);
  }
  return canManage;
}

export function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || '';
}
