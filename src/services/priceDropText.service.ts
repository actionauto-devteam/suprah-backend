import config from '../config';
import Organization from '../models/Organization.model';
import CrmAutomation from '../models/CrmAutomation.model';
import PriceDropTextLog from '../models/PriceDropTextLog.model';
import { IVehicle } from '../models/Vehicle.model';
import { SmsDeliveryUncertainError, sendAutomatedSms, isSmsOptedOut } from './communication.service';
import { checkContactForSend, contactRestrictionMessage, isContactRestrictedError } from './contactRestriction.service';
import { SmsDestinationResult, isSmsDestinationError, resolveSmsDestination } from '../utils/smsDestination';
import { isWithinSendingHours } from '../utils/sendingWindow';
import { isDemoPhone } from '../utils/demoPhone';
import { stampLeadCampaign } from '../utils/leadActivity';
import logger from '../utils/logger';

export const PRICE_DROP_TEXT_SENDER = 'Price drop alert';
export const PRICE_DROP_AUTOMATION_EVENT = 'vehicle_price_dropped';
export const PRICE_DROP_TEXT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

export const PRICE_DROP_TEXT_SKIP = {
  optedOut: 'Customer replied STOP.',
  demo: 'Demo number, no text was sent.',
  outsideHours: 'Outside texting hours (9 AM to 8 PM Mountain time).',
  recentText: 'This number already got a price drop text in the last 7 days.',
  unavailable: 'This customer cannot be texted right now.',
} as const;

const PLACEHOLDER_NAMES = new Set(['unknown', 'customer', 'n/a', 'na', 'none', 'there']);
const MAX_NAME_LENGTH = 30;
const COUNTED_TEXT_STATUSES = ['sending', 'sent'];

type MatchMethod = 'vin' | 'stock' | 'fuzzy';
type TextOutcome = 'sent' | 'skipped' | 'failed';

export interface PriceDropTextInput {
  vehicle: IVehicle;
  matches: Array<{ lead: any; matchMethod: MatchMethod }>;
  vehicleLabel: string;
  previousPrice: number;
  newPrice: number;
  priceChangedAt: Date;
}

export interface PriceDropTextStats {
  sent: number;
  skipped: number;
  failed: number;
}

interface TextLogBase {
  organizationId: string;
  vehicleId: unknown;
  leadId: unknown;
  vehicleLabel: string;
  leadPhone: string;
  phoneKey: string;
  previousPrice: number;
  newPrice: number;
  priceChangedAt: Date;
  matchMethod: MatchMethod;
  message: string;
}

