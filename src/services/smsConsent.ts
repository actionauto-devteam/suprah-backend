/**
 * Automated-text consent, keyed by organization and phone.
 *
 * A grant is recorded only when a customer checks the box on a Suprah-owned
 * form, or when an inbound DealersCloud payload actually carries an SMS/TCPA
 * opt-in. STOP revokes the grant. START clears the carrier opt-out and does
 * not restore automated-text consent.
 */
import { Request } from 'express';
import mongoose from 'mongoose';
import SmsConsent, { SmsConsentStatus } from '../models/SmsConsent.model';
import Lead from '../models/lead.model';
import Customer from '../models/Customer.model';
import DealDeskDeal from '../models/DealDeskDeal.model';

export const SMS_CONSENT_TEXT_VERSION = '2026.12.1';

export const SMS_CONSENT_TEXT =
  'By checking this box, I agree to receive automated text messages from Action Auto Utah about my application, documents and vehicle purchase at the number I provided. Consent is not a condition of purchase. Message frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help.';

export type SmsConsentSource =
  | 'public_deal_desk'
  | 'webchat'
  | 'test_drive'
  | 'customer_inquiry'
  | 'customer_finance'
  | 'referral'
  | 'adf'
  | 'dealerscloud_credit_app'
  | 'stop';

export interface SmsConsentBadge {
  status: SmsConsentStatus;
  at: Date | null;
  source: string | null;
}

export interface RecordSmsConsentInput {
  organizationId: unknown;
  phone: unknown;
  consented: boolean;
  source: SmsConsentSource | string;
  textVersion?: string;
  text?: string;
  ip?: string;
  userAgent?: string;
  leadId?: unknown;
  dealId?: unknown;
  status?: SmsConsentStatus;
  at?: Date;
}

const UNKNOWN_BADGE: SmsConsentBadge = { status: 'unknown', at: null, source: null };

export function normalizeConsentPhone(raw: unknown): string {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  const only = digits.replace(/\D/g, '');
  if (!only) return '';
  if (only.length === 10) return `+1${only}`;
  if (only.length === 11 && only.startsWith('1')) return `+${only}`;
  return `+${only}`;
}

export function smsConsentPublicFields() {
  return {
    smsConsentText: SMS_CONSENT_TEXT,
    smsConsentTextVersion: SMS_CONSENT_TEXT_VERSION,
  };
}

export function readSmsConsentInput(body: unknown): { smsConsent?: boolean; consentTextVersion?: string } {
  const src = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const raw = src.smsConsent;
  let smsConsent: boolean | undefined;
  if (raw === true || raw === 'true' || raw === 1 || raw === '1') smsConsent = true;
  else if (raw === false || raw === 'false' || raw === 0 || raw === '0') smsConsent = false;
  const version = typeof src.consentTextVersion === 'string' ? src.consentTextVersion.trim().slice(0, 40) : '';
  return {
    ...(smsConsent === undefined ? {} : { smsConsent }),
    ...(version ? { consentTextVersion: version } : {}),
  };
}

export function requestConsentMeta(req: Request): { ip: string; userAgent: string } {
  return {
    ip: String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 80),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  };
}

function orgKey(organizationId: unknown): string {
  return String(organizationId || '').trim();
}

function badgeOf(record: { status?: string; consented?: boolean; at?: Date; source?: string } | null): SmsConsentBadge {
  if (!record) return { ...UNKNOWN_BADGE };
  const status = (record.status as SmsConsentStatus) || (record.consented ? 'granted' : 'unknown');
  return {
    status,
    at: record.at || null,
    source: record.source || null,
  };
}

function orgMatch(organizationId: string) {
  if (mongoose.isValidObjectId(organizationId)) {
    return { $in: [organizationId, new mongoose.Types.ObjectId(organizationId)] };
  }
  return organizationId;
}

