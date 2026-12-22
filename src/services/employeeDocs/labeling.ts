import { PAGE1_NEW_HIRE_LABELS } from './builtinCatalog';
import { sortFields } from './pdfExtract';
import {
  CanonicalKey,
  EmployeeDocumentField,
  FieldRole,
  PolicySection,
  StepGroup,
} from './types';

const SENSITIVE_RE = /\b(ssn|social security|routing|account number|acct|bank account)\b/i;
const DATE_RE = /\b(date|fecha|mmddyyyy|mm\/dd)\b/i;
const SIGNATURE_RE = /\b(signature|sign here|firma)\b/i;
const MANAGER_RE = /\b(manager|employer|authorized representative|hr representative|company representative|management name|emp or auth|employer or ar)\b/i;
const EMPLOYEE_SIG_RE = /\b(signature of employee|employee signature|applicant signature)\b/i;

function humanizeName(name: string): string {
  if (/^dhFormfield-/i.test(name)) return '';
  return name
    .replace(/topmostSubform.*?(f\d_\d+|c\d_\d+).*$/i, '$1')
    .replace(/[_\[\].]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function inferCanonicalKey(label: string, type: string): CanonicalKey | undefined {
  const text = label.toLowerCase();
  if (type === 'signature') return undefined;
  if (/\b(ssn|social security)\b/.test(text)) return 'ssn';
  if (/\brouting\b/.test(text)) return 'routingNumber';
  if (/\baccount number\b/.test(text) || /\bacct\b/.test(text)) return 'accountNumber';
  if (/\bbank name\b/.test(text)) return 'bankName';
  if (/\b(date of birth|birth date|dob|fecha de nacimiento)\b/.test(text)) return 'dob';
  if (/\b(e-?mail|correo)\b/.test(text) && !/emergency|emergencia/.test(text)) return 'email';
  if (/\b(phone|telephone|tel[eé]fono)\b/.test(text) && /emergency|emergencia/.test(text)) return 'emergencyContactPhone';
  if (/\b(phone|telephone|tel[eé]fono)\b/.test(text)) return 'phone';
  if (/\bemergency contact email\b/.test(text)) return 'emergencyContactEmail';
  if (/\bemergency\b/.test(text) && /\b(name|nombre)\b/.test(text)) return 'emergencyContactName';
  if (/\b(first name|given name|nombre)\b/.test(text) && !/last|apellido|emergency/.test(text)) return 'firstName';
  if (/\b(last name|family name|apellido)\b/.test(text)) return 'lastName';
  if (/\b(printed name|full name|employee name|applicant name)\b/.test(text)) return 'fullName';
  if (/\b(street|home address|full address|direcci[oó]n)\b/.test(text)) return 'streetAddress';
  if (/\bcity\b/.test(text)) return 'city';
  if (/\b(zip|postal)\b/.test(text)) return 'zip';
  if (/\bstate\b/.test(text) && !/united states/.test(text)) return 'state';
  if (DATE_RE.test(text) && !/\b(birth|rehire|expir|expiration|start|first day)\b/.test(text) && !/\bexp date\b/.test(text)) return 'signedDate';
  return undefined;
}

function inferStepGroup(field: EmployeeDocumentField, policyPages: Set<number>): StepGroup {
  if (field.stepGroup) return field.stepGroup;
  if (policyPages.has(field.page) || field.type === 'signature' || field.canonicalKey === 'signedDate') return 'policies';
  if (field.canonicalKey && ['ssn', 'routingNumber', 'accountNumber', 'bankName'].includes(field.canonicalKey)) {
    return field.canonicalKey === 'ssn' ? 'personal' : 'payroll_tax';
  }
  if (field.page >= 26) return 'licensing';
  if (field.canonicalKey) return 'personal';
  return 'additional';
}

function sectionForPage(page: number, policySections: PolicySection[]): string | undefined {
  return policySections.find((section) => section.pages.includes(page))?.title;
}

function applyPatch(field: EmployeeDocumentField, patch: Partial<EmployeeDocumentField>): EmployeeDocumentField {
  return { ...field, ...patch, rect: field.rect, name: field.name, pdfName: field.pdfName };
}

function looksLikeDateField(field: EmployeeDocumentField): boolean {
  if (field.type === 'checkbox' || field.type === 'radio' || field.type === 'dropdown' || field.type === 'signature') return false;
  if (field.canonicalKey === 'dob' || field.canonicalKey === 'startDate') return false;
  if (/\b(exp|expiration|birth|rehire|first day)\b/i.test(`${field.label} ${field.pdfName}`)) return false;
  if (field.type === 'date' || field.canonicalKey === 'signedDate') return true;
  if (field.type !== 'text') return false;
  if (field.rect.width > 0 && field.rect.width <= 190 && field.rect.height <= 28) return true;
  return DATE_RE.test(field.label) || DATE_RE.test(field.pdfName);
}

function classifyPolicyPage(fields: EmployeeDocumentField[], sectionTitle?: string): EmployeeDocumentField[] {
  const signatures = fields.filter((field) => field.type === 'signature' || SIGNATURE_RE.test(field.label));
  const remaining = fields.filter((field) => !signatures.includes(field) && field.type === 'text');
  const dateCandidate = [...remaining]
    .filter((field) => field.role !== 'manager')
    .sort((a, b) => a.rect.width - b.rect.width)[0];
  const dateFields = dateCandidate && (looksLikeDateField(dateCandidate) || dateCandidate.rect.width <= 190)
    ? [dateCandidate]
    : remaining.filter((field) => looksLikeDateField(field) && field.role !== 'manager');
  const textFields = remaining.filter((field) => !dateFields.includes(field));

  return fields.map((field) => {
    if (signatures.includes(field) || field.type === 'signature') {
      const manager = MANAGER_RE.test(field.label) && !EMPLOYEE_SIG_RE.test(field.label);
      return applyPatch(field, {
        type: 'signature',
        label: manager ? 'Manager signature' : 'Employee signature',
        role: manager ? 'manager' : 'employee',
        required: !manager,
        canonicalKey: undefined,
        stepGroup: 'policies',
        section: sectionTitle,
      });
    }
    if (dateFields.includes(field)) {
      return applyPatch(field, {
        type: 'date',
        label: field.role === 'manager' ? 'Manager date' : 'Date',
        canonicalKey: field.role === 'manager' ? undefined : 'signedDate',
        required: field.role !== 'manager',
        stepGroup: 'policies',
        section: sectionTitle,
      });
    }
    if (textFields.includes(field)) {
      const namedManager = MANAGER_RE.test(field.label) || /manager/i.test(field.label);
      const isFirstText = textFields[0] === field;
      const manager = namedManager || !isFirstText;
      return applyPatch(field, {
        label: manager ? 'Manager name' : 'Employee name',
        canonicalKey: manager ? undefined : 'fullName',
        role: manager ? 'manager' : 'employee',
        required: !manager,
        stepGroup: 'policies',
        section: sectionTitle,
      });
    }
    return field;
  });
}

function labelKnownField(field: EmployeeDocumentField): Partial<EmployeeDocumentField> | null {
  const name = field.pdfName;
  const lower = name.toLowerCase();

  if (name === 'Last Name (Family Name)' || name === 'Last Name Family Name from Section 1' || name === 'Last Name Family Name from Section 1-2') {
    return { label: 'Last name', canonicalKey: 'lastName', required: name === 'Last Name (Family Name)', stepGroup: 'personal' };
  }
  if (name === 'First Name Given Name' || name === 'First Name Given Name from Section 1' || name === 'First Name Given Name from Section 1-2') {
    return { label: 'First name', canonicalKey: 'firstName', required: name === 'First Name Given Name', stepGroup: 'personal' };
  }
  if (/middle initial/i.test(name)) return { label: 'Middle initial', stepGroup: 'personal' };
  if (/other last names/i.test(name)) return { label: 'Other last names used', stepGroup: 'personal' };
  if (name === 'Address Street Number and Name' || name === 'Home Address') {
    return { label: 'Street address', canonicalKey: 'streetAddress', required: true, stepGroup: 'personal' };
  }
  if (/apt number/i.test(name)) return { label: 'Apartment number', stepGroup: 'personal' };
  if (name === 'City or Town' || name === 'City') return { label: 'City', canonicalKey: 'city', required: true, stepGroup: 'personal' };
  if (name === 'State') return { label: 'State', canonicalKey: 'state', required: true, stepGroup: 'personal' };
  if (name === 'ZIP Code' || name === 'Zip Code') return { label: 'ZIP code', canonicalKey: 'zip', required: true, stepGroup: 'personal' };
  if (/date of birth|birth date/i.test(name)) return { label: 'Date of birth', canonicalKey: 'dob', type: 'date', required: true, stepGroup: 'personal' };
  if (/e-mail address|employees e-mail/i.test(name)) return { label: 'Email', canonicalKey: 'email', required: true, stepGroup: 'personal' };
  if (name === 'Telephone Number' || name === 'Home Phone') return { label: 'Phone', canonicalKey: 'phone', required: true, stepGroup: 'personal' };
  if (/social security/i.test(name) || name === 'SSN') return { label: 'Social Security Number', canonicalKey: 'ssn', sensitive: true, required: true, stepGroup: 'personal' };
  if (name === 'CB_1') return { label: 'I-9: U.S. citizen', stepGroup: 'personal' };
  if (name === 'CB_2') return { label: 'I-9: Noncitizen national', stepGroup: 'personal' };
  if (name === 'CB_3') return { label: 'I-9: Lawful permanent resident', stepGroup: 'personal' };
  if (name === 'CB_4') return { label: 'I-9: Alien authorized to work', stepGroup: 'personal' };
  if (/signature of employee/i.test(name)) return { label: 'Employee signature', type: 'signature', required: true, stepGroup: 'personal' };
  if (/today'?s date mmddyy/i.test(name) && !/s2/i.test(name)) return { label: 'Date', canonicalKey: 'signedDate', type: 'date', required: true, stepGroup: 'personal' };
  if (/signature of employer|signature of emp rep|name of emp or auth|s2 todays date|firstdayemployed|employers business/i.test(lower) || /employer/i.test(name)) {
    return { label: humanizeName(name) || name, role: 'manager', required: false, stepGroup: 'additional' };
  }
  if (/preparer|translator/i.test(name) || name.startsWith('PT ') || /^318005784/.test(name) || /sig date mmddyyyy/i.test(name)) {
    return { label: humanizeName(name) || 'Preparer / translator', required: false, role: 'manager', stepGroup: 'additional' };
  }
  if (/todays date/i.test(name) && /emp|rehire|section/i.test(name) === false && /Todays Date/.test(name)) {
    return { label: 'Employer date', type: 'date', role: 'manager', required: false, stepGroup: 'additional' };
  }
  if (/f1_01/.test(name)) return { label: 'W-4 first name and middle initial', canonicalKey: 'firstName', required: true, stepGroup: 'payroll_tax' };
  if (/f1_02/.test(name)) return { label: 'W-4 last name', canonicalKey: 'lastName', required: true, stepGroup: 'payroll_tax' };
  if (/f1_05/.test(name)) return { label: 'W-4 Social Security Number', canonicalKey: 'ssn', sensitive: true, required: true, stepGroup: 'payroll_tax' };
  if (/f1_03/.test(name)) return { label: 'W-4 address', canonicalKey: 'streetAddress', required: true, stepGroup: 'payroll_tax' };
  if (/f1_04/.test(name)) return { label: 'W-4 city, state, and ZIP', stepGroup: 'payroll_tax' };
  if (/c1_1\[0\]/.test(name)) return { label: 'W-4 filing status: Single or married filing separately', stepGroup: 'payroll_tax' };
  if (/c1_1\[1\]/.test(name)) return { label: 'W-4 filing status: Married filing jointly', stepGroup: 'payroll_tax' };
  if (/c1_1\[2\]/.test(name)) return { label: 'W-4 filing status: Head of household', stepGroup: 'payroll_tax' };
  if (/c1_2/.test(name)) return { label: 'W-4 multiple jobs or spouse works', stepGroup: 'payroll_tax' };
  if (/f1_06/.test(name)) return { label: 'W-4 qualifying children amount', stepGroup: 'payroll_tax' };
  if (/f1_07/.test(name)) return { label: 'W-4 other dependents amount', stepGroup: 'payroll_tax' };
  if (/f1_09/.test(name)) return { label: 'W-4 other income', stepGroup: 'payroll_tax' };
  if (/f1_10/.test(name)) return { label: 'W-4 deductions', stepGroup: 'payroll_tax' };
  if (/f1_11/.test(name)) return { label: 'W-4 extra withholding', stepGroup: 'payroll_tax' };
  if (/f1_12/.test(name)) return { label: 'W-4 extra withholding (additional)', stepGroup: 'payroll_tax' };
  if (/f3_/.test(name)) return { label: `W-4 worksheet ${name.match(/f3_(\d+)/)?.[1] || ''}`.trim(), required: false, stepGroup: 'payroll_tax' };
  if (name === 'First Name') return { label: 'First name', canonicalKey: 'firstName', required: true, stepGroup: 'licensing' };
  if (name === 'Last Name') return { label: 'Last name', canonicalKey: 'lastName', required: true, stepGroup: 'licensing' };
  if (name === 'Middle Name') return { label: 'Middle name', stepGroup: 'licensing' };
  if (name === 'Alias') return { label: 'Alias', stepGroup: 'licensing' };
  if (name === 'Work Phone') return { label: 'Work phone', stepGroup: 'licensing' };
  if (name === 'Citizenship') return { label: 'Citizenship', stepGroup: 'licensing' };
  if (name === 'Birth Date') return { label: 'Birth date', canonicalKey: 'dob', type: 'date', required: true, stepGroup: 'licensing' };
  if (name === 'DL Numbe') return { label: 'Driver license number', sensitive: true, stepGroup: 'licensing' };
  if (name === 'Sate of Issuance') return { label: 'Driver license state of issuance', stepGroup: 'licensing' };
  if (/criminal hist/i.test(name)) return { label: humanizeName(name) || 'Criminal history', stepGroup: 'licensing' };
  if (name === 'Employing Dealer #' || name === 'Dealer Name') return { label: humanizeName(name) || name, role: 'manager', stepGroup: 'licensing' };
  if (name === 'I am citizen' || name === 'I qualify' || /^alien /.test(name)) return { label: humanizeName(name) || name, stepGroup: 'licensing' };
  if (name === 'Clear form') return { label: 'Clear form', required: false, stepGroup: 'licensing' };
  return null;
}

function labelPage1NewHire(fields: EmployeeDocumentField[]): EmployeeDocumentField[] {
  const pageFields = sortFields(fields.filter((field) => field.page === 1));
  if (pageFields.length < 16) return fields;
  const labeled = new Map<string, EmployeeDocumentField>();
  pageFields.forEach((field, index) => {
    const spec = PAGE1_NEW_HIRE_LABELS[index];
    if (!spec) {
      labeled.set(field.name, field);
      return;
    }
    labeled.set(field.name, applyPatch(field, {
      label: spec.label,
      canonicalKey: spec.canonicalKey,
      sensitive: !!spec.sensitive,
      required: spec.required ?? false,
      type: spec.type || (field.type === 'signature' ? 'signature' : spec.canonicalKey === 'signedDate' ? 'date' : field.type),
      stepGroup: spec.stepGroup,
      section: 'New Hire Information',
      role: 'employee',
    }));
  });
  return fields.map((field) => labeled.get(field.name) || field);
}

function labelWelcomePages(slug: string | undefined, fields: EmployeeDocumentField[]): EmployeeDocumentField[] {
  const welcomePages = slug?.includes('sales') ? [4, 5] : slug?.includes('location-sharing') ? [] : [3, 4];
  if (!welcomePages.length) return fields;
  return fields.map((field) => {
    if (!welcomePages.includes(field.page)) return field;
    const pageFields = sortFields(fields.filter((item) => item.page === field.page));
    const index = pageFields.findIndex((item) => item.name === field.name);
    if (field.page === welcomePages[0] && pageFields.length >= 3 && field.type !== 'signature') {
      const labels = ['T-shirt size', 'Official start date', 'Preferred 5-digit key machine code'];
      const keys: Array<CanonicalKey | undefined> = ['tshirtSize', 'startDate', 'keyCode'];
      return applyPatch(field, {
        label: labels[index] || field.label,
        canonicalKey: keys[index],
        type: keys[index] === 'startDate' ? 'date' : field.type,
        required: index !== 1,
        stepGroup: 'personal',
        section: 'Welcome',
      });
    }
    if (field.type === 'signature') {
      return applyPatch(field, {
        label: 'Employee signature',
        required: true,
        stepGroup: 'policies',
        section: 'Welcome',
      });
    }
    if (looksLikeDateField(field) || field.rect.width <= 140) {
      return applyPatch(field, {
        label: 'Date',
        type: 'date',
        canonicalKey: 'signedDate',
        required: true,
        stepGroup: 'policies',
        section: 'Welcome',
      });
    }
    return applyPatch(field, {
      label: 'Employee name',
      canonicalKey: 'fullName',
      required: true,
      stepGroup: 'policies',
      section: 'Welcome',
    });
  });
}

export function labelExtractedFields(
  fields: EmployeeDocumentField[],
  options: { slug?: string; policySections?: PolicySection[]; builtIn?: boolean } = {},
): EmployeeDocumentField[] {
  const policySections = options.policySections || [];
  const policyPages = new Set(policySections.flatMap((section) => section.pages));
  let next = sortFields(fields).map((field) => {
    const known = labelKnownField(field);
    const human = humanizeName(field.pdfName);
    const label = known?.label || human || field.label;
    const type = (known?.type || (field.type === 'text' && SIGNATURE_RE.test(label) ? 'signature' : field.type)) as EmployeeDocumentField['type'];
    const role: FieldRole = known?.role
      || (/preparer|translator/i.test(label) ? 'manager' : null)
      || (MANAGER_RE.test(label) && !EMPLOYEE_SIG_RE.test(label) ? 'manager' : 'employee');
    const canonicalKey = role === 'manager' ? undefined : (known?.canonicalKey || inferCanonicalKey(label, type));
    const sensitive = known?.sensitive ?? (SENSITIVE_RE.test(label) || canonicalKey === 'ssn' || canonicalKey === 'routingNumber' || canonicalKey === 'accountNumber');
    return applyPatch(field, {
      ...known,
      label: label || `Field on page ${field.page}`,
      type: type === 'text' && (canonicalKey === 'signedDate' || SIGNATURE_RE.test(label)) ? (SIGNATURE_RE.test(label) ? 'signature' : 'date') : type,
      canonicalKey,
      sensitive,
      role,
      required: known?.required ?? (role === 'employee' && (type === 'signature' || canonicalKey === 'signedDate')),
      section: known?.section || sectionForPage(field.page, policySections),
    });
  });

  if (options.builtIn) {
    next = labelPage1NewHire(next);
    next = labelWelcomePages(options.slug, next);
    const byPage = new Map<number, EmployeeDocumentField[]>();
    for (const field of next) {
      const list = byPage.get(field.page) || [];
      list.push(field);
      byPage.set(field.page, list);
    }
    const policyish = new Set(
      policySections
        .filter((section) => !['i9', 'w4', 'tc-303', 'welcome'].includes(section.id))
        .flatMap((section) => section.pages),
    );
    next = next.map((field) => {
      if (!policyish.has(field.page)) return field;
      const pageFields = byPage.get(field.page) || [];
      const classified = classifyPolicyPage(pageFields, sectionForPage(field.page, policySections));
      return classified.find((item) => item.name === field.name) || field;
    });

    if (options.slug?.includes('location-sharing')) {
      next = next.map((field) => {
        if (field.page === 2 || field.page === 5) {
          if (field.type === 'signature') {
            return applyPatch(field, { label: 'Employee signature', required: true, stepGroup: 'policies', role: 'employee' });
          }
          if (looksLikeDateField(field) || field.rect.width <= 170) {
            return applyPatch(field, { label: 'Date', type: 'date', canonicalKey: 'signedDate', required: true, stepGroup: 'policies' });
          }
          return applyPatch(field, { label: field.page === 2 ? 'Printed name' : 'Employee name', canonicalKey: 'fullName', required: true, stepGroup: 'policies' });
        }
        return field;
      });
    }

    if (options.slug?.includes('sales')) {
      next = next.map((field) => {
        if (field.page === 27 && field.type === 'signature') {
          return applyPatch(field, { label: 'Applicant signature', required: true, stepGroup: 'licensing', role: 'employee' });
        }
        if (field.page === 27 && field.type !== 'signature' && field.type !== 'checkbox') {
          if (field.rect.width <= 40) {
            return applyPatch(field, { label: 'Date', type: 'date', canonicalKey: 'signedDate', required: true, stepGroup: 'licensing' });
          }
          if (/^dhFormfield-/.test(field.pdfName)) {
            return applyPatch(field, { label: 'Printed name', canonicalKey: 'fullName', required: true, stepGroup: 'licensing' });
          }
        }
        if (field.page === 28) {
          if (field.type === 'signature') return applyPatch(field, { label: 'Applicant signature', required: true, stepGroup: 'licensing' });
          if (looksLikeDateField(field) || field.rect.width <= 100) {
            return applyPatch(field, { label: 'Date', type: 'date', canonicalKey: 'signedDate', required: true, stepGroup: 'licensing' });
          }
          return applyPatch(field, { label: 'Printed applicant name', canonicalKey: 'fullName', required: true, stepGroup: 'licensing' });
        }
        return field;
      });
    }
  }

  next = next.map((field) => {
    if (!/^dhFormfield-/i.test(field.pdfName)) return field;
    if (field.label && !/^dhFormfield-/i.test(field.label) && field.canonicalKey) return field;
    if (field.type === 'signature') {
      return applyPatch(field, {
        label: field.role === 'manager' ? 'Manager signature' : 'Employee signature',
        required: field.role !== 'manager',
        stepGroup: field.stepGroup || 'policies',
      });
    }
    if ((field.page === 15 || field.page === 18 || field.page === 19 || field.page === 22) && field.type === 'text' && field.rect.width <= 120 && !field.canonicalKey) {
      return applyPatch(field, {
        label: 'Date',
        type: 'date',
        canonicalKey: field.role === 'manager' ? undefined : 'signedDate',
        required: field.role !== 'manager',
        stepGroup: field.stepGroup || 'payroll_tax',
      });
    }
    return field;
  });

  return sortFields(next).map((field) => ({
    ...field,
    canonicalKey: field.role === 'manager' ? undefined : field.canonicalKey,
    stepGroup: field.stepGroup || inferStepGroup(field, policyPages),
    section: field.section || sectionForPage(field.page, policySections),
  }));
}

export function canonicalFieldCatalog(fields: EmployeeDocumentField[]) {
  const seen = new Map<string, { key: string; label: string; stepGroup?: string; sensitive: boolean; fieldNames: string[] }>();
  for (const field of fields) {
    if (!field.canonicalKey || field.role !== 'employee') continue;
    const existing = seen.get(field.canonicalKey);
    if (existing) {
      existing.fieldNames.push(field.name);
      existing.sensitive = existing.sensitive || field.sensitive;
    } else {
      seen.set(field.canonicalKey, {
        key: field.canonicalKey,
        label: field.label,
        stepGroup: field.stepGroup,
        sensitive: field.sensitive,
        fieldNames: [field.name],
      });
    }
  }
  return [...seen.values()];
}
