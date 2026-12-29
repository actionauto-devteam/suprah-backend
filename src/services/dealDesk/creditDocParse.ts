/**
 * Local structured parsing of redacted credit applications and pay stubs.
 * Sensitive values (SSN, DOB) are returned separately and never placed on
 * the AI extraction object.
 */
import { findSsnMatches } from './ssnRedact';

export interface LocalCreditParse {
  data: Record<string, any>;
  sensitive: { ssn?: string; dob?: string };
}

const MONEY = String.raw`\$?\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)`;

function num(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(String(value).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

const NEXT_LABEL =
  'first\\s*name|last\\s*name|given\\s*name|surname|phone|mobile|cell|e-?mail|street|address|city|state|zip|postal|employer|company|job\\s*title|occupation|position|gross|monthly|income|salary|housing|rent|mortgage|residence|credit\\s*score|fico|ssn|social\\s*security|itin|date\\s*of\\s*birth|dob|co[-\\s]?applicant|time\\s*at';

function first(text: string, pattern: RegExp): string | undefined {
  const match = text.match(pattern);
  return match?.[1]?.trim() || undefined;
}

function labeled(text: string, label: string, value: string = `(.+?)(?=\\s+(?:${NEXT_LABEL})\\b|$)`): string | undefined {
  return first(text, new RegExp(`\\b(?:${label})\\s*[:#-]?\\s*${value}`, 'i'));
}

function monthlyFrom(amount: number | undefined, hint: string): number | undefined {
  if (amount == null) return undefined;
  if (/\b(annual|yearly|per year|\/\s*yr|a year)\b/i.test(hint)) return Math.round((amount / 12) * 100) / 100;
  if (/\b(weekly|per week|\/\s*wk)\b/i.test(hint)) return Math.round(amount * 52 / 12 * 100) / 100;
  if (/\b(bi-?weekly|every two weeks)\b/i.test(hint)) return Math.round(amount * 26 / 12 * 100) / 100;
  if (/\b(semi-?monthly|twice a month)\b/i.test(hint)) return Math.round(amount * 2 * 100) / 100;
  return amount;
}

function monthsFrom(text: string, labels: string): number | undefined {
  const years = first(text, new RegExp(`(?:${labels})[^\\n]{0,40}?(\\d+(?:\\.\\d+)?)\\s*(?:years?|yrs?)`, 'i'));
  const months = first(text, new RegExp(`(?:${labels})[^\\n]{0,40}?(\\d+)\\s*(?:months?|mos?)`, 'i'));
  if (!years && !months) {
    const onlyMonths = first(text, new RegExp(`(?:${labels})\\s*[:#-]?\\s*(\\d+)\\b`, 'i'));
    return onlyMonths ? Number(onlyMonths) : undefined;
  }
  return Math.round((Number(years || 0) * 12 + Number(months || 0)) * 10) / 10;
}

function housingStatus(text: string): 'own' | 'rent' | 'family' | 'other' | undefined {
  if (/\b(own(?:er|s)?|mortgage|homeowner)\b/i.test(text) && !/\brent/i.test(text.slice(0, 40))) {
    if (/\bhousing\b|\bresidenc|\brent or own|\bown or rent/i.test(text) || /\bown\b/i.test(text)) return 'own';
  }
  const labeled = first(text, /\b(?:housing(?:\s*status)?|residence(?:\s*type)?|own\s*or\s*rent)\s*[:#-]?\s*(own|rent|family|other|lives with family)\b/i);
  if (!labeled) {
    if (/\brent(?:er|ing)?\b/i.test(text) && /\bhousing|monthly rent|residence\b/i.test(text)) return 'rent';
    return undefined;
  }
  const value = labeled.toLowerCase();
  if (value.startsWith('own')) return 'own';
  if (value.startsWith('rent')) return 'rent';
  if (value.includes('family')) return 'family';
  return 'other';
}

function parsePerson(section: string): Record<string, any> {
  const firstName = labeled(section, 'first\\s*name|given\\s*name', `([A-Za-z][A-Za-z' -]{0,40}?)(?=\\s+(?:${NEXT_LABEL})\\b|$)`);
  const lastName = labeled(section, 'last\\s*name|surname|family\\s*name', `([A-Za-z][A-Za-z' -]{0,40}?)(?=\\s+(?:${NEXT_LABEL})\\b|$)`);
  const phone = first(section, /\b(?:phone|mobile|cell|telephone)\s*[:#-]?\s*([+()\d\s.-]{7,20})/i);
  const email = first(section, /\b(?:e-?mail)\s*[:#-]?\s*([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i);
  const street = labeled(section, 'street(?:\\s*address)?|address', `([0-9].{3,80}?)(?=\\s+(?:${NEXT_LABEL})\\b|$)`);
  const city = labeled(section, 'city', `([A-Za-z][A-Za-z .'-]{1,40}?)(?=\\s+(?:${NEXT_LABEL})\\b|$)`);
  const state = first(section, /\bstate\s*[:#-]?\s*([A-Z]{2})\b/);
  const zip = first(section, /\b(?:zip(?:\s*code)?|postal(?:\s*code)?)\s*[:#-]?\s*(\d{5}(?:-\d{4})?)/i);
  const employer = labeled(section, 'employer(?:\\s*name)?|company');
  const jobTitle = labeled(section, 'job\\s*title|occupation|position');
  const incomeHint = section.match(new RegExp(`\\b((?:gross\\s*)?(?:monthly\\s*)?(?:income|salary|wages)|gross\\s*pay)\\b[^\\n\\d]{0,40}${MONEY}`, 'i'));
  const income = monthlyFrom(num(incomeHint?.[2]), incomeHint?.[0] || '');
  const otherHint = section.match(new RegExp(`\\b(other\\s+(?:monthly\\s+)?income)\\b[^\\n\\d]{0,24}${MONEY}`, 'i'));
  const housingPay = num(first(section, new RegExp(`\\b(?:housing\\s*payment|monthly\\s*rent|rent|mortgage(?:\\s*payment)?)\\b[^\\n\\d]{0,20}${MONEY}`, 'i')));
  const monthlyDebt = num(first(section, new RegExp(`\\b(?:monthly\\s*debt|total\\s*monthly\\s*(?:debt|payments))\\b[^\\n\\d]{0,20}${MONEY}`, 'i')));
  const score = num(first(section, /\b(?:credit\s*score|fico)\s*[:#-]?\s*(\d{3})\b/i));
  const employmentMonths = monthsFrom(section, 'time\\s*(?:at|on)\\s*(?:job|work)|years?\\s*at\\s*(?:job|employer)|employment');
  const residenceMonths = monthsFrom(section, 'time\\s*at\\s*(?:address|residence)|years?\\s*at\\s*(?:address|residence)|residence');

  const person: Record<string, any> = {};
  if (firstName) person.firstName = firstName;
  if (lastName) person.lastName = lastName;
  if (phone) person.phone = phone.replace(/\s+/g, ' ').trim();
  if (email) person.email = email.toLowerCase();
  if (street || city || state || zip) {
    person.address = {};
    if (street) person.address.street = street;
    if (city) person.address.city = city;
    if (state) person.address.state = state;
    if (zip) person.address.zip = zip;
  }
  if (employer) person.employer = employer.replace(/\s{2,}/g, ' ');
  if (jobTitle) person.jobTitle = jobTitle.replace(/\s{2,}/g, ' ');
  if (employmentMonths != null) person.employmentMonths = employmentMonths;
  if (income != null) person.grossMonthlyIncome = income;
  if (otherHint) person.otherMonthlyIncome = monthlyFrom(num(otherHint[2]), otherHint[0] || '');
  const housing = housingStatus(section);
  if (housing) person.housingStatus = housing;
  if (housingPay != null) person.housingPayment = housingPay;
  if (residenceMonths != null) person.residenceMonths = residenceMonths;
  if (monthlyDebt != null) person.monthlyDebt = monthlyDebt;
  if (score != null && score >= 300 && score <= 850) person.creditScore = score;
  return person;
}

function splitApplicantSections(text: string): { applicant: string; coApplicant: string } {
  const match = text.split(/\b(?:co[-\s]?(?:applicant|buyer|borrower|signer)|joint\s+applicant)\b/i);
  return { applicant: match[0] || text, coApplicant: match.slice(1).join('\n') };
}

function parseDob(text: string): string | undefined {
  const raw = first(
    text,
    /\b(?:date\s*of\s*birth|birth\s*date|dob|d\.o\.b\.)\s*[:#-]?\s*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}-\d{2}-\d{2})/i,
  );
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function pickApplicantSsn(rawText: string): string | undefined {
  const matches = findSsnMatches(rawText);
  const applicant = matches.filter((row) => !row.coApplicant);
  const labeled = applicant.filter((row) => row.labeled);
  const pool = labeled.length ? labeled : applicant;
  const unique = [...new Set(pool.map((row) => row.digits))];
  return unique.length === 1 ? unique[0] : undefined;
}

export function parseCreditDocumentText(rawText: string, kind: string): LocalCreditParse {
  const text = String(rawText || '');
  const { applicant, coApplicant } = splitApplicantSections(text);
  const person = parsePerson(applicant);
  const data: Record<string, any> = {};

  if (person.firstName || person.lastName || person.phone || person.email || person.address) {
    data.customer = {
      ...(person.firstName ? { firstName: person.firstName } : {}),
      ...(person.lastName ? { lastName: person.lastName } : {}),
      ...(person.phone ? { phone: person.phone } : {}),
      ...(person.email ? { email: person.email } : {}),
      ...(person.address ? { address: person.address } : {}),
    };
  }

  const creditApp: Record<string, any> = {};
  for (const key of [
    'employer',
    'jobTitle',
    'employmentMonths',
    'grossMonthlyIncome',
    'otherMonthlyIncome',
    'housingStatus',
    'housingPayment',
    'residenceMonths',
    'monthlyDebt',
    'creditScore',
  ]) {
    if (person[key] != null && person[key] !== '') creditApp[key] = person[key];
  }
  if (creditApp.creditScore != null) creditApp.creditScoreSource = 'self_reported';
  if (Object.keys(creditApp).length) data.creditApp = creditApp;

  if (coApplicant.trim()) {
    const co = parsePerson(coApplicant);
    const coBuyer: Record<string, any> = { present: true };
    for (const key of ['firstName', 'lastName', 'phone', 'email', 'address', 'employer', 'jobTitle', 'employmentMonths', 'grossMonthlyIncome', 'otherMonthlyIncome', 'creditScore']) {
      if (co[key] != null && co[key] !== '') coBuyer[key] = co[key];
    }
    if (Object.keys(coBuyer).length > 1) data.coBuyer = coBuyer;
  }

  if (kind === 'proof_income' && !data.creditApp?.grossMonthlyIncome) {
    const stub = parsePerson(text);
    if (stub.grossMonthlyIncome != null || stub.employer) {
      data.creditApp = {
        ...(data.creditApp || {}),
        ...(stub.employer ? { employer: stub.employer } : {}),
        ...(stub.grossMonthlyIncome != null ? { grossMonthlyIncome: stub.grossMonthlyIncome } : {}),
      };
    }
  }

  return {
    data,
    sensitive: {
      ssn: pickApplicantSsn(text),
      dob: parseDob(applicant),
    },
  };
}

export function mergeLocalOverAi(ai: any, local: Record<string, any>): any {
  const out = ai && typeof ai === 'object' ? { ...ai } : {};
  const walk = (target: any, src: any) => {
    for (const [key, value] of Object.entries(src || {})) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        target[key] = walk({ ...(target[key] || {}) }, value);
      } else if (value !== '' && value != null && value !== 0) {
        target[key] = value;
      }
    }
    return target;
  };
  return walk(out, local);
}
