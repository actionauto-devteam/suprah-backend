/**
 * Sends the customer status link through the CRM texting service.
 * Staff texts are attributed to the person who sent them and land in the
 * customer's conversation. Automatic texts use the same opt-out check and
 * the automated sender. Quiet hours are enforced by the caller for automatic
 * texts; a person sending the link is not held for the overnight window.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import {
  CUSTOMER_OPTED_OUT,
  NO_CUSTOMER_PHONE,
  StatusActor,
  customerFirstName,
  customerPhone,
  customerStatusTextBody,
  dealershipPublicContact,
  issueCustomerStatusLink,
  markStatusTextSent,
} from './customerStatus';

export interface StatusTextRequest {
  orgId: string;
  toPhone: string;
  body: string;
  customerName?: string;
  leadId?: unknown;
  actor: { userId: string; name: string };
}

export interface StatusTextDeps {
  isOptedOut(orgId: string, phone: string): Promise<boolean>;
  sendStaff(input: StatusTextRequest): Promise<unknown>;
  sendAutomated(input: Omit<StatusTextRequest, 'actor'>): Promise<boolean>;
}

export function crmStatusTextDeps(): StatusTextDeps {
  return {
    isOptedOut: async (orgId, phone) => {
      const comm = await import('../communication.service');
      return comm.isSmsOptedOut(orgId, phone);
    },
    sendStaff: async (input) => {
      const comm = await import('../communication.service');
      return comm.sendStaffAttributedSms({
        orgId: input.orgId,
        toPhone: input.toPhone,
        body: input.body,
        customerName: input.customerName,
        leadId: input.leadId,
        actor: input.actor,
      });
    },
    sendAutomated: async (input) => {
      const comm = await import('../communication.service');
      return comm.sendAutomatedSms({
        orgId: input.orgId,
        toPhone: input.toPhone,
        body: input.body,
        customerName: input.customerName,
        leadId: input.leadId,
      });
    },
  };
}

function customerLabel(deal: any): string {
  return [deal?.customer?.firstName, deal?.customer?.lastName].filter(Boolean).join(' ').trim();
}

export async function sendCustomerStatusText(
  deal: any,
  actor: StatusActor,
  deps: StatusTextDeps = crmStatusTextDeps(),
  now = new Date(),
) {
  const phone = customerPhone(deal);
  if (!phone) throw new ApiError(400, NO_CUSTOMER_PHONE);
  const orgId = String(deal.organizationId || '');
  if (await deps.isOptedOut(orgId, phone)) throw new ApiError(400, CUSTOMER_OPTED_OUT);

  const contact = await dealershipPublicContact(orgId);
  const issued = await issueCustomerStatusLink(deal, actor, now);
  const body = customerStatusTextBody(customerFirstName(deal), contact.name, issued.url);
  const sent = await deps.sendStaff({
    orgId,
    toPhone: phone,
    body,
    customerName: customerLabel(deal) || undefined,
    leadId: deal?.customer?.leadId,
    actor: {
      userId: actor.id && Types.ObjectId.isValid(String(actor.id)) ? String(actor.id) : 'system',
      name: actor.name || 'Deal Desk',
    },
  });
  if (sent === false) throw new ApiError(400, CUSTOMER_OPTED_OUT);
  await markStatusTextSent(deal, actor, issued.expiresAt);
  return { url: issued.url, expiresAt: issued.expiresAt, sent: true as const };
}

export async function sendAutomatedCustomerStatusText(
  deal: any,
  deps: StatusTextDeps = crmStatusTextDeps(),
  now = new Date(),
) {
  const phone = customerPhone(deal);
  if (!phone) return { sent: false as const, reason: 'no_phone' as const };
  const orgId = String(deal.organizationId || '');
  if (await deps.isOptedOut(orgId, phone)) return { sent: false as const, reason: 'opted_out' as const };
  const contact = await dealershipPublicContact(orgId);
  const issued = await issueCustomerStatusLink(deal, { name: 'Deal Desk' }, now);
  const body = customerStatusTextBody(customerFirstName(deal), contact.name, issued.url);
  const ok = await deps.sendAutomated({
    orgId,
    toPhone: phone,
    body,
    customerName: customerLabel(deal) || undefined,
    leadId: deal?.customer?.leadId,
  });
  if (!ok) return { sent: false as const, reason: 'opted_out' as const, expiresAt: issued.expiresAt };
  return { sent: true as const, expiresAt: issued.expiresAt, url: issued.url };
}
