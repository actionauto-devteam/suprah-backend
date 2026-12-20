import logger from './logger';

export type SalesRepTimingStage =
  | 'webhook_received'
  | 'webhook_acked'
  | 'inbound_stored'
  | 'context_loaded'
  | 'model_done'
  | 'telnyx_send_accepted'
  | 'reply_sent';

export interface SalesRepTiming {
  channel: 'sms' | 'webchat' | 'email';
  leadId?: string;
  startedAt: number;
  marks: Partial<Record<SalesRepTimingStage, number>>;
}

export function startSalesRepTiming(channel: SalesRepTiming['channel'], leadId?: string, startedAt = Date.now()): SalesRepTiming {
  return { channel, leadId, startedAt, marks: { webhook_received: startedAt } };
}

export function markSalesRepTiming(timing: SalesRepTiming | undefined, stage: SalesRepTimingStage, at = Date.now()): void {
  if (!timing) return;
  timing.marks[stage] = at;
}

export function salesRepElapsedMs(timing: SalesRepTiming | undefined, stage?: SalesRepTimingStage): number {
  if (!timing) return 0;
  const end = stage && timing.marks[stage] ? timing.marks[stage]! : Date.now();
  return Math.max(0, end - timing.startedAt);
}

export function logSalesRepTiming(timing: SalesRepTiming | undefined, extra: Record<string, unknown> = {}): void {
  if (!timing) return;
  const now = Date.now();
  const at = (stage: SalesRepTimingStage) => (timing.marks[stage] ? timing.marks[stage]! - timing.startedAt : null);
  logger.info(
    {
      channel: timing.channel,
      leadId: timing.leadId,
      webhookReceivedMs: at('webhook_received') ?? 0,
      webhookAckedMs: at('webhook_acked'),
      inboundStoredMs: at('inbound_stored'),
      contextLoadedMs: at('context_loaded'),
      modelDoneMs: at('model_done'),
      telnyxSendAcceptedMs: at('telnyx_send_accepted'),
      replySentMs: at('reply_sent') ?? now - timing.startedAt,
      totalMs: now - timing.startedAt,
      ...extra,
    },
    '[AiSalesRep] reply timing',
  );
}