async function snapshotConsent(organizationId: string, phone: string, badge: SmsConsentBadge, leadId?: unknown) {
  const snapshot = { status: badge.status, at: badge.at, source: badge.source };
  const last10 = phone.replace(/\D/g, '').slice(-10);
  const phoneMatch = last10
    ? { $or: [{ phone }, { normalizedPhone: phone }, { phone: { $regex: `${last10}$` } }] }
    : { phone };
  const organization = orgMatch(organizationId);
  await Promise.all([
    Lead.updateMany({ organizationId: organization, ...phoneMatch }, { $set: { smsConsent: snapshot } }).catch(() => undefined),
    Customer.updateMany({ organizationId: organization, ...phoneMatch }, { $set: { smsConsent: snapshot } }).catch(() => undefined),
    DealDeskDeal.updateMany(
      { organizationId: organization, 'customer.phone': { $regex: last10 ? `${last10}$` : phone } },
      { $set: { smsConsent: snapshot } },
    ).catch(() => undefined),
    leadId
      ? Lead.updateOne({ _id: leadId }, { $set: { smsConsent: snapshot } }).catch(() => undefined)
      : Promise.resolve(),
  ]);
}

export async function recordSmsConsent(input: RecordSmsConsentInput): Promise<SmsConsentBadge> {
  const organizationId = orgKey(input.organizationId);
  const phone = normalizeConsentPhone(input.phone);
  if (!organizationId || !phone) return { ...UNKNOWN_BADGE };

  const granted = input.consented === true;
  const status: SmsConsentStatus = input.status || (granted ? 'granted' : 'declined');
  const at = input.at || new Date();
  const textVersion = String(input.textVersion || SMS_CONSENT_TEXT_VERSION).slice(0, 40);
  const text = String(input.text || SMS_CONSENT_TEXT).slice(0, 1000);

  await SmsConsent.updateOne(
    { organizationId, phone },
    {
      $set: {
        consented: granted && status === 'granted',
        status,
        at,
        source: String(input.source || 'unknown').slice(0, 80),
        textVersion,
        text,
        ...(input.ip ? { ip: String(input.ip).slice(0, 80) } : {}),
        ...(input.userAgent ? { userAgent: String(input.userAgent).slice(0, 300) } : {}),
        ...(input.leadId ? { leadId: String(input.leadId) } : {}),
        ...(input.dealId ? { dealId: String(input.dealId) } : {}),
        revokedAt: status === 'revoked' ? at : null,
      },
    },
    { upsert: true },
  );

  const badge = { status, at, source: String(input.source || 'unknown') };
  await snapshotConsent(organizationId, phone, badge, input.leadId);
  return badge;
}

export async function recordNoSmsConsent(input: Omit<RecordSmsConsentInput, 'consented'>): Promise<SmsConsentBadge> {
  return recordSmsConsent({ ...input, consented: false, status: input.status || 'unknown' });
}

export async function lookupSmsConsent(organizationId: unknown, phone: unknown) {
  const org = orgKey(organizationId);
  const normalized = normalizeConsentPhone(phone);
  if (!org || !normalized) return null;
  return SmsConsent.findOne({ organizationId: org, phone: normalized }).lean();
}

export async function lookupSmsConsentBadge(organizationId: unknown, phone: unknown): Promise<SmsConsentBadge> {
  const record = await lookupSmsConsent(organizationId, phone);
  return badgeOf(record);
}

export async function hasActiveSmsConsent(organizationId: unknown, phone: unknown): Promise<boolean> {
  const record = await lookupSmsConsent(organizationId, phone);
  return Boolean(record?.consented === true && record?.status === 'granted' && !record?.revokedAt);
}

export async function captureSmsConsentFromRequest(
  req: Request,
  input: { organizationId: unknown; phone: unknown; source: SmsConsentSource | string; leadId?: unknown; dealId?: unknown },
): Promise<SmsConsentBadge | null> {
  const parsed = readSmsConsentInput(req.body);
  if (parsed.smsConsent === undefined) return null;
  const meta = requestConsentMeta(req);
  return recordSmsConsent({
    organizationId: input.organizationId,
    phone: input.phone,
    consented: parsed.smsConsent,
    source: input.source,
    textVersion: parsed.consentTextVersion || SMS_CONSENT_TEXT_VERSION,
    text: SMS_CONSENT_TEXT,
    ip: meta.ip,
    userAgent: meta.userAgent,
    leadId: input.leadId,
    dealId: input.dealId,
  });
}

