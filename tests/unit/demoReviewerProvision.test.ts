import { provisionDemoReviewerWorkspace } from '../../src/services/demoReviewerProvision.service';

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    create: jest.fn(),
  },
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    create: jest.fn(),
  },
}));

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    create: jest.fn(),
  },
}));

jest.mock('../../src/services/department.service', () => ({
  getOrgDepartments: jest.fn(),
}));

jest.mock('../../src/models/Department.model', () => ({
  __esModule: true,
  default: { updateOne: jest.fn() },
}));

jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), create: jest.fn() },
}));

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), create: jest.fn() },
}));

jest.mock('../../src/models/Load.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), create: jest.fn() },
}));

jest.mock('../../src/models/Feed.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), create: jest.fn() },
}));

jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), create: jest.fn() },
}));

jest.mock('../../src/models/SupraSpaceMessage.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), create: jest.fn() },
}));

jest.mock('../../src/models/DriverProfile.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), create: jest.fn() },
}));

jest.mock('../../src/services/demoWorkspace.service', () => ({
  DEMO_WORKSPACE_SLUG: 'suprah-reviewer-demo',
  invalidateDemoWorkspaceCache: jest.fn(),
}));

jest.mock('../../src/services/activeOrganizations.service', () => ({
  invalidateActiveOrganizations: jest.fn(),
}));

import Organization from '../../src/models/Organization.model';

describe('Demo reviewer provisioner', () => {
  const original = { ...process.env };

  afterEach(() => {
    process.env = { ...original };
    jest.clearAllMocks();
  });

  it('does nothing unless DEMO_REVIEWER_PROVISION is true', async () => {
    delete process.env.DEMO_REVIEWER_PROVISION;
    await expect(provisionDemoReviewerWorkspace()).resolves.toEqual({
      skipped: true,
      reason: 'DEMO_REVIEWER_PROVISION is not true',
    });
    expect(Organization.findOne).not.toHaveBeenCalled();
  });

  it('refuses to reuse the reserved slug when it belongs to a real dealership', async () => {
    process.env.DEMO_REVIEWER_PROVISION = 'true';
    process.env.DEMO_REVIEWER_STAFF_PASSWORD = 'long-enough-password';
    (Organization.findOne as jest.Mock).mockResolvedValue({
      slug: 'suprah-reviewer-demo',
      isDemoWorkspace: false,
    });
    await expect(provisionDemoReviewerWorkspace()).rejects.toThrow(/non-demo organization/);
    expect(Organization.create).not.toHaveBeenCalled();
  });

  it('refuses a short staff password and never writes an organization', async () => {
    process.env.DEMO_REVIEWER_PROVISION = 'true';
    process.env.DEMO_REVIEWER_STAFF_PASSWORD = 'short';
    await expect(provisionDemoReviewerWorkspace()).rejects.toThrow(/at least 12/);
    expect(Organization.create).not.toHaveBeenCalled();
  });

  it('skips when provision is on but neither a password nor a hash is set', async () => {
    process.env.DEMO_REVIEWER_PROVISION = 'true';
    delete process.env.DEMO_REVIEWER_STAFF_PASSWORD;
    delete process.env.DEMO_REVIEWER_STAFF_PASSWORD_HASH;
    await expect(provisionDemoReviewerWorkspace()).resolves.toEqual({
      skipped: true,
      reason: 'missing staff password',
    });
    expect(Organization.create).not.toHaveBeenCalled();
  });
});
