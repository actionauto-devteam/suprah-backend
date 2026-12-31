import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import logger from '../utils/logger';

/**
 * Hold review-request texts/emails while the customer's deal is still open or the
 * customer has an unanswered message.
 *
 * Labeled config:
 * - REVIEW_REQUEST_HOLD_ENABLED: default on. Set to "false" to send review requests
 *   without checking the deal or Needs Reply.
 * - REVIEW_REQUEST_HOLD_MAX_AGE_HOURS: default 168 (7 days). A held review request is
 *   retried on later sweeps until this long after the visit was marked done; after
 *   that it is skipped.
 */

function flagOn(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[name];
  if (raw == null || String(raw).trim() === '') return true;
  return !['false', '0', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

export function reviewRequestHoldEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn('REVIEW_REQUEST_HOLD_ENABLED', env);
}

export function reviewRequestHoldMaxAgeHours(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.REVIEW_REQUEST_HOLD_MAX_AGE_HOURS);
  return Number.isFinite(value) && value > 0 ? value : 168;
}

/** Stages where the deal is finished: Signed, Funded, or cancelled. Everything else is still open. */
export const REVIEW_HOLD_DONE_STAGES = ['signed', 'funded', 'cancelled'];

function orgVariants(organizationId: unknown): any {
  const id = String(organizationId || '');
  return mongoose.isValidObjectId(id) ? { $in: [id, new mongoose.Types.ObjectId(id)] } : id;
}

function phoneTail(phone: unknown): string {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

export async function reviewRequestHoldReason(appointment: any): Promise<string | null> {
  if (!reviewRequestHoldEnabled()) return null;
  const organizationId = appointment?.organizationId;
  if (!organizationId) return null;
  const leadIds = new Set<string>();
  if (appointment.leadId && mongoose.isValidObjectId(String(appointment.leadId))) leadIds.add(String(appointment.leadId));

  const tail = phoneTail(appointment.customerBooking?.phone);
  const email = String(appointment.customerBooking?.email || '').trim().toLowerCase();
  try {
    const contact: any[] = [];
    if (tail) contact.push({ normalizedPhone: { $regex: `${tail}$` } }, { phone: { $regex: `${tail}$` } });
    if (email) contact.push({ normalizedEmail: email }, { email });
    if (contact.length) {
      const leads: any[] = await Lead.find({
        organizationId: orgVariants(organizationId),
        status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
        $or: contact,
      }).select('_id').limit(20).lean();
      for (const lead of leads) leadIds.add(String(lead._id));
    }

    if (leadIds.size) {
      const ids = [...leadIds];
      const waiting = await Lead.exists({
        _id: { $in: ids },
        status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
        'followUp.awaitingReplySince': { $ne: null },
      });
      if (waiting) return 'Customer has a message waiting for a reply';

      const DealDeskDeal = mongoose.models.DealDeskDeal || require('../models/DealDeskDeal.model').default;
      const dealMatch: any[] = [{ 'customer.leadId': { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } }];
      if (tail) dealMatch.push({ 'customer.phone': { $regex: `${tail}$` } });
      const openDeal = await DealDeskDeal.exists({
        organizationId: orgVariants(organizationId),
        stage: { $nin: REVIEW_HOLD_DONE_STAGES },
        'dead.at': null, 'duplicateOf.at': null,
        $or: dealMatch,
      });
      if (openDeal) return 'Customer has an open Deal Desk deal that is not signed yet';
    }
  } catch (err) {
    logger.warn({ err, appointmentId: String(appointment?._id) }, '[ReviewRequest] Hold check failed; sending as before');
  }
  return null;
}
