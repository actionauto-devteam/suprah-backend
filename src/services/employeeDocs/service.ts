import { Request } from 'express';
import mongoose from 'mongoose';
import CrmUser, { ICrmUser } from '../../models/CrmUser.model';
import EmployeeDocumentAssignment, { IEmployeeDocumentAssignment } from '../../models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate, { IEmployeeDocumentTemplate } from '../../models/EmployeeDocumentTemplate.model';
import EmployeeOnboardingChecklist from '../../models/EmployeeOnboardingChecklist.model';
import EmployeePersonnelRecord from '../../models/EmployeePersonnelRecord.model';
import { ApiError } from '../../utils/ApiError';
import {
  canAccessAssignment,
  canManageAssignment,
  hasFullDealershipDocumentAccess,
  isHrManagerOrAdmin,
  requireCrmUser,
  requireDealershipOwnerOrAdmin,
  requireFullDealershipDocumentAccess,
  requireHrManagerOrAdmin,
} from './access';
import { autofillEmployerFields, packetNeedsI9Section2 } from './employerAutofill';
import { loadEmployerSettings, publicWorkLocations, resolveWorkLocation } from './employerSettings';
import { i9DueDateFromStart } from './i9Section2';
import { startOnboardingChecklist } from './onboardingCompletion';
import {
  applyLicenseFieldHints,
  decryptLicensePayload,
  encryptLicensePayload,
  isAllowedLicenseImage,
  licenseAutofill,
  licenseSummary,
  readLicenseCapture,
} from './licenseCapture';
import {
  actorCanApproveAssignment,
  resolveApprovingManager,
  sendManagerApprovalSms,
} from './managerApproval';
import { assignmentRequiresApproval, fileCompletedPacket } from './onboardingCompletion';
import { presentPacketFields } from './packetFields';
import { buildPacketLayout, policySectionsFromLayout } from './packetLayout';
import { applyTaxAnswers, i9Questionnaire, readTaxAnswers, taxQuestionnaire } from './taxQuestionnaire';
import { writeEmployeeDocAudit } from './audit';
import { canonicalFieldCatalog, labelExtractedFields } from './labeling';
import { notifyEmployeeDocument } from './notify';
import { decodeSignatureDataUrl, extractPdfFields } from './pdfExtract';
import { fillAndCertifyPdf } from './pdfFill';
import { ensureDefaultTemplates, seedDefaultTemplates } from './seed';
import {
  backfillTemplateScope,
  dealershipScopeFilter,
  loadScopedAssignment,
  loadScopedTemplate,
  resolveDealershipScope,
  storageKeyInScope,
  DealershipScope,
} from './scope';
import {
  assignmentStorageOwnerId,
  getEmployeeDocBuffer,
  getEmployeeDocStream,
  licenseImageKey,
  putEmployeeDocAtKey,
  sha256Hex,
  signatureObjectKey,
  signedPdfKey,
  templatePdfKey,
} from './storage';
import {
  AWAITING_COUNTERSIGN_STATUSES,
  EmployeeDocumentField,
  LOCKED_ASSIGNMENT_STATUSES,
  TARGET_AUDIENCES,
  TEMPLATE_CATEGORIES,
} from './types';
import {
  clampExpiresInDays,
  decryptPublicToken,
  DEFAULT_PUBLIC_TOKEN_DAYS,
  encryptPublicToken,
  generatePublicToken,
  hashPublicToken,
  isPublicTokenExpired,
  publicTokenExpiry,
  signingUrlForToken,
} from './publicToken';
import {
  buildOnboardingSmsBody,
  normalizeRecipientPhone,
  OnboardingSmsResult,
  sendOnboardingDocumentSms,
} from './sms';
import Organization from '../../models/Organization.model';
import crypto from 'crypto';
import {
  collectCanonicalValues,
  decryptAssignmentValues,
  formatSignedDate,
  missingRequiredFields,
  propagateCanonicalValues,
  sensitiveCanonicalKeys,
  splitAndEncryptValues,
  resolveIncomingFieldValues,
  stripRoleFieldWrites,
} from './values';
import {
  buildOnboardingEmail,
  EMAIL_CUSTOM_MESSAGE_MAX,
  EMAIL_SEND_COOLDOWN_MS,
  EMAIL_SEND_MAX_COUNT,
  normalizeRecipientEmail,
  OnboardingEmailResult,
  sendOnboardingDocumentEmail,
} from './email';

function orgIdOf(user: ICrmUser): string {
  return String(user.organizationId);
}

function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || '';
}

export function serializeTemplate(template: IEmployeeDocumentTemplate) {
  const obj = template.toObject();
  const fields = presentPacketFields(template.fields || []);
  const policySections = (template.policySections && template.policySections.length)
    ? template.policySections
    : (template.packetLayout ? policySectionsFromLayout(template.packetLayout as any) : []);
  return {
    ...obj,
    id: String(template._id),
    organizationId: String(template.organizationId),
    dealershipId: String(template.dealershipId || template.organizationId),
    ownerId: template.ownerId ? String(template.ownerId) : undefined,
    defaultReviewerIds: (template.defaultReviewerIds || []).map((id) => String(id)),
    fields,
    policySections,
    packetLayout: template.packetLayout,
    canonicalFields: canonicalFieldCatalog(fields),
    taxQuestionnaire: taxQuestionnaire(),
    i9Questionnaire: i9Questionnaire(),
    readAndAcknowledge: {
      policiesOnly: true,
      pages: template.packetLayout?.acknowledgePages || policySections.flatMap((section) => section.pages),
    },
  };
}

export function runtimePacketFields(template: IEmployeeDocumentTemplate) {
  return presentPacketFields(template.fields || []);
}

async function loadReviewerProfiles(ids: Array<mongoose.Types.ObjectId | string>) {
  const unique = [...new Set(ids.map((id) => String(id)).filter((id) => mongoose.isValidObjectId(id)))];
  if (!unique.length) return [] as Array<{ id: string; name: string; email: string }>;
  const users = await CrmUser.find({ _id: { $in: unique } }).select('fullName email');
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return unique.map((id) => {
    const user = byId.get(id);
    return { id, name: user?.fullName || '', email: user?.email || '' };
  });
}

export function isAwaitingCountersign(status: string): boolean {
  return (AWAITING_COUNTERSIGN_STATUSES as readonly string[]).includes(status);
}

export function isLockedAssignmentStatus(status: string): boolean {
  return (LOCKED_ASSIGNMENT_STATUSES as readonly string[]).includes(status);
}

function defaultSmsDelivery(assignment: IEmployeeDocumentAssignment) {
  return {
    status: assignment.smsDelivery?.status || 'not_sent',
    lastSentAt: assignment.smsDelivery?.lastSentAt,
    sendCount: assignment.smsDelivery?.sendCount || 0,
    lastError: assignment.smsDelivery?.lastError,
    providerMessageId: assignment.smsDelivery?.providerMessageId,
    toPhone: assignment.smsDelivery?.toPhone,
  };
}

