/**
 * One gate for every automated Deal Desk customer text.
 * Staff-initiated texts do not use this helper.
 *
 * A send is allowed only when the feature flag is on, the customer has an
 * active SMS consent grant, the number is not opted out, and the clock is
 * inside 9 AM–8 PM America/Denver.
 */
import { isWithinSendingHours } from '../../utils/sendingWindow';
import { hasActiveSmsConsent } from '../smsConsent';

export type AutomatedTextBlockReason = 'flag_off' | 'no_phone' | 'no_consent' | 'opted_out' | 'quiet_hours';

export interface AutomatedTextGateInput {
  flagEnabled: boolean;
  organizationId: unknown;
  phone: unknown;
  now?: Date;
  isOptedOut?: (organizationId: unknown, phone: string) => Promise<boolean>;
  hasConsent?: (organizationId: unknown, phone: string) => Promise<boolean>;
}

export interface AutomatedTextGateResult {
  allowed: boolean;
  reason: 'ok' | AutomatedTextBlockReason;
}

async function defaultOptedOut(organizationId: unknown, phone: string): Promise<boolean> {
  const comm = await import('../communication.service');
  return comm.isSmsOptedOut(organizationId, phone);
}

export async function gateAutomatedCustomerText(input: AutomatedTextGateInput): Promise<AutomatedTextGateResult> {
  if (!input.flagEnabled) return { allowed: false, reason: 'flag_off' };
  const phone = String(input.phone || '').trim();
  if (!phone) return { allowed: false, reason: 'no_phone' };
  const hasConsent = input.hasConsent || hasActiveSmsConsent;
  if (!(await hasConsent(input.organizationId, phone))) return { allowed: false, reason: 'no_consent' };
  const isOptedOut = input.isOptedOut || defaultOptedOut;
  if (await isOptedOut(input.organizationId, phone)) return { allowed: false, reason: 'opted_out' };
  if (!isWithinSendingHours(input.now || new Date())) return { allowed: false, reason: 'quiet_hours' };
  return { allowed: true, reason: 'ok' };
}

export async function sendGatedAutomatedCustomerText(input: AutomatedTextGateInput & {
  body: string;
  customerName?: string;
  leadId?: unknown;
  send?: (payload: { orgId: unknown; toPhone: string; body: string; customerName?: string; leadId?: unknown }) => Promise<boolean>;
}): Promise<AutomatedTextGateResult & { sent: boolean }> {
  const gate = await gateAutomatedCustomerText(input);
  if (!gate.allowed) return { ...gate, sent: false };
  const send = input.send || (async (payload) => {
    const comm = await import('../communication.service');
    return comm.sendAutomatedSms(payload);
  });
  const sent = await send({
    orgId: input.organizationId,
    toPhone: String(input.phone).trim(),
    body: input.body,
    customerName: input.customerName,
    leadId: input.leadId,
  });
  return { allowed: true, reason: 'ok', sent: sent !== false };
}
