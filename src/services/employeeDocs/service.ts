import { Request } from 'express';
import mongoose from 'mongoose';
import CrmUser, { ICrmUser } from '../../models/CrmUser.model';
import EmployeeDocumentAssignment, { IEmployeeDocumentAssignment } from '../../models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate, { IEmployeeDocumentTemplate } from '../../models/EmployeeDocumentTemplate.model';
import { ApiError } from '../../utils/ApiError';
import {
  canAccessAssignment,
  canManageAssignment,
  hasFullDealershipDocumentAccess,
  requireCrmUser,
  requireDealershipOwnerOrAdmin,
  requireFullDealershipDocumentAccess,
} from './access';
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
  getEmployeeDocBuffer,
  getEmployeeDocStream,
  putEmployeeDocAtKey,
  sha256Hex,
  signatureObjectKey,
  signedPdfKey,
  templatePdfKey,
} from './storage';
import {
  EmployeeDocumentField,
  TARGET_AUDIENCES,
  TEMPLATE_CATEGORIES,
} from './types';
import {
  collectCanonicalValues,
  decryptAssignmentValues,
  formatSignedDate,
  missingRequiredFields,
  propagateCanonicalValues,
  splitAndEncryptValues,
} from './values';

function orgIdOf(user: ICrmUser): string {
  return String(user.organizationId);
}

function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || '';
}

function serializeTemplate(template: IEmployeeDocumentTemplate) {
  const obj = template.toObject();
  return {
    ...obj,
    id: String(template._id),
    organizationId: String(template.organizationId),
    dealershipId: String(template.dealershipId || template.organizationId),
    ownerId: template.ownerId ? String(template.ownerId) : undefined,
    defaultReviewerIds: (template.defaultReviewerIds || []).map((id) => String(id)),
    canonicalFields: canonicalFieldCatalog(template.fields || []),
  };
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

async function serializeAssignment(
  assignment: IEmployeeDocumentAssignment,
  options: { includeSensitive?: boolean; fields?: EmployeeDocumentField[] } = {},
) {
  const obj = assignment.toObject();
  delete obj.encryptedFieldValues;
  delete obj.employeeSignatureStorageKey;
  delete obj.managerSignatureStorageKey;
  const values = options.includeSensitive && options.fields
    ? decryptAssignmentValues(options.fields, assignment.fieldValues, assignment.encryptedFieldValues)
    : { ...(assignment.fieldValues || {}) };
  const authorizedReviewerIds = (assignment.authorizedReviewerIds || []).map((id) => String(id));
  return {
    ...obj,
    id: String(assignment._id),
    organizationId: String(assignment.organizationId),
    dealershipId: String(assignment.dealershipId || assignment.organizationId),
    ownerId: assignment.ownerId ? String(assignment.ownerId) : undefined,
    authorizedReviewerIds,
    authorizedReviewers: await loadReviewerProfiles(authorizedReviewerIds),
    fieldValues: options.includeSensitive ? values : assignment.fieldValues,
    values: options.includeSensitive ? values : undefined,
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
    policySections: [],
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
    filter.$and.push({ $or: [{ employeeName: rx }, { employeeEmail: rx }, { templateTitle: rx }] });
  }
  const assignments = await EmployeeDocumentAssignment.find(filter).sort({ createdAt: -1 }).limit(500);
  const all = await EmployeeDocumentAssignment.find(visibility).select('status dueDate');
  const stats = {
    total: all.length,
    assigned: all.filter((item) => item.status === 'assigned').length,
    in_progress: all.filter((item) => item.status === 'in_progress').length,
    submitted: all.filter((item) => item.status === 'submitted').length,
    completed: all.filter((item) => item.status === 'completed').length,
    overdue: all.filter((item) => item.dueDate && item.dueDate.getTime() < Date.now() && !['completed', 'voided'].includes(item.status)).length,
  };
  return {
    assignments: await Promise.all(assignments.map((item) => serializeAssignment(item))),
    stats,
  };
}

export async function createAssignments(user: ICrmUser, body: Record<string, any>) {
  const actor = await requireFullDealershipDocumentAccess(user);
  const scope = await scopeFor(actor);
  const template = await loadScopedTemplate(scope, String(body.templateId || ''));
  if (!template.isActive) throw new ApiError(400, 'That template is archived.');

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

  const requestedReviewers = await resolveSameDealershipReviewerIds(scope, parseIdList(body.authorizedReviewerIds));
  const authorizedReviewerIds = mergeReviewerIds(
    template.defaultReviewerIds,
    requestedReviewers,
    [actor._id],
  );

  const created = [];
  for (const employee of employees) {
    const assignment = await EmployeeDocumentAssignment.create({
      organizationId: actor.organizationId,
      dealershipId: scope.dealershipId,
      ownerId: scope.ownerId,
      templateId: template._id,
      templateVersion: template.version,
      templateTitle: template.title,
      employeeId: employee._id,
      employeeName: employee.fullName,
      employeeEmail: employee.email,
      assignedBy: actor._id,
      authorizedReviewerIds,
      dueDate: body.dueDate ? new Date(body.dueDate) : undefined,
      note: body.note,
      status: 'assigned',
    });
    created.push(assignment);
    await notifyEmployeeDocument(
      String(employee._id),
      orgIdOf(actor),
      'employee_document_assigned',
      'Document to complete',
      `Please complete and sign: ${template.title}`,
      String(assignment._id),
    );
  }

  await writeEmployeeDocAudit({
    entityId: String(template._id),
    action: 'CREATE',
    reason: `${actor.fullName} assigned ${template.title} to ${created.length} employee(s)`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
    changes: { createdCount: created.length },
  });

  return {
    assignments: await Promise.all(created.map((item) => serializeAssignment(item))),
    createdCount: created.length,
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
  assignment.lastViewedAt = new Date();
  await assignment.save();
  const employee = await CrmUser.findById(assignment.employeeId);
  return {
    assignment: await serializeAssignment(assignment, { includeSensitive: true, fields: template.fields }),
    template: serializeTemplate(template),
    prefill: employee ? prefillFor(employee) : prefillFor(actor),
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
  if (['submitted', 'completed', 'voided'].includes(assignment.status)) {
    throw new ApiError(400, 'This document can no longer be edited.');
  }
  const incomingValues = (body.values && typeof body.values === 'object') ? body.values : {};
  const incomingCanonical = (body.canonicalValues && typeof body.canonicalValues === 'object') ? { ...body.canonicalValues } : {};
  const merged = propagateCanonicalValues(template.fields, incomingValues, incomingCanonical, {
    fillSignedDate,
    signedDate: formatSignedDate(),
  });
  const encrypted = await splitAndEncryptValues(template.fields, merged);
  assignment.fieldValues = encrypted.fieldValues;
  assignment.encryptedFieldValues = encrypted.encryptedFieldValues;
  assignment.maskedSensitiveSummary = encrypted.maskedSensitiveSummary;
  assignment.canonicalValues = collectCanonicalValues(template.fields, merged, incomingCanonical);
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
  return serializeAssignment(assignment, { includeSensitive: true, fields: template.fields });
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
      employeeName: assignment.employeeName,
      employeeEmail: assignment.employeeEmail,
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
      requiresCountersign: template.requiresCountersign,
    },
  });
}