function plainAscii(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function greetingName(value: unknown): string {
  const name = plainAscii(value);
  if (!name || name.length > MAX_NAME_LENGTH || !/^[A-Za-z][A-Za-z' .-]*$/.test(name)) return 'there';
  return PLACEHOLDER_NAMES.has(name.toLowerCase()) ? 'there' : name;
}

function priceText(value: number): string {
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

export function buildPriceDropText(opts: {
  firstName?: unknown;
  dealerName?: unknown;
  vehicleLabel?: unknown;
  vehicleId: unknown;
  previousPrice: number;
  newPrice: number;
}): string {
  const dealer = plainAscii(opts.dealerName) || 'the dealership';
  const vehicle = plainAscii(opts.vehicleLabel) || 'vehicle';
  const site = String(config.frontendUrl || '').trim().replace(/\/+$/, '');
  return [
    `Hi ${greetingName(opts.firstName)}, this is ${dealer}.`,
    `Price drop: the ${vehicle} you asked about went from ${priceText(opts.previousPrice)} to ${priceText(opts.newPrice)}.`,
    site ? `See it here: ${site}/vehicle/${String(opts.vehicleId)}` : '',
    'Reply STOP to opt out.',
  ].filter(Boolean).join('\n');
}

export function priceDropTextsEnabled(metadata: any): boolean {
  return metadata?.priceDropTexts?.enabled === true;
}

export async function isPriceDropAutomationOn(organizationId: string): Promise<boolean> {
  const found = await CrmAutomation.exists({
    organizationId: String(organizationId),
    status: 'active',
    'trigger.event': PRICE_DROP_AUTOMATION_EVENT,
  });
  return Boolean(found);
}

async function textSettingsFor(organizationId: string): Promise<{ enabled: boolean; dealerName: string }> {
  try {
    const org: any = await Organization.findById(organizationId).select('name metadata').lean();
    return { enabled: priceDropTextsEnabled(org?.metadata), dealerName: String(org?.name || '') };
  } catch (err) {
    logger.warn({ err, organizationId }, '[PriceDropText] Could not read the price drop text setting');
    return { enabled: false, dealerName: '' };
  }
}

async function automationBlocksTexts(organizationId: string): Promise<boolean> {
  try {
    return await isPriceDropAutomationOn(organizationId);
  } catch (err) {
    logger.warn({ err, organizationId }, '[PriceDropText] Could not check price drop automations');
    return true;
  }
}

async function recordText(entry: Record<string, unknown>): Promise<any | null> {
  try {
    return await PriceDropTextLog.create(entry as any);
  } catch (err: any) {
    if (err?.code === 11000) return null;
    throw err;
  }
}

async function finishText(logId: unknown, update: Record<string, unknown>): Promise<void> {
  await PriceDropTextLog.updateOne({ _id: logId, status: 'sending' }, { $set: update });
}

async function reasonNotToText(
  base: TextLogBase,
  lead: any,
  destination: SmsDestinationResult,
): Promise<{ status: 'skipped' | 'failed'; reason: string } | null> {
  if (isDemoPhone(base.leadPhone)) return { status: 'skipped', reason: PRICE_DROP_TEXT_SKIP.demo };
  if (!destination.ok) return { status: 'skipped', reason: destination.message };
  if (!isWithinSendingHours(new Date())) return { status: 'skipped', reason: PRICE_DROP_TEXT_SKIP.outsideHours };
  if (await isSmsOptedOut(base.organizationId, base.leadPhone)) return { status: 'skipped', reason: PRICE_DROP_TEXT_SKIP.optedOut };

  const recent = await PriceDropTextLog.exists({
    organizationId: base.organizationId,
    phoneKey: base.phoneKey,
    status: { $in: COUNTED_TEXT_STATUSES },
    createdAt: { $gte: new Date(Date.now() - PRICE_DROP_TEXT_COOLDOWN_MS) },
  });
  if (recent) return { status: 'skipped', reason: PRICE_DROP_TEXT_SKIP.recentText };

  const check = await checkContactForSend(
    { organizationId: base.organizationId, phone: base.leadPhone, email: lead.email, leadId: lead._id, customerId: lead.customerId },
    { channel: 'sms', purpose: 'price_drop', actor: { kind: 'system', userId: 'system', name: null } },
  );
  if (check.status === 'allowed') return null;
  return {
    status: check.status === 'restricted' ? 'skipped' : 'failed',
    reason: contactRestrictionMessage(check) || PRICE_DROP_TEXT_SKIP.unavailable,
  };
}

async function markSent(logId: unknown, leadId: unknown): Promise<TextOutcome> {
  const sentAt = new Date();
  await finishText(logId, { status: 'sent', sentAt });
  await stampLeadCampaign(leadId, 'price_drop', sentAt);
  return 'sent';
}

async function textOneLead(base: TextLogBase, lead: any, destination: SmsDestinationResult): Promise<TextOutcome | null> {
  const blocked = await reasonNotToText(base, lead, destination);
  if (blocked) {
    const reasonField = blocked.status === 'skipped' ? 'skippedReason' : 'failureReason';
    const saved = await recordText({ ...base, status: blocked.status, [reasonField]: blocked.reason });
    return saved ? blocked.status : null;
  }

  const claimed = await recordText({ ...base, status: 'sending' });
  if (!claimed) return null;

  try {
    const otherClaim = await PriceDropTextLog.exists({
      _id: { $ne: claimed._id },
      organizationId: base.organizationId,
      phoneKey: base.phoneKey,
      status: { $in: COUNTED_TEXT_STATUSES },
      createdAt: { $gte: new Date(Date.now() - PRICE_DROP_TEXT_COOLDOWN_MS) },
    });
    if (otherClaim) {
      await finishText(claimed._id, { status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.recentText });
      return 'skipped';
    }
  } catch (err) {
    await finishText(claimed._id, { status: 'failed', failureReason: String((err as any)?.message || err).slice(0, 500) })
      .catch(() => undefined);
    logger.error({ err, leadId: lead._id, logId: claimed._id }, '[PriceDropText] Could not check other texts to this number');
    return 'failed';
  }

  let sent: boolean;
  try {
    sent = await sendAutomatedSms({
      orgId: base.organizationId,
      toPhone: base.leadPhone,
      body: base.message,
      leadId: lead._id,
      customerName: [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim() || undefined,
      senderName: PRICE_DROP_TEXT_SENDER,
      uncertainOnTransportError: true,
    });
  } catch (err) {
    if (err instanceof SmsDeliveryUncertainError) {
      logger.warn({ leadId: lead._id, logId: claimed._id, messageId: err.messageId }, '[PriceDropText] Could not confirm the text went out; counted as sent');
      return markSent(claimed._id, lead._id);
    }
    if (isSmsDestinationError(err) || (isContactRestrictedError(err) && err.restricted)) {
      await finishText(claimed._id, { status: 'skipped', skippedReason: String((err as Error).message).slice(0, 500) });
      return 'skipped';
    }
    await finishText(claimed._id, { status: 'failed', failureReason: String((err as any)?.message || err).slice(0, 500) });
    logger.error({ err, leadId: lead._id, logId: claimed._id }, '[PriceDropText] Send failed');
    return 'failed';
  }
  if (!sent) {
    await finishText(claimed._id, { status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.optedOut });
    return 'skipped';
  }
  return markSent(claimed._id, lead._id);
}

export async function sendPriceDropTexts(input: PriceDropTextInput): Promise<PriceDropTextStats> {
  const stats: PriceDropTextStats = { sent: 0, skipped: 0, failed: 0 };
  if (!input.matches.length) return stats;

  const organizationId = String(input.vehicle.organizationId);
  const settings = await textSettingsFor(organizationId);
  if (!settings.enabled) return stats;
  if (await automationBlocksTexts(organizationId)) return stats;

  const phonesSeen = new Set<string>();
  for (const { lead, matchMethod } of input.matches) {
    const phone = String(lead?.phone || '').trim();
    if (!phone) continue;
    const destination = resolveSmsDestination(phone, 'automated');
    const phoneKey = destination.ok ? destination.e164 : phone.replace(/\D/g, '') || phone;
    if (phonesSeen.has(phoneKey)) continue;
    phonesSeen.add(phoneKey);

    const base: TextLogBase = {
      organizationId,
      vehicleId: input.vehicle._id,
      leadId: lead._id,
      vehicleLabel: input.vehicleLabel || 'Vehicle',
      leadPhone: phone,
      phoneKey,
      previousPrice: input.previousPrice,
      newPrice: input.newPrice,
      priceChangedAt: input.priceChangedAt,
      matchMethod,
      message: buildPriceDropText({
        firstName: lead.firstName,
        dealerName: settings.dealerName,
        vehicleLabel: input.vehicleLabel,
        vehicleId: input.vehicle._id,
        previousPrice: input.previousPrice,
        newPrice: input.newPrice,
      }),
    };

    try {
      const outcome = await textOneLead(base, lead, destination);
      if (outcome) stats[outcome] += 1;
    } catch (err) {
      stats.failed += 1;
      logger.error({ err, leadId: lead?._id, vehicleId: input.vehicle._id }, '[PriceDropText] Could not text lead');
    }
  }

  return stats;
}
