const mockOrgFindById = jest.fn();

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: mockOrgFindById },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  isSalesRepEnvOn,
  resolvedSalesRepFromMetadata,
  salesRepFromMetadata,
  salesRepMappedMode,
} from '../../src/services/aiSalesRepSettings.service';
import { resolveAiChannelModes } from '../../src/services/aiOperatingMode.service';
import { salesRepPersonaLines } from '../../src/services/aiAgent.service';

describe('AI sales rep settings', () => {
  const env = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...env };
    delete process.env.AI_SALES_REP_ENABLED;
    process.env.AI_AGENT_ENABLED = 'true';
  });

  afterAll(() => {
    process.env = env;
  });

  it('defaults to off, draft, and Alex or the current persona name', () => {
    expect(salesRepFromMetadata({})).toEqual({ enabled: false, mode: 'draft', displayName: 'Alex' });
    expect(salesRepFromMetadata({ aiAgentName: 'Jordan' }).displayName).toBe('Jordan');
  });

  it('treats the env kill switch as off unless it is exactly true', () => {
    expect(isSalesRepEnvOn({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isSalesRepEnvOn({ AI_SALES_REP_ENABLED: 'TRUE' } as any)).toBe(false);
    expect(isSalesRepEnvOn({ AI_SALES_REP_ENABLED: 'true' } as any)).toBe(true);
  });

  it('maps draft to training and live to live only when env and org are on', () => {
    process.env.AI_SALES_REP_ENABLED = 'true';
    expect(salesRepMappedMode(resolvedSalesRepFromMetadata({ salesRep: { enabled: true, mode: 'draft' } }))).toBe('training');
    expect(salesRepMappedMode(resolvedSalesRepFromMetadata({ salesRep: { enabled: true, mode: 'live' } }))).toBe('live');
    expect(salesRepMappedMode(resolvedSalesRepFromMetadata({ salesRep: { enabled: false, mode: 'live' } }))).toBeNull();
  });

  it('leaves existing channel modes unchanged when salesRep is off', async () => {
    mockOrgFindById.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve({ metadata: { aiAgentModes: { sms: 'live', email: 'off', webchat: 'training' } } }) }),
    });
    await expect(resolveAiChannelModes('org-1')).resolves.toMatchObject({ sms: 'live', email: 'off', webchat: 'training' });
  });

  it('maps salesRep.mode onto SMS and webchat even when per-channel modes are off', async () => {
    process.env.AI_SALES_REP_ENABLED = 'true';
    process.env.AI_AGENT_ENABLED = 'false';
    mockOrgFindById.mockReturnValue({
      select: () => ({
        lean: () => Promise.resolve({
          metadata: { aiAgentModes: { sms: 'off', email: 'off', webchat: 'off' }, salesRep: { enabled: true, mode: 'live', displayName: 'Riley' } },
        }),
      }),
    });
    await expect(resolveAiChannelModes('org-1')).resolves.toEqual({
      sms: 'live', email: 'live', webchat: 'live', source: 'configured',
    });
  });

  it('puts the display name into the persona instructions', () => {
    const lines = salesRepPersonaLines().join('\n');
    expect(lines).toContain('specific appointment time');
    expect(lines).toContain('Never ask for SSN');
    expect(lines).toContain('Never promise or share any auction information with a customer');
    expect(lines).toContain('Our own listing photos are fine');
    expect(salesRepFromMetadata({ salesRep: { displayName: 'Riley' } }).displayName).toBe('Riley');
  });
});
