import mongoose from 'mongoose';
import Organization from '../../models/Organization.model';
import EmployeeDocumentAssignment, { IEmployeeDocumentAssignment } from '../../models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate, { IEmployeeDocumentTemplate } from '../../models/EmployeeDocumentTemplate.model';
import { ApiError } from '../../utils/ApiError';

export interface DealershipScope {
  organizationId: string;
  dealershipId: string;
  ownerId?: string;
}

export async function resolveDealershipScope(organizationId: string): Promise<DealershipScope> {
  const orgId = String(organizationId);
  const org = mongoose.isValidObjectId(orgId)
    ? await Organization.findById(orgId).select('ownerId').lean()
    : null;
  return {
    organizationId: orgId,
    dealershipId: orgId,
    ownerId: org?.ownerId ? String(org.ownerId) : undefined,
  };
}

export function dealershipScopeFilter(scope: DealershipScope): Record<string, unknown> {
  const tenantMatch = {
    $or: [
      { organizationId: scope.organizationId },
      { dealershipId: scope.dealershipId },
    ],
  };
  if (!scope.ownerId) return tenantMatch;
  return {
    $and: [
      tenantMatch,
      {
        $or: [
          { ownerId: scope.ownerId },
          { ownerId: { $exists: false } },
          { ownerId: null },
        ],
      },
    ],
  };
}

export function recordBelongsToScope(
  record: { organizationId?: unknown; dealershipId?: unknown; ownerId?: unknown },
  scope: DealershipScope,
): boolean {
  const orgId = record.organizationId ? String(record.organizationId) : '';
  const dealershipId = record.dealershipId ? String(record.dealershipId) : '';
  const tenantOk = orgId === scope.organizationId
    || dealershipId === scope.dealershipId
    || (!orgId && !dealershipId);
  if (!tenantOk) return false;
  if (scope.ownerId && record.ownerId && String(record.ownerId) !== scope.ownerId) return false;
  return true;
}

export function storageKeyInScope(key: string | undefined, scope: DealershipScope): boolean {
  if (!key) return false;
  const prefixes = [
    `employee-docs/${scope.dealershipId}/`,
    `employee-docs/${scope.organizationId}/`,
    `/uploads/employee-docs/${scope.dealershipId}/`,
    `/uploads/employee-docs/${scope.organizationId}/`,
  ];
  if (scope.ownerId) {
    prefixes.push(`employee-docs/${scope.ownerId}/`, `/uploads/employee-docs/${scope.ownerId}/`);
  }
  return prefixes.some((prefix) => key.startsWith(prefix));
}

export async function backfillTemplateScope(
  template: IEmployeeDocumentTemplate,
  scope: DealershipScope,
): Promise<IEmployeeDocumentTemplate> {
  let dirty = false;
  if (!template.organizationId) {
    template.organizationId = new mongoose.Types.ObjectId(scope.organizationId);
    dirty = true;
  }
  if (!template.dealershipId) {
    template.dealershipId = new mongoose.Types.ObjectId(scope.dealershipId);
    dirty = true;
  }
  if (!template.ownerId && scope.ownerId) {
    template.ownerId = new mongoose.Types.ObjectId(scope.ownerId);
    dirty = true;
  }
  if (!Array.isArray(template.defaultReviewerIds)) {
    template.defaultReviewerIds = [];
    dirty = true;
  }
  if (dirty) await template.save();
  return template;
}

export async function backfillAssignmentScope(
  assignment: IEmployeeDocumentAssignment,
  scope: DealershipScope,
): Promise<IEmployeeDocumentAssignment> {
  let dirty = false;
  if (!assignment.organizationId) {
    assignment.organizationId = new mongoose.Types.ObjectId(scope.organizationId);
    dirty = true;
  }
  if (!assignment.dealershipId) {
    assignment.dealershipId = new mongoose.Types.ObjectId(scope.dealershipId);
    dirty = true;
  }
  if (!assignment.ownerId && scope.ownerId) {
    assignment.ownerId = new mongoose.Types.ObjectId(scope.ownerId);
    dirty = true;
  }
  if (!Array.isArray(assignment.authorizedReviewerIds)) {
    assignment.authorizedReviewerIds = assignment.assignedBy ? [assignment.assignedBy] : [];
    dirty = true;
  }
  if (!assignment.recipientType) {
    assignment.recipientType = 'employee';
    dirty = true;
  }
  if (!assignment.recipientName && assignment.employeeName) {
    assignment.recipientName = assignment.employeeName;
    dirty = true;
  }
  if (!assignment.recipientEmail && assignment.employeeEmail) {
    assignment.recipientEmail = assignment.employeeEmail;
    dirty = true;
  }
  if (!assignment.employeeUserId && assignment.employeeId) {
    assignment.employeeUserId = assignment.employeeId;
    dirty = true;
  }
  if (!assignment.smsDelivery) {
    assignment.smsDelivery = { status: 'not_sent', sendCount: 0 };
    dirty = true;
  }
  if (dirty) await assignment.save();
  return assignment;
}

export async function loadScopedTemplate(scope: DealershipScope, id: string): Promise<IEmployeeDocumentTemplate> {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid template id');
  const template = await EmployeeDocumentTemplate.findById(id);
  if (!template) throw new ApiError(404, 'Template not found');
  if (!recordBelongsToScope(template, scope)) {
    throw new ApiError(403, 'You cannot access documents from another dealership.');
  }
  return backfillTemplateScope(template, scope);
}

export async function loadScopedAssignment(scope: DealershipScope, id: string): Promise<IEmployeeDocumentAssignment> {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid assignment id');
  const assignment = await EmployeeDocumentAssignment.findById(id);
  if (!assignment) throw new ApiError(404, 'Assignment not found');
  if (!recordBelongsToScope(assignment, scope)) {
    throw new ApiError(403, 'You cannot access documents from another dealership.');
  }
  return backfillAssignmentScope(assignment, scope);
}
