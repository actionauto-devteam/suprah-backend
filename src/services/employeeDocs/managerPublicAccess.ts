import { Request } from 'express';
import EmployeeDocumentTemplate from '../../models/EmployeeDocumentTemplate.model';
import { ApiError } from '../../utils/ApiError';
import { writeEmployeeDocAudit } from './audit';
import { autofillEmployerFields } from './employerAutofill';
import { decodeSignatureDataUrl } from './pdfExtract';
import { fillAndCertifyPdf } from './pdfFill';
import { clientIp, loadByManagerApprovalToken } from './managerApproval';
import { fileCompletedPacket, startOnboardingChecklist } from './onboardingCompletion';
import { packetNeedsI9Section2 } from './employerAutofill';
import { loadEmployerSettings, publicWorkLocations, resolveWorkLocation } from './employerSettings';
import { i9DueDateFromStart } from './i9Section2';
import { extractPdfPage } from './packetLayout';
import {
  ensureTemplatePacketLayout,
  isAwaitingCountersign,
  runtimePacketFields,
  serializeAssignment,
  serializeTemplate,
} from './service';
import {
  assignmentStorageOwnerId,
  getEmployeeDocBuffer,
  putEmployeeDocAtKey,
  sha256Hex,
  signatureObjectKey,
  signedPdfKey,
} from './storage';
import { resolveDealershipScope, storageKeyInScope } from './scope';
import { decryptAssignmentValues, splitAndEncryptValues } from './values';

export async function getManagerApprovalPacket(token: string) {
  const assignment = await loadByManagerApprovalToken(token);
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  await ensureTemplatePacketLayout(template);
  const fields = runtimePacketFields(template);
  const stored = decryptAssignmentValues(fields, assignment.fieldValues, assignment.encryptedFieldValues);
  const employer = await autofillEmployerFields({
    organizationId: String(assignment.organizationId),
    fields,
    values: stored,
    license: assignment.licenseEncrypted ? {
      entryMethod: assignment.licenseEntryMethod || 'manual',
      encryptedPayload: assignment.licenseEncrypted,
      capturedAt: assignment.licenseCapturedAt || new Date(),
    } : null,
  });
  return {
    assignment: await serializeAssignment(assignment, { maskSensitive: true, fields }),
    template: serializeTemplate(template),
    remainingEmployerFields: employer.remaining,
    managerFields: fields.filter((field) => field.role === 'manager' && field.type !== 'signature'),
    workLocations: publicWorkLocations((await loadEmployerSettings(String(assignment.organizationId))).locations),
    approvalLabel: 'Manager Approval',
  };
}

export async function streamManagerApprovalPdf(token: string, page?: number) {
  const assignment = await loadByManagerApprovalToken(token);
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  const scope = await resolveDealershipScope(String(assignment.organizationId));
  const key = assignment.signedPdfStorageKey || template.storageKey;
  if (!key || !storageKeyInScope(key, scope)) throw new ApiError(404, 'PDF not found');
  const bytes = await getEmployeeDocBuffer(key);
  if (page) {
    return { buffer: await extractPdfPage(bytes, page), filename: `manager-approval-page-${page}.pdf` };
  }
  return { buffer: bytes, filename: 'manager-approval.pdf' };
}

