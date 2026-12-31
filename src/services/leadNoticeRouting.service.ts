import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import CrmLeadGroup from '../models/CrmLeadGroup.model';
import { CLOSED_STAGES } from './dealDesk/constants';
import { orgIdVariants } from '../utils/crmStaff';
import { notifyOrgAdmins, notifyUsers } from '../utils/safeNotification';
import { crmNotificationRecipients } from '../utils/crmNotificationRecipients';
import { addLeadNoteAndNotify, resolveGroupMemberIds } from '../utils/leadNote';
import { identityFromMetadata } from '../utils/aiAgentIdentity';
import { aiHandoffTopicLabel, cleanAiHandoffTopicTeams, guessAiHandoffTopic } from '../constants/aiHandoffTopics';
import { aiHandoffNoteText } from './aiHandoffRouting.service';
import { samePersonIds } from '../utils/samePersonIds';
import { isNonCustomerLeadStatus } from '../constants/leadStatus';
import logger from '../utils/logger';

export type LeadNoticeAudience = 'owner' | 'ring_team' | 'team' | 'admins' | 'nobody';

export interface LeadNoticeInput {
  organizationId: unknown;
  leadId?: unknown;
  type: string;
  title: string;
  message: string;
  metadata?: Record<string, unknown>;
  ownerIds?: unknown[];
  assignedOwnerOnly?: boolean;
  ringTeamIds?: string[];
  excludeUserId?: unknown;
  topicText?: string;
  tagText?: string;
}

interface LeadTeam {
  id: string;
  name: string;
  memberIds: string[];
}

const validId = (value: unknown): string => {
  const id = value ? String((value as any)?._id ?? value) : '';
  return mongoose.isValidObjectId(id) ? id : '';
};

async function firstActiveOwner(organizationId: string, ids: unknown[]): Promise<string> {
  for (const raw of ids) {
    const id = validId(raw);
    if (!id) continue;
    if (await User.exists({ _id: id, organizationId, isActive: { $ne: false } })) return id;
    if (await CrmUser.exists({ _id: id, organizationId, isActive: true, isOffboarded: { $ne: true } })) return id;
  }
  return '';
}

async function activeSplitIds(organizationId: string, lead: any): Promise<string[]> {
  const id = lead?.splitRep?.userId ? await firstActiveOwner(organizationId, [lead.splitRep.userId]) : '';
  return id ? [id] : [];
}

async function activeOnlineRepIds(organizationId: string, lead: any): Promise<string[]> {
  const id = lead?.onlineRep ? await firstActiveOwner(organizationId, [lead.onlineRep]) : '';
  return id ? [id] : [];
}

