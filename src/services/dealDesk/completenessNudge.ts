/**
 * Nudge the deal owner that intake is still short. In-app notification plus
 * the Deal Desk thread. Never texts the customer and never writes DealersCloud.
 */
import Notification from '../../models/Notification.model';
import { emitToUser } from '../../utils/socketEmitter';
import logger from '../../utils/logger';
import { missingNudgeText, submitMissing } from './completeness';
import { postSystemMessageOnce } from './queue';
import { emitToUser as emitDealUser } from './realtime';
import { toDealSummary } from './serialize';

export async function nudgeOwnerMissingInfo(deal: any): Promise<void> {
  const missing = submitMissing(deal);
  if (!missing.length) return;
  const body = missingNudgeText(deal);
  const ownerId = deal?.salesperson?.id ? String(deal.salesperson.id) : '';
  try {
    await postSystemMessageOnce(deal, body);
  } catch (err) {
    logger.warn({ err, dealId: String(deal?._id || '') }, '[deal-desk] missing-info thread note failed');
  }
  if (!ownerId) return;
  const dealId = String(deal._id);
  const route = `/crm/deal-desk/${dealId}`;
  try {
    emitDealUser(ownerId, 'deal:needs_info', { deal: toDealSummary(deal), note: body });
  } catch {
    /* socket optional */
  }
  try {
    const notification = await Notification.create({
      userId: ownerId,
      organizationId: String(deal.organizationId),
      type: 'deal_desk_missing_info',
      category: 'crm',
      title: `Deal #${deal.dealNumber} needs more info`,
      message: body,
      metadata: { dealId, route, missing: missing.map((item) => item.code) },
      dedupeKey: `deal-desk-missing:${dealId}:${missing.map((item) => item.code).join(',')}`,
    });
    try { emitToUser(ownerId, 'notification:new', notification); } catch { /* socket optional */ }
  } catch (err) {
    logger.warn({ err, dealId, ownerId }, '[deal-desk] missing-info notification failed');
  }
}
