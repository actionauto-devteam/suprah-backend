import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import Organization from '../models/Organization.model';
import { verifyCrmCredentials } from '../services/crmCredentials.service';
import { issueCrmExtensionToken, revokeCrmExtensionToken } from '../middleware/crmExtensionAuth.middleware';
import { createExtensionSignInCode, redeemExtensionSignInCode } from '../services/crmExtensionSignIn.service';
import {
  addExtensionLeadNote,
  createExtensionLead,
  getExtensionLeadMatch,
  getExtensionReplyOptions,
  getExtensionTemplates,
  getLeadAiControlChannel,
  getLeadAiStatus,
  getLeadHistory,
  getLeadNotes,
  lookupLeadsByEmail,
  lookupLeadsByName,
  lookupLeadsByPhone,
  sendExtensionEmail,
  sendExtensionText,
} from '../services/crmExtension.service';
import { actor, pauseSmsAi, resumeSmsAi } from './communication.controller';
import { pauseEmailAi, resumeEmailAi, updateLeadDetails } from './lead.controller';
import { canMergeLeads, isActiveCrmMember } from '../services/leadIntakeReview.service';
import { combineLeadsManually } from '../services/leadDuplicateCombine.service';
import { pauseWebchatAi, resumeWebchatAi } from './webchat.controller';

const EDIT_LIMITS: Record<string, number> = { firstName: 60, lastName: 60, phone: 40, email: 254 };
const VEHICLE_LIMIT = 40;
const REASON_LIMIT = 1000;

const AI_CONTROL_HANDLERS = {
  pause: { sms: pauseSmsAi, webchat: pauseWebchatAi, email: asyncHandler(pauseEmailAi) },
  resume: { sms: resumeSmsAi, webchat: resumeWebchatAi, email: asyncHandler(resumeEmailAi) },
};

const publicUser = (user: any) => ({
  fullName: String(user.fullName || ''),
  username: String(user.username || ''),
  role: String(user.role || 'employee'),
});

const organizationName = async (orgId: unknown) => {
  const organization: any = await Organization.findById(orgId).select('name').lean();
  return String(organization?.name || '');
};

export const createSessionHandler = asyncHandler(async (req: Request, res: Response) => {
  const { username, password } = req.body || {};
  req.body = {};
  const user = await verifyCrmCredentials(username, password);
  if (!user.organizationId) throw new ApiError(403, 'Your account is not linked to a dealership');
  const { token, expiresAt } = await issueCrmExtensionToken(String(user._id));
  res.json(new ApiResponse(200, {
    token,
    expiresAt,
    user: publicUser(user),
    organization: { name: await organizationName(user.organizationId) },
  }, 'Signed in'));
});

export const createSignInCodeHandler = asyncHandler(async (req: Request, res: Response) => {
  const result = await createExtensionSignInCode(req.crmUser?._id, req.orgId, req.body?.challenge);
  res.json(new ApiResponse(200, result, 'Sign-in code created'));
});

export const exchangeSignInCodeHandler = asyncHandler(async (req: Request, res: Response) => {
  const { code, verifier } = req.body || {};
  req.body = {};
  const user = await redeemExtensionSignInCode(code, verifier);
  const { token, expiresAt } = await issueCrmExtensionToken(String(user._id));
  logger.info({ crmUserId: String(user._id), organizationId: String(user.organizationId) }, '[CrmExtension] Signed in from the Suprah CRM website');
  res.json(new ApiResponse(200, {
    token,
    expiresAt,
    user: publicUser(user),
    organization: { name: await organizationName(user.organizationId) },
  }, 'Signed in'));
});

export const getSessionHandler = asyncHandler(async (req: Request, res: Response) => {
  res.json(new ApiResponse(200, {
    user: publicUser(req.crmUser),
    organization: { name: await organizationName(req.orgId) },
  }, 'Session active'));
});

export const deleteSessionHandler = asyncHandler(async (req: Request, res: Response) => {
  await revokeCrmExtensionToken(String(req.crmAuthToken || ''));
  res.json(new ApiResponse(200, null, 'Signed out'));
});

