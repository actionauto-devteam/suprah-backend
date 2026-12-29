import express from 'express';
import request from 'supertest';

jest.mock('../../src/services/memberVerification.service', () => ({
  verifyMemberToken: jest.fn(async (token: string) => {
    if (token === 'good-token-value-with-enough-length') {
      return {
        valid: true,
        firstName: 'Alex',
        dealership: 'Sample Motors',
        offer: null,
      };
    }
    return { valid: false };
  }),
}));

import { memberVerifyLimiter, verifyPublicMember } from '../../src/controllers/publicMember.controller';
import { getPortalSections } from '../../src/controllers/publicMember.controller';

function app() {
  const server = express();
  server.get('/api/public/members/:token', memberVerifyLimiter, verifyPublicMember);
  server.get('/api/customer/portal/sections', getPortalSections);
  server.use((err: any, _req: any, res: any, _next: any) => {
    res.status(err.statusCode || 500).json({ message: err.message });
  });
  return server;
}

describe('public member verification', () => {
  it('returns only valid, first name, dealership, and offer', async () => {
    const res = await request(app()).get('/api/public/members/good-token-value-with-enough-length');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      valid: true,
      firstName: 'Alex',
      dealership: 'Sample Motors',
      offer: null,
    });
    expect(res.body.data.email).toBeUndefined();
    expect(res.body.data.memberId).toBeUndefined();
  });

  it('does not verify an enumerable user id', async () => {
    const res = await request(app()).get('/api/public/members/64b0f0c2a1b2c3d4e5f60789');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ valid: false });
  });

  it('exposes portal section readiness', async () => {
    const res = await request(app()).get('/api/customer/portal/sections');
    expect(res.status).toBe(200);
    expect(res.body.data.readyPaths).toContain('/customer/membership');
    expect(res.body.data.unfinishedPaths).toContain('/customer/payments');
  });
});
