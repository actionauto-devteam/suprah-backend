import { resolveSmsDestination } from '../../utils/smsDestination';
import { resolveOutboundNumber } from '../dealershipPhoneNumber.service';
import * as telnyx from '../telnyx.service';

export interface OnboardingSmsResult {
  sent: boolean;
  status: 'sent' | 'failed' | 'not_sent';
  toPhone?: string;
  error?: string;
  providerMessageId?: string;
}

export function normalizeRecipientPhone(phone: unknown): string | undefined {
  const raw = String(phone ?? '').trim();
  if (!raw) return undefined;
  const resolved = resolveSmsDestination(raw, 'manual');
  if (resolved.ok) return resolved.e164;
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return undefined;
}

export function firstNameOf(fullName: string): string {
  const first = String(fullName || '').trim().split(/\s+/)[0];
  return first || 'there';
}

export function buildOnboardingSmsBody(params: {
  recipientName: string;
  dealershipName: string;
  signingUrl: string;
  customMessage?: string;
}): string {
  const custom = String(params.customMessage || '').trim();
  if (custom) {
    return custom.includes(params.signingUrl) ? custom : `${custom} ${params.signingUrl}`.trim();
  }
  const dealership = String(params.dealershipName || 'Your dealership').trim() || 'Your dealership';
  return `Hi ${firstNameOf(params.recipientName)}, ${dealership} sent you onboarding documents to fill out and sign: ${params.signingUrl}`;
}

export function buildManagerApprovalSmsBody(params: {
  managerName: string;
  employeeName: string;
  dealershipName: string;
  approvalUrl: string;
}): string {
  const dealership = String(params.dealershipName || 'Your dealership').trim() || 'Your dealership';
  const employee = String(params.employeeName || 'A new hire').trim() || 'A new hire';
  return `Hi ${firstNameOf(params.managerName)}, ${employee} finished their onboarding packet for ${dealership}. Review and complete Manager Approval: ${params.approvalUrl}`;
}

export async function sendOnboardingDocumentSms(params: {
  organizationId: string;
  toPhone: string;
  body: string;
}): Promise<OnboardingSmsResult> {
  const destination = resolveSmsDestination(params.toPhone, 'manual');
  if (!destination.ok) {
    return { sent: false, status: 'failed', toPhone: params.toPhone, error: destination.message };
  }

  try {
    const sender = await resolveOutboundNumber({
      organizationId: params.organizationId,
      channel: 'texts',
    }).catch(() => null);
    const fromNumber = sender?.number || telnyx.COMPANY_NUMBER;
    if (!fromNumber) {
      return {
        sent: false,
        status: 'failed',
        toPhone: destination.e164,
        error: 'No dealership texting number is configured.',
      };
    }
    const sent = await telnyx.sendSms(destination.e164, params.body, fromNumber, [], String(params.organizationId));
    return {
      sent: true,
      status: 'sent',
      toPhone: destination.e164,
      providerMessageId: sent?.id,
    };
  } catch (error) {
    return {
      sent: false,
      status: 'failed',
      toPhone: destination.e164,
      error: error instanceof Error ? error.message : 'The text could not be sent.',
    };
  }
}
