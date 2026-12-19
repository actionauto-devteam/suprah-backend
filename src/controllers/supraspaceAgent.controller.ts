import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { stripMessageFormatting, truncateWithEllipsis } from '../utils/messagePreview';
import { broadcastDeliveredSupraSpaceMessage } from './supraspace.controller';
import { prepareAgentPost, readAgentChannelMessages } from '../services/supraspaceAgentBot.service';
import {
  assertOrganizationId,
  getPublicAgentConfig,
  getPublicPlatformAgentConfig,
  GROK_CONFIG_DENIED,
  GROK_PLATFORM_CONFIG_DENIED,
  saveAgentConfig,
  savePlatformAgentConfig,
  searchOrgUsers,
  userCanManageOrgBilling,
  userIsPlatformSuperAdmin,
} from '../services/supraspaceAgentSettings.service';

function idOf(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof (value as { toString?: () => string }).toString === 'function') {
    const text = (value as { toString: () => string }).toString();
    if (text && text !== '[object Object]') return text;
  }
  return '';
}

/** POST /api/integrations/agent/messages */
const postMessage = asyncHandler(async (req: Request, res: Response) => {
  const prepared = await prepareAgentPost(req.body);
  const preview = truncateWithEllipsis(stripMessageFormatting(prepared.text), 120);
  const pushBody = prepared.replyTo ? `Replied: ${preview}` : preview;
  const channelName = typeof prepared.channel.name === 'string' ? prepared.channel.name : '';
  const senderName = prepared.bot.fullName || 'Suprah Web Dev';
  const messageForClient = await broadcastDeliveredSupraSpaceMessage({
    conversation: prepared.channel,
    message: prepared.message,
    sender: prepared.bot,
    replyTo: prepared.replyTo,
    organizationId: prepared.organizationId,
    pushTitle: channelName || senderName,
    pushBody: channelName ? `${senderName}: ${pushBody}` : pushBody,
    mentionText: prepared.text,
  });

  const createdAt = prepared.message.createdAt
    ? new Date(prepared.message.createdAt).toISOString()
    : new Date().toISOString();

  res.status(201).json(new ApiResponse(201, {
    messageId: idOf(prepared.message._id),
    channelId: idOf(prepared.channel._id),
    channelName,
    threadId: prepared.replyTo,
    parentMessageId: prepared.replyTo,
    createdAt,
    message: withoutContactDetails(messageForClient),
  }, 'Message sent'));
});

function withoutContactDetails(message: any) {
  if (!message || typeof message !== 'object') return message;
  const copy = { ...message };
  if (copy.sender && typeof copy.sender === 'object') {
    const sender = { ...copy.sender };
    delete sender.email;
    delete sender.phone;
    copy.sender = sender;
  }
  if (copy.replyTo && typeof copy.replyTo === 'object' && copy.replyTo.sender && typeof copy.replyTo.sender === 'object') {
    const sender = { ...copy.replyTo.sender };
    delete sender.email;
    delete sender.phone;
    copy.replyTo = { ...copy.replyTo, sender };
  }
  if (copy.metadata && typeof copy.metadata === 'object') {
    const metadata = { ...copy.metadata };
    delete metadata.customerEmail;
    copy.metadata = metadata;
  }
  return copy;
}

/** GET /api/integrations/agent/channels/:idOrName/messages */
const getMessages = asyncHandler(async (req: Request, res: Response) => {
  const data = await readAgentChannelMessages(req.params.idOrName, req.query);
  res.json(new ApiResponse(200, data, 'Messages fetched'));
});

async function requireBillingManager(req: Request): Promise<string> {
  if (!(await userCanManageOrgBilling(req.crmUser))) throw new ApiError(403, GROK_CONFIG_DENIED);
  return assertOrganizationId(req.crmUser!.organizationId);
}

function wantsPlatformScope(req: Request): boolean {
  const scope = req.query?.scope ?? req.body?.scope;
  return String(scope || '').trim().toLowerCase() === 'platform';
}

async function requirePlatformSuperAdmin(req: Request): Promise<void> {
  if (!(await userIsPlatformSuperAdmin(req.crmUser))) throw new ApiError(403, GROK_PLATFORM_CONFIG_DENIED);
}

/** GET /api/integrations/agent/config */
const getConfig = asyncHandler(async (req: Request, res: Response) => {
  if (wantsPlatformScope(req)) {
    await requirePlatformSuperAdmin(req);
    const data = await getPublicPlatformAgentConfig();
    res.json(new ApiResponse(200, data, 'Agent integration'));
    return;
  }
  const canEditPlatformDefault = await userIsPlatformSuperAdmin(req.crmUser);
  const organizationId = canEditPlatformDefault
    ? assertOrganizationId(req.crmUser!.organizationId)
    : await requireBillingManager(req);
  const data = await getPublicAgentConfig(organizationId, { canEditPlatformDefault });
  res.json(new ApiResponse(200, data, 'Agent integration'));
});

/** PUT /api/integrations/agent/config */
const putConfig = asyncHandler(async (req: Request, res: Response) => {
  if (wantsPlatformScope(req)) {
    await requirePlatformSuperAdmin(req);
    const data = await savePlatformAgentConfig({
      actorId: String(req.crmUser!._id),
      actorName: req.crmUser?.fullName || 'Someone',
      webhookUrl: req.body?.webhookUrl,
      webhookSecret: req.body?.webhookSecret,
    });
    res.json(new ApiResponse(200, data, 'Agent integration saved'));
    return;
  }
  const organizationId = await requireBillingManager(req);
  const data = await saveAgentConfig({
    organizationId,
    actorId: String(req.crmUser!._id),
    actorName: req.crmUser?.fullName || 'Someone',
    webhookUrl: req.body?.webhookUrl,
    webhookSecret: req.body?.webhookSecret,
    enabled: req.body?.enabled,
    grokToggleUserIds: req.body?.grokToggleUserIds,
  });
  res.json(new ApiResponse(200, data, 'Agent integration saved'));
});

/** GET /api/integrations/agent/users?q= */
const searchUsers = asyncHandler(async (req: Request, res: Response) => {
  const organizationId = await requireBillingManager(req);
  const users = await searchOrgUsers(organizationId, req.query.q);
  res.json(new ApiResponse(200, { users }, 'Users'));
});

const supraSpaceAgentController = {
  postMessage,
  getMessages,
  getConfig,
  putConfig,
  searchUsers,
};

export default supraSpaceAgentController;
