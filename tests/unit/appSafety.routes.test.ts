import express from 'express';
import request from 'supertest';

jest.mock('../../src/middleware/appSafetyAuth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    const role = req.headers['x-test-role'];
    if (!role) return next({ statusCode: 401, message: 'Please sign in to continue.' });
    req.orgId = req.headers['x-test-org'] || 'org-a';
    if (role === 'crm') {
      req.crmUser = { _id: 'crm-1', email: 'staff@example.test', organizationId: 'org-a', role: req.headers['x-test-admin'] ? 'admin' : 'employee', fullName: 'Staff' };
    } else {
      req.user = {
        _id: role === 'driver' ? 'driver-1' : role === 'customer' ? 'customer-1' : 'staff-1',
        email: `${role}@example.test`,
        role: role === 'admin' ? 'admin' : role,
        organizationRole: role === 'admin' ? 'admin' : 'member',
        organizationId: req.orgId,
        name: String(role),
      };
    }
    next();
  },
}));

jest.mock('../../src/services/appSafetyActor.service', () => {
  const actual = jest.requireActual('../../src/services/appSafetyActor.service');
  return {
    ...actual,
    resolveSafetyActor: jest.fn(async (req: any) => ({
      organizationId: req.orgId,
      actorKind: req.crmUser ? 'crm' : 'user',
      actorId: String(req.crmUser?._id || req.user?._id),
      userId: req.user?._id ? String(req.user._id) : undefined,
      crmUserId: req.crmUser?._id ? String(req.crmUser._id) : undefined,
      role: req.user?.role === 'driver' ? 'driver' : req.user?.role === 'customer' ? 'customer' : 'staff',
      isAdmin: req.user?.role === 'admin' || req.crmUser?.role === 'admin',
    })),
  };
});

jest.mock('../../src/services/aiConsent.service', () => ({
  AI_CONSENT_TEXT_VERSION: '2026-12-29',
  readConsent: jest.fn(async () => ({ granted: false, status: 'unknown', providers: [{ id: 'gemini', name: 'Google Gemini' }] })),
  grantConsent: jest.fn(async () => ({ granted: true, status: 'granted', providers: [] })),
  revokeConsent: jest.fn(async () => ({ granted: false, status: 'revoked', providers: [] })),
  subjectFromActor: (actor: any) => actor,
}));

jest.mock('../../src/services/userBlock.service', () => ({
  listBlocks: jest.fn(async () => []),
  blockUser: jest.fn(async (_actor: any, targetId: string) => ({ blockedActorId: targetId })),
  unblockUser: jest.fn(async () => ({ unblocked: true })),
}));

jest.mock('../../src/services/contentReport.service', () => ({
  createAuthenticatedReport: jest.fn(async (_actor: any, body: any) => ({ id: 'report-1', surface: body.surface, status: 'open' })),
  listReports: jest.fn(async () => ({ results: [], pagination: { total: 0, page: 1, limit: 20, totalPages: 1 } })),
  resolveReport: jest.fn(async () => ({ id: 'report-1', status: 'resolved' })),
  createWebchatVisitorReport: jest.fn(),
  loadWebchatSessionByToken: jest.fn(),
}));

jest.mock('../../src/models/AiConsent.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));

import appSafetyRoute from '../../src/routes/appSafety.route';
import { errorHandler } from '../../src/middleware/error.middleware';
import { createAuthenticatedReport, listReports } from '../../src/services/contentReport.service';

const app = express();
app.use(express.json());
app.use('/api/app-safety', appSafetyRoute);
app.use(errorHandler);

describe('app safety routes', () => {
  it('lets staff, drivers, and customers read and grant AI consent', async () => {
    for (const role of ['employee', 'driver', 'customer']) {
      const read = await request(app).get('/api/app-safety/ai-consent').set('x-test-role', role);
      expect(read.status).toBe(200);
      expect(read.body.data.providers[0].id).toBe('gemini');
      const grant = await request(app).post('/api/app-safety/ai-consent').set('x-test-role', role).send({});
      expect(grant.status).toBe(200);
      expect(grant.body.data.granted).toBe(true);
    }
  });

  it('accepts a CRM staff token for consent and blocks', async () => {
    const res = await request(app).get('/api/app-safety/blocks').set('x-test-role', 'crm');
    expect(res.status).toBe(200);
  });

  it('lets each account type submit a report', async () => {
    for (const role of ['employee', 'driver', 'customer']) {
      const res = await request(app)
        .post('/api/app-safety/reports')
        .set('x-test-role', role)
        .send({ surface: 'supraspace', messageId: 'msg-1', reason: 'harassment' });
      expect(res.status).toBe(201);
    }
    expect(createAuthenticatedReport).toHaveBeenCalled();
  });

  it('blocks non-admins from listing reports and lets org admins list them', async () => {
    const denied = await request(app).get('/api/app-safety/admin/reports').set('x-test-role', 'employee');
    expect(denied.status).toBe(403);
    const allowed = await request(app).get('/api/app-safety/admin/reports').set('x-test-role', 'admin');
    expect(allowed.status).toBe(200);
    expect(listReports).toHaveBeenCalled();
  });

  it('requires sign-in', async () => {
    const res = await request(app).get('/api/app-safety/ai-consent');
    expect(res.status).toBe(401);
  });
});