export async function serializeAssignment(
  assignment: IEmployeeDocumentAssignment,
  options: { includeSensitive?: boolean; fields?: EmployeeDocumentField[]; maskSensitive?: boolean } = {},
) {
  const obj = assignment.toObject();
  delete obj.encryptedFieldValues;
  delete obj.employeeSignatureStorageKey;
  delete obj.managerSignatureStorageKey;
  delete obj.publicTokenHash;
  delete obj.publicTokenEncrypted;
  delete obj.managerApprovalTokenHash;
  delete obj.managerApprovalTokenEncrypted;
  delete obj.licenseEncrypted;
  delete obj.licenseImageStorageKey;
  delete obj.approvingManagerPhone;
  delete obj.i9ExaminerSignatureStorageKey;
  // Keep SSN and bank numbers out of API responses. Signed PDFs are built
  // server-side from stored field values, so HR download does not need these
  // keys on canonicalValues. The fill form still receives them on fieldValues
  // when includeSensitive is set for the person completing the packet.
  if (obj.canonicalValues && typeof obj.canonicalValues === 'object') {
    const canonical = { ...(obj.canonicalValues as Record<string, string>) };
    for (const key of sensitiveCanonicalKeys()) delete canonical[key];
    obj.canonicalValues = canonical;
  }
  const decrypted = options.fields
    ? decryptAssignmentValues(options.fields, assignment.fieldValues, assignment.encryptedFieldValues)
    : { ...(assignment.fieldValues || {}) };
  const values = options.includeSensitive
    ? decrypted
    : options.maskSensitive && options.fields
      ? {
        ...(assignment.fieldValues || {}),
        ...Object.fromEntries(
          options.fields
            .filter((field) => field.sensitive)
            .map((field) => [field.name, assignment.maskedSensitiveSummary?.[field.name] || '']),
        ),
      }
      : { ...(assignment.fieldValues || {}) };
  const authorizedReviewerIds = (assignment.authorizedReviewerIds || []).map((id) => String(id));
  const recipientName = assignment.recipientName || assignment.employeeName || '';
  const recipientEmail = assignment.recipientEmail || assignment.employeeEmail || '';
  return {
    ...obj,
    id: String(assignment._id),
    organizationId: String(assignment.organizationId),
    dealershipId: String(assignment.dealershipId || assignment.organizationId),
    ownerId: assignment.ownerId ? String(assignment.ownerId) : undefined,
    employeeId: assignment.employeeId ? String(assignment.employeeId) : undefined,
    employeeUserId: assignment.employeeUserId || assignment.employeeId
      ? String(assignment.employeeUserId || assignment.employeeId)
      : undefined,
    recipientType: assignment.recipientType || 'employee',
    recipientName,
    recipientPhone: assignment.recipientPhone,
    recipientEmail,
    packetGroupId: assignment.packetGroupId,
    openedAt: assignment.openedAt,
    smsDelivery: defaultSmsDelivery(assignment),
    emailDelivery: {
      status: assignment.emailDelivery?.status || 'not_sent',
      lastSentAt: assignment.emailDelivery?.lastSentAt,
      sendCount: assignment.emailDelivery?.sendCount || 0,
      lastError: assignment.emailDelivery?.lastError,
      toEmail: assignment.emailDelivery?.toEmail,
    },
    hasPublicLink: Boolean(assignment.publicTokenHash),
    publicTokenExpiresAt: assignment.publicTokenExpiresAt,
    authorizedReviewerIds,
    authorizedReviewers: await loadReviewerProfiles(authorizedReviewerIds),
    fieldValues: options.includeSensitive || options.maskSensitive ? values : assignment.fieldValues,
    values: options.includeSensitive ? values : undefined,
    requiresCountersign: assignment.requiresCountersign,
    requiresManagerApproval: assignment.requiresCountersign,
    approvingManagerId: assignment.approvingManagerId ? String(assignment.approvingManagerId) : undefined,
    approvingManagerName: assignment.approvingManagerName,
    managerApprovalSms: assignment.managerApprovalSms || { status: 'not_sent', sendCount: 0 },
    license: licenseSummary(decryptLicensePayload(assignment.licenseEncrypted)),
    licenseEntryMethod: assignment.licenseEntryMethod,
    taxAnswers: assignment.taxAnswers,
    employeeFileFiledAt: assignment.employeeFileFiledAt,
    onboardingChecklistId: assignment.onboardingChecklistId ? String(assignment.onboardingChecklistId) : undefined,
    managerApproval: assignment.managerCountersign,
    approvalLabel: 'Manager Approval',
    workLocationId: assignment.workLocationId,
    workLocationName: assignment.workLocationName,
    startDate: assignment.startDate,
    i9Section2DueDate: assignment.i9Section2DueDate,
    i9Section2Complete: Boolean(assignment.i9Section2),
    overdue: Boolean(
      assignment.dueDate
      && assignment.dueDate.getTime() < Date.now()
      && !['completed', 'voided'].includes(assignment.status),
    ),
  };
}

function slugify(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || `template-${Date.now()}`;
}

async function scopeFor(user: ICrmUser): Promise<DealershipScope> {
  return resolveDealershipScope(orgIdOf(user));
}

function parseIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((id) => String(id)).filter((id) => mongoose.isValidObjectId(id)))];
}

async function resolveSameDealershipReviewerIds(scope: DealershipScope, ids: string[]): Promise<mongoose.Types.ObjectId[]> {
  if (!ids.length) return [];
  const users = await CrmUser.find({
    _id: { $in: ids },
    organizationId: scope.organizationId,
    isActive: true,
  }).select('_id');
  if (users.length !== ids.length) {
    throw new ApiError(400, 'Reviewers must be active people in this dealership.');
  }
  return users.map((user) => user._id as mongoose.Types.ObjectId);
}

function mergeReviewerIds(...groups: Array<Array<mongoose.Types.ObjectId | string> | undefined>): mongoose.Types.ObjectId[] {
  const ids = new Set<string>();
  for (const group of groups) {
    for (const id of group || []) {
      if (id && mongoose.isValidObjectId(String(id))) ids.add(String(id));
    }
  }
  return [...ids].map((id) => new mongoose.Types.ObjectId(id));
}

async function actorAccess(user: ICrmUser) {
  const actor = requireCrmUser(user);
  const scope = await scopeFor(actor);
  const fullDealershipAccess = await hasFullDealershipDocumentAccess(actor);
  return { actor, scope, fullDealershipAccess };
}

async function loadTemplateForActor(user: ICrmUser, id: string) {
  const { actor, scope, fullDealershipAccess } = await actorAccess(user);
  const template = await loadScopedTemplate(scope, id);
  return { actor, scope, fullDealershipAccess, template };
}

async function loadAssignmentForActor(user: ICrmUser, id: string) {
  const { actor, scope, fullDealershipAccess } = await actorAccess(user);
  const assignment = await loadScopedAssignment(scope, id);
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (template) await backfillTemplateScope(template, scope);
  return { actor, scope, fullDealershipAccess, assignment, template };
}

function assertCanViewAssignment(
  actor: ICrmUser,
  assignment: IEmployeeDocumentAssignment,
  template: IEmployeeDocumentTemplate | null,
  fullDealershipAccess: boolean,
) {
  if (!canAccessAssignment(actor, assignment, {
    fullDealershipAccess,
    templateDefaultReviewerIds: template?.defaultReviewerIds || [],
  })) {
    throw new ApiError(403, 'You cannot view this assignment.');
  }
}

function assertCanManageAssignment(
  actor: ICrmUser,
  assignment: IEmployeeDocumentAssignment,
  template: IEmployeeDocumentTemplate | null,
  fullDealershipAccess: boolean,
) {
  if (!canManageAssignment(actor, assignment, {
    fullDealershipAccess,
    templateDefaultReviewerIds: template?.defaultReviewerIds || [],
  })) {
    throw new ApiError(403, 'You cannot manage this assignment.');
  }
}

function assertStorageKey(scope: DealershipScope, key: string | undefined, missingMessage: string) {
  if (!key) throw new ApiError(404, missingMessage);
  if (!storageKeyInScope(key, scope)) {
    throw new ApiError(403, 'You cannot access documents from another dealership.');
  }
  return key;
}

async function assignmentVisibilityFilter(
  actor: ICrmUser,
  scope: DealershipScope,
  fullDealershipAccess: boolean,
): Promise<Record<string, unknown>> {
  const tenant = dealershipScopeFilter(scope);
  if (fullDealershipAccess) return tenant;
  const reviewerTemplates = await EmployeeDocumentTemplate.find({
    ...dealershipScopeFilter(scope),
    defaultReviewerIds: actor._id,
  }).select('_id');
  return {
    $and: [
      tenant,
      {
        $or: [
          { employeeId: actor._id },
          { assignedBy: actor._id },
          { authorizedReviewerIds: actor._id },
          { templateId: { $in: reviewerTemplates.map((template) => template._id) } },
        ],
      },
    ],
  };
}

function prefillFor(user: ICrmUser) {
  const fullName = user.fullName || '';
  const parts = fullName.trim().split(/\s+/);
  return {
    fullName,
    firstName: parts[0] || '',
    lastName: parts.slice(1).join(' '),
    email: user.email || '',
    hireDate: user.hireDate || null,
    payrollLocation: user.payrollLocation || null,
    department: user.department || null,
  };
}

export async function listTemplates(user: ICrmUser) {
  const actor = await requireFullDealershipDocumentAccess(user);
  const scope = await scopeFor(actor);
  await ensureDefaultTemplates(orgIdOf(actor), String(actor._id));
  const templates = await EmployeeDocumentTemplate.find(dealershipScopeFilter(scope)).sort({ title: 1 });
  for (const template of templates) await backfillTemplateScope(template, scope);
  return templates.map(serializeTemplate);
}

export async function seedTemplates(user: ICrmUser) {
  const actor = await requireFullDealershipDocumentAccess(user);
  const scope = await scopeFor(actor);
  const result = await seedDefaultTemplates(orgIdOf(actor), String(actor._id));
  const templates = await EmployeeDocumentTemplate.find(dealershipScopeFilter(scope)).sort({ title: 1 });
  return { createdCount: result.created.length, templates: templates.map(serializeTemplate) };
}

