import crypto from 'crypto';
import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import Organization from '../models/Organization.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import { Conversation } from '../models/communication.model';
import WebChatSession from '../models/WebChatSession.model';
import ExternalRepWebhookDedupe from '../models/ExternalRepWebhookDedupe.model';
import logger from '../utils/logger';
import {
  ExternalRepChannel,
  ExternalRepEvent,
  ExternalRepNotifyInput,
  ExternalRepReason,
} from './externalRepNotify';
import { resolveExternalRepWebhookDelivery } from './externalRepWebhookSettings.service';
import { hasActiveSmsConsent } from './smsConsent';

const TIMEOUT_MS = 3_000;
const MAX_RETRIES = 2;
const RETRY_BACKOFF_MS = [250, 1_000];

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

let fetchOverride: FetchLike | null = null;
let sleepOverride: ((ms: number) => Promise<void>) | null = null;
let settlement: Promise<void> = Promise.resolve();

export interface ExternalRepWebhookPayload {
  source: 'suprah';
  event: ExternalRepEvent;
  reason: ExternalRepReason;
  lead_id: string | null;
  suprah_lead_id: string | null;
  deal_id: string | null;
  customer_name: string;
  channel: ExternalRepChannel;
  message: string;
  stock: string | null;
  vehicle: string | null;
  timestamp: string;
}

export function resetExternalRepWebhookStateForTests(): void {
  fetchOverride = null;
  sleepOverride = null;
  settlement = Promise.resolve();
}

export function setExternalRepWebhookTransportForTests(
  transport: { fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void> } | null,
): void {
  fetchOverride = transport?.fetchImpl ?? null;
  sleepOverride = transport?.sleep ?? null;
}

export function externalRepWebhookSettled(): Promise<void> {
  return settlement;
}

export function signExternalRepBody(rawBody: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function idOf(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const record = value as { _id?: unknown; toString?: () => string };
    if (record._id && record._id !== value) return idOf(record._id);
    if (typeof record.toString === 'function') {
      const text = record.toString();
      if (text && text !== '[object Object]') return text;
    }
  }
  return '';
}

function vehicleLabel(vehicle: { year?: unknown; make?: unknown; model?: unknown } | null | undefined): string | null {
  if (!vehicle) return null;
  const label = [vehicle.year, vehicle.make, vehicle.model].map((part) => String(part || '').trim()).filter(Boolean).join(' ');
  return label || null;
}

export function isDealersCloudOrAdfLead(lead: {
  channel?: unknown;
  source?: unknown;
  sourceProvider?: unknown;
  externalRefs?: { dealersCloud?: { id?: unknown } };
} | null): boolean {
  if (!lead) return false;
  if (lead.externalRefs?.dealersCloud?.id) return true;
  const channel = String(lead.channel || '').toLowerCase();
  if (channel === 'adf') return true;
  const provider = String(lead.sourceProvider || '').toLowerCase();
  if (provider.includes('dealerscloud')) return true;
  const source = String(lead.source || '').toLowerCase();
  return source.includes('dealerscloud') || source.includes('adf');
}

/**
 * Matches the sales-rep branch: live handling requires AI_SALES_REP_ENABLED=true,
 * metadata.salesRep.enabled, and mode live. Draft mode does not text customers.
 * Until that branch is on main, the env flag is unset and this stays false.
 */
export function builtinSalesRepLive(metadata: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AI_SALES_REP_ENABLED !== 'true') return false;
  if (!metadata || typeof metadata !== 'object') return false;
  const salesRep = (metadata as { salesRep?: { enabled?: unknown; mode?: unknown } }).salesRep;
  return salesRep?.enabled === true && salesRep?.mode === 'live';
}

async function importedLeadConsentMissing(organizationId: string, phone: unknown): Promise<boolean> {
  return !(await hasActiveSmsConsent(organizationId, phone));
}

