import { EmployeeDocumentField } from './types';

/** IRS Form W-4 (2024 and later) Step 3 amounts. */
export const W4_QUALIFYING_CHILD_CREDIT = 2200;
export const W4_OTHER_DEPENDENT_CREDIT = 500;

export type W4FilingStatus = 'single' | 'married' | 'head_of_household';
export type I9Citizenship = 'citizen' | 'noncitizen_national' | 'permanent_resident' | 'alien_authorized';

export interface TaxAnswers {
  filingStatus?: W4FilingStatus | '';
  multipleJobs?: boolean;
  exemptFromWithholding?: boolean;
  claimDependents?: boolean;
  qualifyingChildrenCount?: number | string;
  otherDependentsCount?: number | string;
  hasOtherIncome?: boolean;
  otherIncome?: string;
  hasDeductions?: boolean;
  deductions?: string;
  wantsExtraWithholding?: boolean;
  extraWithholding?: string;
  citizenship?: I9Citizenship | '';
  uscisNumber?: string;
  workAuthorizationExpires?: string;
  i94Number?: string;
  foreignPassport?: string;
}

export interface QuestionnaireQuestion {
  key: string;
  label: string;
  helpText: string;
  type: 'choice' | 'yesno' | 'number' | 'text' | 'date';
  required: boolean;
  options?: Array<{ value: string; label: string }>;
  showWhen?: Record<string, string | boolean>;
}

export const TAX_WITHHOLDING_NOTICE =
  'Info added here is solely used for tax purposes and is required by law.';

export function taxQuestionnaire(): {
  notice: string;
  questions: QuestionnaireQuestion[];
  creditsHelp: string;
} {
  return {
    notice: TAX_WITHHOLDING_NOTICE,
    creditsHelp:
      'Total credits lower the tax taken from your pay. Most people only enter this if they have children under 17 or other dependents they support. If you are not sure, leave the dependent questions at zero. A parent, spouse, or tax preparer can help.',
    questions: [
      {
        key: 'filingStatus',
        label: 'How do you plan to file your taxes?',
        helpText: 'Pick the status you expect to use on your tax return. If you are unsure, Single or married filing separately is the most common choice for one job.',
        type: 'choice',
        required: true,
        options: [
          { value: 'single', label: 'Single or married filing separately' },
          { value: 'married', label: 'Married filing jointly' },
          { value: 'head_of_household', label: 'Head of household' },
        ],
      },
      {
        key: 'multipleJobs',
        label: 'Do you have more than one job, or does your spouse also work?',
        helpText: 'Answer yes only if you or your spouse will have another job this year. This helps avoid owing tax later.',
        type: 'yesno',
        required: false,
        showWhen: { filingStatus: 'married' },
      },
      {
        key: 'exemptFromWithholding',
        label: 'Are you exempt from federal tax withholding?',
        helpText: 'Most people are not exempt. Only choose yes if you had no federal tax liability last year and expect none this year.',
        type: 'yesno',
        required: false,
      },
      {
        key: 'claimDependents',
        label: 'Do you want to claim children or other dependents?',
        helpText: 'If yes, we will ask how many. You do not need to calculate dollar amounts.',
        type: 'yesno',
        required: false,
        showWhen: { exemptFromWithholding: false },
      },
      {
        key: 'qualifyingChildrenCount',
        label: 'How many kids do you have?',
        helpText: 'Count children under age 17 who live with you and who you support. We convert this to the official W-4 amount.',
        type: 'number',
        required: false,
        showWhen: { claimDependents: true },
      },
      {
        key: 'otherDependentsCount',
        label: 'Total amount of other dependents',
        helpText: 'Count other dependents who are not qualifying children under 17, such as an older child or a parent you support.',
        type: 'number',
        required: false,
        showWhen: { claimDependents: true },
      },
      {
        key: 'hasOtherIncome',
        label: 'Do you have other income that is not from a job?',
        helpText: 'Examples are interest, dividends, or retirement pay. Most people with only this job can answer no.',
        type: 'yesno',
        required: false,
        showWhen: { exemptFromWithholding: false },
      },
      {
        key: 'otherIncome',
        label: 'About how much other income this year?',
        helpText: 'A yearly estimate is enough. Leave blank if you answered no.',
        type: 'text',
        required: false,
        showWhen: { hasOtherIncome: true },
      },
      {
        key: 'hasDeductions',
        label: 'Do you plan to claim deductions beyond the standard deduction?',
        helpText: 'Most people use the standard deduction and can answer no. Itemized deductions include things like large charitable gifts or mortgage interest.',
        type: 'yesno',
        required: false,
        showWhen: { exemptFromWithholding: false },
      },
      {
        key: 'deductions',
        label: 'Deduction amount',
        helpText: 'Only if you answered yes. This is the extra deduction amount from the W-4 worksheet, not your whole income.',
        type: 'text',
        required: false,
        showWhen: { hasDeductions: true },
      },
      {
        key: 'wantsExtraWithholding',
        label: 'Do you want extra tax taken out of each paycheck?',
        helpText: 'Optional. Some people do this so they owe less at tax time.',
        type: 'yesno',
        required: false,
        showWhen: { exemptFromWithholding: false },
      },
      {
        key: 'extraWithholding',
        label: 'Extra amount per paycheck',
        helpText: 'Only if you answered yes.',
        type: 'text',
        required: false,
        showWhen: { wantsExtraWithholding: true },
      },
    ],
  };
}

