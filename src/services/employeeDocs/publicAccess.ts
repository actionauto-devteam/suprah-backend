import { Request } from 'express';
import mongoose from 'mongoose';
import EmployeeDocumentAssignment, { IEmployeeDocumentAssignment } from '../../models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate, { IEmployeeDocumentTemplate } from '../../models/EmployeeDocumentTemplate.model';
import Organization from '../../models/Organization.model';
import { ApiError } from '../../utils/ApiError';
import { writeEmployeeDocAudit } from './audit';
import { decodeSignatureDataUrl } from './pdfExtract';
import { fillAndCertifyPdf } from './pdfFill';
import {
  decryptPublicToken,
  hashPublicToken,
  isPublicTokenExpired,
} from './publicToken';
import { resolveDealershipScope, storageKeyInScope } from './scope';
import {
  ensureTemplatePacketLayout,
  isAwaitingCountersign,
  isLockedAssignmentStatus,
  runtimePacketFields,
  savePublicLicenseByAssignment,
  serializeAssignment,
  serializeTemplate,
} from './service';
import { assignmentRequiresApproval, fileCompletedPacket, startOnboardingChecklist } from './onboardingCompletion';
import { packetNeedsI9Section2 } from './employerAutofill';
import { i9DueDateFromStart } from './i9Section2';
import { sendManagerApprovalSms } from './managerApproval';
import { applyTaxAnswers, readTaxAnswers } from './taxQuestionnaire';
import {
  assignmentStorageOwnerId,
  getEmployeeDocBuffer,
  getEmployeeDocStream,
  putEmployeeDocAtKey,
  sha256Hex,
  signatureObjectKey,
  signedPdfKey,
  templatePdfKey,
} from './storage';
import {
  collectCanonicalValues,
  decryptAssignmentValues,
  formatSignedDate,
  missingRequiredFields,
  propagateCanonicalValues,
  splitAndEncryptValues,
  resolveIncomingFieldValues,
  stripRoleFieldWrites,
} from './values';

export class PublicDocumentError extends ApiError {
  publicCode?: 'EXPIRED' | 'VOIDED';

  constructor(statusCode: number, message: string, publicCode?: 'EXPIRED' | 'VOIDED') {
    super(statusCode, message);
    this.publicCode = publicCode;
  }
}

function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || '';
}

function incomingValues(body: Record<string, any>): Record<string, string | boolean> {
  if (body.fieldValues && typeof body.fieldValues === 'object') return body.fieldValues;
  if (body.values && typeof body.values === 'object') return body.values;
  return {};
}

async function loadByPublicToken(token: string): Promise<IEmployeeDocumentAssignment> {
  const raw = String(token || '').trim();
  if (!raw) throw new PublicDocumentError(404, 'This signing link is invalid.');
  const assignment = await EmployeeDocumentAssignment.findOne({ publicTokenHash: hashPublicToken(raw) });
  if (!assignment) throw new PublicDocumentError(404, 'This signing link is invalid.');
  if (assignment.status === 'voided') {
    throw new PublicDocumentError(410, 'This document was voided and can no longer be signed.', 'VOIDED');
  }
  if (isPublicTokenExpired(assignment.publicTokenExpiresAt)) {
    throw new PublicDocumentError(410, 'This signing link has expired. Ask HR to send a new one.', 'EXPIRED');
  }
  return assignment;
}

async function siblingAssignments(assignment: IEmployeeDocumentAssignment) {
  if (!assignment.packetGroupId) return [];
  const siblings = await EmployeeDocumentAssignment.find({
    packetGroupId: assignment.packetGroupId,
    organizationId: assignment.organizationId,
    _id: { $ne: assignment._id },
    status: { $ne: 'voided' },
  }).sort({ createdAt: 1 });
  return Promise.all(siblings.map(async (item) => ({
    id: String(item._id),
    templateName: item.templateTitle,
    status: item.status,
    token: item.publicTokenEncrypted && !isPublicTokenExpired(item.publicTokenExpiresAt)
      ? await decryptPublicToken(item.publicTokenEncrypted)
      : null,
  })));
}

async function loadTemplate(assignment: IEmployeeDocumentAssignment): Promise<IEmployeeDocumentTemplate> {
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  return template;
}

async function dealershipName(assignment: IEmployeeDocumentAssignment): Promise<string> {
  const orgId = assignment.dealershipId || assignment.organizationId;
  const org = orgId && mongoose.isValidObjectId(String(orgId))
    ? await Organization.findById(orgId).select('name').lean()
    : null;
  return org?.name || 'Dealership';
}