export async function createTemplate(user: ICrmUser, file: Express.Multer.File | undefined, body: Record<string, any>) {
  const actor = await requireFullDealershipDocumentAccess(user);
  const scope = await scopeFor(actor);
  if (!file?.buffer) throw new ApiError(400, 'Upload a fillable PDF as multipart field "file".');
  if (file.mimetype !== 'application/pdf' && !file.originalname.toLowerCase().endsWith('.pdf')) {
    throw new ApiError(400, 'Only PDF templates can be uploaded.');
  }
  const extracted = await extractPdfFields(file.buffer);
  if (!extracted.fields.length) throw new ApiError(400, 'The PDF does not contain fillable AcroForm fields.');
  const title = String(body.title || file.originalname.replace(/\.pdf$/i, '')).trim();
  const slugBase = slugify(String(body.slug || title));
  let slug = slugBase;
  let n = 2;
  while (await EmployeeDocumentTemplate.exists({ ...dealershipScopeFilter(scope), slug })) {
    slug = `${slugBase}-${n}`;
    n += 1;
  }
  const fields = labelExtractedFields(extracted.fields, { builtIn: false });
  const packetLayout = await buildPacketLayout(file.buffer, fields);
  const defaultReviewerIds = await resolveSameDealershipReviewerIds(scope, parseIdList(body.defaultReviewerIds));
  const templateId = new mongoose.Types.ObjectId();
  const storageKey = await putEmployeeDocAtKey(templatePdfKey(scope, String(templateId)), {
    buffer: file.buffer,
    originalname: `${templateId}.pdf`,
    mimetype: 'application/pdf',
  });
  const template = await EmployeeDocumentTemplate.create({
    _id: templateId,
    organizationId: actor.organizationId,
    dealershipId: scope.dealershipId,
    ownerId: scope.ownerId,
    defaultReviewerIds,
    title,
    slug,
    description: String(body.description || ''),
    category: TEMPLATE_CATEGORIES.includes(body.category) ? body.category : 'other',
    targetAudience: TARGET_AUDIENCES.includes(body.targetAudience) ? body.targetAudience : 'all',
    requiresCountersign: body.requiresCountersign !== 'false' && body.requiresCountersign !== false,
    version: 1,
    isActive: true,
    isBuiltIn: false,
    pageCount: extracted.pageCount,
    storageKey,
    sha256: sha256Hex(file.buffer),
    createdBy: actor._id,
    fields,
    policySections: policySectionsFromLayout(packetLayout),
    packetLayout,
  });
  await writeEmployeeDocAudit({
    entityId: String(template._id),
    action: 'CREATE',
    reason: `${actor.fullName} uploaded employee document template ${template.title}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
  });
  return serializeTemplate(template);
}

export async function updateTemplate(user: ICrmUser, id: string, body: Record<string, any>) {
  const actor = await requireFullDealershipDocumentAccess(user);
  const scope = await scopeFor(actor);
  const template = await loadScopedTemplate(scope, id);
  if (typeof body.title === 'string' && body.title.trim()) template.title = body.title.trim();
  if (typeof body.description === 'string') template.description = body.description;
  if (TEMPLATE_CATEGORIES.includes(body.category)) template.category = body.category;
  if (TARGET_AUDIENCES.includes(body.targetAudience)) template.targetAudience = body.targetAudience;
  if (typeof body.requiresCountersign === 'boolean') template.requiresCountersign = body.requiresCountersign;
  if (typeof body.isActive === 'boolean') template.isActive = body.isActive;
  if (Array.isArray(body.policySections)) template.policySections = body.policySections;
  if (Array.isArray(body.defaultReviewerIds)) {
    template.defaultReviewerIds = await resolveSameDealershipReviewerIds(scope, parseIdList(body.defaultReviewerIds));
  }
  if (Array.isArray(body.fields)) {
    const fields = template.fields as EmployeeDocumentField[];
    const byName = new Map(fields.map((field) => [field.name, field]));
    for (const patch of body.fields as Array<Partial<EmployeeDocumentField> & { name: string }>) {
      const current = byName.get(patch.name);
      if (!current) continue;
      if (typeof patch.label === 'string') current.label = patch.label;
      if (typeof patch.required === 'boolean') current.required = patch.required;
      if (typeof patch.sensitive === 'boolean') current.sensitive = patch.sensitive;
      if (patch.role === 'employee' || patch.role === 'manager') current.role = patch.role;
      if (typeof patch.section === 'string') current.section = patch.section;
      if (typeof patch.canonicalKey === 'string' || patch.canonicalKey === null) current.canonicalKey = patch.canonicalKey || undefined;
      if (typeof patch.stepGroup === 'string') current.stepGroup = patch.stepGroup;
    }
    template.markModified('fields');
  }
  await template.save();
  await writeEmployeeDocAudit({
    entityId: String(template._id),
    action: 'UPDATE',
    reason: `${actor.fullName} updated employee document template ${template.title}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
  });
  return serializeTemplate(template);
}

