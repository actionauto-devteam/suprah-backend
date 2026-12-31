/**
 * Allowlisted Deal Builder fields parsed on this server.
 * Raw OCR or PDF text is never forwarded. Garbled or misplaced values are dropped.
 */
import { residualSsnRisk } from './ssnRedact';

const NAME = /^[A-Za-z][A-Za-z' .-]{0,39}$/;
const WORDS = /^[A-Za-z0-9][A-Za-z0-9'&.,\/# -]{1,79}$/;
const PHONE = /^\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}$/;
const EMAIL = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const ZIP = /^\d{5}(?:-\d{4})?$/;
const STATE = /^[A-Z]{2}$/;

function digitRatio(value: string): number {
  const chars = value.replace(/\s/g, '');
  if (!chars) return 1;
  return (chars.match(/\d/g) || []).length / chars.length;
}

function cleanText(value: unknown, kind: 'name' | 'words'): string | undefined {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length < 2) return undefined;
  if (residualSsnRisk(text) || /\d{5,}/.test(text) || digitRatio(text) > 0.25) return undefined;
  if (kind === 'name' && !NAME.test(text)) return undefined;
  if (kind === 'words' && !WORDS.test(text)) return undefined;
  return text;
}

function cleanNumber(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === 'number' ? value : Number(String(value || '').replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return Math.round(n * 100) / 100;
}

function cleanPhone(value: unknown): string | undefined {
  const text = String(value || '').trim();
  return PHONE.test(text) ? text : undefined;
}

function cleanEmail(value: unknown): string | undefined {
  const text = String(value || '').trim().toLowerCase();
  return EMAIL.test(text) ? text : undefined;
}

function cleanAddress(address: any): Record<string, string> | undefined {
  if (!address || typeof address !== 'object') return undefined;
  const out: Record<string, string> = {};
  const street = cleanText(address.street, 'words');
  const city = cleanText(address.city, 'name');
  const state = String(address.state || '').trim().toUpperCase();
  const zip = String(address.zip || '').trim();
  if (street) out.street = street;
  if (city) out.city = city;
  if (STATE.test(state)) out.state = state;
  if (ZIP.test(zip)) out.zip = zip;
  return Object.keys(out).length ? out : undefined;
}

function cleanHousing(value: unknown): 'own' | 'rent' | 'family' | 'other' | undefined {
  const text = String(value || '').trim().toLowerCase();
  if (text === 'own' || text === 'rent' || text === 'family' || text === 'other') return text;
  return undefined;
}

function pickPerson(src: any, opts: { income: boolean }): Record<string, any> | undefined {
  if (!src || typeof src !== 'object') return undefined;
  const out: Record<string, any> = {};
  const firstName = cleanText(src.firstName, 'name');
  const lastName = cleanText(src.lastName, 'name');
  const phone = cleanPhone(src.phone);
  const email = cleanEmail(src.email);
  const address = cleanAddress(src.address);
  const employer = cleanText(src.employer, 'words');
  const jobTitle = cleanText(src.jobTitle, 'words');
  const employmentMonths = cleanNumber(src.employmentMonths, 0, 720);
  if (firstName) out.firstName = firstName;
  if (lastName) out.lastName = lastName;
  if (phone) out.phone = phone;
  if (email) out.email = email;
  if (address) out.address = address;
  if (employer) out.employer = employer;
  if (jobTitle) out.jobTitle = jobTitle;
  if (employmentMonths != null) out.employmentMonths = employmentMonths;
  if (opts.income) {
    const income = cleanNumber(src.grossMonthlyIncome, 200, 100_000);
    const other = cleanNumber(src.otherMonthlyIncome, 0, 100_000);
    if (income != null) out.grossMonthlyIncome = income;
    if (other != null) out.otherMonthlyIncome = other;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Keep only low-risk, well-formed fields. Score, debt, SSN, and DOB never pass. */
export function allowlistDealFields(data: any): Record<string, any> {
  const out: Record<string, any> = {};
  const customer = pickPerson(data?.customer, { income: false });
  if (customer) out.customer = customer;

  const creditSrc = data?.creditApp || {};
  const creditApp: Record<string, any> = {};
  const employer = cleanText(creditSrc.employer, 'words');
  const jobTitle = cleanText(creditSrc.jobTitle, 'words');
  const employmentMonths = cleanNumber(creditSrc.employmentMonths, 0, 720);
  const income = cleanNumber(creditSrc.grossMonthlyIncome, 200, 100_000);
  const other = cleanNumber(creditSrc.otherMonthlyIncome, 0, 100_000);
  const housingStatus = cleanHousing(creditSrc.housingStatus);
  const housingPayment = cleanNumber(creditSrc.housingPayment, 0, 20_000);
  const residenceMonths = cleanNumber(creditSrc.residenceMonths, 0, 720);
  if (employer) creditApp.employer = employer;
  if (jobTitle) creditApp.jobTitle = jobTitle;
  if (employmentMonths != null) creditApp.employmentMonths = employmentMonths;
  if (income != null) creditApp.grossMonthlyIncome = income;
  if (other != null) creditApp.otherMonthlyIncome = other;
  if (housingStatus) creditApp.housingStatus = housingStatus;
  if (housingPayment != null) creditApp.housingPayment = housingPayment;
  if (residenceMonths != null) creditApp.residenceMonths = residenceMonths;
  if (Object.keys(creditApp).length) out.creditApp = creditApp;

  const co = pickPerson(data?.coBuyer, { income: true });
  if (co) out.coBuyer = { present: true, ...co };
  return out;
}

export function allowlistedPromptText(kind: string, data: Record<string, any>): string {
  return `Document type: ${kind.replace(/_/g, ' ')}\nAllowlisted fields parsed on the server:\n${JSON.stringify(data)}`;
}

export function hasAllowlistedFields(data: Record<string, any>): boolean {
  return !!(data.customer || data.creditApp || data.coBuyer);
}
