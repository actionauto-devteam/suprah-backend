import { EmployeeDocumentField } from './types';
import { decryptLicensePayload, StoredLicenseRecord } from './licenseCapture';
import { formatLocationAddress, loadEmployerSettings } from './employerSettings';
import { EmployerWorkLocation } from '../../models/EmployerOnboardingSettings.model';

export interface RemainingEmployerField {
  name: string;
  label: string;
  reason: string;
}

function haystack(field: EmployeeDocumentField): string {
  return `${field.name} ${field.pdfName} ${field.label}`.toLowerCase();
}

export function packetNeedsI9Section2(fields: EmployeeDocumentField[]): boolean {
  return fields.some((field) => /i-9|list a|list b|list c|first day of employment|employers business|employer or authorized/i.test(haystack(field)));
}

export async function autofillEmployerFields(params: {
  organizationId: string;
  fields: EmployeeDocumentField[];
  values: Record<string, string | boolean>;
  startDate?: string;
  workLocation?: EmployerWorkLocation | null;
  license?: StoredLicenseRecord | null;
  includeI9Documents?: boolean;
}): Promise<{
  values: Record<string, string | boolean>;
  remaining: RemainingEmployerField[];
}> {
  const settings = await loadEmployerSettings(params.organizationId);
  const values = { ...params.values };
  const employerName = settings.legalBusinessName;
  const employerAddress = formatLocationAddress(params.workLocation);
  const ein = settings.ein;
  const license = decryptLicensePayload(params.license?.encryptedPayload);

  for (const field of params.fields) {
    if (field.role !== 'manager' || field.type === 'signature') continue;
    const current = values[field.name];
    if (current != null && String(current).trim() !== '') continue;
    const text = haystack(field);

    if (/f1_12|employer name and address/.test(text) && employerName) {
      values[field.name] = [employerName, employerAddress].filter(Boolean).join(', ');
      continue;
    }
    if (/employers business|employer.?s business|business address/.test(text) && (employerName || employerAddress)) {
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
    if (params.includeI9Documents && license?.licenseNumber && /list b/.test(text) && /document title/.test(text)) {
      values[field.name] = "Driver's license";
      continue;
    }
    if (params.includeI9Documents && license?.licenseState && /list b/.test(text) && /issuing authority/.test(text)) {
      values[field.name] = license.licenseState;
      continue;
    }
    if (params.includeI9Documents && license?.licenseNumber && /list b/.test(text) && /document number/.test(text)) {
      values[field.name] = license.licenseNumber;
      continue;
    }
    if (params.includeI9Documents && license?.licenseExpiration && /list b/.test(text) && /expiration/.test(text)) {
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
      remaining.push({ name: field.name, label: field.label, reason: 'The approving manager fills this at approval time.' });
      continue;
    }
    if (/f1_14|ein|employer identification/.test(text)) {
      remaining.push({ name: field.name, label: field.label, reason: 'Add the dealership EIN in employer settings so this box can be auto-filled.' });
      continue;
    }
    if (/f1_12|employer name and address|employers business|business address/.test(text)) {
      remaining.push({ name: field.name, label: field.label, reason: 'Choose a work location with a street address so the employer address can be auto-filled.' });
      continue;
    }
    if (/list a|list b|list c|document title|issuing authority|document number|expiration/.test(text)) {
      remaining.push({ name: field.name, label: field.label, reason: 'HR completes I-9 Section 2 after Manager Approval. The employer cannot require specific documents.' });
      continue;
    }
    if (/preparer|translator/.test(text)) {
      remaining.push({ name: field.name, label: field.label, reason: 'Only needed if a preparer or translator helped complete the form.' });
      continue;
    }
    remaining.push({ name: field.name, label: field.label, reason: 'This employer box is not collected from the employee and could not be auto-filled.' });
  }

  return { values, remaining };
}