export async function submitAssignment(user: ICrmUser, id: string, body: Record<string, any>, req: Request) {
  const actor = requireCrmUser(user);
  const scope = await scopeFor(actor);
  const assignment = await loadScopedAssignment(scope, id);
  if (String(assignment.employeeId) !== String(actor._id)) {
    throw new ApiError(403, 'Only the assigned employee can submit this document.');
  }
  if (['submitted', 'completed', 'voided'].includes(assignment.status)) {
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
  const missing = missingRequiredFields(template.fields, merged);
  if (missing.length) {
    throw new ApiError(400, `Fill required fields: ${missing.slice(0, 8).map((field) => field.label).join(', ')}`);
  }

  assignment.employeeSignatureStorageKey = await putEmployeeDocAtKey(
    signatureObjectKey(scope, String(assignment.employeeId), String(assignment._id), 'employee'),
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
    signedPdfKey(scope, String(assignment.employeeId), String(assignment._id)),
    { buffer: filled.bytes, originalname: `${assignment._id}.pdf`, mimetype: 'application/pdf' },
  );
  assignment.signedPdfSha256 = filled.sha256;
  assignment.status = template.requiresCountersign ? 'submitted' : 'completed';
  await assignment.save();

  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${actor.fullName} submitted and signed ${template.title}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
    changes: { status: assignment.status, signedPdfSha256: assignment.signedPdfSha256 },
  });

  return serializeAssignment(assignment, { includeSensitive: true, fields: template.fields });
}

export async function countersignAssignment(user: ICrmUser, id: string, body: Record<string, any>, req: Request) {
  const { actor, scope, fullDealershipAccess, assignment, template } = await loadAssignmentForActor(user, id);
  assertCanManageAssignment(actor, assignment, template, fullDealershipAccess);
  if (assignment.status !== 'submitted') throw new ApiError(400, 'Only submitted documents can be countersigned.');
  if (!template) throw new ApiError(404, 'Template not found');
  let png: Buffer;
  try {
    png = decodeSignatureDataUrl(String(body.signatureDataUrl || ''));
  } catch (error) {
    throw new ApiError(400, error instanceof Error ? error.message : 'Invalid signature');
  }
  assignment.managerSignatureStorageKey = await putEmployeeDocAtKey(
    signatureObjectKey(scope, String(assignment.employeeId), String(assignment._id), 'manager'),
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

  const values = decryptAssignmentValues(template.fields, assignment.fieldValues, assignment.encryptedFieldValues);
  const employeePng = assignment.employeeSignatureStorageKey
    ? await getEmployeeDocBuffer(assignment.employeeSignatureStorageKey)
    : undefined;
  const filled = await rebuildSignedPdf(assignment, template, values, employeePng, png);
  assignment.signedPdfStorageKey = await putEmployeeDocAtKey(
    signedPdfKey(scope, String(assignment.employeeId), String(assignment._id)),
    { buffer: filled.bytes, originalname: `${assignment._id}.pdf`, mimetype: 'application/pdf' },
  );
  assignment.signedPdfSha256 = filled.sha256;
  assignment.status = 'completed';
  await assignment.save();

  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${actor.fullName} countersigned ${template.title} for ${assignment.employeeName}`,
    performedBy: String(actor._id),
    organizationId: orgIdOf(actor),
    changes: { status: 'completed', signedPdfSha256: assignment.signedPdfSha256 },
  });
  await notifyEmployeeDocument(
    String(assignment.employeeId),
    orgIdOf(actor),
    'employee_document_completed',
    'Document completed',
    `${template.title} was countersigned and is complete.`,
    String(assignment._id),
  );
  return serializeAssignment(assignment, { includeSensitive: true, fields: template.fields });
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
  await notifyEmployeeDocument(
    String(assignment.employeeId),
    orgIdOf(actor),
    'employee_document_reminder',
    'Reminder: document to complete',
    `Please complete and sign: ${assignment.templateTitle}`,
    String(assignment._id),
  );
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
