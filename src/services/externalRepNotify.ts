import logger from '../utils/logger';

export type ExternalRepChannel = 'sms' | 'email' | 'webchat' | 'phone';
export type ExternalRepEvent = 'new_lead' | 'customer_reply' | 'handoff' | 'test';
export type ExternalRepReason =
  | 'not_handled_by_ai'
  | 'handoff'
  | 'ai_off'
  | 'no_consent'
  | 'dealerscloud_only';

export interface ExternalRepNotifyInput {
  organizationId: unknown;
  leadId?: unknown;
  inboundMessageId: unknown;
  event: ExternalRepEvent;
  channel: ExternalRepChannel;
  message?: unknown;
  direction?: 'inbound' | 'outbound' | string;
  authorType?: 'customer' | 'staff' | 'ai' | 'system' | string;
  reasonHint?: ExternalRepReason;
}

export function channelFromLeadChannel(channel: unknown): ExternalRepChannel {
  const value = String(channel || '').toLowerCase();
  if (value === 'email' || value === 'adf') return 'email';
  if (value === 'webchat' || value === 'web') return 'webchat';
  if (value === 'phone' || value === 'call') return 'phone';
  return 'sms';
}

export function notifyExternalRepFromIntake(input: {
  organizationId: unknown;
  kind?: unknown;
  channel?: unknown;
  comments?: unknown;
  sourceIds?: { communicationMessageId?: unknown; gmailMessageId?: unknown; callControlId?: unknown; webchatSessionId?: unknown };
  result: { status?: string; leadId?: string | null; created?: boolean; inquiryId?: string };
}): void {
  if (input.result.status !== 'associated' || !input.result.leadId) return;
  const kind = String(input.kind || '');
  if (kind === 'manual') return;
  const inboundMessageId = input.sourceIds?.communicationMessageId
    || input.sourceIds?.gmailMessageId
    || input.sourceIds?.callControlId
    || input.result.inquiryId;
  if (!inboundMessageId) return;
  notifyExternalRepSafe({
    organizationId: input.organizationId,
    leadId: input.result.leadId,
    inboundMessageId,
    event: input.result.created ? 'new_lead' : 'customer_reply',
    channel: channelFromLeadChannel(input.channel || (kind === 'call' ? 'phone' : kind === 'email_reply' || kind === 'provider_inquiry' ? 'email' : kind === 'webchat_session' ? 'webchat' : 'sms')),
    message: input.comments,
    direction: 'inbound',
    authorType: 'customer',
  });
}

/** Fire-and-forget. Never throws into the inbound path. */
export function notifyExternalRepSafe(input: ExternalRepNotifyInput): void {
  void import('./externalRepWebhook.service')
    .then((mod) => mod.notifyExternalRep(input))
    .catch((error) => {
      logger.warn(
        { reason: error instanceof Error ? error.name : 'error' },
        '[ExternalRep] Notify failed',
      );
    });
}
