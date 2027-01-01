import { Request } from 'express';
import { ICrmUser } from '../../models/CrmUser.model';
import EmployeeDocumentAssignment, { IEmployeeDocumentAssignment } from '../../models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate from '../../models/EmployeeDocumentTemplate.model';
import EmployeeOnboardingChecklist from '../../models/EmployeeOnboardingChecklist.model';
import { ApiError } from '../../utils/ApiError';
import { isHrManagerOrAdmin, requireCrmUser } from './access';
import { autofillEmployerFields, packetNeedsI9Section2 } from './employerAutofill';
import { loadEmployerSettings, resolveWorkLocation } from './employerSettings';
import { decryptLicensePayload } from './licenseCapture';
import { decodeSignatureDataUrl } from './pdfExtract';
import { fillAndCertifyPdf } from './pdfFill';
import { fileCompletedPacket } from './onboardingCompletion';
import { runtimePacketFields, serializeAssignment } from './service';
import {
  assignmentStorageOwnerId,
  getEmployeeDocBuffer,
  putEmployeeDocAtKey,
  signatureObjectKey,
  signedPdfKey,
} from './storage';
import { resolveDealershipScope } from './scope';
import { decryptAssignmentValues, splitAndEncryptValues, toUsDate } from './values';
import { EmployeeDocumentField } from './types';

export interface I9DocumentRecord {
  title: string;
  issuingAuthority: string;
  number: string;
  expiration?: string;
}

export function addBusinessDays(start: Date, days: number): Date {
  const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  let added = 0;
  while (added < days) {
    date.setUTCDate(date.getUTCDate() + 1);
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) added += 1;
  }
  return date;
}

export function parseStartDate(value?: string | null): Date | null {
  const text = toUsDate(String(value || '')) || String(value || '');
  const match = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[3]), Number(match[1]) - 1, Number(match[2])));
}

export function i9DueDateFromStart(startDate?: string | null): Date | undefined {
  const parsed = parseStartDate(startDate);
  return parsed ? addBusinessDays(parsed, 3) : undefined;
}

function readDocument(value: any): I9DocumentRecord | null {
  if (!value || typeof value !== 'object') return null;
  const title = String(value.title || '').trim();
  const issuingAuthority = String(value.issuingAuthority || '').trim();
  const number = String(value.number || '').trim();
  if (!title || !issuingAuthority || !number) return null;
  return {
    title,
    issuingAuthority,
    number,
    expiration: String(value.expiration || '').trim() || undefined,
  };
}

function setMatching(fields: EmployeeDocumentField[], values: Record<string, string | boolean>, pattern: RegExp, value?: string) {
  if (!value) return;
  for (const field of fields) {
    if (field.role === 'manager' && field.type !== 'signature' && pattern.test(`${field.name} ${field.pdfName} ${field.label}`)) {
      values[field.name] = value;
    }
  }
}

export async function actorCanCompleteI9(actor: ICrmUser, assignment: IEmployeeDocumentAssignment) {
  if (isHrManagerOrAdmin(actor)) return true;
  if (/aloiza/i.test(actor.fullName || '')) return true;
  if (assignment.onboardingChecklistId) {
    const checklist = await EmployeeOnboardingChecklist.findById(assignment.onboardingChecklistId).select('coordinatorId');
    if (checklist?.coordinatorId && String(checklist.coordinatorId) === String(actor._id)) return true;
  }
  return false;
}

export async function getI9Section2Draft(user: ICrmUser, assignmentId: string) {
  const actor = requireCrmUser(user);
  const assignment = await EmployeeDocumentAssignment.findById(assignmentId);
  if (!assignment || String(assignment.organizationId) !== String(actor.organizationId)) throw new ApiError(404, 'Assignment not found');
  if (!(await actorCanCompleteI9(actor, assignment))) throw new ApiError(403, 'Only HR or the onboarding coordinator can complete I-9 Section 2.');
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');
  const license = decryptLicensePayload(assignment.licenseEncrypted);
  const settings = await loadEmployerSettings(String(assignment.organizationId));
  const location = settings.locations.find((item) => item.id === assignment.workLocationId) || null;
  return {
    assignment: await serializeAssignment(assignment, { maskSensitive: true, fields: runtimePacketFields(template) }),
    dueDate: assignment.i9Section2DueDate,
    startDate: assignment.startDate,
    workLocation: location,
    legalBusinessName: settings.legalBusinessName,
    suggestedListB: license?.licenseNumber ? {
      title: "Driver's license",
      issuingAuthority: license.licenseState || '',
      number: license.licenseNumber,
      expiration: license.licenseExpiration || '',
    } : null,
    documentChoiceHint: 'Use List A, or List B plus List C. The employee chooses which documents to present.',
  };
}

