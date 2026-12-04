export const CAMPAIGN_BATCH_SIZE = 500;
export const MAX_CAMPAIGN_RECIPIENTS = 5000;
export const LEFT_AUDIENCE_REASON = 'Lead status changed after the campaign was created';
const DEFAULT_SENDS_PER_TICK = 20;

export function campaignSendsPerTick(channel: 'sms' | 'email'): number {
  const raw = channel === 'sms' ? process.env.SMS_CAMPAIGN_BATCH_PER_TICK : process.env.EMAIL_CAMPAIGN_BATCH_PER_TICK;
  const value = parseInt(raw || String(DEFAULT_SENDS_PER_TICK), 10);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_SENDS_PER_TICK;
}

export function campaignBatchCount(total: number): number {
  return Math.max(1, Math.ceil(Math.max(0, total) / CAMPAIGN_BATCH_SIZE));
}

export function batchNumberFor(index: number): number {
  return Math.floor(Math.max(0, index) / CAMPAIGN_BATCH_SIZE) + 1;
}

export function overCampaignMaxMessage(count: number): string {
  const total = count.toLocaleString('en-US');
  const max = MAX_CAMPAIGN_RECIPIENTS.toLocaleString('en-US');
  return `This audience has ${total} leads. One campaign can reach up to ${max} leads (${MAX_CAMPAIGN_RECIPIENTS / CAMPAIGN_BATCH_SIZE} batches of ${CAMPAIGN_BATCH_SIZE}, one a day). Narrow your status filter before sending.`;
}

export function phoneDedupeKey(phone: unknown): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function emailDedupeKey(email: unknown): string {
  return String(email ?? '').trim().toLowerCase();
}

export function uniqueBy<T>(rows: T[], keyOf: (row: T) => string): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const row of rows) {
    const key = keyOf(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(row);
  }
  return kept;
}