export const lookupHandler = asyncHandler(async (req: Request, res: Response) => {
  const { phone, email, name } = req.body || {};
  req.body = {};
  const hasPhone = phone !== undefined && phone !== null && phone !== '';
  const hasEmail = email !== undefined && email !== null && email !== '';
  const hasName = name !== undefined && name !== null && name !== '';
  if (Number(hasPhone) + Number(hasEmail) + Number(hasName) > 1) throw new ApiError(400, 'Look up one phone number, email address or name at a time');
  const orgId = String(req.orgId || '');
  const found = hasName ? await lookupLeadsByName(orgId, name) : hasEmail ? await lookupLeadsByEmail(orgId, email) : await lookupLeadsByPhone(orgId, phone);
  const result = { ...found, canCombine: await isActiveCrmMember(req.crmUser, orgId) };
  logger.info({ crmUserId: String(req.crmUser?._id || ''), organizationId: req.orgId, matches: result.total }, hasName ? '[CrmExtension] Name lookup' : hasEmail ? '[CrmExtension] Email lookup' : '[CrmExtension] Phone lookup');
  res.json(new ApiResponse(200, result, 'Lookup complete'));
});

export const createLeadHandler = asyncHandler(async (req: Request, res: Response) => {
  const input = req.body && typeof req.body === 'object' ? { ...req.body } : {};
  req.body = {};
  const user: any = req.crmUser;
  const result = await createExtensionLead(String(req.orgId || ''), user, input);
  logger.info({ crmUserId: String(user?._id || ''), organizationId: req.orgId, leadId: result.leadId, created: result.created }, result.created ? '[CrmExtension] Lead added' : '[CrmExtension] Lead already existed');
  const status = result.created ? 201 : 200;
  res.status(status).json(new ApiResponse(status, result, result.created ? 'Lead added' : 'This customer is already in Suprah CRM'));
});

export const historyHandler = asyncHandler(async (req: Request, res: Response) => {
  const history = await getLeadHistory(String(req.orgId || ''), String(req.params.id || ''), req.query.before);
  res.json(new ApiResponse(200, history, 'Lead history'));
});

export const addNoteHandler = asyncHandler(async (req: Request, res: Response) => {
  const { note } = req.body || {};
  req.body = {};
  const user: any = req.crmUser;
  const result = await addExtensionLeadNote(
    String(req.orgId || ''),
    { id: String(user?._id || ''), name: String(user?.fullName || user?.username || 'Team member') },
    String(req.params.id || ''),
    note,
  );
  logger.info({ crmUserId: String(user?._id || ''), organizationId: req.orgId, leadId: String(req.params.id || ''), duplicate: result.duplicate }, '[CrmExtension] Note added');
  res.status(result.duplicate ? 200 : 201).json(new ApiResponse(result.duplicate ? 200 : 201, result, result.duplicate ? 'Note already saved' : 'Note saved'));
});

export const aiStatusHandler = asyncHandler(async (req: Request, res: Response) => {
  const status = await getLeadAiStatus(String(req.orgId || ''), String(req.params.id || ''));
  res.json(new ApiResponse(200, status, 'AI agent status'));
});

export const replyOptionsHandler = asyncHandler(async (req: Request, res: Response) => {
  const options = await getExtensionReplyOptions(String(req.orgId || ''), String(req.params.id || ''));
  res.json(new ApiResponse(200, options, 'Reply options'));
});

const sendInput = (req: Request) => {
  const { message, clientRequestId, recipient } = req.body || {};
  req.body = {};
  return { body: message, clientRequestId, confirmedRecipient: recipient };
};

const sendLog = (req: Request, channel: string, duplicate: boolean) => {
  logger.info({ crmUserId: String(req.crmUser?._id || ''), organizationId: req.orgId, leadId: String(req.params.id || ''), channel, duplicate }, '[CrmExtension] Message sent');
};

export const sendTextHandler = asyncHandler(async (req: Request, res: Response) => {
  const input = sendInput(req);
  const result = await sendExtensionText(String(req.orgId || ''), actor(req), String(req.params.id || ''), input);
  sendLog(req, 'sms', result.duplicate);
  const status = result.duplicate ? 200 : 201;
  res.status(status).json(new ApiResponse(status, result, result.duplicate ? 'Text already sent' : 'Text sent'));
});

export const sendEmailHandler = asyncHandler(async (req: Request, res: Response) => {
  const input = sendInput(req);
  const result = await sendExtensionEmail(String(req.orgId || ''), req.crmUser?._id, String(req.params.id || ''), input, req.ip);
  sendLog(req, 'email', result.duplicate);
  const status = result.duplicate ? 200 : 201;
  res.status(status).json(new ApiResponse(status, result, result.duplicate ? 'Email already sent' : 'Email sent'));
});

