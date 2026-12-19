/**
 * Push + in-app notice when a Deal Desk thread message tags someone.
 *
 * CRM browsers subscribe on CrmUser (`POST /api/crm/timeproof/push/subscribe`).
 * The main app, tray, and tracker subscribe on User (`POST /api/push/subscribe`).
 * iOS registers at `/api/crm/push/native/register` and `/api/push/native/register`.
 * CrmPushService.sendToUsers reads the CRM row and the linked User row (same
 * email + organization), so one call hits both web-push stores and both APNs
 * device lists. The payload is only title, body, tag, and data.url/dealId.
 *
 * Nothing here may throw to the message handler. A failed push still leaves
 * the chat message in place.
 */
import CrmUser from '../../models/CrmUser.model';
import User from '../../models/User.model';
import Notification from '../../models/Notification.model';
import CrmPushService from '../crmPush.service';
import { getSettings } from './access';
import { dealDeskMentionPushEnabled } from './flags';
import {
  buildDealDeskMentionPush,
  MentionPerson,
  resolveMentionRecipients,
  structuredMentionIds,
} from './mentionResolve';
import { samePersonIds } from '../../utils/samePersonIds';
import { emitToCrmUser, emitToUser } from '../../utils/socketEmitter';
import logger from '../../utils/logger';

export interface DealDeskMentionInput {
  deal: {
    _id: unknown;
    organizationId: unknown;
    dealNumber?: number | string | null;
    salesperson?: { id?: unknown } | null;
    createdBy?: { id?: unknown } | null;
    reviewer?: { id?: unknown } | null;
    financeManager?: { id?: unknown } | null;
  };
  actor: { id: string; name: string; orgId: string };
  body: string;
  mentions?: unknown;
}

/**
 * The composer sends CRM user ids. A main-account id for the same person
 * (the `/api/push/subscribe` identity) is rewritten to that CRM id so the
 * view check and the push both use the Deal Desk account.
 */
async function mentionsAsCrmIds(orgId: string, mentions: unknown, body: string, crmIds: Set<string>): Promise<unknown> {
  const structured = structuredMentionIds(mentions, body);
  const missing = structured.filter((id) => !crmIds.has(id));
  if (!missing.length) return mentions;
  try {
    const users = await User.find({ _id: { $in: missing }, organizationId: orgId }).select('_id email').lean();
    const emails = [...new Set((users as Array<{ email?: string }>).flatMap((user) => {
      const raw = String(user.email || '').trim();
      return raw ? [raw, raw.toLowerCase()] : [];
    }))];
    if (!emails.length) return mentions;
    const linked = await CrmUser.find({
      organizationId: orgId,
      email: { $in: emails },
      isActive: { $ne: false },
    }).select('_id email').lean();
    const byEmail = new Map((linked as Array<{ _id: unknown; email?: string }>).map((row) => [
      String(row.email || '').trim().toLowerCase(),
      String(row._id),
    ]));
    const extra = (users as Array<{ email?: string }>).flatMap((user) => {
      const crmId = byEmail.get(String(user.email || '').trim().toLowerCase());
      return crmId ? [crmId] : [];
    });
    return extra.length ? [...(Array.isArray(mentions) ? mentions : []), ...extra] : mentions;
  } catch (err) {
    logger.warn({ err, orgId }, '[deal-desk] could not map main-account mention ids');
    return mentions;
  }
}

function emitInApp(userId: string, notification: unknown) {
  const payload = notification && typeof notification === 'object' && 'toObject' in (notification as object)
    && typeof (notification as { toObject?: () => unknown }).toObject === 'function'
    ? (notification as { toObject: () => unknown }).toObject()
    : notification;
  try { emitToCrmUser(userId, 'crm:notification:new', payload); } catch { /* socket optional */ }
  try { emitToUser(userId, 'notification:new', payload); } catch { /* socket optional */ }
}

export async function notifyDealDeskMentions(input: DealDeskMentionInput): Promise<void> {
  try {
    if (!dealDeskMentionPushEnabled()) return;
    const orgId = String(input.deal.organizationId || input.actor.orgId || '');
    const dealId = String(input.deal._id || '');
    if (!orgId || !dealId) return;

    const authorIds = new Set<string>([String(input.actor.id || '')].filter(Boolean));
    try {
      for (const id of await samePersonIds(orgId, input.actor.id)) authorIds.add(String(id));
    } catch (err) {
      logger.warn({ err, orgId }, '[deal-desk] could not expand the author identity for mention exclusion');
    }

    const [settings, rows] = await Promise.all([
      getSettings(orgId),
      CrmUser.find({ organizationId: input.deal.organizationId, isActive: { $ne: false }, isSystem: { $ne: true } })
        .select('_id fullName username role organizationId isActive')
        .limit(1000)
        .lean(),
    ]);

    const people: MentionPerson[] = (rows as any[]).map((row) => ({
      id: String(row._id),
      organizationId: String(row.organizationId || ''),
      fullName: row.fullName,
      username: row.username,
      role: row.role,
      isActive: row.isActive,
    }));

    const mentions = await mentionsAsCrmIds(orgId, input.mentions, input.body, new Set(people.map((person) => person.id)));
    const recipients = resolveMentionRecipients({
      body: input.body,
      mentions,
      authorIds,
      orgId,
      deal: input.deal,
      settings,
      people,
    });
    if (!recipients.length) return;

    const payload = buildDealDeskMentionPush({
      dealNumber: input.deal.dealNumber ?? dealId,
      authorName: input.actor.name,
      body: input.body,
      dealId,
      frontendUrl: process.env.FRONTEND_URL || '',
    });
    const route = `/crm/deal-desk/${dealId}`;

    await Promise.allSettled(recipients.map(async (userId) => {
      try {
        const notification = await Notification.create({
          userId,
          organizationId: orgId,
          type: 'deal_desk_mention',
          category: 'crm',
          title: payload.title,
          message: payload.body,
          metadata: { dealId, route },
        });
        emitInApp(userId, notification);
      } catch (err) {
        logger.warn({ err, userId, dealId }, '[deal-desk] mention notification record failed');
      }
      try {
        // No appSource filter: CRM timeproof subscriptions and the linked
        // User subscriptions (main app / tray) both go out, and so do the
        // APNs devices registered on either account.
        await CrmPushService.sendToUsers([userId], payload);
      } catch (err) {
        logger.warn({ err, userId, dealId }, '[deal-desk] mention push failed');
      }
    }));
  } catch (err) {
    logger.warn({ err }, '[deal-desk] mention push skipped');
  }
}
