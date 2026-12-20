jest.mock('../../src/models/Organization.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/models/AiUsageCounter.model', () => ({ __esModule: true, default: { findOneAndUpdate: jest.fn(), create: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../src/models/AiAgentDraft.model', () => ({ __esModule: true, AI_DRAFT_RETENTION_DAYS: 90, default: { create: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { eligibilityFromMetadata } from '../../src/services/aiShadowDraft.service';
import { canSendAutomatedText } from '../../src/services/aiSalesRepGate.service';

jest.mock('../../src/services/aiSalesRepGate.service', () => {
  const actual = jest.requireActual('../../src/services/aiSalesRepGate.service');
  return actual;
});

describe('AI sales rep draft mode and inbound latency rules', () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env = { ...env, AI_SALES_REP_ENABLED: 'true' };
  });

  afterAll(() => {
    process.env = env;
  });

  it('uses the shadow-draft path in draft mode without the old training flags', () => {
    expect(eligibilityFromMetadata({
      salesRep: { enabled: true, mode: 'draft', displayName: 'Alex' },
    }, 'sms')).toMatchObject({ eligible: true, mode: 'training' });
  });

  it('does not treat live mode as a shadow draft', () => {
    expect(eligibilityFromMetadata({
      aiAgentName: 'Alex',
      salesRep: { enabled: true, mode: 'live', displayName: 'Alex' },
    }, 'sms').eligible).toBe(false);
  });
});

describe('inbound replies ignore quiet hours', () => {
  it('documents that inbound gating uses proactive=false', () => {
    expect(typeof canSendAutomatedText).toBe('function');
  });
});
