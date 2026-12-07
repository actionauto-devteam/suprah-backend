import mongoose from 'mongoose';
import Organization from '../models/Organization.model';
import Lead from '../models/lead.model';
import { LEAD_STATUS_CATEGORIES } from '../constants/leadStatus';
import { isSoldStatus } from './leadSplit.service';
import logger from '../utils/logger';

export const ATTEMPTED_TO_CONTACT = 'Attempted to Contact';
export const ATTEMPT_REASON = 'Set automatically after a text or email';

const MOVES_TO_ATTEMPTED = new Set<string>(LEAD_STATUS_CATEGORIES.None);

export function movesToAttempted(status: unknown) {
  return MOVES_TO_ATTEMPTED.has(String(status || ''));
}

export async function attemptedToContactEnabled(orgId: unknown) {
  const id = String(orgId || '');
  if (!mongoose.isValidObjectId(id)) return false;
  const org: any = await Organization.findById(id).select('metadata.attemptedToContactEnabled').lean();
  return org?.metadata?.attemptedToContactEnabled === true;
}

export function replyStatusChange(previousStatus: string, userId: unknown, at: Date, attemptMode: boolean) {
  if (attemptMode) {
    const moves = movesToAttempted(previousStatus);
    return {
      status: moves ? ATTEMPTED_TO_CONTACT : previousStatus,
      set: moves ? { status: ATTEMPTED_TO_CONTACT } : {},
      history: moves ? { from: previousStatus, to: ATTEMPTED_TO_CONTACT, changedAt: at, changedBy: userId, reason: ATTEMPT_REASON } : null,
    };
  }
  if (isSoldStatus(previousStatus)) return { status: previousStatus, set: {}, history: null };
  return {
    status: 'Contacted',
    set: { status: 'Contacted' },
    history: previousStatus === 'Contacted' ? null : { from: previousStatus, to: 'Contacted', changedAt: at, changedBy: userId },
  };
}

export async function recordContactAttempt(input: { orgId: unknown; leadId: unknown; userId: unknown; at?: Date }) {
  const leadId = String(input.leadId || '');
  const orgId = String(input.orgId || '');
  if (!mongoose.isValidObjectId(leadId) || !mongoose.isValidObjectId(orgId)) return;
  const at = input.at || new Date();
  try {
    await Lead.updateOne({ _id: leadId, organizationId: orgId }, { $max: { 'followUp.lastAttemptAt': at } });
    if (!(await attemptedToContactEnabled(orgId))) return;
    const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId }).select('status').lean();
    if (!lead || !movesToAttempted(lead.status)) return;
    const change = replyStatusChange(lead.status, input.userId, at, true);
    await Lead.updateOne(
      { _id: leadId, organizationId: orgId, status: lead.status },
      { $set: change.set, $push: { statusHistory: change.history } },
    );
  } catch (err) {
    logger.warn({ err, leadId }, 'Could not record the contact attempt');
  }
}
