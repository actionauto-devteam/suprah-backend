import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { resolveSafetyActor, requireAdminActor } from '../services/appSafetyActor.service';
import {
  grantConsent,
  readConsent,
  revokeConsent,
  subjectFromActor,
  AI_CONSENT_TEXT_VERSION,
} from '../services/aiConsent.service';
import { blockUser, listBlocks, unblockUser } from '../services/userBlock.service';
import {
  createAuthenticatedReport,
  createWebchatVisitorReport,
  listReports,
  loadWebchatSessionByToken,
  resolveReport,
} from '../services/contentReport.service';
import { listAiProviders } from '../services/aiProviders.service';
import { safetyError, APP_SAFETY_ERROR } from '../utils/appSafetyErrors';
import AiConsent from '../models/AiConsent.model';

export const getAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  const data = await readConsent(subjectFromActor(actor));
  res.json(new ApiResponse(200, data, 'AI consent'));
});

export const grantAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  const data = await grantConsent(subjectFromActor(actor), req, req.body?.textVersion);
  res.json(new ApiResponse(200, data, 'AI consent granted'));
});

export const revokeAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  const data = await revokeConsent(subjectFromActor(actor), req);
  res.json(new ApiResponse(200, data, 'AI consent revoked'));
});

export const createReport = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  const data = await createAuthenticatedReport(actor, req.body || {});
  res.status(201).json(new ApiResponse(201, data, 'Report submitted'));
});

export const listAdminReports = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  requireAdminActor(actor);
  const data = await listReports(actor, {
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    surface: typeof req.query.surface === 'string' ? req.query.surface : undefined,
    page: Number(req.query.page) || 1,
    limit: Number(req.query.limit) || 20,
  });
  res.json(new ApiResponse(200, data, 'Reports'));
});

export const resolveAdminReport = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  requireAdminActor(actor);
  const data = await resolveReport(actor, req.params.id, req.body || {});
  res.json(new ApiResponse(200, data, 'Report updated'));
});

export const getBlocks = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  const data = await listBlocks(actor);
  res.json(new ApiResponse(200, { results: data }, 'Blocked users'));
});

export const createBlock = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  const targetId = String(req.body?.userId || req.body?.targetId || '');
  if (!targetId) throw safetyError(400, 'userId is required.', APP_SAFETY_ERROR.VALIDATION);
  const data = await blockUser(actor, targetId);
  res.status(201).json(new ApiResponse(201, data, 'User blocked'));
});

export const deleteBlock = asyncHandler(async (req: Request, res: Response) => {
  const actor = await resolveSafetyActor(req);
  const data = await unblockUser(actor, req.params.userId);
  res.json(new ApiResponse(200, data, 'User unblocked'));
});

function shopSubject(req: Request) {
  const sessionId = String(req.header('x-shop-session-id') || req.body?.sessionId || req.query?.sessionId || '');
  if (!sessionId) throw safetyError(400, 'sessionId is required.', APP_SAFETY_ERROR.VALIDATION);
  const orgId = String((req as any).orgId || (req as any).user?.organizationId || 'platform');
  return {
    organizationId: orgId,
    actorKind: 'shop' as const,
    actorId: sessionId,
    userId: (req as any).user?._id ? String((req as any).user._id) : null,
  };
}

export const getShopAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const data = await readConsent(shopSubject(req));
  res.json(new ApiResponse(200, data, 'AI consent'));
});

export const grantShopAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const data = await grantConsent(shopSubject(req), req, req.body?.textVersion);
  res.json(new ApiResponse(200, data, 'AI consent granted'));
});

export const revokeShopAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const data = await revokeConsent(shopSubject(req), req);
  res.json(new ApiResponse(200, data, 'AI consent revoked'));
});

function webchatSubject(session: any) {
  return {
    organizationId: String(session.organizationId),
    actorKind: 'webchat' as const,
    actorId: String(session._id),
  };
}

export const getWebchatAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const session = await loadWebchatSessionByToken(req.params.sessionId, String(req.body?.token || req.query?.token || ''));
  const data = await readConsent(webchatSubject(session));
  res.json(new ApiResponse(200, data, 'AI consent'));
});

export const grantWebchatAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const session = await loadWebchatSessionByToken(req.params.sessionId, String(req.body?.token || ''));
  const data = await grantConsent(webchatSubject(session), req, req.body?.textVersion);
  res.json(new ApiResponse(200, data, 'AI consent granted'));
});

export const revokeWebchatAiConsent = asyncHandler(async (req: Request, res: Response) => {
  const session = await loadWebchatSessionByToken(req.params.sessionId, String(req.body?.token || ''));
  const data = await revokeConsent(webchatSubject(session), req);
  res.json(new ApiResponse(200, data, 'AI consent revoked'));
});

export const createWebchatReport = asyncHandler(async (req: Request, res: Response) => {
  const data = await createWebchatVisitorReport({
    sessionId: req.params.sessionId,
    token: String(req.body?.token || ''),
    messageId: String(req.body?.messageId || ''),
    reason: String(req.body?.reason || ''),
    details: req.body?.details,
    loadSession: loadWebchatSessionByToken,
  });
  res.status(201).json(new ApiResponse(201, data, 'Report submitted'));
});

export const getPublicAiProviders = asyncHandler(async (_req: Request, res: Response) => {
  res.json(new ApiResponse(200, {
    providers: listAiProviders(),
    textVersion: AI_CONSENT_TEXT_VERSION,
  }, 'AI providers'));
});

export async function shopSessionHasConsent(sessionId: string, organizationId: string): Promise<boolean> {
  const row = await AiConsent.findOne({
    organizationId,
    actorKind: 'shop',
    actorId: sessionId,
    granted: true,
    status: 'granted',
  }).lean();
  return Boolean(row);
}

export async function webchatSessionHasConsent(organizationId: string, sessionId: string): Promise<boolean> {
  const row = await AiConsent.findOne({
    organizationId,
    actorKind: 'webchat',
    actorId: sessionId,
    granted: true,
    status: 'granted',
  }).lean();
  return Boolean(row);
}
