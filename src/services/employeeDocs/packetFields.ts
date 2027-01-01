import { EmployeeDocumentField } from './types';

export interface PresentedPacketField extends EmployeeDocumentField {
  hidden?: boolean;
  derived?: boolean;
  helpText?: string;
  questionnaireKey?: string;
}

const TSHIRT_RE = /t-?shirt/i;
const OTHER_LAST_NAMES_RE = /other last names/i;
const DEPARTMENT_RE = /\b(department|dept|job title|department or role|emp_department)\b/i;
const START_DATE_RE = /\b(official start date|start date|first day of employment|hire date)\b/i;
const APPROVED_DAY_OFF_RE = /approved days? off|day off approved|approved dayoff/i;
const W4_DERIVED_RE = /\b(f1_0[678]|qualifying children|other dependents|step 3 total|total credits)\b/i;
const LICENSE_RECEIVED_RE = /received (driver'?s? )?license|license received|hr received license/i;

function haystack(field: EmployeeDocumentField): string {
  return `${field.name} ${field.pdfName} ${field.label}`.toLowerCase();
}

export function isTshirtField(field: EmployeeDocumentField): boolean {
  return TSHIRT_RE.test(haystack(field)) || field.canonicalKey === 'tshirtSize';
}

export function isManagerOwnedPacketField(field: EmployeeDocumentField): boolean {
  const text = haystack(field);
  if (field.role === 'manager') return true;
  if (DEPARTMENT_RE.test(text) && !/emergency|i-9|w-4|filing/.test(text)) return true;
  if (START_DATE_RE.test(text) && !/birth|signed|signature/.test(text)) return true;
  if (APPROVED_DAY_OFF_RE.test(text)) return true;
  return false;
}

export function isDerivedW4AmountField(field: EmployeeDocumentField): boolean {
  return W4_DERIVED_RE.test(haystack(field));
}

export function isLicenseReceivedCheckbox(field: EmployeeDocumentField): boolean {
  return LICENSE_RECEIVED_RE.test(haystack(field));
}

export function presentPacketField(field: EmployeeDocumentField): PresentedPacketField | null {
  if (isTshirtField(field) || isLicenseReceivedCheckbox(field)) return null;

  const next: PresentedPacketField = { ...field };
  if (OTHER_LAST_NAMES_RE.test(haystack(field))) {
    next.label = 'Other Last Names Used (If Any)';
    next.required = false;
  }
  if (isManagerOwnedPacketField(field)) {
    next.role = 'manager';
    next.required = false;
    next.canonicalKey = undefined;
    if (DEPARTMENT_RE.test(haystack(field))) next.label = field.label || 'Department or role';
    if (START_DATE_RE.test(haystack(field))) {
      next.label = /i-9|employer/.test(haystack(field)) ? field.label : 'Official start date';
      next.type = field.type === 'text' ? 'date' : field.type;
    }
    if (APPROVED_DAY_OFF_RE.test(haystack(field))) next.label = field.label || 'Approved days off';
  }
  if (isDerivedW4AmountField(field)) {
    next.derived = true;
    next.hidden = true;
    next.required = false;
    next.helpText = 'Filled from the plain-language tax questions. The official W-4 still stores the dollar amounts.';
  }
  if (/f1_09|other income/.test(haystack(field))) {
    next.questionnaireKey = 'otherIncome';
    next.helpText = 'Only if you have income that is not from a job, such as interest or retirement pay.';
  }
  if (/f1_10|\bdeductions\b/.test(haystack(field)) && /w-4|f1_10|withhold/.test(haystack(field))) {
    next.questionnaireKey = 'deductions';
    next.helpText = 'Only if you plan to claim deductions other than the standard deduction.';
  }
  if (/f1_11|extra withholding/.test(haystack(field))) {
    next.questionnaireKey = 'extraWithholding';
    next.helpText = 'Only if you want extra tax taken out of each paycheck.';
  }
  return next;
}

function plainField(field: EmployeeDocumentField): EmployeeDocumentField {
  const maybeDoc = field as EmployeeDocumentField & { toObject?: () => EmployeeDocumentField };
  return typeof maybeDoc.toObject === 'function' ? maybeDoc.toObject() : { ...field };
}

export function presentPacketFields(fields: EmployeeDocumentField[] = []): PresentedPacketField[] {
  return fields
    .map((field) => presentPacketField(plainField(field)))
    .filter((field): field is PresentedPacketField => Boolean(field));
}

export function packetFieldNamesToDrop(fields: EmployeeDocumentField[] = []): Set<string> {
  return new Set(fields.filter((field) => isTshirtField(field) || isLicenseReceivedCheckbox(field)).map((field) => field.name));
}