export function i9Questionnaire(): { questions: QuestionnaireQuestion[] } {
  return {
    questions: [
      {
        key: 'citizenship',
        label: 'What is your citizenship or immigration status?',
        helpText: 'This is required for the I-9. Only the follow-up boxes for the status you pick will be needed.',
        type: 'choice',
        required: true,
        options: [
          { value: 'citizen', label: 'U.S. citizen' },
          { value: 'noncitizen_national', label: 'Noncitizen national' },
          { value: 'permanent_resident', label: 'Lawful permanent resident' },
          { value: 'alien_authorized', label: 'Alien authorized to work' },
        ],
      },
      {
        key: 'uscisNumber',
        label: 'USCIS or A-Number',
        helpText: 'Required for lawful permanent residents.',
        type: 'text',
        required: true,
        showWhen: { citizenship: 'permanent_resident' },
      },
      {
        key: 'workAuthorizationExpires',
        label: 'Work authorization expiration date',
        helpText: 'Required if your authorization to work has an end date.',
        type: 'date',
        required: false,
        showWhen: { citizenship: 'alien_authorized' },
      },
      {
        key: 'i94Number',
        label: 'Form I-94 admission number',
        helpText: 'Fill this only if you were given an I-94 number.',
        type: 'text',
        required: false,
        showWhen: { citizenship: 'alien_authorized' },
      },
      {
        key: 'foreignPassport',
        label: 'Foreign passport number and country',
        helpText: 'Fill this only if you are using a foreign passport for work authorization.',
        type: 'text',
        required: false,
        showWhen: { citizenship: 'alien_authorized' },
      },
    ],
  };
}

function asCount(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.min(20, Math.floor(parsed));
}

function money(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const parsed = Number(text.replace(/[$,]/g, ''));
  if (!Number.isFinite(parsed) || parsed < 0) return '';
  return String(Math.round(parsed));
}

function fieldMatches(field: EmployeeDocumentField, pattern: RegExp): boolean {
  return pattern.test(`${field.name} ${field.pdfName} ${field.label}`);
}

function setCheckbox(values: Record<string, string | boolean>, fields: EmployeeDocumentField[], pattern: RegExp, checked: boolean) {
  for (const field of fields) {
    if (field.type === 'checkbox' && fieldMatches(field, pattern)) values[field.name] = checked;
  }
}

function setText(values: Record<string, string | boolean>, fields: EmployeeDocumentField[], pattern: RegExp, value: string) {
  if (!value) return;
  for (const field of fields) {
    if (field.type !== 'checkbox' && field.type !== 'signature' && fieldMatches(field, pattern)) {
      values[field.name] = value;
    }
  }
}

export function readTaxAnswers(body: Record<string, any> | undefined): TaxAnswers {
  const raw = body?.taxAnswers && typeof body.taxAnswers === 'object' ? body.taxAnswers : body;
  if (!raw || typeof raw !== 'object') return {};
  const filing = String(raw.filingStatus || '').trim();
  const citizenship = String(raw.citizenship || '').trim();
  return {
    filingStatus: filing === 'single' || filing === 'married' || filing === 'head_of_household' ? filing : '',
    multipleJobs: raw.multipleJobs === true || raw.multipleJobs === 'true',
    exemptFromWithholding: raw.exemptFromWithholding === true || raw.exemptFromWithholding === 'true',
    claimDependents: raw.claimDependents === true || raw.claimDependents === 'true',
    qualifyingChildrenCount: raw.qualifyingChildrenCount,
    otherDependentsCount: raw.otherDependentsCount,
    hasOtherIncome: raw.hasOtherIncome === true || raw.hasOtherIncome === 'true',
    otherIncome: raw.otherIncome,
    hasDeductions: raw.hasDeductions === true || raw.hasDeductions === 'true',
    deductions: raw.deductions,
    wantsExtraWithholding: raw.wantsExtraWithholding === true || raw.wantsExtraWithholding === 'true',
    extraWithholding: raw.extraWithholding,
    citizenship: ['citizen', 'noncitizen_national', 'permanent_resident', 'alien_authorized'].includes(citizenship)
      ? citizenship as I9Citizenship
      : '',
    uscisNumber: raw.uscisNumber,
    workAuthorizationExpires: raw.workAuthorizationExpires,
    i94Number: raw.i94Number,
    foreignPassport: raw.foreignPassport,
  };
}