export async function submitManagerApproval(token: string, body: Record<string, any>, req: Request) {
  const assignment = await loadByManagerApprovalToken(token);
  if (!isAwaitingCountersign(assignment.status)) {
    throw new ApiError(400, 'This packet is not waiting for Manager Approval.');
  }
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  let png: Buffer;
  try {
    png = decodeSignatureDataUrl(String(body.signatureDataUrl || ''));
  } catch (error) {
    throw new ApiError(400, error instanceof Error ? error.message : 'Invalid signature');
  }

  const fields = runtimePacketFields(template);
  const incoming = (body.values && typeof body.values === 'object')
    ? body.values
    : ((body.fieldValues && typeof body.fieldValues === 'object') ? body.fieldValues : {});
  const managerValues: Record<string, string | boolean> = {};
  for (const field of fields) {
    if (field.role !== 'manager' || field.type === 'signature') continue;
    if (Object.prototype.hasOwnProperty.call(incoming, field.name)) {
      managerValues[field.name] = typeof incoming[field.name] === 'boolean' ? incoming[field.name] : String(incoming[field.name] ?? '');
    }
  }
  if (body.department) {
    const departmentField = fields.find((field) => field.role === 'manager' && /department|role/i.test(`${field.name} ${field.label}`));
    if (departmentField) managerValues[departmentField.name] = String(body.department);
  }
  if (body.startDate) {
    const startField = fields.find((field) => field.role === 'manager' && /start date|first day of employment/i.test(`${field.name} ${field.label}`));
    if (startField) managerValues[startField.name] = String(body.startDate);
  }
  if (body.approvedDaysOff) {
    const dayOffField = fields.find((field) => /approved days? off/i.test(`${field.name} ${field.label}`));
    if (dayOffField) managerValues[dayOffField.name] = String(body.approvedDaysOff);
  }

  const stored = decryptAssignmentValues(fields, assignment.fieldValues, assignment.encryptedFieldValues);
  const { location } = await resolveWorkLocation(String(assignment.organizationId), body.workLocationId || body.workLocation);
  if (location) {
    assignment.workLocationId = location.id;
    assignment.workLocationName = location.name;
  }
  if (body.startDate) assignment.startDate = String(body.startDate);
  const autofilled = await autofillEmployerFields({
    organizationId: String(assignment.organizationId),
    fields,
    values: { ...stored, ...managerValues },
    startDate: String(body.startDate || ''),
    workLocation: location,
    license: assignment.licenseEncrypted ? {
      entryMethod: assignment.licenseEntryMethod || 'manual',
      encryptedPayload: assignment.licenseEncrypted,
      capturedAt: assignment.licenseCapturedAt || new Date(),
    } : null,
  });

  const scope = await resolveDealershipScope(String(assignment.organizationId));
  assignment.managerSignatureStorageKey = await putEmployeeDocAtKey(
    signatureObjectKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id), 'manager'),
    { buffer: png, originalname: 'manager-signature.png', mimetype: 'image/png' },
  );
  assignment.managerCountersign = {
    signerId: assignment.approvingManagerId as any,
    signerName: String(body.signerName || assignment.approvingManagerName || 'Manager'),
    signedAt: new Date(),
    ipAddress: clientIp(req),
    userAgent: String(req.headers['user-agent'] || ''),
    note: body.note,
  };
  const encrypted = await splitAndEncryptValues(fields, autofilled.values);
  assignment.fieldValues = encrypted.fieldValues;
  assignment.encryptedFieldValues = encrypted.encryptedFieldValues;
  assignment.maskedSensitiveSummary = encrypted.maskedSensitiveSummary;

  const employeePng = assignment.employeeSignatureStorageKey
    ? await getEmployeeDocBuffer(assignment.employeeSignatureStorageKey)
    : undefined;
  const templateBytes = await getEmployeeDocBuffer(template.storageKey);
  const filled = await fillAndCertifyPdf({
    templateBytes,
    fields: template.fields,
    values: autofilled.values,
    employeeSignaturePng: employeePng,
    managerSignaturePng: png,
    certificate: {
      documentTitle: template.title,
      assignmentId: String(assignment._id),
      employeeName: assignment.recipientName || assignment.employeeName,
      employeeEmail: assignment.recipientEmail || assignment.employeeEmail,
      employeePhone: assignment.recipientPhone,
      employeeSignedAt: assignment.employeeSignature?.signedAt,
      employeeIp: assignment.employeeSignature?.ipAddress,
      employeeUserAgent: assignment.employeeSignature?.userAgent,
      employeeSignatureSha256: assignment.employeeSignature?.signatureSha256,
      consentAccepted: assignment.employeeSignature?.consentAccepted,
      managerName: assignment.managerCountersign.signerName,
      managerSignedAt: assignment.managerCountersign.signedAt,
      managerIp: assignment.managerCountersign.ipAddress,
      managerUserAgent: assignment.managerCountersign.userAgent,
      managerNote: assignment.managerCountersign.note,
      requiresCountersign: true,
    },
  });
  assignment.signedPdfStorageKey = await putEmployeeDocAtKey(
    signedPdfKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id)),
    { buffer: filled.bytes, originalname: `${assignment._id}.pdf`, mimetype: 'application/pdf' },
  );
  assignment.signedPdfSha256 = filled.sha256;
  const needsI9 = packetNeedsI9Section2(fields);
  assignment.status = needsI9 ? 'awaiting_i9_section2' : 'completed';
  if (needsI9) assignment.i9Section2DueDate = i9DueDateFromStart(assignment.startDate || String(body.startDate || ''));
  await assignment.save();
  if (needsI9) await startOnboardingChecklist(assignment);
  else await fileCompletedPacket(assignment);
  await writeEmployeeDocAudit({
    entityId: String(assignment._id),
    action: 'UPDATE',
    reason: `${assignment.managerCountersign.signerName} completed Manager Approval for ${template.title}`,
    organizationId: String(assignment.organizationId),
    changes: { status: 'completed' },
  });
  return {
    assignment: await serializeAssignment(assignment, { maskSensitive: true, fields }),
    completed: assignment.status === 'completed',
    awaitingI9Section2: assignment.status === 'awaiting_i9_section2',
  };
}
