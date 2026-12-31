import {
  boardOrganizationIdsForDriver,
  driverDirectoryFilterForViewer,
  driverMaySeeBoardLoad,
  invalidateDemoWorkspaceCache,
  isDemoWorkspaceOrg,
  marketplaceDemoOrgExclusion,
  garageCustomerScope,
  radarMarketOrgMatch,
  suppressOutboundEmail,
} from '../../src/services/demoWorkspace.service';

const DEMO_ORG = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const REAL_ORG = 'bbbbbbbbbbbbbbbbbbbbbbbb';

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: {
    find: jest.fn(),
    findOne: jest.fn(),
  },
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
    findOne: jest.fn(),
  },
}));

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
    findOne: jest.fn(),
  },
}));

jest.mock('../../src/services/activeOrganizations.service', () => ({
  activeOrganizationObjectIds: jest.fn(async () => [
    { toString: () => DEMO_ORG },
    { toString: () => REAL_ORG },
  ]),
}));

import mongoose from 'mongoose';
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import CrmUser from '../../src/models/CrmUser.model';

function mockDemoOrgs(ids: string[]) {
  (Organization.find as jest.Mock).mockReturnValue({
    distinct: jest.fn().mockResolvedValue(ids),
  });
}

describe('Demo workspace isolation', () => {
  beforeEach(() => {
    invalidateDemoWorkspaceCache();
    jest.clearAllMocks();
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    mockDemoOrgs([DEMO_ORG]);
    (User.findById as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => null }) });
    (User.findOne as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => null }) });
    (CrmUser.findById as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => null }) });
    (CrmUser.findOne as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => null }) });
  });

  it('marks only flagged organizations as demo workspaces', async () => {
    await expect(isDemoWorkspaceOrg(DEMO_ORG)).resolves.toBe(true);
    await expect(isDemoWorkspaceOrg(REAL_ORG)).resolves.toBe(false);
  });

  it('keeps demo inventory off the public marketplace', async () => {
    await expect(marketplaceDemoOrgExclusion()).resolves.toEqual({
      organizationId: { $nin: [DEMO_ORG] },
    });
  });

  it('keeps a demo viewer on demo marketplace cars only', async () => {
    await expect(marketplaceDemoOrgExclusion(DEMO_ORG)).resolves.toEqual({
      organizationId: DEMO_ORG,
    });
    await expect(marketplaceDemoOrgExclusion(REAL_ORG)).resolves.toEqual({
      organizationId: { $nin: [DEMO_ORG] },
    });
  });

  it('hides demo dealers from real Radar viewers and hides real dealers from the demo viewer', async () => {
    await expect(radarMarketOrgMatch(REAL_ORG)).resolves.toEqual({
      organizationId: { $nin: [null, '', DEMO_ORG] },
    });
    await expect(radarMarketOrgMatch(DEMO_ORG)).resolves.toEqual({
      organizationId: DEMO_ORG,
    });
  });

  it('keeps demo loads off the real driver board and real loads off the demo driver board', async () => {
    const realBoard = await boardOrganizationIdsForDriver({ organizationId: REAL_ORG });
    const demoBoard = await boardOrganizationIdsForDriver({ organizationId: DEMO_ORG });
    expect(realBoard.map(String)).toEqual([REAL_ORG]);
    expect(demoBoard.map(String)).toEqual([DEMO_ORG]);
    await expect(driverMaySeeBoardLoad({ organizationId: REAL_ORG }, DEMO_ORG)).resolves.toBe(false);
    await expect(driverMaySeeBoardLoad({ organizationId: DEMO_ORG }, REAL_ORG)).resolves.toBe(false);
    await expect(driverMaySeeBoardLoad({ organizationId: DEMO_ORG }, DEMO_ORG)).resolves.toBe(true);
  });

  it('hides demo drivers from real directories and real drivers from the demo directory', async () => {
    const realFilter = await driverDirectoryFilterForViewer(REAL_ORG);
    const demoFilter = await driverDirectoryFilterForViewer(DEMO_ORG);
    expect(JSON.stringify(realFilter)).toContain(DEMO_ORG);
    expect(demoFilter).toEqual({
      organizationId: { $in: [expect.anything()] },
    });
  });

  it('keeps demo garage customer search inside the demo workspace', async () => {
    await expect(garageCustomerScope(DEMO_ORG)).resolves.toEqual({ organizationId: DEMO_ORG });
    await expect(garageCustomerScope(REAL_ORG)).resolves.toEqual({
      organizationId: REAL_ORG,
      role: 'customer',
    });
    await expect(garageCustomerScope(REAL_ORG, 'buyer@example.com')).resolves.toEqual({
      $or: [
        { organizationId: REAL_ORG },
        { organizationId: null, role: 'customer', email: 'buyer@example.com' },
        { organizationId: { $exists: false }, role: 'customer', email: 'buyer@example.com' },
      ],
    });
  });

  it('suppresses email for the demo workspace and for demo account addresses', async () => {
    await expect(suppressOutboundEmail({ organizationId: DEMO_ORG, to: 'anyone@example.com' })).resolves.toBe(true);
    (User.findOne as jest.Mock).mockReturnValue({
      select: () => ({ lean: async () => ({ organizationId: DEMO_ORG }) }),
    });
    await expect(suppressOutboundEmail({ to: 'reviewer@example.com' })).resolves.toBe(true);
    (User.findOne as jest.Mock).mockReturnValue({
      select: () => ({ lean: async () => ({ organizationId: REAL_ORG }) }),
    });
    await expect(suppressOutboundEmail({ organizationId: REAL_ORG, to: 'owner@real-dealer.test' })).resolves.toBe(false);
  });

  it('allows only the configured demo staff reset email', async () => {
    (User.findOne as jest.Mock).mockReturnValue({
      select: () => ({ lean: async () => ({ organizationId: DEMO_ORG }) }),
    });
    await expect(suppressOutboundEmail({
      organizationId: DEMO_ORG,
      to: 'jason+demo@suprahai.com',
      purpose: 'demo_password_reset',
    })).resolves.toBe(false);
    await expect(suppressOutboundEmail({
      organizationId: DEMO_ORG,
      to: 'someone-else@suprahai.com',
      purpose: 'demo_password_reset',
    })).resolves.toBe(true);
  });
});