export function applyTaxAnswers(
  fields: EmployeeDocumentField[],
  answers: TaxAnswers,
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  if (answers.filingStatus === 'single') setCheckbox(values, fields, /c1_1\[0\]|single or married filing separately/i, true);
  if (answers.filingStatus === 'married') setCheckbox(values, fields, /c1_1\[1\]|married filing jointly/i, true);
  if (answers.filingStatus === 'head_of_household') setCheckbox(values, fields, /c1_1\[2\]|head of household/i, true);
  if (answers.filingStatus) {
    setCheckbox(values, fields, /c1_1\[0\]|single or married filing separately/i, answers.filingStatus === 'single');
    setCheckbox(values, fields, /c1_1\[1\]|married filing jointly/i, answers.filingStatus === 'married');
    setCheckbox(values, fields, /c1_1\[2\]|head of household/i, answers.filingStatus === 'head_of_household');
  }
  if (answers.multipleJobs != null) setCheckbox(values, fields, /c1_2|multiple jobs/i, Boolean(answers.multipleJobs));
  if (answers.exemptFromWithholding != null) {
    setCheckbox(values, fields, /c1_3|exempt from withholding/i, Boolean(answers.exemptFromWithholding));
  }

  const children = answers.claimDependents ? asCount(answers.qualifyingChildrenCount) : 0;
  const others = answers.claimDependents ? asCount(answers.otherDependentsCount) : 0;
  const childAmount = children * W4_QUALIFYING_CHILD_CREDIT;
  const otherAmount = others * W4_OTHER_DEPENDENT_CREDIT;
  const total = childAmount + otherAmount;
  if (answers.claimDependents || answers.qualifyingChildrenCount != null || answers.otherDependentsCount != null) {
    setText(values, fields, /f1_06|qualifying children/i, childAmount ? String(childAmount) : '0');
    setText(values, fields, /f1_07|other dependents/i, otherAmount ? String(otherAmount) : '0');
    setText(values, fields, /f1_08|step 3 total|total credits/i, String(total));
  }
  if (answers.hasOtherIncome) setText(values, fields, /f1_09|other income/i, money(answers.otherIncome));
  if (answers.hasDeductions) setText(values, fields, /f1_10|\bdeductions\b/i, money(answers.deductions));
  if (answers.wantsExtraWithholding) setText(values, fields, /f1_11|extra withholding/i, money(answers.extraWithholding));

  if (answers.citizenship) {
    setCheckbox(values, fields, /^CB_1$|u\.?s\.? citizen/i, answers.citizenship === 'citizen');
    setCheckbox(values, fields, /^CB_2$|noncitizen national/i, answers.citizenship === 'noncitizen_national');
    setCheckbox(values, fields, /^CB_3$|lawful permanent resident/i, answers.citizenship === 'permanent_resident');
    setCheckbox(values, fields, /^CB_4$|alien authorized/i, answers.citizenship === 'alien_authorized');
  }
  if (answers.citizenship === 'permanent_resident' && answers.uscisNumber) {
    setText(values, fields, /uscis|a-?number/i, String(answers.uscisNumber).trim());
  }
  if (answers.citizenship === 'alien_authorized') {
    if (answers.workAuthorizationExpires) setText(values, fields, /exp date|expiration/i, String(answers.workAuthorizationExpires).trim());
    if (answers.i94Number) setText(values, fields, /i-?94|admission/i, String(answers.i94Number).trim());
    if (answers.foreignPassport) setText(values, fields, /foreign passport/i, String(answers.foreignPassport).trim());
  }
  return values;
}

export function mappedW4Amounts(answers: TaxAnswers) {
  const children = answers.claimDependents ? asCount(answers.qualifyingChildrenCount) : 0;
  const others = answers.claimDependents ? asCount(answers.otherDependentsCount) : 0;
  return {
    qualifyingChildrenCount: children,
    otherDependentsCount: others,
    qualifyingChildrenAmount: children * W4_QUALIFYING_CHILD_CREDIT,
    otherDependentsAmount: others * W4_OTHER_DEPENDENT_CREDIT,
    totalCredits: children * W4_QUALIFYING_CHILD_CREDIT + others * W4_OTHER_DEPENDENT_CREDIT,
  };
}