export async function archiveTemplate(user: ICrmUser, id: string) {
  const actor = await requireFullDealershipDocumentAccess(user);
  const scope = await scopeFor(actor);
  const template = await loadScopedTemplate(scope, id);
  template.isActive = false;
  await template.save();
  await writeEmployeeDocAudit({
    entityId: String(template._id),
    action: 'DELETE',
    reason: `${actor.fullName} archived employee document template ${template.title}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
  });
  return serializeTemplate(template);
}

export async function streamTemplatePdf(user: ICrmUser, id: string) {
  const { actor, scope, fullDealershipAccess, template } = await loadTemplateForActor(user, id);
  if (!fullDealershipAccess) {
    const assignment = await EmployeeDocumentAssignment.findOne({
      ...dealershipScopeFilter(scope),
      templateId: template._id,
      $or: [
        { employeeId: actor._id },
        { assignedBy: actor._id },
        { authorizedReviewerIds: actor._id },
      ],
    });
    const defaultReviewer = (template.defaultReviewerIds || []).some((reviewerId) => String(reviewerId) === String(actor._id));
    if (!assignment && !defaultReviewer) throw new ApiError(403, 'You cannot download this template.');
  }
  if (!template.isActive && !fullDealershipAccess) throw new ApiError(404, 'Template not found');
  const key = assertStorageKey(scope, template.storageKey, 'Template PDF not found');
  const streamed = await getEmployeeDocStream(key);
  if (!streamed) throw new ApiError(404, 'Template PDF not found');
  return { template, ...streamed };
}

export async function listAssignments(user: ICrmUser, query: Record<string, any>) {
  const { actor, scope, fullDealershipAccess } = await actorAccess(user);
  const visibility = await assignmentVisibilityFilter(actor, scope, fullDealershipAccess);
  const filter: Record<string, any> = { $and: [visibility] };
  if (query.status) filter.$and.push({ status: query.status });
  if (query.employeeId && mongoose.isValidObjectId(query.employeeId)) filter.$and.push({ employeeId: query.employeeId });
  if (query.templateId && mongoose.isValidObjectId(query.templateId)) filter.$and.push({ templateId: query.templateId });
  if (query.search) {
    const rx = new RegExp(String(query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$and.push({
      $or: [
        { employeeName: rx },
        { employeeEmail: rx },
        { templateTitle: rx },
        { recipientName: rx },
        { recipientPhone: rx },
        { recipientEmail: rx },
      ],
    });
  }
  if (query.recipientType === 'employee' || query.recipientType === 'external_new_hire') {
    filter.$and.push({ recipientType: query.recipientType });
  }
  if (query.packetGroupId) filter.$and.push({ packetGroupId: String(query.packetGroupId) });
  const assignments = await EmployeeDocumentAssignment.find(filter).sort({ createdAt: -1 }).limit(500);
  const all = await EmployeeDocumentAssignment.find(visibility).select('status dueDate');
  const awaitingCountersign = all.filter((item) => isAwaitingCountersign(item.status)).length;
  const stats = {
    total: all.length,
    assigned: all.filter((item) => item.status === 'assigned').length,
    in_progress: all.filter((item) => item.status === 'in_progress').length,
    submitted: all.filter((item) => item.status === 'submitted').length,
    awaiting_countersign: awaitingCountersign,
    awaiting_i9_section2: all.filter((item) => item.status === 'awaiting_i9_section2').length,
    completed: all.filter((item) => item.status === 'completed').length,
    overdue: all.filter((item) => item.dueDate && item.dueDate.getTime() < Date.now() && !['completed', 'voided'].includes(item.status)).length,
  };
  const summary = {
    totalAssigned: all.length,
    inProgress: stats.in_progress,
    awaitingCountersign,
    awaitingI9Section2: stats.awaiting_i9_section2,
    completed: stats.completed,
    overdue: stats.overdue,
  };
  return {
    assignments: await Promise.all(assignments.map((item) => serializeAssignment(item))),
    stats,
    summary,
  };
}

function collectTemplateIds(body: Record<string, any>): string[] {
  const ids = [
    ...(Array.isArray(body.templateIds) ? body.templateIds : []),
    body.templateId,
  ].map((id) => String(id || '')).filter((id) => mongoose.isValidObjectId(id));
  return [...new Set(ids)];
}

async function loadActiveTemplates(scope: DealershipScope, ids: string[]) {
  if (!ids.length) throw new ApiError(400, 'Choose at least one document template.');
  const templates = [];
  for (const id of ids) {
    const template = await loadScopedTemplate(scope, id);
    if (!template.isActive) throw new ApiError(400, 'That template is archived.');
    templates.push(template);
  }
  return templates;
}

async function issuePublicToken(
  assignment: IEmployeeDocumentAssignment,
  expiresInDays: number,
  regenerate = false,
): Promise<string> {
  const existing = !regenerate && assignment.publicTokenEncrypted && !isPublicTokenExpired(assignment.publicTokenExpiresAt)
    ? await decryptPublicToken(assignment.publicTokenEncrypted)
    : null;
  if (existing) {
    assignment.publicTokenExpiresAt = publicTokenExpiry(expiresInDays);
    await assignment.save();
    return existing;
  }
  const token = generatePublicToken();
  assignment.publicTokenHash = hashPublicToken(token);
  assignment.publicTokenEncrypted = await encryptPublicToken(token);
  assignment.publicTokenExpiresAt = publicTokenExpiry(expiresInDays);
  await assignment.save();
  return token;
}

async function dealershipNameFor(organizationId: string): Promise<string> {
  const org = mongoose.isValidObjectId(organizationId)
    ? await Organization.findById(organizationId).select('name').lean()
    : null;
  return org?.name || 'Your dealership';
}

async function deliverAssignmentSms(params: {
  actor: ICrmUser;
  assignments: IEmployeeDocumentAssignment[];
  recipientName: string;
  phone?: string;
  customMessage?: string;
  expiresInDays: number;
}): Promise<{ signingUrl?: string; smsResult: OnboardingSmsResult; token?: string }> {
  const primary = params.assignments[0];
  if (!primary) {
    return { smsResult: { sent: false, status: 'not_sent' } };
  }
  const tokens: string[] = [];
  for (const assignment of params.assignments) {
    tokens.push(await issuePublicToken(assignment, params.expiresInDays));
  }
  const token = tokens[0];
  const signingUrl = signingUrlForToken(token);
  const phone = normalizeRecipientPhone(params.phone);
  if (!phone) {
    const smsResult: OnboardingSmsResult = {
      sent: false,
      status: 'failed',
      error: 'Add a valid phone number before sending a text.',
    };
    for (const assignment of params.assignments) {
      assignment.smsDelivery = {
        status: 'failed',
        sendCount: assignment.smsDelivery?.sendCount || 0,
        lastError: smsResult.error,
        toPhone: params.phone ? String(params.phone) : undefined,
      };
      assignment.markModified('smsDelivery');
      await assignment.save();
    }
    return { signingUrl, smsResult, token };
  }

  const dealershipName = await dealershipNameFor(orgIdOf(params.actor));
  const body = buildOnboardingSmsBody({
    recipientName: params.recipientName,
    dealershipName,
    signingUrl,
    customMessage: params.customMessage,
  });
  const smsResult = await sendOnboardingDocumentSms({
    organizationId: orgIdOf(params.actor),
    toPhone: phone,
    body,
  });
  const now = new Date();
  for (const assignment of params.assignments) {
    assignment.recipientPhone = phone;
    assignment.smsDelivery = {
      status: smsResult.status,
      lastSentAt: smsResult.sent ? now : assignment.smsDelivery?.lastSentAt,
      sendCount: (assignment.smsDelivery?.sendCount || 0) + (smsResult.sent ? 1 : 0),
      lastError: smsResult.sent ? undefined : smsResult.error,
      providerMessageId: smsResult.providerMessageId,
      toPhone: phone,
    };
    assignment.markModified('smsDelivery');
    await assignment.save();
  }
  return { signingUrl, smsResult, token };
}

export async function createAssignments(user: ICrmUser, body: Record<string, any>) {
  const actor = await requireFullDealershipDocumentAccess(user);
  const scope = await scopeFor(actor);
  const templates = await loadActiveTemplates(scope, collectTemplateIds(body));
  const recipientType = body.recipientType === 'external_new_hire' ? 'external_new_hire' : 'employee';
  const expiresInDays = clampExpiresInDays(body.expiresInDays);
  const sendSms = body.sendSms === true || (recipientType === 'external_new_hire' && body.sendSms !== false);
  const sendEmail = body.sendEmail === true;
  const recipientPhone = normalizeRecipientPhone(body.recipientPhone) || (body.recipientPhone ? String(body.recipientPhone).trim() : undefined);
  const recipientEmail = typeof body.recipientEmail === 'string' ? body.recipientEmail.trim() : undefined;
  const requestedReviewers = await resolveSameDealershipReviewerIds(scope, parseIdList(body.authorizedReviewerIds));
  const rawRequiresApproval = body.requiresCountersign ?? body.requireCountersign;
  const assignmentRequiresCountersign = rawRequiresApproval === true || rawRequiresApproval === 'true'
    ? true
    : rawRequiresApproval === false || rawRequiresApproval === 'false'
      ? false
      : undefined;
  const wantsApprovingManager = body.approvingManagerId || body.approvingManagerPhone;
  if (wantsApprovingManager) await requireHrManagerOrAdmin(actor);
  const approving = body.approvingManagerId
    ? await resolveApprovingManager(orgIdOf(actor), body.approvingManagerId, body.approvingManagerPhone)
    : null;

  const created: IEmployeeDocumentAssignment[] = [];
  let signingUrl: string | undefined;
  let smsResult: OnboardingSmsResult = { sent: false, status: 'not_sent' };
  let emailResult: OnboardingEmailResult = { sent: false, status: 'not_sent' };

  if (recipientType === 'external_new_hire') {
    const recipientName = String(body.recipientName || '').trim();
    if (!recipientName) throw new ApiError(400, 'Enter the new hire\'s full name.');
    const packetGroupId = templates.length > 1 ? crypto.randomUUID() : undefined;
    for (const template of templates) {
      const authorizedReviewerIds = mergeReviewerIds(template.defaultReviewerIds, requestedReviewers, [actor._id]);
      const assignment = await EmployeeDocumentAssignment.create({
        organizationId: actor.organizationId,
        dealershipId: scope.dealershipId,
        ownerId: scope.ownerId,
        templateId: template._id,
        templateVersion: template.version,
        templateTitle: template.title,
        employeeName: recipientName,
        employeeEmail: recipientEmail || '',
        recipientType: 'external_new_hire',
        recipientName,
        recipientPhone,
        recipientEmail,
        packetGroupId,
        assignedBy: actor._id,
        authorizedReviewerIds,
        dueDate: body.dueDate ? new Date(body.dueDate) : undefined,
        note: body.note,
        status: 'assigned',
        smsDelivery: { status: 'not_sent', sendCount: 0 },
        emailDelivery: { status: 'not_sent', sendCount: 0 },
        requiresCountersign: typeof assignmentRequiresCountersign === 'boolean'
          ? assignmentRequiresCountersign
          : template.requiresCountersign,
        approvingManagerId: approving?.manager._id,
        approvingManagerName: approving?.manager.fullName,
        approvingManagerPhone: approving?.phone,
        managerApprovalSms: { status: 'not_sent', sendCount: 0 },
      });
      created.push(assignment);
    }
    if (sendSms) {
      const delivered = await deliverAssignmentSms({
        actor,
        assignments: created,
        recipientName,
        phone: body.recipientPhone,
        customMessage: body.customSmsMessage,
        expiresInDays,
      });
      signingUrl = delivered.signingUrl;
      smsResult = delivered.smsResult;
    } else {
      const tokens = [];
      for (const assignment of created) tokens.push(await issuePublicToken(assignment, expiresInDays));
      signingUrl = tokens[0] ? signingUrlForToken(tokens[0]) : undefined;
    }
    if (sendEmail) {
      const delivered = await deliverAssignmentEmail({
        actor,
        assignments: created,
        recipientName,
        email: recipientEmail,
        customMessage: body.customEmailMessage || body.customMessage,
        expiresInDays,
      });
      signingUrl = delivered.signingUrl || signingUrl;
      emailResult = delivered.emailResult;
    }
  } else {
    const query: Record<string, any> = {
      organizationId: actor.organizationId,
      isActive: true,
      isOffboarded: { $ne: true },
      isSystem: { $ne: true },
      isBot: { $ne: true },
    };
    if (Array.isArray(body.employeeIds) && body.employeeIds.length) {
      query._id = { $in: body.employeeIds.filter((id: string) => mongoose.isValidObjectId(id)) };
    } else {
      if (body.department) query.department = body.department;
      if (body.payrollLocation) query.payrollLocation = body.payrollLocation;
    }
    const employees = await CrmUser.find(query);
    if (!employees.length) throw new ApiError(400, 'No matching active employees were found.');

    for (const employee of employees) {
      const packetGroupId = templates.length > 1 ? crypto.randomUUID() : undefined;
      const employeeAssignments: IEmployeeDocumentAssignment[] = [];
      for (const template of templates) {
        const authorizedReviewerIds = mergeReviewerIds(template.defaultReviewerIds, requestedReviewers, [actor._id]);
        const assignment = await EmployeeDocumentAssignment.create({
          organizationId: actor.organizationId,
          dealershipId: scope.dealershipId,
          ownerId: scope.ownerId,
          templateId: template._id,
          templateVersion: template.version,
          templateTitle: template.title,
          employeeId: employee._id,
          employeeUserId: employee._id,
          employeeName: employee.fullName,
          employeeEmail: employee.email,
          recipientType: 'employee',
          recipientName: String(body.recipientName || employee.fullName),
          recipientPhone,
          recipientEmail: recipientEmail || employee.email,
          packetGroupId,
          assignedBy: actor._id,
          authorizedReviewerIds,
          dueDate: body.dueDate ? new Date(body.dueDate) : undefined,
          note: body.note,
          status: 'assigned',
          smsDelivery: { status: 'not_sent', sendCount: 0 },
          emailDelivery: { status: 'not_sent', sendCount: 0 },
          requiresCountersign: typeof assignmentRequiresCountersign === 'boolean'
            ? assignmentRequiresCountersign
            : template.requiresCountersign,
          approvingManagerId: approving?.manager._id,
          approvingManagerName: approving?.manager.fullName,
          approvingManagerPhone: approving?.phone,
          managerApprovalSms: { status: 'not_sent', sendCount: 0 },
        });
        created.push(assignment);
        employeeAssignments.push(assignment);
        await notifyEmployeeDocument(
          String(employee._id),
          orgIdOf(actor),
          'employee_document_assigned',
          'Document to complete',
          `Please complete and sign: ${template.title}`,
          String(assignment._id),
        );
      }
      if (sendSms) {
        const delivered = await deliverAssignmentSms({
          actor,
          assignments: employeeAssignments,
          recipientName: employee.fullName,
          phone: body.recipientPhone,
          customMessage: body.customSmsMessage,
          expiresInDays,
        });
        if (!signingUrl) signingUrl = delivered.signingUrl;
        smsResult = delivered.smsResult;
      }
      if (sendEmail) {
        const delivered = await deliverAssignmentEmail({
          actor,
          assignments: employeeAssignments,
          recipientName: employee.fullName,
          email: recipientEmail || employee.email,
          customMessage: body.customEmailMessage || body.customMessage,
          expiresInDays,
        });
        if (!signingUrl) signingUrl = delivered.signingUrl;
        emailResult = delivered.emailResult;
      }
    }
  }

  await writeEmployeeDocAudit({
    entityId: String(templates[0]._id),
    action: 'CREATE',
    reason: recipientType === 'external_new_hire'
      ? `${actor.fullName} assigned onboarding documents to new hire ${created[0]?.recipientName || ''}`
      : `${actor.fullName} assigned ${templates.map((template) => template.title).join(', ')} to ${created.length} assignment(s)`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
    changes: { createdCount: created.length, recipientType, sendSms, smsStatus: smsResult.status, sendEmail, emailStatus: emailResult.status },
  });

  const assignments = await Promise.all(created.map((item) => serializeAssignment(item)));
  return {
    assignment: assignments[0],
    assignments,
    createdCount: created.length,
    signingUrl,
    smsResult,
    emailResult,
  };
}

export async function sendAssignmentEmail(user: ICrmUser, id: string, body: Record<string, any>) {
  const { actor, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  assertCanManageAssignment(actor, assignment, template, fullDealershipAccess);
  if (['completed', 'voided'].includes(assignment.status)) {
    throw new ApiError(400, 'Completed or voided documents cannot be emailed.');
  }
  const expiresInDays = clampExpiresInDays(body.expiresInDays);
  await issuePublicToken(assignment, expiresInDays, isPublicTokenExpired(assignment.publicTokenExpiresAt) || !assignment.publicTokenHash);
  const packet = assignment.packetGroupId
    ? await EmployeeDocumentAssignment.find({
      packetGroupId: assignment.packetGroupId,
      organizationId: assignment.organizationId,
      status: { $nin: ['voided'] },
    }).sort({ createdAt: 1 })
    : [assignment];
  const delivered = await deliverAssignmentEmail({
    actor,
    assignments: packet.length ? packet : [assignment],
    recipientName: assignment.recipientName || assignment.employeeName,
    email: body.email || body.recipientEmail || assignment.recipientEmail || assignment.employeeEmail,
    customMessage: body.customMessage,
    expiresInDays,
  });
  if (!delivered.emailResult.sent && delivered.emailResult.error === 'Email is not configured for this dealership.') {
    throw new ApiError(503, delivered.emailResult.error);
  }
  if (!delivered.emailResult.sent && delivered.emailResult.error === 'Add a valid email address before sending.') {
    throw new ApiError(400, delivered.emailResult.error);
  }
  const refreshed = await EmployeeDocumentAssignment.findById(assignment._id);
  const requestedToken = refreshed
    ? await issuePublicToken(refreshed, expiresInDays, false)
    : delivered.token;
  return {
    assignment: await serializeAssignment(refreshed || assignment),
    signingUrl: requestedToken ? signingUrlForToken(requestedToken) : delivered.signingUrl,
    emailResult: delivered.emailResult,
  };
}

export async function sendAssignmentSms(user: ICrmUser, id: string, body: Record<string, any>) {
  const { actor, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  assertCanManageAssignment(actor, assignment, template, fullDealershipAccess);
  if (['completed', 'voided'].includes(assignment.status)) {
    throw new ApiError(400, 'Completed or voided documents cannot be texted.');
  }
  const expiresInDays = clampExpiresInDays(body.expiresInDays);
  const regenerate = body.regenerateToken === true || isPublicTokenExpired(assignment.publicTokenExpiresAt);
  await issuePublicToken(assignment, expiresInDays, regenerate || !assignment.publicTokenHash);
  const packet = assignment.packetGroupId
    ? await EmployeeDocumentAssignment.find({
      packetGroupId: assignment.packetGroupId,
      organizationId: assignment.organizationId,
      status: { $nin: ['voided'] },
    }).sort({ createdAt: 1 })
    : [assignment];
  const delivered = await deliverAssignmentSms({
    actor,
    assignments: packet.length ? packet : [assignment],
    recipientName: assignment.recipientName || assignment.employeeName,
    phone: body.phone || assignment.recipientPhone,
    customMessage: body.customMessage,
    expiresInDays,
  });
  const refreshed = await EmployeeDocumentAssignment.findById(assignment._id);
  const requestedToken = refreshed
    ? await issuePublicToken(refreshed, expiresInDays, false)
    : delivered.token;
  return {
    assignment: await serializeAssignment(refreshed || assignment),
    signingUrl: requestedToken ? signingUrlForToken(requestedToken) : delivered.signingUrl,
    smsResult: delivered.smsResult,
  };
}

export async function getAssignmentSigningLink(user: ICrmUser, id: string) {
  const { actor, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  assertCanManageAssignment(actor, assignment, template, fullDealershipAccess);
  if (assignment.status === 'voided') throw new ApiError(400, 'This document was voided.');
  const token = await issuePublicToken(assignment, DEFAULT_PUBLIC_TOKEN_DAYS, isPublicTokenExpired(assignment.publicTokenExpiresAt) || !assignment.publicTokenHash);
  return {
    signingUrl: signingUrlForToken(token),
    expiresAt: assignment.publicTokenExpiresAt,
  };
}

export async function updateAssignmentAccess(user: ICrmUser, id: string, body: Record<string, any>) {
  const actor = await requireDealershipOwnerOrAdmin(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, id);
  if (!Array.isArray(body.authorizedReviewerIds)) {
    throw new ApiError(400, 'authorizedReviewerIds must be an array.');
  }
  assignment.authorizedReviewerIds = await resolveSameDealershipReviewerIds(scope, parseIdList(body.authorizedReviewerIds));
  await assignment.save();
  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${actor.fullName} updated reviewers for ${assignment.templateTitle}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
    changes: { authorizedReviewerIds: assignment.authorizedReviewerIds.map((reviewerId) => String(reviewerId)) },
  });
  return serializeAssignment(assignment);
}

export async function listMyAssignments(user: ICrmUser) {
  const actor = requireCrmUser(user);
  const scope = await scopeFor(actor);
  const assignments = await EmployeeDocumentAssignment.find({
    ...dealershipScopeFilter(scope),
    employeeId: actor._id,
  }).sort({ createdAt: -1 });
  return Promise.all(assignments.map((item) => serializeAssignment(item)));
}

export async function getAssignmentDetail(user: ICrmUser, id: string) {
  const { actor, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  assertCanViewAssignment(actor, assignment, template, fullDealershipAccess);
  if (!template) throw new ApiError(404, 'Template not found');
  await ensureTemplatePacketLayout(template);
  assignment.lastViewedAt = new Date();
  await assignment.save();
  const employee = assignment.employeeId ? await CrmUser.findById(assignment.employeeId) : null;
  const recipientName = assignment.recipientName || assignment.employeeName || '';
  const parts = recipientName.trim().split(/\s+/);
  const fields = runtimePacketFields(template);
  const storedValues = decryptAssignmentValues(fields, assignment.fieldValues, assignment.encryptedFieldValues);
  const employer = await autofillEmployerFields({
    organizationId: String(assignment.organizationId),
    fields,
    values: storedValues,
    license: assignment.licenseEncrypted ? {
      entryMethod: assignment.licenseEntryMethod || 'manual',
      encryptedPayload: assignment.licenseEncrypted,
      capturedAt: assignment.licenseCapturedAt || new Date(),
    } : null,
    workLocation: (await loadEmployerSettings(String(assignment.organizationId))).locations.find((item) => item.id === assignment.workLocationId) || null,
  });
  const employerSettings = await loadEmployerSettings(String(assignment.organizationId));
  return {
    assignment: await serializeAssignment(assignment, { includeSensitive: true, fields }),
    template: serializeTemplate(template),
    remainingEmployerFields: employer.remaining,
    workLocations: publicWorkLocations(employerSettings.locations),
    canViewLicense: isHrManagerOrAdmin(actor),
    prefill: employee ? prefillFor(employee) : {
      fullName: recipientName,
      firstName: parts[0] || '',
      lastName: parts.slice(1).join(' '),
      email: assignment.recipientEmail || assignment.employeeEmail || '',
      hireDate: null,
      payrollLocation: null,
      department: null,
    },
  };
}

async function saveDraftInternal(
  actor: ICrmUser,
  assignment: IEmployeeDocumentAssignment,
  template: IEmployeeDocumentTemplate,
  body: Record<string, any>,
  fillSignedDate: boolean,
) {
  if (String(assignment.employeeId) !== String(actor._id)) {
    throw new ApiError(403, 'Only the assigned employee can update this document.');
  }
  if (isLockedAssignmentStatus(assignment.status)) {
    throw new ApiError(400, 'This document can no longer be edited.');
  }
  const rawIncoming = (body.values && typeof body.values === 'object')
    ? body.values
    : ((body.fieldValues && typeof body.fieldValues === 'object') ? body.fieldValues : {});
  const fields = runtimePacketFields(template);
  const taxValues = applyTaxAnswers(fields, readTaxAnswers(body));
  const incomingValues = {
    ...stripRoleFieldWrites(
      fields,
      resolveIncomingFieldValues(fields, rawIncoming),
      'employee',
    ),
    ...taxValues,
  };
  const incomingCanonical = (body.canonicalValues && typeof body.canonicalValues === 'object') ? { ...body.canonicalValues } : {};
  const merged = propagateCanonicalValues(fields, incomingValues, incomingCanonical, {
    fillSignedDate,
    signedDate: formatSignedDate(),
  });
  if (body.taxAnswers) assignment.taxAnswers = readTaxAnswers(body) as Record<string, unknown>;
  const encrypted = await splitAndEncryptValues(fields, merged);
  assignment.fieldValues = encrypted.fieldValues;
  assignment.encryptedFieldValues = encrypted.encryptedFieldValues;
  assignment.maskedSensitiveSummary = encrypted.maskedSensitiveSummary;
  assignment.canonicalValues = collectCanonicalValues(fields, merged, incomingCanonical);
  assignment.markModified('fieldValues');
  assignment.markModified('encryptedFieldValues');
  assignment.markModified('maskedSensitiveSummary');
  assignment.markModified('canonicalValues');
  if (assignment.status === 'assigned') assignment.status = 'in_progress';
  await assignment.save();
  return merged;
}

export async function saveDraft(user: ICrmUser, id: string, body: Record<string, any>) {
  const actor = requireCrmUser(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, id);
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  await saveDraftInternal(actor, assignment, template, body, false);
  return serializeAssignment(assignment, { includeSensitive: true, fields: runtimePacketFields(template) });
}

async function rebuildSignedPdf(
  assignment: IEmployeeDocumentAssignment,
  template: IEmployeeDocumentTemplate,
  values: Record<string, string | boolean>,
  employeePng?: Buffer,
  managerPng?: Buffer,
) {
  const templateBytes = await getEmployeeDocBuffer(template.storageKey);
  return fillAndCertifyPdf({
    templateBytes,
    fields: template.fields,
    values,
    employeeSignaturePng: employeePng,
    managerSignaturePng: managerPng,
    certificate: {
      documentTitle: template.title,
      assignmentId: String(assignment._id),
      employeeName: assignment.recipientName || assignment.employeeName,
      employeeEmail: assignment.recipientEmail || assignment.employeeEmail,
      employeePhone: assignment.recipientPhone || assignment.employeeSignature?.signerPhone,
      employeeSignedAt: assignment.employeeSignature?.signedAt,
      employeeIp: assignment.employeeSignature?.ipAddress,
      employeeUserAgent: assignment.employeeSignature?.userAgent,
      employeeSignatureSha256: assignment.employeeSignature?.signatureSha256,
      consentAccepted: assignment.employeeSignature?.consentAccepted,
      managerName: assignment.managerCountersign?.signerName,
      managerSignedAt: assignment.managerCountersign?.signedAt,
      managerIp: assignment.managerCountersign?.ipAddress,
      managerUserAgent: assignment.managerCountersign?.userAgent,
      managerNote: assignment.managerCountersign?.note,
      requiresCountersign: assignmentRequiresApproval(assignment, template.requiresCountersign),
    },
  });
}

export async function ensureTemplatePacketLayout(template: IEmployeeDocumentTemplate) {
  if (template.packetLayout?.pageCount) return template;
  try {
    const bytes = await getEmployeeDocBuffer(template.storageKey);
    const layout = await buildPacketLayout(bytes, template.fields || []);
    template.packetLayout = layout;
    if (!template.policySections?.length && !template.isBuiltIn) {
      template.policySections = policySectionsFromLayout(layout);
    }
    await template.save();
  } catch {
    // Layout is a rendering aid. Signing still works if the PDF cannot be measured.
  }
  return template;
}

export async function submitAssignment(user: ICrmUser, id: string, body: Record<string, any>, req: Request) {
  const actor = requireCrmUser(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, id);
  if (String(assignment.employeeId) !== String(actor._id)) {
    throw new ApiError(403, 'Only the assigned employee can submit this document.');
  }
  if (isLockedAssignmentStatus(assignment.status)) {
    throw new ApiError(400, 'This document has already been submitted.');
  }
  if (body.consentAccepted !== true) throw new ApiError(400, 'Electronic signature consent is required.');
  const signerName = String(body.signerName || actor.fullName || '').trim();
  if (!signerName) throw new ApiError(400, 'Signer name is required.');
  let png: Buffer;
  try {
    png = decodeSignatureDataUrl(String(body.signatureDataUrl || ''));
  } catch (error) {
    throw new ApiError(400, error instanceof Error ? error.message : 'Invalid signature');
  }

  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  const merged = await saveDraftInternal(actor, assignment, template, body, true);
  const missing = missingRequiredFields(runtimePacketFields(template), merged);
  if (missing.length) {
    throw new ApiError(400, `Fill required fields: ${missing.slice(0, 8).map((field) => field.label).join(', ')}`);
  }

  assignment.employeeSignatureStorageKey = await putEmployeeDocAtKey(
    signatureObjectKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id), 'employee'),
    { buffer: png, originalname: 'employee-signature.png', mimetype: 'image/png' },
  );
  assignment.employeeSignature = {
    signerName,
    signerEmail: actor.email,
    signedAt: new Date(),
    ipAddress: clientIp(req),
    userAgent: String(req.headers['user-agent'] || ''),
    consentAccepted: true,
    signatureSha256: sha256Hex(png),
  };

  const filled = await rebuildSignedPdf(assignment, template, merged, png);
  assignment.signedPdfStorageKey = await putEmployeeDocAtKey(
    signedPdfKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id)),
    { buffer: filled.bytes, originalname: `${assignment._id}.pdf`, mimetype: 'application/pdf' },
  );
  assignment.signedPdfSha256 = filled.sha256;
  const needsApproval = assignmentRequiresApproval(assignment, template.requiresCountersign);
  const needsI9 = packetNeedsI9Section2(runtimePacketFields(template));
  assignment.status = needsApproval ? 'submitted' : (needsI9 ? 'awaiting_i9_section2' : 'completed');
  if (!needsApproval && needsI9) {
    assignment.i9Section2DueDate = i9DueDateFromStart(assignment.startDate);
  }
  await assignment.save();
  if (needsApproval) await sendManagerApprovalSms(assignment);
  else if (needsI9) await startOnboardingChecklist(assignment);
  else await fileCompletedPacket(assignment);

  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${actor.fullName} submitted and signed ${template.title}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
    changes: { status: assignment.status, signedPdfSha256: assignment.signedPdfSha256 },
  });

  return serializeAssignment(assignment, { includeSensitive: true, fields: runtimePacketFields(template) });
}

function readManagerCountersignValues(
  fields: EmployeeDocumentField[],
  body: Record<string, any>,
): Record<string, string | boolean> {
  const incoming = (body.values && typeof body.values === 'object')
    ? body.values
    : ((body.fieldValues && typeof body.fieldValues === 'object') ? body.fieldValues : null);
  if (!incoming) return {};
  const byName = new Map(fields.map((field) => [field.name, field]));
  const byPdfName = new Map(fields.map((field) => [field.pdfName, field]));
  const next: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(incoming)) {
    const suffixMatches = fields.filter((item) => (
      item.name === key
      || item.pdfName === key
      || item.name.endsWith(`.${key}`)
      || item.pdfName.endsWith(`.${key}`)
      || item.label === key
    ));
    const field = byName.get(key) || byPdfName.get(key) || (suffixMatches.length === 1 ? suffixMatches[0] : undefined);
    if (!field) continue;
    if (field.role !== 'manager') {
      throw new ApiError(400, 'Countersign can only update employer or manager fields.');
    }
    if (field.type === 'signature') continue;
    next[field.name] = typeof value === 'boolean' ? value : String(value ?? '');
  }
  return next;
}

function defaultEmailDelivery(assignment: IEmployeeDocumentAssignment) {
  return {
    status: assignment.emailDelivery?.status || 'not_sent',
    sendCount: assignment.emailDelivery?.sendCount || 0,
    lastSentAt: assignment.emailDelivery?.lastSentAt,
    lastError: assignment.emailDelivery?.lastError,
    toEmail: assignment.emailDelivery?.toEmail,
  };
}

async function deliverAssignmentEmail(params: {
  actor: ICrmUser;
  assignments: IEmployeeDocumentAssignment[];
  recipientName: string;
  email?: string;
  customMessage?: string;
  expiresInDays: number;
}): Promise<{ signingUrl?: string; emailResult: OnboardingEmailResult; token?: string }> {
  const primary = params.assignments[0];
  if (!primary) return { emailResult: { sent: false, status: 'not_sent' } };

  const tokens: string[] = [];
  for (const assignment of params.assignments) {
    tokens.push(await issuePublicToken(assignment, params.expiresInDays));
  }
  const token = tokens[0];
  const signingUrl = signingUrlForToken(token);
  const email = normalizeRecipientEmail(params.email);
  if (!email) {
    const emailResult: OnboardingEmailResult = {
      sent: false,
      status: 'failed',
      error: 'Add a valid email address before sending.',
    };
    for (const assignment of params.assignments) {
      assignment.emailDelivery = {
        ...defaultEmailDelivery(assignment),
        status: 'failed',
        lastError: emailResult.error,
        toEmail: params.email ? String(params.email) : undefined,
      };
      assignment.markModified('emailDelivery');
      await assignment.save();
    }
    return { signingUrl, emailResult, token };
  }

  const customMessage = String(params.customMessage || '').trim();
  if (customMessage.length > EMAIL_CUSTOM_MESSAGE_MAX) {
    throw new ApiError(400, `Custom email message must be ${EMAIL_CUSTOM_MESSAGE_MAX} characters or fewer.`);
  }

  const now = Date.now();
  for (const assignment of params.assignments) {
    const delivery = defaultEmailDelivery(assignment);
    if (delivery.sendCount >= EMAIL_SEND_MAX_COUNT) {
      throw new ApiError(429, 'This signing link has already been emailed the maximum number of times.');
    }
    if (delivery.lastSentAt && now - new Date(delivery.lastSentAt).getTime() < EMAIL_SEND_COOLDOWN_MS) {
      throw new ApiError(429, 'Please wait a minute before emailing this signing link again.');
    }
  }

  const dealershipName = await dealershipNameFor(orgIdOf(params.actor));
  const message = buildOnboardingEmail({
    recipientName: params.recipientName,
    dealershipName,
    signingUrl,
    customMessage,
  });
  const emailResult = await sendOnboardingDocumentEmail({
    organizationId: orgIdOf(params.actor),
    toEmail: email,
    subject: message.subject,
    text: message.text,
    html: message.html,
  });
  const sentAt = new Date();
  for (const assignment of params.assignments) {
    assignment.recipientEmail = email;
    assignment.emailDelivery = {
      status: emailResult.status,
      lastSentAt: emailResult.sent ? sentAt : assignment.emailDelivery?.lastSentAt,
      sendCount: (assignment.emailDelivery?.sendCount || 0) + (emailResult.sent ? 1 : 0),
      lastError: emailResult.sent ? undefined : emailResult.error,
      toEmail: email,
    };
    assignment.markModified('emailDelivery');
    await assignment.save();
  }
  return { signingUrl, emailResult, token };
}

export async function countersignAssignment(user: ICrmUser, id: string, body: Record<string, any>, req: Request) {
  const { actor, scope, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  const canManage = canManageAssignment(actor, assignment, {
    fullDealershipAccess,
    templateDefaultReviewerIds: template?.defaultReviewerIds || [],
  });
  if (!(await actorCanApproveAssignment(actor, assignment, canManage))) {
    throw new ApiError(403, 'Only the assigned approving manager, an HR manager, or an admin can complete Manager Approval.');
  }
  if (!isAwaitingCountersign(assignment.status)) throw new ApiError(400, 'Only submitted documents can receive Manager Approval.');
  if (!template) throw new ApiError(404, 'Template not found');
  let png: Buffer;
  try {
    png = decodeSignatureDataUrl(String(body.signatureDataUrl || ''));
  } catch (error) {
    throw new ApiError(400, error instanceof Error ? error.message : 'Invalid signature');
  }
  assignment.managerSignatureStorageKey = await putEmployeeDocAtKey(
    signatureObjectKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id), 'manager'),
    { buffer: png, originalname: 'manager-signature.png', mimetype: 'image/png' },
  );
  assignment.managerCountersign = {
    signerId: actor._id,
    signerName: String(body.signerName || actor.fullName),
    signedAt: new Date(),
    ipAddress: clientIp(req),
    userAgent: String(req.headers['user-agent'] || ''),
    note: body.note,
  };

  const fields = runtimePacketFields(template);
  const storedValues = decryptAssignmentValues(fields, assignment.fieldValues, assignment.encryptedFieldValues);
  const managerValues = readManagerCountersignValues(fields, body);
  const startDate = String(
    managerValues[fields.find((field) => /official start date|start date|first day of employment/i.test(`${field.name} ${field.label}`))?.name || '']
    || body.startDate
    || '',
  );
  const { location } = await resolveWorkLocation(orgIdOf(actor), body.workLocationId || body.workLocation);
  if (location) {
    assignment.workLocationId = location.id;
    assignment.workLocationName = location.name;
  }
  if (startDate) assignment.startDate = startDate;
  const autofilled = await autofillEmployerFields({
    organizationId: orgIdOf(actor),
    fields,
    values: { ...storedValues, ...managerValues },
    startDate: startDate || undefined,
    workLocation: location,
    license: assignment.licenseEncrypted ? {
      entryMethod: assignment.licenseEntryMethod || 'manual',
      encryptedPayload: assignment.licenseEncrypted,
      capturedAt: assignment.licenseCapturedAt || new Date(),
    } : null,
  });
  const values = autofilled.values;
  if (Object.keys(managerValues).length || Object.keys(values).length) {
    const encrypted = await splitAndEncryptValues(fields, values);
    assignment.fieldValues = encrypted.fieldValues;
    assignment.encryptedFieldValues = encrypted.encryptedFieldValues;
    assignment.maskedSensitiveSummary = encrypted.maskedSensitiveSummary;
    assignment.markModified('fieldValues');
    assignment.markModified('encryptedFieldValues');
    assignment.markModified('maskedSensitiveSummary');
  }
  const employeePng = assignment.employeeSignatureStorageKey
    ? await getEmployeeDocBuffer(assignment.employeeSignatureStorageKey)
    : undefined;
  const filled = await rebuildSignedPdf(assignment, template, values, employeePng, png);
  assignment.signedPdfStorageKey = await putEmployeeDocAtKey(
    signedPdfKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id)),
    { buffer: filled.bytes, originalname: `${assignment._id}.pdf`, mimetype: 'application/pdf' },
  );
  assignment.signedPdfSha256 = filled.sha256;
  const needsI9 = packetNeedsI9Section2(fields);
  assignment.status = needsI9 ? 'awaiting_i9_section2' : 'completed';
  if (needsI9) assignment.i9Section2DueDate = i9DueDateFromStart(assignment.startDate || startDate);
  await assignment.save();

  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${actor.fullName} completed Manager Approval for ${template.title} (${assignment.employeeName})`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
    changes: { status: 'completed', signedPdfSha256: assignment.signedPdfSha256 },
  });
  if (assignment.employeeId) {
    await notifyEmployeeDocument(
      String(assignment.employeeId),
      orgIdOf(actor),
      'employee_document_completed',
      'Document completed',
      needsI9
        ? `${template.title} received Manager Approval and is waiting for I-9 Section 2.`
        : `${template.title} received Manager Approval and is complete.`,
      String(assignment._id),
    );
  }
  if (needsI9) await startOnboardingChecklist(assignment);
  else await fileCompletedPacket(assignment);
  return serializeAssignment(assignment, { includeSensitive: true, fields: runtimePacketFields(template) });
}

