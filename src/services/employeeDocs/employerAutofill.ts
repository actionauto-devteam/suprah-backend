import Organization from '../../models/Organization.model';
import { EmployeeDocumentField } from './types';
import { decryptLicensePayload, StoredLicenseRecord } from './licenseCapture';

export interface RemainingEmployerField {
  name: string;
  label: string;
  reason: string;
}

function haystack(field: EmployeeDocumentField): string {
  return `${field.name} ${field.pdfName} ${field.label}`.toLowerCase();
}

function orgAddress(org: { name?: string; metadata?: any } | null): string {
  const meta = org?.metadata && typeof org.metadata === 'object' ? org.metadata : {};
  return String(meta.address || meta.streetAddress || meta.employerAddress || '').trim();
}

function orgEin(org: { metadata?: any } | null): string {
  const meta = org?.metadata && typeof org.metadata === 'object' ? org.metadata : {};
  return String(meta.ein || meta.employerEin || meta.taxId || '').trim();
}

export async function autofillEmployerFields(params: {
  organizationId: string;
  fields: EmployeeDocumentField[];
  values: Record<string, string | boolean>;
  startDate?: string;
  license?: StoredLicenseRecord | null;
}): Promise<{
  values: Record<string, string | boolean>;
  remaining: RemainingEmployerField[];
}> {
  const org = await Organization.findById(params.organizationId).select('name metadata').lean();
  const values = { ...params.values };
  const employerName = String(org?.name || '').trim();
  const employerAddress = orgAddress(org);
  const ein = orgEin(org);
  const license = decryptLicensePayload(params.license?.encryptedPayload);

  for (const field of params.fields) {
    if (field.role !== 'manager' || field.type === 'signature') continue;
    const current = values[field.name];
    if (current != null && String(current).trim() !== '') continue;
    const text = haystack(field);

    if (/f1_12|employer name and address|employers business|employer.?s business/.test(text) && employerName) {
      values[field.name] = [employerName, employerAddress].filter(Boolean).join(', ');
      continue;
    }
    if (/f1_14|employer identification|ein/.test(text) && ein) {
      values[field.name] = ein;
      continue;
    }
    if ((/f1_13|first date of employment|firstdayemployed|official start date|start date/.test(text)) && params.startDate) {
      values[field.name] = params.startDate;
      continue;
    }
    if (license?.licenseNumber && /list b/.test(text) && /document title/.test(text)) {
      values[field.name] = "Driver's license";
      continue;
    }
    if (license?.licenseState && /list b/.test(text) && /issuing authority/.test(text)) {
      values[field.name] = license.licenseState;
      continue;
    }
    if (license?.licenseNumber && /list b/.test(text) && /document number/.test(text)) {
      values[field.name] = license.licenseNumber;
      continue;
    }
    if (license?.licenseExpiration && /list b/.test(text) && /expiration/.test(text)) {
      values[field.name] = license.licenseExpiration;
    }
  }

  const remaining: RemainingEmployerField[] = [];
  for (const field of params.fields) {
    if (field.role !== 'manager' || field.type === 'signature') continue;
    const value = values[field.name];
    if (value != null && String(value).trim() !== '') continue;
    const text = haystack(field);
    if (/department|role|approved days? off|official start date|start date/.test(text) && !/i-9|w-4|employer/.test(text)) {
      remaining.push({
        name: field.name,
        label: field.label,
        reason: 'The approving manager fills this at approval time.',
      });
      continue;
    }
    if (/f1_14|ein|employer identification/.test(text)) {
      remaining.push({
        name: field.name,
        label: field.label,
        reason: 'The dealership EIN is not stored on the organization record, so it cannot be auto-filled.',
      });
      continue;
    }
    if (/f1_12|employer name and address/.test(text)) {
      remaining.push({
        name: field.name,
        label: field.label,
        reason: 'The dealership street address is not stored on the organization record.',
      });
      continue;
    }
    if (/list c|social security/.test(text) && /list|document|i-9|employer/.test(text)) {
      remaining.push({
        name: field.name,
        label: field.label,
        reason: 'I-9 List C still requires the employer to examine a work-authorization document such as a Social Security card.',
      });
      continue;
    }
    if (/list a|list b|document title|issuing authority|document number|expiration/.test(text)) {
      remaining.push({
        name: field.name,
        label: field.label,
        reason: 'I-9 Section 2 requires the employer to record the documents that were examined. License details are filled when a scan was stored; any remaining List A/B/C boxes still need employer review.',
      });
      continue;
    }
    if (/preparer|translator/.test(text)) {
      remaining.push({
        name: field.name,
        label: field.label,
        reason: 'Only needed if a preparer or translator helped complete the form.',
      });
      continue;
    }
    remaining.push({
      name: field.name,
      label: field.label,
      reason: 'This employer box is not collected from the employee and could not be auto-filled.',
    });
  }

  return { values, remaining };
}
