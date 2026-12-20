const mockUserFindOne = jest.fn();
const mockCrmFindOne = jest.fn();
const mockOrgFindById = jest.fn();
const mockGroupFindOne = jest.fn();
const mockGroupMembers = jest.fn();

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findOne: mockUserFindOne },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { findOne: mockCrmFindOne },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: mockOrgFindById },
}));
jest.mock('../../src/models/CrmLeadGroup.model', () => ({
  __esModule: true,
  default: { findOne: mockGroupFindOne },
}));
jest.mock('../../src/utils/leadNote', () => ({
  addLeadNoteAndNotify: jest.fn(),
  resolveGroupMemberIds: (...args: unknown[]) => mockGroupMembers(...args),
}));
jest.mock('../../src/utils/aiAgentTask', () => ({
  createAiAgentTaskAndNotify: jest.fn(),
}));
jest.mock('../../src/utils/crmNotificationRecipients', () => ({
  crmNotificationRecipients: jest.fn(),
}));
jest.mock('../../src/utils/leadActivity', () => ({
  markLeadAwaitingReply: jest.fn(),
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { resolveAiHandoffRouting } from '../../src/services/aiHandoffRouting.service';

function chain(value: any) {
  return { select: () => ({ lean: () => Promise.resolve(value) }) };
}

describe('AI sales rep handoff routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOrgFindById.mockReturnValue(chain({ metadata: { aiHandoffFallbackGroupId: '507f1f77bcf86cd799439013' } }));
    mockGroupFindOne.mockReturnValue(chain({ name: 'Online Sales' }));
    mockGroupMembers.mockResolvedValue(['u-fallback']);
  });

  it('routes to the assigned rep when one is present', async () => {
    mockUserFindOne.mockReturnValue(chain({ fullName: 'Casey Rep', isActive: true }));
    const routing = await resolveAiHandoffRouting({ organizationId: '507f1f77bcf86cd799439011', assignedTo: '507f1f77bcf86cd799439012' });
    expect(routing.rep?.name).toBe('Casey Rep');
    expect(routing.assigneeIds).toContain('507f1f77bcf86cd799439012');
  });

  it('falls back to the group when no assigned rep exists', async () => {
    mockUserFindOne.mockReturnValue(chain(null));
    mockCrmFindOne.mockReturnValue(chain(null));
    const routing = await resolveAiHandoffRouting({ organizationId: '507f1f77bcf86cd799439011' });
    expect(routing.rep).toBeNull();
    expect(routing.team?.name).toBe('Online Sales');
    expect(routing.assigneeIds).toContain('u-fallback');
  });
});
