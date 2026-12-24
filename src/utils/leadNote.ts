import Lead from '../models/lead.model';
import CrmLeadGroup from '../models/CrmLeadGroup.model';
import User from '../models/User.model';
import activityService from '../services/activity.service';
import { getSocketIO } from '../utils/socketEmitter';
import { notifyUsers } from './safeNotification';
import { notificationTemplates } from './notificationTemplates';
import logger from './logger';
import { crmStaffRoom } from './crmStaffRoom';
import { touchLeadActivity } from './leadActivity';

export interface AddLeadNoteInput {
  organizationId: string;
  leadId: string;
  text: string;
  authorType: 'user' | 'ai';
  createdBy?: string;
  authorName: string;
  mentionedUserIds?: string[];
  mentionedGroupIds?: string[];
  milestone?: boolean;
  noteKind?: 'appointment';
  suppressNotification?: boolean;
  sourceTaskId?: string;
  recordMentions?: boolean;
}

export function shouldSuppressHandoffNoteNotification(
  assignedTo: string | null | undefined,
  taskNotificationSucceeded: boolean,
): boolean {
  return Boolean(assignedTo) && taskNotificationSucceeded;
}

export async function resolveGroupMemberIds(organizationId: string, groupIds: string[]): Promise<string[]> {
  if (groupIds.length === 0) return [];

  const groups = await CrmLeadGroup.find({
    _id: { $in: groupIds },
    organizationId,
    isActive: true,
  })
    .select('memberIds')
    .lean();

  const memberIds = groups.flatMap((group) => (group.memberIds || []).map((id) => String(id)));
  if (memberIds.length === 0) return [];

  const activeMembers = await User.find({
    _id: { $in: memberIds },
    organizationId,
    isActive: true,
  })
    .select('_id')
    .lean();

  return activeMembers.map((member) => String(member._id));
}

export async function addLeadNoteAndNotify(input: AddLeadNoteInput) {
  const text = input.text.trim();
  if (!text) {
    throw new Error('Note text is required');
  }
  if (text.length > 5000) {
    throw new Error('Note cannot exceed 5000 characters');
  }

  const lead = await Lead.findOne({
    _id: input.leadId,
    organizationId: input.organizationId,
  });

  if (!lead) {
    throw new Error('Lead not found');
  }

  const mentionedUserIds = Array.from(new Set((input.mentionedUserIds || []).map(String)));
  const mentionedGroupIds = Array.from(new Set((input.mentionedGroupIds || []).map(String)));

  const expandedGroupMemberIds = await resolveGroupMemberIds(input.organizationId, mentionedGroupIds);

  const noteAt = new Date();
  lead.notes = lead.notes || [];
  lead.notes.push({
    text,
    createdAt: noteAt,
    createdBy: input.createdBy as any,
    authorType: input.authorType,
    authorName: input.authorName,
    mentionedUserIds: mentionedUserIds as any,
    mentionedGroupIds: mentionedGroupIds as any,
    milestone: input.milestone || false,
    ...(input.noteKind ? { noteKind: input.noteKind } : {}),
    sourceTaskId: input.sourceTaskId as any,
  });

  await lead.save();
  await touchLeadActivity(lead._id, input.organizationId, noteAt);

  const note = lead.notes[lead.notes.length - 1];

  if (input.recordMentions !== false && (mentionedUserIds.length || mentionedGroupIds.length)) {
    await import('../services/leadMention.service')
      .then(({ recordLeadMentions }) => recordLeadMentions(input.organizationId, String(lead._id), {
        _id: (note as any)._id,
        text,
        createdAt: noteAt,
        createdBy: input.createdBy,
        authorType: input.authorType,
        authorName: input.authorName,
        mentionedUserIds,
        mentionedGroupIds,
        sourceTaskId: input.sourceTaskId,
      }))
      .catch((err) => logger.error({ err, leadId: String(lead._id) }, '[LeadNote] Failed to save the mentions'));
  }

  if (input.createdBy) {
    await activityService.createActivity({
      userId: input.createdBy,
      organizationId: input.organizationId,
      type: 'other',
      title: 'Note added',
      description: text,
      metadata: {
        leadId: lead._id.toString(),
        activityKind: 'lead_note',
        note: text,
        mentionCount: mentionedUserIds.length + expandedGroupMemberIds.length,
      },
    });
  }

  const io = getSocketIO();
  if (io) {
    io.to(crmStaffRoom(String(input.organizationId))).emit('lead:update', lead);
  }

  const recipientIds = Array.from(new Set([...mentionedUserIds, ...expandedGroupMemberIds])).filter(
    (id) => id && id !== input.createdBy,
  );

  if (recipientIds.length > 0 && !input.suppressNotification) {
    const { title, message } = notificationTemplates.lead_note_mention({
      authorName: input.authorName,
      customerName: `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'this lead',
    });

    const mentionMeta = { leadId: String(lead._id), noteId: String((note as any)._id), route: `/crm/leads?leadId=${lead._id}&note=${(note as any)._id}` };
    const sendMention = () => notifyUsers(
      recipientIds,
      input.organizationId,
      'lead_note_mention',
      title,
      message,
      mentionMeta,
    );
    if (input.authorType === 'ai') {
      try {
        const { enqueueOrSendRepAlert } = await import('../services/delayedRepAlert.service');
        await enqueueOrSendRepAlert({
          organizationId: String(input.organizationId),
          leadId: String(lead._id),
          kind: 'ai_note_mention',
          customerMessageAt: new Date(),
          payload: {
            userIds: recipientIds,
            type: 'lead_note_mention',
            title,
            message,
            metadata: mentionMeta,
          },
        });
      } catch (err) {
        logger.error({ err }, '[LeadNote] Delayed mention failed; sending now');
        await sendMention().catch((notifyErr) => logger.error({ err: notifyErr }, '[LeadNote] Failed to notify mentioned users'));
      }
    } else {
      sendMention().catch((err) => logger.error({ err }, '[LeadNote] Failed to notify mentioned users'));
    }
  }

  return { lead, note };
}
