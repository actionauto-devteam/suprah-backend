import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { isGithubWebhookAuthorized } from '../services/repoUpdate.github';
import repoUpdateService from '../services/repoUpdate.service';

function rawBodyOf(req: Request): string {
  const raw = (req as Request & { rawBody?: string }).rawBody;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (typeof req.body === 'string') return req.body;
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body);
  return '';
}

const list = asyncHandler(async (req: Request, res: Response) => {
  const result = await repoUpdateService.listUpdates(req.query as any);
  res.json({ success: true, ...result });
});

const listRepositories = asyncHandler(async (_req: Request, res: Response) => {
  const data = await repoUpdateService.listRepositories();
  res.json({ success: true, data });
});

const createRepository = asyncHandler(async (req: Request, res: Response) => {
  const result = await repoUpdateService.addRepository(req.body);
  res.status(201).json({ success: true, ...result });
});

const updateRepository = asyncHandler(async (req: Request, res: Response) => {
  const data = await repoUpdateService.updateRepository(req.params.key, req.body);
  res.json({ success: true, data });
});

const sync = asyncHandler(async (req: Request, res: Response) => {
  const repo = String(req.body?.repo || req.query?.repo || '').trim() || undefined;
  const result = await repoUpdateService.syncNow({ repo });
  res.json({ success: true, syncedCount: result.syncedCount, lastSyncedAt: result.lastSyncedAt });
});

const githubWebhook = asyncHandler(async (req: Request, res: Response) => {
  const signature = req.get('x-hub-signature-256') || undefined;
  if (!isGithubWebhookAuthorized(rawBodyOf(req), signature)) {
    throw new ApiError(401, 'Invalid signature');
  }

  const event = (req.get('x-github-event') || '').toLowerCase();
  if (event === 'ping') {
    res.json({ success: true, message: 'pong' });
    return;
  }
  if (event !== 'push') {
    res.json({ success: true, inserted: 0, ignored: 'unsupported event' });
    return;
  }
  if (!req.body || typeof req.body !== 'object') {
    throw new ApiError(400, 'Invalid payload');
  }

  const result = await repoUpdateService.ingestGithubPush(req.body);
  res.json({ success: true, inserted: result.inserted, ...(result.ignored ? { ignored: result.ignored } : {}) });
});

const repoUpdateController = {
  list,
  listRepositories,
  createRepository,
  updateRepository,
  sync,
  githubWebhook,
};

export default repoUpdateController;