export async function captureSmsConsentSafe(
  req: Request,
  input: { organizationId: unknown; phone: unknown; source: SmsConsentSource | string; leadId?: unknown; dealId?: unknown },
): Promise<void> {
  try {
    await captureSmsConsentFromRequest(req, input);
  } catch (err) {
    console.error('[sms-consent] capture failed', err);
  }
}

export async function revokeSmsConsentOnStop(organizationId: unknown, phone: unknown, keyword = 'STOP'): Promise<void> {
  const org = orgKey(organizationId);
  const normalized = normalizeConsentPhone(phone);
  if (!org || !normalized) return;
  const at = new Date();
  await SmsConsent.updateOne(
    { organizationId: org, phone: normalized },
    {
      $set: {
        consented: false,
        status: 'revoked',
        at,
        source: 'stop',
        revokedAt: at,
        revokeKeyword: String(keyword || 'STOP').slice(0, 20),
      },
      $setOnInsert: { textVersion: SMS_CONSENT_TEXT_VERSION, text: SMS_CONSENT_TEXT },
    },
    { upsert: true },
  );
  await snapshotConsent(org, normalized, { status: 'revoked', at, source: 'stop' });
}

const TRUE_VALUES = new Set(['true', 'yes', 'y', '1', 'optin', 'opt-in', 'opted_in']);
const FALSE_VALUES = new Set(['false', 'no', 'n', '0', 'optout', 'opt-out', 'opted_out']);

function consentToken(value: string): boolean | null {
  const token = value.trim().toLowerCase();
  if (TRUE_VALUES.has(token)) return true;
  if (FALSE_VALUES.has(token)) return false;
  return null;
}

/**
 * Looks for an SMS/TCPA opt-in on a DealersCloud or ADF payload.
 * Returns null when the payload has no such field.
 */
export function readPayloadSmsConsent(raw: unknown): boolean | null {
  const text = String(raw || '');
  if (!text.trim()) return null;

  const xml = text.match(
    /<(?:tcpaoptin|tcpa_optin|smsoptin|sms_optin|smsconsent|sms_consent|textconsent|text_consent|textmessageoptin)[^>]*>([^<]*)<\//i,
  );
  if (xml) return consentToken(xml[1] || '');

  const labeled = text.match(
    /\b(?:tcpa\s*opt[\s_-]*in|sms\s*opt[\s_-]*in|sms\s*consent|text\s*consent|tcpaoptin)\b\s*[:=]\s*([A-Za-z0-9_-]+)/i,
  );
  if (labeled) return consentToken(labeled[1] || '');

  return null;
}

export async function applyImportedSmsConsent(input: {
  organizationId: unknown;
  phone: unknown;
  rawPayload: unknown;
  source: SmsConsentSource;
  leadId?: unknown;
  dealId?: unknown;
}): Promise<{ mapped: boolean; consented: boolean }> {
  const mapped = readPayloadSmsConsent(input.rawPayload);
  if (mapped === true) {
    await recordSmsConsent({
      organizationId: input.organizationId,
      phone: input.phone,
      consented: true,
      source: input.source,
      textVersion: 'imported',
      text: 'Imported SMS/TCPA opt-in from the source payload.',
      leadId: input.leadId,
      dealId: input.dealId,
    });
    return { mapped: true, consented: true };
  }
  if (mapped === false) {
    await recordSmsConsent({
      organizationId: input.organizationId,
      phone: input.phone,
      consented: false,
      source: input.source,
      leadId: input.leadId,
      dealId: input.dealId,
    });
    return { mapped: true, consented: false };
  }
  await recordNoSmsConsent({
    organizationId: input.organizationId,
    phone: input.phone,
    source: input.source,
    leadId: input.leadId,
    dealId: input.dealId,
  });
  return { mapped: false, consented: false };
}