async function leadIsPaused(lead: any, organizationId: string, channel: ExternalRepChannel): Promise<boolean> {
  if (lead?.aiPausedAt) return true;
  if (channel === 'sms' || channel === 'phone') {
    const phone = String(lead?.phone || lead?.normalizedPhone || '');
    if (phone) {
      const conversation: any = await Conversation.findOne({ orgId: organizationId, customerPhone: phone })
        .select('aiPausedAt')
        .lean()
        .catch(() => null);
      if (conversation?.aiPausedAt) return true;
    }
  }
  if (channel === 'webchat' && lead?._id) {
    const session: any = await WebChatSession.findOne({ leadId: lead._id, organizationId })
      .select('aiPausedAt')
      .lean()
      .catch(() => null);
    if (session?.aiPausedAt) return true;
  }
  return false;
}

export async function builtinRepHandling(input: {
  organizationId: string;
  lead: any;
  channel: ExternalRepChannel;
  event: ExternalRepEvent;
  reasonHint?: ExternalRepReason;
}): Promise<{ handling: boolean; reason: ExternalRepReason }> {
  if (input.event === 'handoff' || input.reasonHint === 'handoff') {
    return { handling: false, reason: 'handoff' };
  }

  const org = await Organization.findById(input.organizationId).select('metadata').lean().catch(() => null);
  const enabled = builtinSalesRepLive((org as { metadata?: unknown } | null)?.metadata);
  const paused = await leadIsPaused(input.lead, input.organizationId, input.channel);
  if (paused) return { handling: false, reason: 'handoff' };

  const imported = isDealersCloudOrAdfLead(input.lead);
  if (imported) {
    const missingConsent = await importedLeadConsentMissing(input.organizationId, input.lead?.phone);
    if (missingConsent) return { handling: false, reason: 'no_consent' };
    if (!enabled) return { handling: false, reason: 'dealerscloud_only' };
  }

  if (!enabled) return { handling: false, reason: 'ai_off' };
  return { handling: true, reason: 'not_handled_by_ai' };
}

async function dealIdForLead(organizationId: string, leadId: string): Promise<string | null> {
  if (!mongoose.isValidObjectId(leadId)) return null;
  const deal = await DealDeskDeal.findOne({
    organizationId,
    $or: [{ leadId }, { 'customer.leadId': leadId }],
  }).select('_id').lean().catch(() => null);
  return deal?._id ? String(deal._id) : null;
}

async function claimDedupe(organizationId: string, leadId: string, inboundMessageId: string, event: string): Promise<boolean> {
  try {
    await ExternalRepWebhookDedupe.create({ organizationId, leadId, inboundMessageId, event });
    return true;
  } catch (error: any) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, ms);
});

