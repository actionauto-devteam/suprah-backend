import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import {
  assertGrokPermission,
  assertOrganizationId,
  userCanToggleGrok,
} from '../services/supraspaceAgentSettings.service';
import {
  getPublicExternalRepWebhookConfig,
  saveExternalRepWebhookConfig,
} from '../services/externalRepWebhookSettings.service';
import { sendExternalRepTestEvent } from '../services/externalRepWebhook.service';
import {
  createExternalRepApiKey,
  listExternalRepApiKeys,
  revokeExternalRepApiKey,
} from '../services/externalRepApiKey.service';
import { readExternalRepConversation, sendExternalRepSms } from '../services/externalRepReply.service';

async function requireGrokToggle(req: Request): Promise<string> {
  assertGrokPermission(await userCanToggleGrok(req.crmUser));
  return assertOrganizationId(req.crmUser!.organizationId);
}

const getWebhookConfig = asyncHandler(async (req: Request, res: Response) => {
  const organizationId = await requireGrokToggle(req);
  const data = await getPublicExternalRepWebhookConfig(organizationId);
  res.json(new ApiResponse(200, data, 'External rep webhook'));
});

const putWebhookConfig = asyncHandler(async (req: Request, res: Response) => {
  const organizationId = await requireGrokToggle(req);
  const data = await saveExternalRepWebhookConfig({
    organizationId,
    actorId: String(req.crmUser!._id),
    actorName: req.crmUser?.fullName || 'Someone',
    enabled: req.body?.enabled,
    url: req.body?.url,
    secret: req.body?.secret,
    events: req.body?.events,
  });
  res.json(new ApiResponse(200, data, 'External rep webhook saved'));
});

const postWebhookTest = asyncHandler(async (req: Request, res: Response) => {
  const organizationId = await requireGrokToggle(req);
  const data = await sendExternalRepTestEvent(organizationId);
  if (!data.queued) throw new ApiError(409, 'External rep webhook is not enabled');
  res.json(new ApiResponse(200, data, 'Test event queued'));
});

const postKey = asyncHandler(async (req: Request, res: Response) => {
  const organizationId = await requireGrokToggle(req);
  const data = await createExternalRepApiKey({
    organizationId,
    actorId: String(req.crmUser!._id),
    actorName: req.crmUser?.fullName || 'Someone',
    name: req.body?.name,
    scopes: req.body?.scopes,
  });
  res.status(201).json(new ApiResponse(201, data, 'API key created'));
});

const getKeys = asyncHandler(async (req: Request, res: Response) => {
  const organizationId = await requireGrokToggle(req);
  const keys = await listExternalRepApiKeys(organizationId);
  res.json(new ApiResponse(200, { keys }, 'API keys'));
});

const revokeKey = asyncHandler(async (req: Request, res: Response) => {
  const organizationId = await requireGrokToggle(req);
  const data = await revokeExternalRepApiKey({
    organizationId,
    keyId: String(req.params.id),
    actorId: String(req.crmUser!._id),
  });
  res.json(new ApiResponse(200, data, 'API key revoked'));
});

const postMessage = asyncHandler(async (req: Request, res: Response) => {
  const key = req.externalRepKey;
  if (!key) throw new ApiError(401, 'Unauthorized');
  const data = await sendExternalRepSms({
    organizationId: key.organizationId,
    keyId: key.id,
    suprah_lead_id: req.body?.suprah_lead_id,
    lead_phone: req.body?.lead_phone,
    lead_id: req.body?.lead_id,
    channel: req.body?.channel ?? 'sms',
    body: req.body?.body,
  });
  res.status(201).json(new ApiResponse(201, data, 'Message sent'));
});

const getConversation = asyncHandler(async (req: Request, res: Response) => {
  const key = req.externalRepKey;
  if (!key) throw new ApiError(401, 'Unauthorized');
  const data = await readExternalRepConversation({
    organizationId: key.organizationId,
    leadId: String(req.params.id),
    limit: req.query.limit,
  });
  res.json(new ApiResponse(200, data, 'Conversation'));
});

const externalRepController = {
  getWebhookConfig,
  putWebhookConfig,
  postWebhookTest,
  postKey,
  getKeys,
  revokeKey,
  postMessage,
  getConversation,
};

export default externalRepController;