function phoneKey(raw: unknown): string {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function openDealFilter(organizationId: string) {
  return {
    organizationId: { $in: orgIdVariants(organizationId) },
    stage: { $nin: CLOSED_STAGES },
    $and: [
      { $or: [{ 'dead.at': { $exists: false } }, { 'dead.at': null }] },
      { $or: [{ 'duplicateOf.at': { $exists: false } }, { 'duplicateOf.at': null }] },
    ],
  };
}

async function dealDeskModels() {
  const [{ default: DealDeskDeal }, { DealDeskSettings }] = await Promise.all([
    import('../models/DealDeskDeal.model'),
    import('../models/DealDeskSupport.model'),
  ]);
  return { DealDeskDeal, DealDeskSettings };
}

/** Most recent open, non-dead deal for this lead. Prefer customer.leadId, then phone. */
export async function findOpenDealForLeadNotice(organizationId: string, lead: any) {
  if (!lead?._id) return null;
  const { DealDeskDeal } = await dealDeskModels();
  const open = openDealFilter(organizationId);
  const byLead = await DealDeskDeal.findOne({ ...open, 'customer.leadId': lead._id })
    .sort({ updatedAt: -1, createdAt: -1 })
    .select('salesperson financeManager customer.phone customer.leadId')
    .lean();
  if (byLead) return byLead;
  const key = phoneKey(lead.phone);
  if (!key) return null;
  const candidates: any[] = await DealDeskDeal.find({ ...open, 'customer.phone': { $exists: true, $nin: [null, ''] } })
    .sort({ updatedAt: -1, createdAt: -1 })
    .select('salesperson financeManager customer.phone customer.leadId')
    .lean();
  return candidates.find((deal) => phoneKey(deal?.customer?.phone) === key) || null;
}

/** Deal salesperson and FM. If the deal has no active FM, the FM pool. */
export async function dealCustomerReplyIds(organizationId: string, lead: any): Promise<string[]> {
  const deal: any = await findOpenDealForLeadNotice(organizationId, lead);
  if (!deal) return [];
  const ids: string[] = [];
  const salesperson = await firstActiveOwner(organizationId, [deal.salesperson?.id]);
  if (salesperson) ids.push(salesperson);
  const fm = await firstActiveOwner(organizationId, [deal.financeManager?.id]);
  if (fm) {
    ids.push(fm);
  } else {
    const { DealDeskSettings } = await dealDeskModels();
    const settings: any = await DealDeskSettings.findOne({ organizationId: { $in: orgIdVariants(organizationId) } })
      .select('financeManagerIds')
      .lean();
    for (const raw of settings?.financeManagerIds || []) {
      const id = await firstActiveOwner(organizationId, [raw]);
      if (id) ids.push(id);
    }
  }
  return [...new Set(ids)];
}

async function teamWithMembers(organizationId: string, groupId: unknown): Promise<LeadTeam | null> {
  const id = validId(groupId);
  if (!id) return null;
  const group: any = await CrmLeadGroup.findOne({ _id: id, organizationId, isActive: true }).select('name').lean();
  if (!group) return null;
  const memberIds = await resolveGroupMemberIds(organizationId, [id]);
  return memberIds.length ? { id, name: String(group.name || 'Team').trim(), memberIds } : null;
}

export function lastAiTaggedTeamIds(lead: any): string[] {
  const notes = Array.isArray(lead?.notes) ? lead.notes : [];
  for (let index = notes.length - 1; index >= 0; index -= 1) {
    const note = notes[index];
    if (note?.authorType === 'ai' && Array.isArray(note.mentionedGroupIds) && note.mentionedGroupIds.length) {
      return note.mentionedGroupIds.map(String);
    }
  }
  return [];
}

async function findLeadTeam(
  organizationId: string,
  lead: any,
  input: LeadNoticeInput,
): Promise<{ team: LeadTeam; tagged: boolean; topic: ReturnType<typeof guessAiHandoffTopic>; metadata: any } | null> {
  for (const groupId of lastAiTaggedTeamIds(lead)) {
    const team = await teamWithMembers(organizationId, groupId);
    if (team) return { team, tagged: true, topic: 'other', metadata: {} };
  }

  const org: any = await Organization.findById(organizationId).select('metadata').lean();
  const metadata = org?.metadata || {};
  let topic = guessAiHandoffTopic(input.topicText || '');
  if (topic === 'other' && lead?.comments) topic = guessAiHandoffTopic(lead.comments);
  const topicTeams = cleanAiHandoffTopicTeams(metadata.aiHandoffTopicTeams);

  for (const groupId of [topicTeams[topic], metadata.aiHandoffFallbackGroupId]) {
    const team = await teamWithMembers(organizationId, groupId);
    if (team) return { team, tagged: false, topic, metadata };
  }
  return null;
}

async function tagLeadTeam(organizationId: string, lead: any, input: LeadNoticeInput): Promise<LeadTeam | null> {
  const found = await findLeadTeam(organizationId, lead, input);
  if (!found) return null;
  if (found.tagged) return found.team;
  const { team, topic, metadata } = found;

  try {
    await addLeadNoteAndNotify({
      organizationId,
      leadId: String(lead._id),
      text: aiHandoffNoteText({ mentionPrefix: `@${team.name}, `, topicLabel: aiHandoffTopicLabel(topic) }, input.tagText || input.message),
      authorType: 'ai',
      authorName: identityFromMetadata(metadata).displayName,
      mentionedGroupIds: [team.id],
      suppressNotification: true,
      recordMentions: false,
    });
  } catch (err) {
    logger.warn({ err, leadId: String(lead._id) }, '[LeadNotice] Could not add the team tag');
  }
  return team;
}

async function pickLeadNoticePeople(
  organizationId: string,
  input: LeadNoticeInput,
): Promise<{ audience: Exclude<LeadNoticeAudience, 'admins' | 'nobody'>; ids: string[] } | null> {
  const leadId = validId(input.leadId);
  const lead: any = leadId
    ? await Lead.findOne({ _id: leadId, organizationId }).select('assignedTo splitRep onlineRep status comments notes.authorType notes.mentionedGroupIds phone').lean()
    : null;

  const customerReply = input.assignedOwnerOnly || input.type === 'lead_message';
  const owner = await firstActiveOwner(organizationId, customerReply ? [lead?.assignedTo] : [...(input.ownerIds || []), lead?.assignedTo]);
  const owners = [...new Set([
    owner,
    ...(await activeSplitIds(organizationId, lead)),
    ...(await activeOnlineRepIds(organizationId, lead)),
  ].filter(Boolean))];
  const dealReplyIds = input.type === 'lead_message' && lead && !isNonCustomerLeadStatus(lead.status)
    ? await dealCustomerReplyIds(organizationId, lead)
    : [];
  if (owners.length) {
    const ids = input.type === 'lead_message' ? [...new Set([...owners, ...dealReplyIds])] : owners;
    return { audience: 'owner', ids };
  }
  if (customerReply) {
    if (!lead || isNonCustomerLeadStatus(lead.status)) return { audience: 'owner', ids: [] };
    const found = await findLeadTeam(organizationId, lead, input);
    const ids = [...new Set([...(found?.team.memberIds || []), ...dealReplyIds])];
    if (!ids.length) return found ? { audience: 'team', ids: found.team.memberIds } : null;
    return { audience: found ? 'team' : 'owner', ids };
  }
  if (input.ringTeamIds?.length) return { audience: 'ring_team', ids: input.ringTeamIds };
  if (!lead) return null;
  const team = await tagLeadTeam(organizationId, lead, input);
  return team ? { audience: 'team', ids: team.memberIds } : null;
}

export async function notifyLeadPeople(input: LeadNoticeInput): Promise<LeadNoticeAudience> {
  const organizationId = String(input.organizationId || '');
  const excluded = validId(input.excludeUserId);
  const excludedIds = excluded ? await samePersonIds(organizationId, excluded).catch(() => [excluded]) : [];

  const picked = await pickLeadNoticePeople(organizationId, input).catch((err) => {
    if (input.assignedOwnerOnly || input.type === 'lead_message') throw err;
    logger.warn({ err, type: input.type }, '[LeadNotice] Could not pick who to notify, sending to admins');
    return null;
  });

  if (picked) {
    const people = [...new Set(picked.ids.map(String).filter((id) => id && !excludedIds.includes(id)))];
    if (!people.length) return 'nobody';
    const recipients = await crmNotificationRecipients(organizationId, people).catch(() => people);
    await notifyUsers(recipients, organizationId, input.type, input.title, input.message, input.metadata);
    return picked.audience;
  }

  if (excludedIds.length) await notifyOrgAdmins(organizationId, input.type, input.title, input.message, input.metadata, excludedIds);
  else await notifyOrgAdmins(organizationId, input.type, input.title, input.message, input.metadata);
  return 'admins';
}
