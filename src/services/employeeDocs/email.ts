import config from '../../config';
import OrgLeadConfig from '../../models/OrgLeadConfig.model';
import emailService from '../email.service';
import { firstNameOf } from './sms';

export interface OnboardingEmailResult {
  sent: boolean;
  status: 'sent' | 'failed' | 'not_sent';
  toEmail?: string;
  error?: string;
}

export const EMAIL_SEND_COOLDOWN_MS = 60 * 1000;
export const EMAIL_SEND_MAX_COUNT = 8;
export const EMAIL_CUSTOM_MESSAGE_MAX = 500;

export function normalizeRecipientEmail(email: unknown): string | undefined {
  const raw = String(email ?? '').trim().toLowerCase();
  if (!raw) return undefined;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return undefined;
  if (raw.length > 254) return undefined;
  return raw;
}

export function buildOnboardingEmail(params: {
  recipientName: string;
  dealershipName: string;
  signingUrl: string;
  customMessage?: string;
}): { subject: string; text: string; html: string } {
  const first = firstNameOf(params.recipientName);
  const dealership = String(params.dealershipName || 'Your dealership').trim() || 'Your dealership';
  const custom = String(params.customMessage || '').trim().slice(0, EMAIL_CUSTOM_MESSAGE_MAX);
  const intro = custom || `Hi ${first}, ${dealership} sent you onboarding documents to fill out and sign.`;
  const text = `${intro}\n\nOpen your signing link:\n${params.signingUrl}\n\nThank you,\n${dealership}`;
  const html = `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(params.signingUrl)}">Fill out and sign your onboarding documents</a></p><p>Thank you,<br/>${escapeHtml(dealership)}</p>`;
  return {
    subject: `Please complete your onboarding documents for ${dealership}`,
    text,
    html,
  };
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function isOnboardingEmailConfigured(organizationId: string): Promise<boolean> {
  const smtpReady = Boolean(
    String(config.email.host || '').trim()
    && String(config.email.user || '').trim()
    && String(config.email.pass || '').trim(),
  );
  if (smtpReady) return true;
  if (!organizationId) return false;
  const orgConfig = await OrgLeadConfig.findOne({ organizationId, isActive: true })
    .select('gmailConnected refreshToken')
    .lean();
  return Boolean(orgConfig?.gmailConnected && orgConfig?.refreshToken);
}

export async function sendOnboardingDocumentEmail(params: {
  organizationId: string;
  toEmail: string;
  subject: string;
  text: string;
  html: string;
}): Promise<OnboardingEmailResult> {
  const toEmail = normalizeRecipientEmail(params.toEmail);
  if (!toEmail) {
    return { sent: false, status: 'failed', error: 'Add a valid email address before sending.' };
  }
  if (!(await isOnboardingEmailConfigured(params.organizationId))) {
    return {
      sent: false,
      status: 'failed',
      toEmail,
      error: 'Email is not configured for this dealership.',
    };
  }
  try {
    await emailService.sendEmail({
      to: toEmail,
      subject: params.subject,
      text: params.text,
      html: params.html,
      organizationId: params.organizationId,
      purpose: 'employee_document_signing_link',
    });
    return { sent: true, status: 'sent', toEmail };
  } catch (error) {
    return {
      sent: false,
      status: 'failed',
      toEmail,
      error: error instanceof Error ? error.message : 'The email could not be sent.',
    };
  }
}
