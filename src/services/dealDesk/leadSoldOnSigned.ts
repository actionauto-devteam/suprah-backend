/**
 * When a Deal Desk deal is signed, mark its linked CRM lead Sold.
 * Best effort: a failure here never fails the deal's stage transition.
 * Moving a deal back, cancelling it, or marking it Dead leaves the lead as is;
 * staff can still change the lead's status by hand.
 */
import logger from '../../utils/logger';
import { ensureDealLinkedToCrmLead, survivingLeadId } from './crmLeadLink';
import { leadSoldOnSignedEnabled } from './flags';

const SOLD_DEAL_STAGES = ['signed', 'funded'];

/** True only when the deal first enters Signed, or enters Funded without having been Signed. */
export function shouldMarkLeadSold(from: string, to: string, followUpFromStatus?: string | null): boolean {
  if (!SOLD_DEAL_STAGES.includes(to)) return false;
  const previous = from === 'follow_up' && followUpFromStatus ? String(followUpFromStatus) : from;
  // Signed → Funded, undo Funded, and returning from Follow Up keep any manual lead change.
  return !SOLD_DEAL_STAGES.includes(previous);
}

export function leadSoldNote(deal: any, to: string, actor: { name?: string } | null | undefined): string {
  const number = deal?.dealNumber != null ? '#' + deal.dealNumber : String(deal?._id || '');
  const name = String(actor?.name || deal?.financeManager?.name || 'System').trim() || 'System';
  return 'Marked Sold by Deal Desk (deal ' + number + ' ' + (to === 'funded' ? 'funded' : 'signed') + ' by ' + name + ')';
}

export async function markLinkedLeadSoldSafe(
  deal: any,
  from: string,
  to: string,
  actor: { id?: string; name?: string } | null | undefined,
  followUpFromStatus?: string | null,
): Promise<void> {
  try {
    if (!leadSoldOnSignedEnabled()) return;
    if (!shouldMarkLeadSold(from, to, followUpFromStatus)) return;
    if (!deal?._id || !deal.organizationId) return;

    let leadId: string | null = null;
    if (deal.customer?.leadId) {
      // An explicit link is authoritative. Follow combined leads to the surviving one.
      leadId = await survivingLeadId(deal.organizationId, deal.customer.leadId);
    } else {
      // Same unique phone/email match the CRM uses when the deal is opened.
      const link = await ensureDealLinkedToCrmLead(deal);
      if (link.linked && link.leadId) leadId = link.leadId;
    }
    if (!leadId) {
      logger.info({ dealId: String(deal._id) }, '[deal-desk] No linked CRM lead to mark Sold');
      return;
    }

    const { markLeadSoldFromDealDesk } = await import('../leadStatusUpdate.service');
    const result = await markLeadSoldFromDealDesk({
      organizationId: deal.organizationId,
      leadId,
      dealId: deal._id,
      actorId: actor?.id,
      actorName: String(actor?.name || deal?.financeManager?.name || 'Deal Desk'),
      note: leadSoldNote(deal, to, actor),
    });
    if (result === 'conflict' || result === 'missing' || result === 'do_not_contact' || result === 'not_a_lead') {
      logger.warn({ dealId: String(deal._id), leadId, result }, '[deal-desk] Linked CRM lead was not marked Sold');
    }
  } catch (err) {
    try {
      logger.error(
        { err: (err as any)?.message || String(err), dealId: deal?._id ? String(deal._id) : undefined, from, to },
        '[deal-desk] Could not mark the linked CRM lead Sold',
      );
    } catch {
      // Logging must not fail the stage transition either.
    }
  }
}
