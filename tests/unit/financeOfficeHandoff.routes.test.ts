import express from 'express';
import request from 'supertest';

const mockGetHandoffStatus = jest.fn();
const mockIssueHandoffInvite = jest.fn();
const mockResendHandoffInvite = jest.fn();
const mockRevokeHandoffInvite = jest.fn();
const mockAcceptHandoffInvite = jest.fn();

jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    if (!req.headers['x-test-crm']) return next({ statusCode: 401, message: 'CRM authentication required. Please log in.' });
    req.orgId = req.headers['x-test-org'] || 'org-a';
    req.crmUser = {
      _id: req.headers['x-test-actor'] || 'staff-1',
      role: req.headers['x-test-role'] || 'employee',
      organizationId: req.orgId,
      fullName: 'Staff',
      email: 'staff@example.test',
    };
    next();
  },
}));

jest.mock('../../src/middleware/auth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    if (!req.headers['x-test-customer']) return next({ statusCode: 401, message: 'Please sign in to continue.' });
    req.user = {
      _id: 'cust-1',
      email: req.headers['x-test-email'] || 'alex@example.com',
      role: 'customer',
      organizationId: req.headers['x-test-org'] || 'org-a',
      emailVerified: true,
    };
    next();
  },
}));

jest.mock('../../src/services/financeOfficeHandoff.service', () => ({
  getHandoffStatus: (...args: unknown[]) => mockGetHandoffStatus(...args),
  issueHandoffInvite: (...args: unknown[]) => mockIssueHandoffInvite(...args),
  resendHandoffInvite: (...args: unknown[]) => mockResendHandoffInvite(...args),
  revokeHandoffInvite: (...args: unknown[]) => mockRevokeHandoffInvite(...args),
  acceptHandoffInvite: (...args: unknown[]) => mockAcceptHandoffInvite(...args),
}));

import financeOfficeHandoffRoute from '../../src/routes/financeOfficeHandoff.routes';
import { acceptInvite } from '../../src/controllers/financeOfficeHandoff.controller';
import authMiddleware from '../../src/middleware/auth.middleware';

const app = express();
app.use(express.json());
app.use('/api/crm/finance-handoff', financeOfficeHandoffRoute);
app.post('/api/auth/invite/:shortCode/accept', authMiddleware(), acceptInvite);
app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(error.statusCode || 500).json({ message: error.message });
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetHandoffStatus.mockResolvedValue({ dealId: 'deal-1', handoff: null });
  mockIssueHandoffInvite.mockResolvedValue({ dealId: 'deal-1', handoff: { status: 'pending' } });
  mockResendHandoffInvite.mockResolvedValue({ dealId: 'deal-1', handoff: { status: 'pending' } });
  mockRevokeHandoffInvite.mockResolvedValue({ dealId: 'deal-1', handoff: { status: 'revoked' } });
  mockAcceptHandoffInvite.mockResolvedValue({ completed: true, nextPath: '/customer' });
});

describe('finance-office handoff routes', () => {
  it('rejects staff actions without CRM auth', async () => {
    const res = await request(app).get('/api/crm/finance-handoff/deals/deal-1');
    expect(res.status).toBe(401);
    expect(mockGetHandoffStatus).not.toHaveBeenCalled();
  });

  it('lets signed-in staff read status for a deal', async () => {
    const res = await request(app)
      .get('/api/crm/finance-handoff/deals/deal-1')
      .set('x-test-crm', '1');
    expect(res.status).toBe(200);
    expect(mockGetHandoffStatus).toHaveBeenCalled();
  });

  it('creates an invite only through the explicit staff action', async () => {
    const res = await request(app)
      .post('/api/crm/finance-handoff/deals/deal-1/invite')
      .set('x-test-crm', '1')
      .send({ delivery: 'link' });
    expect(res.status).toBe(201);
    expect(mockIssueHandoffInvite).toHaveBeenCalled();
  });

  it('rejects buyer accept without a customer session', async () => {
    const res = await request(app).post('/api/auth/invite/Ab12Cd34/accept');
    expect(res.status).toBe(401);
    expect(mockAcceptHandoffInvite).not.toHaveBeenCalled();
  });

  it('accepts a handoff for the signed-in customer', async () => {
    const res = await request(app)
      .post('/api/auth/invite/Ab12Cd34/accept')
      .set('x-test-customer', '1');
    expect(res.status).toBe(200);
    expect(res.body.data.nextPath).toBe('/customer');
    expect(mockAcceptHandoffInvite).toHaveBeenCalled();
  });
});