async function savePublicDraftValues(
  assignment: IEmployeeDocumentAssignment,
  template: IEmployeeDocumentTemplate,
  body: Record<string, any>,
  fillSignedDate: boolean,
) {
  if (!['assigned', 'in_progress'].includes(assignment.status)) {
    throw new ApiError(400, 'This document can no longer be edited.');
  }
  const fields = runtimePacketFields(template);
  const incoming = {
    ...stripRoleFieldWrites(
      fields,
      resolveIncomingFieldValues(fields, incomingValues(body)),
      'employee',
    ),
    ...applyTaxAnswers(fields, readTaxAnswers(body)),
  };
  const incomingCanonical = (body.canonicalValues && typeof body.canonicalValues === 'object') ? { ...body.canonicalValues } : {};
  const merged = propagateCanonicalValues(fields, incoming, incomingCanonical, {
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

export async function getPublicAssignment(token: string) {
  const assignment = await loadByPublicToken(token);
  const template = await loadTemplate(assignment);
  await ensureTemplatePacketLayout(template);
  if (!assignment.openedAt) {
    assignment.openedAt = new Date();
    await assignment.save();
  }
  const locked = isLockedAssignmentStatus(assignment.status);
  return {
    assignment: await serializeAssignment(assignment, {
      includeSensitive: !locked,
      maskSensitive: locked,
      fields: runtimePacketFields(template),
    }),
    template: serializeTemplate(template),
    dealershipName: await dealershipName(assignment),
    siblingAssignments: await siblingAssignments(assignment),
  };
}

export async function savePublicDraft(token: string, body: Record<string, any>) {
  const assignment = await loadByPublicToken(token);
  const template = await loadTemplate(assignment);
  await savePublicDraftValues(assignment, template, body, false);
  return {
    assignment: await serializeAssignment(assignment, { includeSensitive: true, fields: runtimePacketFields(template) }),
  };
}

export async function savePublicLicense(token: string, body: Record<string, any>, image?: { buffer: Buffer; mimetype: string }) {
  const assignment = await loadByPublicToken(token);
  return savePublicLicenseByAssignment(assignment, body, image);
}

export async function submitPublicAssignment(token: string, body: Record<string, any>, req: Request) {
  const assignment = await loadByPublicToken(token);
  if (isLockedAssignmentStatus(assignment.status)) {
    throw new ApiError(400, 'This document has already been submitted.');
  }
  if (body.consentAccepted !== true) throw new ApiError(400, 'Electronic signature consent is required.');
  const signerName = String(body.typedSignatureName || body.signerName || assignment.recipientName || assignment.employeeName || '').trim();
  if (!signerName) throw new ApiError(400, 'Signer name is required.');
  let png: Buffer;
  try {
    png = decodeSignatureDataUrl(String(body.signatureDataUrl || ''));
  } catch (error) {
    throw new ApiError(400, error instanceof Error ? error.message : 'Invalid signature');
  }

  const template = await loadTemplate(assignment);
  const merged = await savePublicDraftValues(assignment, template, body, true);
  const missing = missingRequiredFields(runtimePacketFields(template), merged);
  if (missing.length) {
    throw new ApiError(400, `Fill required fields: ${missing.slice(0, 8).map((field) => field.label).join(', ')}`);
  }

  const scope = await resolveDealershipScope(String(assignment.organizationId));
  const ownerKey = assignmentStorageOwnerId(assignment);
  assignment.employeeSignatureStorageKey = await putEmployeeDocAtKey(
    signatureObjectKey(scope, ownerKey, String(assignment._id), 'employee'),
    { buffer: png, originalname: 'employee-signature.png', mimetype: 'image/png' },
  );
  assignment.employeeSignature = {
    signerName,
    signerEmail: assignment.recipientEmail || assignment.employeeEmail || '',
    signerPhone: assignment.recipientPhone,
    signedAt: new Date(),
    ipAddress: clientIp(req),
    userAgent: String(req.headers['user-agent'] || ''),
    consentAccepted: true,
    signatureSha256: sha256Hex(png),
  };

  const templateBytes = await getEmployeeDocBuffer(template.storageKey);
  const filled = await fillAndCertifyPdf({
    templateBytes,
    fields: template.fields,
    values: merged,
    employeeSignaturePng: png,
    certificate: {
      documentTitle: template.title,
      assignmentId: String(assignment._id),
      employeeName: signerName,
      employeeEmail: assignment.recipientEmail || assignment.employeeEmail || '',
      employeePhone: assignment.recipientPhone,
      employeeSignedAt: assignment.employeeSignature.signedAt,
      employeeIp: assignment.employeeSignature.ipAddress,
      employeeUserAgent: assignment.employeeSignature.userAgent,
      employeeSignatureSha256: assignment.employeeSignature.signatureSha256,
      consentAccepted: true,
      requiresCountersign: assignmentRequiresApproval(assignment, template.requiresCountersign),
    },
  });
  assignment.signedPdfStorageKey = await putEmployeeDocAtKey(
    signedPdfKey(scope, ownerKey, String(assignment._id)),
    { buffer: filled.bytes, originalname: `${assignment._id}.pdf`, mimetype: 'application/pdf' },
  );
  assignment.signedPdfSha256 = filled.sha256;
  const needsApproval = assignmentRequiresApproval(assignment, template.requiresCountersign);
  const needsI9 = packetNeedsI9Section2(runtimePacketFields(template));
  assignment.status = needsApproval ? 'awaiting_countersign' : (needsI9 ? 'awaiting_i9_section2' : 'completed');
  if (!needsApproval && needsI9) assignment.i9Section2DueDate = i9DueDateFromStart(assignment.startDate);
  await assignment.save();
  if (needsApproval) await sendManagerApprovalSms(assignment);
  else if (needsI9) await startOnboardingChecklist(assignment);
  else await fileCompletedPacket(assignment);

  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${signerName} submitted and signed ${template.title} from a public onboarding link`,
    organizationId: String(assignment.organizationId),
    changes: { status: assignment.status, signedPdfSha256: assignment.signedPdfSha256 },
  });

  return {
    assignment: await serializeAssignment(assignment, { maskSensitive: true, fields: runtimePacketFields(template) }),
    completed: true,
    siblingAssignments: await siblingAssignments(assignment),
  };
}

export async function streamPublicSignedPdf(token: string) {
  const assignment = await loadByPublicToken(token);
  if (!isAwaitingCountersign(assignment.status) && assignment.status !== 'completed') {
    throw new ApiError(403, 'The signed PDF is available after this document is submitted.');
  }
  const scope = await resolveDealershipScope(String(assignment.organizationId));
  const key = assignment.signedPdfStorageKey;
  if (!key) throw new ApiError(404, 'Signed PDF is not available yet.');
  if (!storageKeyInScope(key, scope)) throw new ApiError(403, 'You cannot access documents from another dealership.');
  const streamed = await getEmployeeDocStream(key);
  if (!streamed) throw new ApiError(404, 'PDF not found');
  return {
    ...streamed,
    filename: `${assignment.templateTitle.replace(/[^\w.\-]+/g, '_')}-signed.pdf`,
  };
}

export async function streamPublicTemplatePage(token: string, pageNumber: number) {
  const assignment = await loadByPublicToken(token);
  const template = await loadTemplate(assignment);
  const scope = await resolveDealershipScope(String(assignment.organizationId));
  const key = template.storageKey;
  if (!key) throw new ApiError(404, 'Template PDF not found');
  if (!storageKeyInScope(key, scope)) throw new ApiError(403, 'You cannot access documents from another dealership.');
  const bytes = await getEmployeeDocBuffer(key);
  const { extractPdfPage } = await import('./packetLayout');
  try {
    const page = await extractPdfPage(bytes, pageNumber);
    return { buffer: page, filename: `${assignment.templateTitle.replace(/[^\w.\-]+/g, '_')}-page-${pageNumber}.pdf` };
  } catch {
    throw new ApiError(404, 'Page not found');
  }
}

export async function streamPublicTemplatePdf(token: string) {
  const assignment = await loadByPublicToken(token);
  const template = await loadTemplate(assignment);
  const scope = await resolveDealershipScope(String(assignment.organizationId));
  const key = template.storageKey || templatePdfKey(scope, String(template._id));
  if (!key) throw new ApiError(404, 'Template PDF not found');
  if (!storageKeyInScope(key, scope)) throw new ApiError(403, 'You cannot access documents from another dealership.');
  if (String(template.organizationId) !== String(assignment.organizationId)
    && String(template.dealershipId || template.organizationId) !== String(assignment.dealershipId || assignment.organizationId)) {
    throw new ApiError(403, 'You cannot access documents from another dealership.');
  }
  const streamed = await getEmployeeDocStream(key);
  if (!streamed) throw new ApiError(404, 'Template PDF not found');
  return {
    ...streamed,
    filename: `${assignment.templateTitle.replace(/[^\w.\-]+/g, '_')}-template.pdf`,
  };
}

export async function decryptPublicDraftForTests(assignment: IEmployeeDocumentAssignment, template: IEmployeeDocumentTemplate) {
  return decryptAssignmentValues(template.fields, assignment.fieldValues, assignment.encryptedFieldValues);
}
