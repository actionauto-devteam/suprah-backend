import { provisionDemoReviewerWorkspace, provisionDemoReviewerWorkspaceOnStartup } from '../../src/services/demoReviewerProvision.service';

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    findById: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
  },
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
  },
}));

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
  },
}));

jest.mock('../../src/services/demoWorkspace.service', () => ({
  DEMO_WORKSPACE_SLUG: 'suprah-reviewer-demo',
  DEMO_REVIEWER_STAFF_EMAIL: 'jason+demo@suprahai.com',
  invalidateDemoWorkspaceCache: jest.fn(),
}));

jest.mock('../../src/services/activeOrganizations.service', () => ({
  invalidateActiveOrganizations: jest.fn(),
}));

import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import CrmUser from '../../src/models/CrmUser.model';

describe('Demo reviewer provisioner', () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    jest.clearAllMocks();
  });

  it('does not provision outside production', async () => {
    process.env.NODE_ENV = 'test';
    await provisionDemoReviewerWorkspaceOnStartup();
    expect(Organization.findOne).not.toHaveBeenCalled();
  });

  it('refuses to reuse the reserved slug when it belongs to a real dealership', async () => {
    (User.findOne as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => null }) });
    (CrmUser.findOne as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => null }) });
    (Organization.findOne as jest.Mock).mockResolvedValue({
      slug: 'suprah-reviewer-demo',
      isDemoWorkspace: false,
    });
    await expect(provisionDemoReviewerWorkspace()).rejects.toThrow(/non-demo organization/);
    expect(Organization.create).not.toHaveBeenCalled();
  });

  it('refuses when the pinned reviewer email already belongs to another account', async () => {
    (User.findOne as jest.Mock).mockReturnValue({
      select: () => ({ lean: async () => ({ organizationId: 'real-org' }) }),
    });
    (CrmUser.findOne as jest.Mock).mockReturnValue({ select: () => ({ lean: async () => null }) });
    (Organization.findById as jest.Mock).mockReturnValue({
      select: () => ({ lean: async () => ({ isDemoWorkspace: false, slug: 'real-dealer' }) }),
    });
    await expect(provisionDemoReviewerWorkspace()).rejects.toThrow(/already belongs to another account/);
    expect(Organization.create).not.toHaveBeenCalled();
  });
});
