const mockListUpdates = jest.fn();
const mockListRepositories = jest.fn();
const mockAddRepository = jest.fn();
const mockUpdateRepository = jest.fn();
const mockSyncNow = jest.fn();
const mockIngest = jest.fn();

jest.mock('../../src/middleware/auth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    const role = String(req.headers['x-test-role'] || 'employee');
    if (role === 'anonymous') {
      const { ApiError } = require('../../src/utils/ApiError');
      next(new ApiError(401, 'Please sign in to continue.'));
      return;
    }
    req.user = { _id: 'user-1', role, isActive: true, onboardingCompleted: true, emailVerified: true };
    req.orgRole = role === 'admin' || role === 'super_admin' ? 'admin' : 'employee';
    next();
  },
}));

jest.mock('../../src/services/repoUpdate.service', () => ({
  __esModule: true,
  default: {
    listUpdates: (...args: unknown[]) => mockListUpdates(...args),
    listRepositories: (...args: unknown[]) => mockListRepositories(...args),
    addRepository: (...args: unknown[]) => mockAddRepository(...args),
    updateRepository: (...args: unknown[]) => mockUpdateRepository(...args),
    syncNow: (...args: unknown[]) => mockSyncNow(...args),
    ingestGithubPush: (...args: unknown[]) => mockIngest(...args),
  },
}));

import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import repoUpdateRoute from '../../src/routes/repoUpdate.route';

function errorHandler(err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) {
  const status = err?.statusCode || 500;
  res.status(status).json({ code: status, message: err?.message || 'Internal Server Error' });
}

function sign(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

function app() {
  const server = express();
  server.use(express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  }));
  server.use('/api/repo-updates', repoUpdateRoute);
  server.use(errorHandler);
  return server;
}

