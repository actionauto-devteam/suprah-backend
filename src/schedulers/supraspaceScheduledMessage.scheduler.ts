import cron from 'node-cron';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import { getIO } from '../socket/supraspace.socket';
import { notifyMentionedMembers, pushToConversationMembers } from '../controllers/supraspace.controller';
import { grantGroupMentionAccess } from '../services/supraspaceMentionGroups.service';
import { queueAgentWebhookForMessage } from '../services/supraspaceAgentWebhook.service';
import { stripMessageFormatting, truncateWithEllipsis } from '../utils/messagePreview';
import logger from '../utils/logger';

async function emitScheduledMessage(messageId: string) {
  const message = await SupraSpaceMessage.findById(messageId)
    .populate("sender", "fullName username avatar organizationId")
    .populate({
      path: "replyTo",
      populate: { path: "sender", select: "fullName username avatar" },
    });
  if (!message) return;

  const conversation = await SupraSpaceConversation.findById(
    message.conversationId,
  );
  if (!conversation) return;

  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.sentAt || new Date();
  conversation.deletedFor = [];
  await conversation.save();

  const payload = {
    conversationId: conversation._id.toString(),
    message: message.toObject(),
  };
  try {
    const io = getIO();
    (conversation.members || []).forEach((member: any) => {
      const memberId = member.toString ? member.toString() : String(member);
      if ((conversation.archivedBy || []).some((archived: any) => archived.toString() === memberId)) return;
      io.to(`user:${memberId}`).emit(
        "message:new",
        payload,
      );
    });
  } catch (error) {
    logger.warn({ error }, "[SupraSpaceSchedule] Socket emit failed");
  }

  // Scheduled message release now mirrors live send behavior:
  // pushes to offline members too, not just active sockets
  const sender = message.sender as any;
  const senderName = sender?.fullName || "Someone";
  const content = (message as any).content as string | undefined;
  const hasGif = !!(message as any).gif?.url;
  const pushBody = content?.trim()
    ? truncateWithEllipsis(stripMessageFormatting(content.trim()), 120)
    : hasGif
      ? "Sent a GIF"
      : "Sent an attachment";
  const convName = (conversation as any).name;
  const pushTitle = convName ? convName : senderName;
  const pushBodyFinal = convName ? `${senderName}: ${pushBody}` : pushBody;
  const senderIdStr = (sender?._id ?? message.sender).toString();
  const messageIdStr = (message._id as any).toString();
  const mentionText = content?.trim() || "";
  if (mentionText) {
    try {
      const access = await grantGroupMentionAccess({
        text: mentionText,
        conversation,
        senderId: senderIdStr,
        organizationId: sender?.organizationId ? String(sender.organizationId) : "",
      });
      if (access.addedMemberIds.length) {
        const convForClient = await SupraSpaceConversation.findById(conversation._id)
          .populate("members", "fullName username avatar role")
          .lean();
        if (convForClient) {
          const io = getIO();
          access.addedMemberIds.forEach((memberId) => {
            io.to(`user:${memberId}`).emit("conversation:new", convForClient);
          });
        }
      }
    } catch (error) {
      logger.warn({ error }, "[SupraSpaceSchedule] Group mention access grant failed");
    }
  }
  pushToConversationMembers(
    conversation,
    senderIdStr,
    pushTitle,
    pushBodyFinal,
    mentionText,
    messageIdStr,
  ).catch((error) =>
    logger.warn({ error }, "[SupraSpaceSchedule] Push failed"),
  );
  // pushToConversationMembers skips anyone the text @mentions and leaves
  // them to notifyMentionedMembers. Live sends do both; scheduled release
  // has to as well, or @all / @name in a scheduled channel message never
  // pushes once the app is closed.
  if (mentionText) {
    notifyMentionedMembers({
      text: mentionText,
      conversation,
      senderId: senderIdStr,
      organizationId: sender?.organizationId ? String(sender.organizationId) : "",
      messageId: messageIdStr,
    }).catch((error) =>
      logger.warn({ error }, "[SupraSpaceSchedule] Mention push failed"),
    );
  }

  try {
    queueAgentWebhookForMessage(message, conversation);
  } catch (error) {
    logger.warn({ error }, '[SupraSpaceSchedule] Agent webhook skipped');
  }
}

export async function releaseDueSupraSpaceMessages(): Promise<void> {
  const due = await SupraSpaceMessage.find({
    scheduledStatus: 'pending',
    scheduledAt: { $lte: new Date() },
    isDeleted: false,
  })
    .select('_id')
    .sort({ scheduledAt: 1 })
    .limit(50)
    .lean();

  for (const item of due) {
    const now = new Date();
    const claimed = await SupraSpaceMessage.findOneAndUpdate(
      { _id: item._id, scheduledStatus: 'pending' },
      { $set: { scheduledStatus: 'sent', sentAt: now, createdAt: now } },
      { new: true },
    ).select('_id');

    if (claimed?._id) await emitScheduledMessage(claimed._id.toString());
  }
}

export function initSupraSpaceScheduledMessageScheduler(): void {
  cron.schedule('* * * * *', async () => {
    try {
      await releaseDueSupraSpaceMessages();
    } catch (error) {
      logger.error({ error }, '[SupraSpaceSchedule] Release failed');
    }
  });
  logger.info('[SupraSpaceSchedule] Scheduler initialized');
}
