const mockSendEmail = jest.fn();
const mockNotifyOrgAdmins = jest.fn();
const mockSafeCreateNotification = jest.fn();
const mockUserFind = jest.fn();
const mockIsDemoWorkspaceOrg = jest.fn();

jest.mock('../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendEmail: (...args: unknown[]) => mockSendEmail(...args) },
}));

jest.mock('../../src/utils/safeNotification', () => ({
  notifyOrgAdmins: (...args: unknown[]) => mockNotifyOrgAdmins(...args),
  safeCreateNotification: (...args: unknown[]) => mockSafeCreateNotification(...args),
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockUserFind(...args) },
}));

jest.mock('../../src/services/demoWorkspace.service', () => ({
  isDemoWorkspaceOrg: (...args: unknown[]) => mockIsDemoWorkspaceOrg(...args),
}));

import { notifyReportCreated } from '../../src/services/contentReportNotify.service';

describe('Demo content report notices', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockNotifyOrgAdmins.mockResolvedValue(undefined);
    mockSendEmail.mockResolvedValue(undefined);
    mockUserFind.mockReturnValue({
      select: () => ({ lean: async () => [{ _id: 'super-1', organizationId: 'platform' }] }),
    });
  });

  it('keeps a demo report inside the demo org and does not email support or notify super admins', async () => {
    mockIsDemoWorkspaceOrg.mockResolvedValue(true);
    await notifyReportCreated({
      id: 'report-1',
      organizationId: 'demo-org',
      surface: 'supraspace',
      reason: 'spam',
      reporterRole: 'staff',
    });
    expect(mockNotifyOrgAdmins).toHaveBeenCalled();
    expect(mockUserFind).not.toHaveBeenCalled();
    expect(mockSafeCreateNotification).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('still emails support for a real dealership report', async () => {
    mockIsDemoWorkspaceOrg.mockResolvedValue(false);
    await notifyReportCreated({
      id: 'report-2',
      organizationId: 'real-org',
      surface: 'supraspace',
      reason: 'spam',
      reporterRole: 'staff',
    });
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'support@suprahai.com',
      organizationId: 'real-org',
    }));
    expect(mockSafeCreateNotification).toHaveBeenCalled();
  });
});
