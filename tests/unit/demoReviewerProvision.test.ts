import { provisionDemoReviewerWorkspace } from '../../src/services/demoReviewerProvision.service';

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    create: jest.fn(),
  },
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
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('refuses to reuse the reserved slug when it belongs to a real dealership', async () => {
    (Organization.findOne as jest.Mock).mockResolvedValue({
      slug: 'suprah-reviewer-demo',
      isDemoWorkspace: false,
    });
    await expect(provisionDemoReviewerWorkspace({ staffEmail: 'jason+demo@suprahai.com' })).rejects.toThrow(/non-demo organization/);
    expect(Organization.create).not.toHaveBeenCalled();
  });

  it('refuses to change a demo staff email that was already set', async () => {
    (Organization.findOne as jest.Mock).mockResolvedValue({
      slug: 'suprah-reviewer-demo',
      isDemoWorkspace: true,
      metadata: { demoStaffEmail: 'jason+demo@suprahai.com' },
    });
    await expect(provisionDemoReviewerWorkspace({ staffEmail: 'other@suprahai.com' })).rejects.toThrow(/already set/);
    expect(Organization.create).not.toHaveBeenCalled();
  });
});
