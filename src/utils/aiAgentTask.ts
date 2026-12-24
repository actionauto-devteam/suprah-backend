import AiAgentTask, { AiAgentTaskChannel } from '../models/AiAgentTask.model';
import { notifyUsers, notifyOrgAdmins } from './safeNotification';
import { notificationTemplates } from './notificationTemplates';
import logger from './logger';

/** Creates the task record behind an Alex handoff and notifies whoever should
 *  act on it — the lead's assigned rep if one exists, else org admins. Both
 *  `webchat.controller.ts` and `communication.service.ts` call this from
 *  inside their existing `notifyHandoff` callback instead of independently
 *  duplicating the same assignee-resolution branch. */
export async function createAiAgentTaskAndNotify(opts: {
  organizationId: string;
  leadId: string;
  channel: AiAgentTaskChannel;
  question: string | undefined;
  agentName: string;
  customerName: string;
  assignedTo?: string | null;
  assigneeIds?: string[];
  notifyUserIds?: string[];
}): Promise<{ notified: boolean }> {
  const question = opts.question || 'Needs human follow-up';
  const assigneeIds = opts.assigneeIds ?? (opts.assignedTo ? [opts.assignedTo] : []);
  const notifyIds = opts.notifyUserIds ?? assigneeIds;

  try {
    await AiAgentTask.create({
      organizationId: opts.organizationId,
      leadId: opts.leadId,
      channel: opts.channel,
      question,
      assigneeIds,
      status: 'pending',
      waitingSince: new Date(),
    });
  } catch (err) {
    logger.error({ err }, '[AiAgentTask] Failed to create task record');
  }

  const { title, message } = notificationTemplates.ai_agent_handoff_needed({
    customerName: opts.customerName,
    agentName: opts.agentName,
    reason: opts.question,
  });
  const metadata = { leadId: opts.leadId, route: `/crm/leads?leadId=${opts.leadId}` };

  try {
    const { enqueueOrSendRepAlert } = await import('../services/delayedRepAlert.service');
    if (notifyIds.length > 0) {
      const outcome = await enqueueOrSendRepAlert({
        organizationId: opts.organizationId,
        leadId: opts.leadId,
        kind: 'ai_handoff',
        customerMessageAt: new Date(),
        payload: {
          userIds: notifyIds,
          type: 'ai_agent_handoff_needed',
          title,
          message,
          metadata,
        },
      });
      return { notified: outcome !== 'skipped' };
    }
    const result = await notifyOrgAdmins(opts.organizationId, 'ai_agent_handoff_needed', title, message, metadata);
    return { notified: Boolean(result && result.successful > 0) };
  } catch (err) {
    logger.error({ err }, '[AiAgentTask] Delayed handoff alert failed; sending now');
    const result =
      notifyIds.length > 0
        ? await notifyUsers(notifyIds, opts.organizationId, 'ai_agent_handoff_needed', title, message, metadata)
        : await notifyOrgAdmins(opts.organizationId, 'ai_agent_handoff_needed', title, message, metadata);
    return { notified: Boolean(result && result.successful > 0) };
  }
}