describe('repo update routes', () => {
  const originalSecret = process.env.GITHUB_WEBHOOK_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GITHUB_WEBHOOK_SECRET;
    mockListUpdates.mockResolvedValue({
      data: [{ _id: '1', commitId: 'abc' }],
      pagination: { page: 1, limit: 25, total: 1, totalPages: 1 },
      meta: { lastSyncedAt: null, repositories: [] },
    });
    mockListRepositories.mockResolvedValue([{ key: 'suprah-frontend', fullName: 'actionauto-devteam/suprah-frontend' }]);
    mockAddRepository.mockResolvedValue({ data: { key: 'suprah-mobile' }, syncedCount: 2 });
    mockUpdateRepository.mockResolvedValue({ key: 'suprah-frontend', enabled: false });
    mockSyncNow.mockResolvedValue({ syncedCount: 4, lastSyncedAt: '2026-12-18T09:08:00.000Z' });
    mockIngest.mockResolvedValue({ inserted: 1 });
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
    else process.env.GITHUB_WEBHOOK_SECRET = originalSecret;
  });

  it('requires a signed-in user and returns the feed shape', async () => {
    const denied = await request(app()).get('/api/repo-updates').set('x-test-role', 'anonymous');
    expect(denied.status).toBe(401);
    expect(mockListUpdates).not.toHaveBeenCalled();

    const res = await request(app()).get('/api/repo-updates?category=frontend&page=1&limit=25').set('x-test-role', 'employee');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: [{ _id: '1', commitId: 'abc' }],
      pagination: { page: 1, limit: 25, total: 1, totalPages: 1 },
      meta: { lastSyncedAt: null, repositories: [] },
    });
    expect(mockListUpdates).toHaveBeenCalledWith(expect.objectContaining({
      category: 'frontend',
      page: 1,
      limit: 25,
    }));
  });

  it('rejects a limit above 100', async () => {
    const res = await request(app()).get('/api/repo-updates?limit=101').set('x-test-role', 'employee');
    expect(res.status).toBe(400);
    expect(mockListUpdates).not.toHaveBeenCalled();
  });

  it('lists repositories for any signed-in user', async () => {
    const res = await request(app()).get('/api/repo-updates/repositories').set('x-test-role', 'employee');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data[0].key).toBe('suprah-frontend');
  });

  it('lets an admin add a repository and refuses everyone else', async () => {
    const denied = await request(app())
      .post('/api/repo-updates/repositories')
      .set('x-test-role', 'employee')
      .send({ fullName: 'actionauto-devteam/suprah-mobile', displayName: 'Suprah Mobile', category: 'mobile' });
    expect(denied.status).toBe(403);
    expect(mockAddRepository).not.toHaveBeenCalled();

    const invalid = await request(app())
      .post('/api/repo-updates/repositories')
      .set('x-test-role', 'admin')
      .send({ fullName: 'not-a-repo', displayName: 'Nope', category: 'mobile' });
    expect(invalid.status).toBe(400);
    expect(mockAddRepository).not.toHaveBeenCalled();

    const created = await request(app())
      .post('/api/repo-updates/repositories')
      .set('x-test-role', 'admin')
      .send({ fullName: 'actionauto-devteam/suprah-mobile', displayName: 'Suprah Mobile', category: 'mobile' });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ success: true, data: { key: 'suprah-mobile' }, syncedCount: 2 });
    expect(mockAddRepository).toHaveBeenCalledWith(expect.objectContaining({
      fullName: 'actionauto-devteam/suprah-mobile',
      displayName: 'Suprah Mobile',
      category: 'mobile',
      defaultBranch: 'main',
      enabled: true,
    }));
  });

  it('lets an admin toggle a tracked repository', async () => {
    const denied = await request(app())
      .patch('/api/repo-updates/repositories/suprah-frontend')
      .set('x-test-role', 'employee')
      .send({ enabled: false });
    expect(denied.status).toBe(403);

    const res = await request(app())
      .patch('/api/repo-updates/repositories/suprah-frontend')
      .set('x-test-role', 'super_admin')
      .send({ enabled: false });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { key: 'suprah-frontend', enabled: false } });
    expect(mockUpdateRepository).toHaveBeenCalledWith('suprah-frontend', { enabled: false });
  });

  it('syncs immediately for a signed-in user', async () => {
    const byBody = await request(app())
      .post('/api/repo-updates/sync')
      .set('x-test-role', 'employee')
      .send({ repo: 'suprah-frontend' });
    expect(byBody.status).toBe(200);
    expect(byBody.body).toEqual({ success: true, syncedCount: 4, lastSyncedAt: '2026-12-18T09:08:00.000Z' });
    expect(mockSyncNow).toHaveBeenCalledWith({ repo: 'suprah-frontend' });

    const byQuery = await request(app())
      .post('/api/repo-updates/sync?repo=suprah-backend')
      .set('x-test-role', 'employee')
      .send({});
    expect(byQuery.status).toBe(200);
    expect(mockSyncNow).toHaveBeenLastCalledWith({ repo: 'suprah-backend' });
  });

  it('answers a GitHub ping and accepts a signed push', async () => {
    const ping = await request(app())
      .post('/api/repo-updates/webhook/github')
      .set('x-github-event', 'ping')
      .send({ zen: 'ok' });
    expect(ping.status).toBe(200);
    expect(ping.body).toEqual({ success: true, message: 'pong' });
    expect(mockIngest).not.toHaveBeenCalled();

    process.env.GITHUB_WEBHOOK_SECRET = 'webhook-secret';
    const payload = {
      repository: { full_name: 'actionauto-devteam/suprah-frontend' },
      ref: 'refs/heads/main',
      commits: [{ id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', message: 'Hello' }],
    };
    const raw = JSON.stringify(payload);
    const rejected = await request(app())
      .post('/api/repo-updates/webhook/github')
      .set('Content-Type', 'application/json')
      .set('x-github-event', 'push')
      .set('x-hub-signature-256', 'sha256=deadbeef')
      .send(raw);
    expect(rejected.status).toBe(401);
    expect(rejected.body.message).toBe('Invalid signature');
    expect(mockIngest).not.toHaveBeenCalled();

    const accepted = await request(app())
      .post('/api/repo-updates/webhook/github')
      .set('Content-Type', 'application/json')
      .set('x-github-event', 'push')
      .set('x-hub-signature-256', sign(raw, 'webhook-secret'))
      .send(raw);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ success: true, inserted: 1 });
    expect(mockIngest).toHaveBeenCalledWith(payload);
  });

  it('ignores events other than ping and push', async () => {
    const res = await request(app())
      .post('/api/repo-updates/webhook/github')
      .set('x-github-event', 'issues')
      .send({ action: 'opened' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, inserted: 0, ignored: 'unsupported event' });
    expect(mockIngest).not.toHaveBeenCalled();
  });
});