const aiControl = (action: 'pause' | 'resume') => asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  const leadId = String(req.params.id || '');
  const channel = await getLeadAiControlChannel(String(req.orgId || ''), leadId);
  req.params.leadId = leadId;
  logger.info({ crmUserId: String(req.crmUser?._id || ''), organizationId: req.orgId, leadId, channel }, `[CrmExtension] AI ${action}`);
  AI_CONTROL_HANDLERS[action][channel](req, res, next);
});

export const aiPauseHandler = aiControl('pause');
export const aiResumeHandler = aiControl('resume');

export const templatesHandler = asyncHandler(async (req: Request, res: Response) => {
  const templates = await getExtensionTemplates(String(req.orgId || ''), req.crmUser, String(req.params.id || ''));
  res.json(new ApiResponse(200, templates, 'Message templates'));
});

function editInput(raw: any) {
  const input: Record<string, unknown> = {};
  const body = raw && typeof raw === 'object' ? raw : {};
  for (const [key, limit] of Object.entries(EDIT_LIMITS)) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = String(body[key] ?? '').trim();
    if (value.length > limit) throw new ApiError(400, 'One of the details is too long. Please shorten it and try again.');
    input[key] = value;
  }
  if (body.vehicle && typeof body.vehicle === 'object') {
    const vehicle: Record<string, string> = {};
    for (const key of ['year', 'make', 'model']) {
      if (!Object.prototype.hasOwnProperty.call(body.vehicle, key)) continue;
      const value = String(body.vehicle[key] ?? '').trim();
      if (value.length > VEHICLE_LIMIT) throw new ApiError(400, 'The vehicle details are too long. Please shorten them and try again.');
      vehicle[key] = value;
    }
    if (Object.keys(vehicle).length) input.vehicle = vehicle;
  }
  if (body.restrictionReason !== undefined && body.restrictionReason !== null) {
    input.restrictionReason = String(body.restrictionReason).trim().slice(0, REASON_LIMIT);
  }
  return input;
}

function runWebsiteHandler(handler: (req: Request, res: Response) => Promise<unknown>, req: Request): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    let status = 200;
    const capture: any = {
      status(code: number) { status = code; return capture; },
      json(body: unknown) { resolve({ status, body }); return capture; },
      set() { return capture; },
    };
    Promise.resolve(handler(req, capture)).catch(reject);
  });
}

export const editLeadHandler = asyncHandler(async (req: Request, res: Response) => {
  const input = editInput(req.body);
  req.body = input;
  const leadId = String(req.params.id || '');
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const changed = Object.keys(input).filter((key) => key !== 'restrictionReason');
  if (!changed.length) throw new ApiError(400, 'Change something before saving.');
  const outcome = await runWebsiteHandler(updateLeadDetails, req);
  if (outcome.status >= 400) {
    const code = typeof outcome.body?.code === 'string' ? outcome.body.code : '';
    throw new ApiError(outcome.status, String(outcome.body?.message || 'The lead details were not saved. Please try again.'), code ? [{ code }] : []);
  }
  logger.info({ crmUserId: String(req.crmUser?._id || ''), organizationId: req.orgId, leadId, fields: changed }, '[CrmExtension] Lead details edited');
  res.json(new ApiResponse(200, { lead: await getExtensionLeadMatch(String(req.orgId || ''), leadId) }, 'Lead details saved'));
});

export const combineLeadHandler = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String(req.orgId || '');
  const user: any = req.crmUser;
  const mergeLeadId = String(req.body?.mergeLeadId || '');
  req.body = {};
  if (!(await isActiveCrmMember(user, orgId))) throw new ApiError(403, 'You need an active CRM account to combine leads.');
  const result = await combineLeadsManually({
    organizationId: orgId,
    keepLeadId: String(req.params.id || ''),
    mergeLeadId,
    note: 'Combined from the Suprah CRM extension',
    actor: { userId: user?._id ? String(user._id) : null, name: user?.fullName || user?.username || null },
    allowSold: await canMergeLeads(user, orgId),
  });
  logger.info({ crmUserId: String(user?._id || ''), organizationId: orgId, keepLeadId: result.mainLeadId, combined: result.combinedLeadIds.length }, '[CrmExtension] Leads combined');
  res.json(new ApiResponse(200, result, 'Leads combined'));
});

export const notesHandler = asyncHandler(async (req: Request, res: Response) => {
  const notes = await getLeadNotes(String(req.orgId || ''), String(req.params.id || ''));
  res.json(new ApiResponse(200, notes, 'Lead notes'));
});