export async function deliverExternalRepWebhook(
  rawBody: string,
  options: { url: string; secret: string; fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void> },
): Promise<{ ok: boolean; attempts: number; status?: number }> {
  const fetchImpl = options.fetchImpl ?? fetchOverride ?? ((input, init) => fetch(input, init));
  const sleep = options.sleep ?? sleepOverride ?? defaultSleep;
  const signature = signExternalRepBody(rawBody, options.secret);
  const maxAttempts = MAX_RETRIES + 1;
  let attempt = 0;
  let lastStatus: number | undefined;

  while (attempt < maxAttempts) {
    attempt += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchImpl(options.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${options.secret}`,
          'X-Hub-Signature-256': signature,
          'User-Agent': 'Suprah-ExternalRep',
        },
        body: rawBody,
        redirect: 'error',
        signal: controller.signal,
      });
      lastStatus = response.status;
      if (response.ok) {
        logger.info({ status: response.status, attempt }, '[ExternalRep] Webhook delivered');
        return { ok: true, attempts: attempt, status: response.status };
      }
      logger.warn({ status: response.status, attempt }, '[ExternalRep] Webhook delivery rejected');
    } catch (error) {
      logger.warn(
        { attempt, reason: error instanceof Error ? error.name : 'error' },
        '[ExternalRep] Webhook delivery failed',
      );
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts) await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? 1_000);
  }
  return { ok: false, attempts: attempt, status: lastStatus };
}

function payloadFromLead(input: {
  event: ExternalRepEvent;
  reason: ExternalRepReason;
  lead: any;
  dealId: string | null;
  channel: ExternalRepChannel;
  message: string;
}): ExternalRepWebhookPayload {
  const lead = input.lead || {};
  const customerName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim();
  return {
    source: 'suprah',
    event: input.event,
    reason: input.reason,
    lead_id: lead.externalRefs?.dealersCloud?.id ? String(lead.externalRefs.dealersCloud.id) : null,
    suprah_lead_id: lead._id ? String(lead._id) : null,
    deal_id: input.dealId,
    customer_name: customerName,
    channel: input.channel,
    message: input.message,
    stock: lead.vehicle?.stock ? String(lead.vehicle.stock) : null,
    vehicle: vehicleLabel(lead.vehicle),
    timestamp: new Date().toISOString(),
  };
}

export async function notifyExternalRep(input: ExternalRepNotifyInput): Promise<{ sent: boolean; skipped?: string }> {
  if (input.direction && input.direction !== 'inbound') return { sent: false, skipped: 'not_inbound' };
  if (input.authorType && input.authorType !== 'customer') return { sent: false, skipped: 'not_customer' };

  const organizationId = idOf(input.organizationId);
  const inboundMessageId = idOf(input.inboundMessageId);
  if (!organizationId || !inboundMessageId) return { sent: false, skipped: 'missing_ids' };
  const { suppressExternalSideEffects } = await import('./demoWorkspace.service');
  if (await suppressExternalSideEffects(organizationId)) return { sent: false, skipped: 'demo_workspace' };

  const delivery = await resolveExternalRepWebhookDelivery(organizationId);
  if (!delivery.active) return { sent: false, skipped: 'disabled' };
  if (input.event !== 'test' && !delivery.events.includes(input.event)) {
    return { sent: false, skipped: 'event_filtered' };
  }

  const leadId = idOf(input.leadId);
  let lead: any = null;
  if (leadId && mongoose.isValidObjectId(leadId)) {
    lead = await Lead.findOne({ _id: leadId, organizationId }).lean();
  }
  if (!lead && input.event !== 'test') return { sent: false, skipped: 'no_lead' };

  let reason: ExternalRepReason = input.reasonHint || 'not_handled_by_ai';
  if (input.event !== 'test') {
    const decision = await builtinRepHandling({
      organizationId,
      lead,
      channel: input.channel,
      event: input.event,
      reasonHint: input.reasonHint,
    });
    if (decision.handling) return { sent: false, skipped: 'builtin_handling' };
    reason = decision.reason;
  } else {
    reason = 'not_handled_by_ai';
  }

  const dedupeLeadId = leadId || 'test';
  const claimed = await claimDedupe(organizationId, dedupeLeadId, inboundMessageId, input.event);
  if (!claimed) return { sent: false, skipped: 'duplicate' };

  const dealId = leadId ? await dealIdForLead(organizationId, leadId) : null;
  const payload = payloadFromLead({
    event: input.event,
    reason: input.event === 'handoff' ? 'handoff' : reason,
    lead,
    dealId,
    channel: input.channel,
    message: String(input.message || '').slice(0, 4000),
  });
  const rawBody = JSON.stringify(payload);
  const work = deliverExternalRepWebhook(rawBody, { url: delivery.url, secret: delivery.secret });
  settlement = settlement.then(() => work).then(() => undefined).catch(() => undefined);
  await work;
  return { sent: true };
}

export async function sendExternalRepTestEvent(organizationId: string): Promise<{ queued: boolean }> {
  const delivery = await resolveExternalRepWebhookDelivery(organizationId);
  if (!delivery.active) return { queued: false };
  const inboundMessageId = `test:${Date.now()}`;
  void notifyExternalRep({
    organizationId,
    inboundMessageId,
    event: 'test',
    channel: 'sms',
    message: 'Suprah external rep webhook test',
    direction: 'inbound',
    authorType: 'customer',
  }).catch((error) => {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[ExternalRep] Test event failed');
  });
  return { queued: true };
}