export async function voidAssignment(user: ICrmUser, id: string, reason?: string) {
  const { actor, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  assertCanManageAssignment(actor, assignment, template, fullDealershipAccess);
  assignment.status = 'voided';
  assignment.voidReason = reason;
  await assignment.save();
  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'DELETE',
    reason: `${actor.fullName} voided ${assignment.templateTitle}${reason ? `: ${reason}` : ''}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
  });
  return serializeAssignment(assignment);
}

export async function remindAssignment(user: ICrmUser, id: string) {
  const { actor, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  assertCanManageAssignment(actor, assignment, template, fullDealershipAccess);
  if (['completed', 'voided'].includes(assignment.status)) {
    throw new ApiError(400, 'Completed or voided documents do not need a reminder.');
  }
  assignment.remindedAt = new Date();
  await assignment.save();
  if (assignment.employeeId) {
    await notifyEmployeeDocument(
      String(assignment.employeeId),
      orgIdOf(actor),
      'employee_document_reminder',
      'Reminder: document to complete',
      `Please complete and sign: ${assignment.templateTitle}`,
      String(assignment._id),
    );
  } else if (assignment.recipientPhone) {
    await sendAssignmentSms(user, id, {});
  }
  return serializeAssignment(assignment);
}

export async function streamAssignmentPdf(user: ICrmUser, id: string, kind: string) {
  const { actor, scope, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  if (!canAccessAssignment(actor, assignment, {
    fullDealershipAccess,
    templateDefaultReviewerIds: template?.defaultReviewerIds || [],
  })) {
    throw new ApiError(403, 'You cannot download this document.');
  }
  if (!template) throw new ApiError(404, 'Template not found');
  const wantSigned = kind === 'signed';
  const key = assertStorageKey(
    scope,
    wantSigned ? assignment.signedPdfStorageKey : template.storageKey,
    wantSigned ? 'Signed PDF is not available yet.' : 'Template PDF not found',
  );
  const streamed = await getEmployeeDocStream(key);
  if (!streamed) throw new ApiError(404, 'PDF not found');
  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${actor.fullName} downloaded the ${wantSigned ? 'signed' : 'template'} PDF for ${assignment.templateTitle}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
  });
  return { assignment, template, ...streamed, filename: `${template.slug}-${wantSigned ? 'signed' : 'template'}.pdf` };
}

export async function listApprovingManagers(user: ICrmUser) {
  const actor = await requireHrManagerOrAdmin(user);
  const managers = await CrmUser.find({
    organizationId: actor.organizationId,
    isActive: true,
    isOffboarded: { $ne: true },
    role: { $in: ['manager', 'admin'] },
  }).select('fullName email role department').sort({ fullName: 1 });
  const { resolveStaffPhone } = await import('./managerApproval');
  return Promise.all(managers.map(async (manager) => ({
    id: String(manager._id),
    name: manager.fullName,
    email: manager.email,
    role: manager.role,
    department: manager.department || '',
    hasPhone: Boolean(await resolveStaffPhone(manager)),
  })));
}

export async function updateApprovingManager(user: ICrmUser, id: string, body: Record<string, any>) {
  const actor = await requireHrManagerOrAdmin(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, id);
  if (['completed', 'voided'].includes(assignment.status)) {
    throw new ApiError(400, 'The approving manager cannot be changed after the packet is completed or voided.');
  }
  const approving = await resolveApprovingManager(orgIdOf(actor), body.approvingManagerId, body.approvingManagerPhone);
  assignment.approvingManagerId = approving.manager._id;
  assignment.approvingManagerName = approving.manager.fullName;
  assignment.approvingManagerPhone = approving.phone;
  assignment.managerApprovalTokenHash = undefined;
  assignment.managerApprovalTokenEncrypted = undefined;
  assignment.managerApprovalTokenExpiresAt = undefined;
  await assignment.save();
  if (isAwaitingCountersign(assignment.status)) await sendManagerApprovalSms(assignment);
  return serializeAssignment(assignment);
}

export async function resendManagerApprovalSms(user: ICrmUser, id: string) {
  const { actor, assignment } = await loadAssignmentForActor(user, id);
  await requireHrManagerOrAdmin(actor);
  if (!isAwaitingCountersign(assignment.status)) {
    throw new ApiError(400, 'Manager Approval texts can be sent after the employee submits the packet.');
  }
  const sms = await sendManagerApprovalSms(assignment);
  return { assignment: await serializeAssignment(assignment), managerApprovalSms: sms };
}

export async function saveAssignmentLicense(
  assignment: IEmployeeDocumentAssignment,
  template: IEmployeeDocumentTemplate,
  body: Record<string, any>,
  image?: { buffer: Buffer; mimetype: string },
) {
  if (!['assigned', 'in_progress'].includes(assignment.status)) {
    throw new ApiError(400, 'This document can no longer be edited.');
  }
  const license = readLicenseCapture(body);
  assignment.licenseEncrypted = await encryptLicensePayload(license);
  assignment.licenseEntryMethod = license.entryMethod;
  assignment.licenseCapturedAt = new Date();
  if (image?.buffer) {
    if (!isAllowedLicenseImage(image.buffer, image.mimetype)) {
      throw new ApiError(400, 'Upload a JPEG, PNG, or WebP photo of the license.');
    }
    const scope = await resolveDealershipScope(String(assignment.organizationId));
    const ext = image.mimetype.includes('png') ? 'png' : image.mimetype.includes('webp') ? 'webp' : 'jpg';
    assignment.licenseImageStorageKey = await putEmployeeDocAtKey(
      licenseImageKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id), ext),
      { buffer: image.buffer, originalname: `license.${ext}`, mimetype: image.mimetype },
    );
    assignment.licenseImageContentType = image.mimetype;
  }
  const autofill = licenseAutofill(license);
  const fields = runtimePacketFields(template);
  const hinted = applyLicenseFieldHints(fields, autofill.fieldHints);
  const existing = decryptAssignmentValues(fields, assignment.fieldValues, assignment.encryptedFieldValues);
  const merged = propagateCanonicalValues(fields, { ...existing, ...hinted }, {
    ...(assignment.canonicalValues || {}),
    ...autofill.canonicalValues,
  });
  const encrypted = await splitAndEncryptValues(fields, merged);
  assignment.fieldValues = encrypted.fieldValues;
  assignment.encryptedFieldValues = encrypted.encryptedFieldValues;
  assignment.maskedSensitiveSummary = encrypted.maskedSensitiveSummary;
  assignment.canonicalValues = collectCanonicalValues(fields, merged, autofill.canonicalValues);
  assignment.markModified('fieldValues');
  assignment.markModified('encryptedFieldValues');
  assignment.markModified('maskedSensitiveSummary');
  assignment.markModified('canonicalValues');
  if (assignment.status === 'assigned') assignment.status = 'in_progress';
  await assignment.save();
  return {
    assignment: await serializeAssignment(assignment, { includeSensitive: true, fields }),
    autofill: autofill.canonicalValues,
  };
}

export async function saveSignedInLicense(
  user: ICrmUser,
  assignmentId: string,
  body: Record<string, any>,
  image?: { buffer: Buffer; mimetype: string },
) {
  const actor = requireCrmUser(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, assignmentId);
  const isAssignee = assignment.employeeId && String(assignment.employeeId) === String(actor._id);
  if (!isAssignee) await requireHrManagerOrAdmin(actor);
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  return saveAssignmentLicense(assignment, template, body, image);
}

export async function getEmployeeFile(user: ICrmUser, employeeId: string) {
  const actor = await requireHrManagerOrAdmin(user);
  if (!mongoose.isValidObjectId(employeeId)) throw new ApiError(400, 'employeeId must be a valid employee id.');
  const scope = await scopeFor(actor);
  const employee = await CrmUser.findOne({ _id: employeeId, organizationId: actor.organizationId }).select('fullName department');
  if (!employee) throw new ApiError(404, 'Employee not found');

  const records = await EmployeePersonnelRecord.find({
    ...dealershipScopeFilter(scope),
    employeeId: employee._id,
  }).sort({ filedAt: -1, createdAt: -1 });
  const assignments = await EmployeeDocumentAssignment.find({
    ...dealershipScopeFilter(scope),
    employeeId: employee._id,
    status: 'completed',
  }).sort({ updatedAt: -1 });
  const checklists = await EmployeeOnboardingChecklist.find({
    ...dealershipScopeFilter(scope),
    employeeId: employee._id,
  }).sort({ createdAt: -1 });

  const latestLicenseAssignment = assignments.find((assignment) => assignment.licenseEncrypted)
    || (records[0]?.assignmentId
      ? await EmployeeDocumentAssignment.findById(records[0].assignmentId)
      : null);
  const license = licenseSummary(decryptLicensePayload(latestLicenseAssignment?.licenseEncrypted || records[0]?.licenseEncrypted));

  return {
    employeeId: String(employee._id),
    employeeName: employee.fullName,
    department: employee.department || '',
    packets: assignments.map((assignment) => ({
      assignmentId: String(assignment._id),
      templateTitle: assignment.templateTitle,
      status: assignment.status,
      filedAt: assignment.employeeFileFiledAt || assignment.updatedAt,
      signedPdfAvailable: Boolean(assignment.signedPdfStorageKey),
    })),
    license: license
      ? {
        ...license,
        assignmentId: latestLicenseAssignment ? String(latestLicenseAssignment._id) : String(records[0]?.assignmentId || ''),
        hasImage: Boolean(latestLicenseAssignment?.licenseImageStorageKey || records[0]?.licenseImageStorageKey),
      }
      : null,
    checklists: checklists.map((checklist) => ({
      id: String(checklist._id),
      assignmentId: String(checklist.assignmentId),
      status: checklist.status,
      department: checklist.department,
      sections: checklist.sections || [],
      reviewItemCount: (checklist.items || []).filter((item) => item.needsReview).length,
      itemCount: (checklist.items || []).length,
      doneCount: (checklist.items || []).filter((item) => item.done).length,
    })),
  };
}

export async function savePublicLicenseByAssignment(
  assignment: IEmployeeDocumentAssignment,
  body: Record<string, any>,
  image?: { buffer: Buffer; mimetype: string },
) {
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  return saveAssignmentLicense(assignment, template, body, image);
}

export async function getEmployeeLicenseFile(user: ICrmUser, assignmentId: string) {
  const actor = await requireHrManagerOrAdmin(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, assignmentId);
  const license = decryptLicensePayload(assignment.licenseEncrypted);
  if (!license) throw new ApiError(404, 'No driver license is stored for this packet.');
  return {
    assignmentId: String(assignment._id),
    employeeName: assignment.recipientName || assignment.employeeName,
    license,
    hasImage: Boolean(assignment.licenseImageStorageKey),
  };
}

export async function streamEmployeeLicenseImage(user: ICrmUser, assignmentId: string) {
  const actor = await requireHrManagerOrAdmin(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, assignmentId);
  const key = assertStorageKey(scope, assignment.licenseImageStorageKey, 'License image not found');
  const streamed = await getEmployeeDocStream(key);
  if (!streamed) throw new ApiError(404, 'License image not found');
  return { ...streamed, contentType: assignment.licenseImageContentType || streamed.contentType };
}

export async function streamTemplatePagePdf(user: ICrmUser, templateId: string, pageNumber: number) {
  const { template } = await loadTemplateForActor(user, templateId);
  await ensureTemplatePacketLayout(template);
  const bytes = await getEmployeeDocBuffer(template.storageKey);
  const { extractPdfPage } = await import('./packetLayout');
  const page = await extractPdfPage(bytes, pageNumber);
  return { buffer: page, filename: `${template.slug}-page-${pageNumber}.pdf` };
}
