import mongoose from 'mongoose';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import CrmLeadGroup from '../models/CrmLeadGroup.model';
import { AiAgentTaskChannel } from '../models/AiAgentTask.model';
import { addLeadNoteAndNotify, resolveGroupMemberIds } from '../utils/leadNote';
import { shortAiPauseNote } from '../utils/aiInternalNotePolicy';
import { createAiAgentTaskAndNotify } from '../utils/aiAgentTask';
import { crmNotificationRecipients } from '../utils/crmNotificationRecipients';
import { markLeadAwaitingReply } from '../utils/leadActivity';
import logger from '../utils/logger';
import { notifyExternalRepSafe } from './externalRepNotify';
import {
  AiHandoffTopic,
  aiHandoffTopicLabel,
  cleanAiHandoffTopicTeams,
  guessAiHandoffTopic,
} from '../constants/aiHandoffTopics';

export interface AiHandoffRouting {
  topic: AiHandoffTopic | null;
  topicLabel: string | null;
  rep: { id: string; name: string; active: boolean } | null;
  team: { id: string; name: string } | null;
  mentionedUserIds: string[];
  mentionedGroupIds: string[];
  mentionPrefix: string;
  assigneeIds: string[];
}

async function activeAdditionalPeople(organizationId: string, ids: unknown[] | undefined, skipId: string): Promise<Array<{ id: string; name: string }>> {
  const wanted: string[] = [];
  for (const raw of ids || []) {
    const id = raw ? String((raw as any)?._id ?? raw) : '';
    if (!id || id === skipId || !mongoose.isValidObjectId(id) || wanted.includes(id)) continue;
    wanted.push(id);
  }
  if (!wanted.length) return [];
  const found = new Map<string, any>();
  const users: any[] = await User.find({ _id: { $in: wanted }, organizationId }).select('fullName name isActive').lean();
  for (const user of users) found.set(String(user._id), user);
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length) {
    const crmUsers: any[] = await CrmUser.find({ _id: { $in: missing }, organizationId }).select('fullName name isActive').lean();
    for (const user of crmUsers) found.set(String(user._id), user);
  }
  const people: Array<{ id: string; name: string }> = [];
  for (const id of wanted) {
    const person = found.get(id);
    if (person && person.isActive !== false) people.push({ id, name: String(person.fullName || person.name || 'Team member').trim() });
  }
  return people;
}

export async function leadExtraRepIdsFor(organizationId: string, leadId: unknown): Promise<string[]> {
  if (!leadId || !mongoose.isValidObjectId(String(leadId))) return [];
  const [{ default: Lead }, { leadExtraRepIds }] = await Promise.all([import('../models/lead.model'), import('../utils/leadAssignees')]);
  const lead: any = await Lead.findOne({ _id: leadId, organizationId }).select('assignedTo splitRep.userId onlineRep').lean();
  return leadExtraRepIds(lead);
}

export async function resolveAiHandoffRouting(input: {
  organizationId: string;
  assignedTo?: unknown;
  topic?: AiHandoffTopic | null;
  additionalIds?: unknown[];
}): Promise<AiHandoffRouting> {
  const organizationId = String(input.organizationId);
  const topic = input.topic || null;
  const assignedId = input.assignedTo ? String(input.assignedTo) : '';

  let rep: AiHandoffRouting['rep'] = null;
  if (assignedId && mongoose.isValidObjectId(assignedId)) {
    const filter = { _id: assignedId, organizationId };
    const person: any = (await User.findOne(filter).select('fullName name isActive').lean())
      || (await CrmUser.findOne(filter).select('fullName name isActive').lean());
    if (person) {
      rep = { id: assignedId, name: String(person.fullName || person.name || 'Assigned rep').trim(), active: person.isActive !== false };
    }
  }
  const extras = await activeAdditionalPeople(organizationId, input.additionalIds, assignedId);

  const org: any = await Organization.findById(organizationId).select('metadata').lean();
  const metadata = org?.metadata || {};
  const topicTeams = cleanAiHandoffTopicTeams(metadata.aiHandoffTopicTeams);
  const candidates: string[] = [];
  if (topic && topicTeams[topic]) candidates.push(topicTeams[topic]);
  if (!rep && metadata.aiHandoffFallbackGroupId) candidates.push(String(metadata.aiHandoffFallbackGroupId));

  let team: AiHandoffRouting['team'] = null;
  for (const groupId of candidates) {
    if (!mongoose.isValidObjectId(groupId)) continue;
    const group: any = await CrmLeadGroup.findOne({ _id: groupId, organizationId, isActive: true }).select('name').lean();
    if (group) {
      team = { id: groupId, name: String(group.name || 'Team').trim() };
      break;
    }
  }

  const teamMemberIds = team ? await resolveGroupMemberIds(organizationId, [team.id]) : [];
  const mentions = [...(team ? [`@${team.name}`] : []), ...(rep ? [`@${rep.name}`] : []), ...extras.map((person) => `@${person.name}`)];

  return {
    topic,
    topicLabel: aiHandoffTopicLabel(topic),
    rep,
    team,
    mentionedUserIds: [...(rep ? [rep.id] : []), ...extras.map((person) => person.id)],
    mentionedGroupIds: team ? [team.id] : [],
    mentionPrefix: mentions.length ? `${mentions.join(', ')}, ` : '',
    assigneeIds: Array.from(new Set([...(rep?.active ? [rep.id] : []), ...extras.map((person) => person.id), ...teamMemberIds])),
  };
}