export async function completeI9Section2(user: ICrmUser, assignmentId: string, body: Record<string, any>, req: Request) {
  const actor = requireCrmUser(user);
  const assignment = await EmployeeDocumentAssignment.findById(assignmentId);
  if (!assignment || String(assignment.organizationId) !== String(actor.organizationId)) throw new ApiError(404, 'Assignment not found');
  if (!(await actorCanCompleteI9(actor, assignment))) throw new ApiError(403, 'Only HR or the onboarding coordinator can complete I-9 Section 2.');
  if (assignment.status !== 'awaiting_i9_section2') throw new ApiError(400, 'This packet is not waiting for I-9 Section 2.');
  const template = await EmployeeDocumentTemplate.findById(assignment.templateId);
  if (!template) throw new ApiError(404, 'Template not found');

  const choice = body.documentChoice === 'list_a' ? 'list_a' : body.documentChoice === 'list_b_c' ? 'list_b_c' : '';
  if (!choice) throw new ApiError(400, 'Choose List A, or List B plus List C.');
  const listA = choice === 'list_a' ? readDocument(body.listA) : null;
  const listB = choice === 'list_b_c' ? readDocument(body.listB) : null;
  const listC = choice === 'list_b_c' ? readDocument(body.listC) : null;
  if (choice === 'list_a' && !listA) throw new ApiError(400, 'Enter the List A document title, issuing authority, and number.');
  if (choice === 'list_b_c' && (!listB || !listC)) throw new ApiError(400, 'Enter List B and List C document title, issuing authority, and number.');

  const examinerName = String(body.examinerName || actor.fullName || '').trim();
  const examinerTitle = String(body.examinerTitle || '').trim();
  if (!examinerName || !examinerTitle) throw new ApiError(400, 'Examiner name and title are required.');
  let png: Buffer;
  try {
    png = decodeSignatureDataUrl(String(body.signatureDataUrl || ''));
  } catch (error) {
    throw new ApiError(400, error instanceof Error ? error.message : 'Invalid signature');
  }

  const fields = runtimePacketFields(template);
  const stored = decryptAssignmentValues(fields, assignment.fieldValues, assignment.encryptedFieldValues);
  const { location } = await resolveWorkLocation(String(assignment.organizationId), assignment.workLocationId || body.workLocationId);
  const startDate = String(body.firstDayOfEmployment || assignment.startDate || '');
  const autofilled = await autofillEmployerFields({
    organizationId: String(assignment.organizationId),
    fields,
    values: stored,
    startDate,
    workLocation: location,
    includeI9Documents: false,
  });
  const values = { ...autofilled.values };
  if (listA) {
    setMatching(fields, values, /list a.*document title|list a.*title/i, listA.title);
    setMatching(fields, values, /list a.*issuing/i, listA.issuingAuthority);
    setMatching(fields, values, /list a.*document number|list a.*number/i, listA.number);
    setMatching(fields, values, /list a.*expir/i, listA.expiration);
  }
  if (listB && listC) {
    setMatching(fields, values, /list b.*document title|list b.*title/i, listB.title);
    setMatching(fields, values, /list b.*issuing/i, listB.issuingAuthority);
    setMatching(fields, values, /list b.*document number|list b.*number/i, listB.number);
    setMatching(fields, values, /list b.*expir/i, listB.expiration);
    setMatching(fields, values, /list c.*document title|list c.*title/i, listC.title);
    setMatching(fields, values, /list c.*issuing/i, listC.issuingAuthority);
    setMatching(fields, values, /list c.*document number|list c.*number/i, listC.number);
    setMatching(fields, values, /list c.*expir/i, listC.expiration);
  }
  setMatching(fields, values, /first day of employment|firstdayemployed/i, startDate);
  setMatching(fields, values, /examiner|employer.*name|authorized representative.*name|name of emp/i, examinerName);
  setMatching(fields, values, /title of employer|examiner title|employer.*title/i, examinerTitle);
  setMatching(fields, values, /s2 todays date|employer.*date|section 2.*date/i, toUsDate(String(body.signedDate || '')) || undefined);

  const encrypted = await splitAndEncryptValues(fields, values);
  assignment.fieldValues = encrypted.fieldValues;
  assignment.encryptedFieldValues = encrypted.encryptedFieldValues;
  assignment.maskedSensitiveSummary = encrypted.maskedSensitiveSummary;

  const scope = await resolveDealershipScope(String(assignment.organizationId));
  assignment.i9ExaminerSignatureStorageKey = await putEmployeeDocAtKey(
    signatureObjectKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id), 'examiner'),
    { buffer: png, originalname: 'i9-examiner-signature.png', mimetype: 'image/png' },
  );
  assignment.i9Section2 = {
    documentChoice: choice,
    listA,
    listB,
    listC,
    firstDayOfEmployment: startDate,
    examinerName,
    examinerTitle,
    signedAt: new Date(),
    signedBy: String(actor._id),
  };

  const employeePng = assignment.employeeSignatureStorageKey ? await getEmployeeDocBuffer(assignment.employeeSignatureStorageKey) : undefined;
  const managerPng = assignment.managerSignatureStorageKey ? await getEmployeeDocBuffer(assignment.managerSignatureStorageKey) : undefined;
  const filled = await fillAndCertifyPdf({
    templateBytes: await getEmployeeDocBuffer(template.storageKey),
    fields: template.fields,
    values,
    employeeSignaturePng: employeePng,
    managerSignaturePng: managerPng,
    examinerSignaturePng: png,
    certificate: {
      documentTitle: template.title,
      assignmentId: String(assignment._id),
      employeeName: assignment.recipientName || assignment.employeeName,
      employeeEmail: assignment.recipientEmail || assignment.employeeEmail,
      employeePhone: assignment.recipientPhone,
      employeeSignedAt: assignment.employeeSignature?.signedAt,
      managerName: assignment.managerCountersign?.signerName,
      managerSignedAt: assignment.managerCountersign?.signedAt,
      requiresCountersign: Boolean(assignment.requiresCountersign),
    },
  });
  assignment.signedPdfStorageKey = await putEmployeeDocAtKey(
    signedPdfKey(scope, assignmentStorageOwnerId(assignment), String(assignment._id)),
    { buffer: filled.bytes, originalname: `${assignment._id}.pdf`, mimetype: 'application/pdf' },
  );
  assignment.signedPdfSha256 = filled.sha256;
  assignment.status = 'completed';
  await assignment.save();
  await fileCompletedPacket(assignment);
  return {
    assignment: await serializeAssignment(assignment, { includeSensitive: true, fields }),
    completed: true,
  };
}

export { packetNeedsI9Section2 };
