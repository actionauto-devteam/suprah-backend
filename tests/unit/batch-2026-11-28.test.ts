/**
 * 2026-11-28: the onboarding "pick your dealership" step only works for a new
 * customer account still in onboarding. Staff, admins, drivers, super admins
 * and customers already set up are refused and left unchanged. The database
 * and the activity log are stand-ins.
 */
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findById: jest.fn(), findOneAndUpdate: jest.fn() } }));
jest.mock('../../src/models/Organization.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/services/activity.service', () => ({ __esModule: true, default: { createActivity: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/utils/cache.util', () => ({ invalidateUserCache: jest.fn() }));

import User from '../../src/models/User.model';
import Organization from '../../src/models/Organization.model';
import { invalidateUserCache } from '../../src/utils/cache.util';
import userController from '../../src/controllers/user.controller';

const users = User as unknown as Record<string, jest.Mock>;
const orgs = Organization as unknown as Record<string, jest.Mock>;
const USER_ID = '64b7f0c2a1b2c3d4e5f60801';
const ORG_ID = '64b7f0c2a1b2c3d4e5f60718';

function q(value: unknown) {
  const query: any = { then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail) };
  for (const step of ['select', 'lean']) query[step] = jest.fn(() => query);
  return query;
}
function join(body: Record<string, unknown>): Promise<{ status: number; body: any; error: any }> {
  return new Promise((resolve) => {
    const res: any = { statusCode: 200 };
    res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
    res.json = jest.fn((payload: unknown) => { resolve({ status: res.statusCode, body: payload, error: undefined }); return res; });
    userController.joinOnboardingOrg({ user: { _id: USER_ID }, body, ip: '127.0.0.1' } as any, res, (error: unknown) => resolve({ status: 0, body: null, error }));
  });
}

beforeEach(() => {
  jest.resetAllMocks();
});

describe('picking a dealership during onboarding', () => {
  it('a new customer joins the dealership they picked (as before)', async () => {
    users.findById.mockReturnValue(q({ role: 'customer', onboardingCompleted: false }));
    orgs.findById.mockResolvedValue({ _id: ORG_ID, name: 'Test Dealer', status: 'active' });
    users.findOneAndUpdate.mockReturnValue(q({ _id: USER_ID, organizationId: ORG_ID }));
    const { status, error } = await join({ organizationId: ORG_ID });
    expect(error).toBeUndefined();
    expect(status).toBe(200);
    // Only if the account is still a customer in onboarding at the moment it's saved.
    expect(users.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: USER_ID, role: 'customer', onboardingCompleted: { $ne: true } },
      { organizationId: ORG_ID, organizationRole: 'member', onboardingCompleted: true },
      { new: true },
    );
    expect(invalidateUserCache).toHaveBeenCalledWith(USER_ID);
  });

  it('staff, admins, drivers and super admins are refused and nothing changes', async () => {
    for (const role of ['employee', 'admin', 'driver', 'super_admin']) {
      users.findById.mockReturnValue(q({ role, onboardingCompleted: false }));
      const { error } = await join({ organizationId: ORG_ID });
      expect(error).toMatchObject({ statusCode: 403, message: expect.stringMatching(/only for new customer accounts, so your account wasn't changed/) });
    }
    expect(users.findOneAndUpdate).not.toHaveBeenCalled();
    expect(orgs.findById).not.toHaveBeenCalled();
  });

  it('a customer who already finished onboarding can\'t switch dealership this way', async () => {
    users.findById.mockReturnValue(q({ role: 'customer', onboardingCompleted: true }));
    expect((await join({ organizationId: ORG_ID })).error).toMatchObject({ statusCode: 403 });
    expect(users.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('only a real dealership id; suspended dealerships (not in the onboarding list) are refused', async () => {
    for (const bad of [{ $ne: null }, 'not-an-id', 12345]) {
      expect((await join({ organizationId: bad })).status).toBe(404);
    }
    expect(users.findById).not.toHaveBeenCalled();
    users.findById.mockReturnValue(q({ role: 'customer', onboardingCompleted: false }));
    orgs.findById.mockResolvedValue({ _id: ORG_ID, status: 'suspended' });
    expect((await join({ organizationId: ORG_ID })).status).toBe(404);
    expect(users.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('an account changed at the same moment is left alone', async () => {
    users.findById.mockReturnValue(q({ role: 'customer', onboardingCompleted: false }));
    orgs.findById.mockResolvedValue({ _id: ORG_ID, status: 'active' });
    users.findOneAndUpdate.mockReturnValue(q(null));
    expect((await join({ organizationId: ORG_ID })).error).toMatchObject({ statusCode: 409 });
    expect(invalidateUserCache).not.toHaveBeenCalled();
  });
});