export function aiHandoffSentence(text: unknown): string {
  const trimmed = String(text ?? '').trim() || 'Needs human follow-up';
  const sentence = /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function aiHandoffNoteText(
  routing: Pick<AiHandoffRouting, 'mentionPrefix' | 'topicLabel'>,
  reason: unknown,
  suffix = '',
): string {
  const topic = routing.topicLabel ? ` Topic: ${routing.topicLabel}.` : '';
  return `${routing.mentionPrefix}${aiHandoffSentence(reason)}${topic}${suffix ? ` ${suffix}` : ''}`;
}

export async function writeAiHandoff(input: {
  organizationId: string;
  leadId: string;
  channel: AiAgentTaskChannel;
  reason?: string;
  topic?: AiHandoffTopic | null;
  agentName: string;
  customerName: string;
  assignedTo?: unknown;
  noteSuffix?: string;
}): Promise<AiHandoffRouting | null> {
  const reason = String(input.reason || '').trim() || 'Needs human follow-up';
  await markLeadAwaitingReply(input.leadId, new Date(), input.organizationId, true);
  notifyExternalRepSafe({
    organizationId: input.organizationId,
    leadId: input.leadId,
    inboundMessageId: `handoff:${input.leadId}:${input.channel}:${Date.now()}`,
    event: 'handoff',
    channel: input.channel === 'email' || input.channel === 'webchat' || input.channel === 'sms' ? input.channel : 'sms',
    message: reason,
    direction: 'inbound',
    authorType: 'customer',
    reasonHint: 'handoff',
  });
  let routing: AiHandoffRouting;
  try {
    routing = await resolveAiHandoffRouting({
      organizationId: input.organizationId,
      assignedTo: input.assignedTo,
      topic: input.topic || guessAiHandoffTopic(reason),
      additionalIds: await leadExtraRepIdsFor(input.organizationId, input.leadId).catch(() => []),
    });
  } catch (err) {
    logger.error({ err, leadId: input.leadId }, '[AiHandoff] Could not work out who to tag');
    return null;
  }

  const notifyUserIds = await crmNotificationRecipients(input.organizationId, routing.assigneeIds).catch(() => routing.assigneeIds);
  const taskResult = await createAiAgentTaskAndNotify({
    organizationId: input.organizationId,
    leadId: input.leadId,
    channel: input.channel,
    question: reason,
    agentName: input.agentName,
    customerName: input.customerName,
    assigneeIds: routing.assigneeIds,
    notifyUserIds,
  }).catch(() => null);

  try {
    await addLeadNoteAndNotify({
      organizationId: input.organizationId,
      leadId: input.leadId,
      text: `${shortAiPauseNote(input.agentName, reason, routing.mentionPrefix)}${input.noteSuffix ? ` ${input.noteSuffix}` : ''}`,
      authorType: 'ai',
      authorName: input.agentName,
      mentionedUserIds: routing.mentionedUserIds,
      mentionedGroupIds: routing.mentionedGroupIds,
      suppressNotification: routing.assigneeIds.length > 0 && Boolean(taskResult?.notified),
    });
  } catch (err) {
    logger.error({ err, leadId: input.leadId }, '[AiHandoff] Handoff note failed');
  }
  return routing;
}
