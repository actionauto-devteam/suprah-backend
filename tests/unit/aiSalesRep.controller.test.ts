const mockOrgFindById = jest.fn();
const mockOrgUpdateOne = jest.fn();
const mockToggle = jest.fn();
const mockRuleFind = jest.fn();
const mockRuleCreate = jest.fn();
const mockRuleFindOneAndUpdate = jest.fn();

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: mockOrgFindById, updateOne: mockOrgUpdateOne },
}));
jest.mock('../../src/models/AiAgentCoachingRule.model', () => ({
  __esModule: true,
  default: { find: mockRuleFind, create: mockRuleCreate, findOneAndUpdate: mockRuleFindOneAndUpdate },
}));
jest.mock('../../src/services/supraspaceAgentSettings.service', () => ({
  userCanToggleGrok: (...args: unknown[]) => mockToggle(...args),
}));
jest.mock('../../src/services/aiTraining.service', () => ({
  writeTrainingAudit: jest.fn().mockResolvedValue(undefined),
  trainingActor: jest.fn().mockReturnValue({}),
}));
jest.mock('../../src/services/aiTrainingSafetyGate', () => ({
  strictInstructionIssues: jest.fn().mockReturnValue([]),
}));
jest.mock('../../src/services/aiAgentCoaching.service', () => ({
  invalidateAiCoachingCache: jest.fn(),
}));

import { getSalesRepSettings, patchSalesRepSettings, createSalesRepCoaching } from '../../src/controllers/aiSalesRep.controller';

async function invoke(fn: any, req: any) {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const res: any = { json, status };
  const next = jest.fn();
  fn(req, res, next);
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  return { json, status, next };
}

describe('AI sales rep settings endpoints', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOrgFindById.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve({ metadata: { salesRep: { enabled: false, mode: 'draft', displayName: 'Alex' } } }) }),
    });
    mockOrgUpdateOne.mockResolvedValue({});
  });

  it('returns the settings shape for the frontend', async () => {
    const { json } = await invoke(getSalesRepSettings, { orgId: 'org-1', crmUser: { _id: 'u1' } });
    expect(json).toHaveBeenCalled();
    const payload = json.mock.calls[0][0];
    expect(payload.data.salesRep).toEqual({ enabled: false, mode: 'draft', displayName: 'Alex' });
  });

  it('rejects PATCH from a non-toggle user', async () => {
    mockToggle.mockResolvedValue(false);
    const { next } = await invoke(patchSalesRepSettings, {
      orgId: 'org-1',
      crmUser: { _id: 'u2', organizationId: 'org-1', role: 'employee' },
      body: { enabled: true },
    });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(403);
    expect(mockOrgUpdateOne).not.toHaveBeenCalled();
  });

  it('lets a toggle user save enabled, mode, and displayName', async () => {
    mockToggle.mockResolvedValue(true);
    mockOrgFindById
      .mockReturnValueOnce({ select: () => ({ lean: () => Promise.resolve({ metadata: {} }) }) })
      .mockReturnValueOnce({
        select: () => ({ lean: () => Promise.resolve({ metadata: { salesRep: { enabled: true, mode: 'live', displayName: 'Riley' } } }) }),
      });
    const { json } = await invoke(patchSalesRepSettings, {
      orgId: 'org-1',
      crmUser: { _id: 'u1', organizationId: 'org-1' },
      body: { enabled: true, mode: 'live', displayName: 'Riley' },
    });
    expect(mockOrgUpdateOne).toHaveBeenCalled();
    expect(json.mock.calls[0][0].data.salesRep.displayName).toBe('Riley');
  });

  it('rejects coaching writes from a non-toggle user', async () => {
    mockToggle.mockResolvedValue(false);
    const { next } = await invoke(createSalesRepCoaching, {
      orgId: 'org-1',
      crmUser: { _id: 'u2', organizationId: 'org-1' },
      body: { instruction: 'Always offer a Saturday appointment.' },
    });
    expect(next.mock.calls[0][0].statusCode).toBe(403);
    expect(mockRuleCreate).not.toHaveBeenCalled();
  });
});
