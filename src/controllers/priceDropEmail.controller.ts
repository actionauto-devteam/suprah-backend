import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import PriceDropEmailLog from '../models/PriceDropEmailLog.model';
import PriceDropTextLog from '../models/PriceDropTextLog.model';
import Organization from '../models/Organization.model';
import { isPriceDropAutomationOn, priceDropTextsEnabled } from '../services/priceDropText.service';
import logger from '../utils/logger';

const STATUSES = ['sending', 'sent', 'skipped', 'failed'];
const LIST_LIMIT = 200;

type AlertChannel = 'email' | 'sms';

const serialize = (log: any, channel: AlertChannel) => ({
  ...log,
  id: String(log._id),
  channel,
});

async function countsFor(model: any, orgId: string): Promise<Array<{ _id: string; count: number }>> {
  return model.aggregate([
    { $match: { organizationId: orgId } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
}

function channelFrom(value: unknown): AlertChannel | null {
  return value === 'email' || value === 'sms' ? value : null;
}

export const listPriceDropLogs = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId);
  const { status } = req.query;
  const channel = channelFrom(req.query.channel);
  const withEmails = channel !== 'sms';
  const withTexts = channel !== 'email';

  const filter: Record<string, any> = { organizationId: orgId };
  if (status && STATUSES.includes(status as string)) {
    filter.status = status;
  }

  const [emails, texts, emailGroups, textGroups] = await Promise.all([
    withEmails ? PriceDropEmailLog.find(filter).sort({ createdAt: -1 }).limit(LIST_LIMIT).lean() : Promise.resolve([]),
    withTexts ? PriceDropTextLog.find(filter).sort({ createdAt: -1 }).limit(LIST_LIMIT).lean() : Promise.resolve([]),
    withEmails ? countsFor(PriceDropEmailLog, orgId) : Promise.resolve([]),
    withTexts ? countsFor(PriceDropTextLog, orgId) : Promise.resolve([]),
  ]);

  const counts: Record<string, number> = { ALL: 0, sent: 0, skipped: 0, failed: 0 };
  for (const g of [...emailGroups, ...textGroups]) {
    counts[g._id] = (counts[g._id] || 0) + g.count;
    counts.ALL += g.count;
  }

  const data = [
    ...(emails as any[]).map((log) => serialize(log, 'email')),
    ...(texts as any[]).map((log) => serialize(log, 'sms')),
  ]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, LIST_LIMIT);

  res.json(new ApiResponse(200, { counts, data }, 'Price drop alert logs'));
});

export const getPriceDropLog = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId);
  const match = { _id: req.params.id, organizationId: orgId };
  if (channelFrom(req.query.channel) !== 'sms') {
    const email = await PriceDropEmailLog.findOne(match).lean();
    if (email) return res.json(new ApiResponse(200, serialize(email, 'email'), 'Price drop email log'));
  }
  const text = channelFrom(req.query.channel) === 'email' ? null : await PriceDropTextLog.findOne(match).lean();
  if (!text) throw new ApiError(404, 'Price drop alert log not found');
  res.json(new ApiResponse(200, serialize(text, 'sms'), 'Price drop text log'));
});

function settingsPayload(metadata: any, user: any, automationOn: boolean) {
  const stored = metadata?.priceDropTexts || {};
  return {
    textsEnabled: priceDropTextsEnabled(metadata),
    canEdit: user?.role === 'admin',
    updatedAt: stored.updatedAt || null,
    updatedByName: stored.updatedBy?.name || null,
    automationOn,
  };
}

async function loadSettings(orgId: string, user: any) {
  const [org, automationOn] = await Promise.all([
    Organization.findById(orgId).select('metadata').lean(),
    isPriceDropAutomationOn(orgId),
  ]);
  if (!org) throw new ApiError(404, 'Organization not found');
  return settingsPayload((org as any).metadata, user, automationOn);
}

export const getPriceDropSettings = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId || '');
  const user = (req as any).crmUser;
  if (!orgId || !user) throw new ApiError(401, 'Please authenticate');
  res.json(new ApiResponse(200, await loadSettings(orgId, user), 'Price drop alert settings'));
});

export const updatePriceDropSettings = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId || '');
  const user = (req as any).crmUser;
  if (!orgId || !user) throw new ApiError(401, 'Please authenticate');
  if (user.role !== 'admin') throw new ApiError(403, 'Only admins can turn price drop texts on or off');
  if (typeof req.body?.textsEnabled !== 'boolean') throw new ApiError(400, 'textsEnabled must be true or false');

  const enabled = req.body.textsEnabled === true;
  const org = await Organization.findById(orgId).select('metadata').lean();
  if (!org) throw new ApiError(404, 'Organization not found');

  if (priceDropTextsEnabled((org as any).metadata) !== enabled) {
    await Organization.updateOne(
      { _id: orgId },
      {
        $set: {
          'metadata.priceDropTexts': {
            enabled,
            updatedAt: new Date(),
            updatedBy: { id: String(user._id), name: user.fullName || user.name || user.email || 'Admin' },
          },
        },
      },
    );
    logger.info({ organizationId: orgId, enabled, changedBy: String(user._id) }, '[PriceDropText] Price drop text setting changed');
  }

  res.json(new ApiResponse(200, await loadSettings(orgId, user), enabled ? 'Price drop texts are on' : 'Price drop texts are off'));
});
