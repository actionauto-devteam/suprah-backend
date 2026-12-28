/**
 * Follow Up parking stage: enter from every status, return to the previous
 * status, keep exit gates, and skip sweeps / SLA timers.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

const mockFindById = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockEventCreate = jest.fn().mockResolvedValue({});
const mockMessageCreate = jest.fn().mockResolvedValue({ toObject: () => ({}) });

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockFindById(...args),
    findOneAndUpdate: (...args: unknown[]) => mockFindOneAndUpdate(...args),
  },
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskEvent: { create: (...args: unknown[]) => mockEventCreate(...args) },
  DealDeskMessage: {
    create: (...args: unknown[]) => mockMessageCreate(...args),
    findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }),
  },
}));

jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitDealChanged: jest.fn(),
  emitDealMessage: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/approvalAccuracy.service', () => ({
  trackApprovalTransition: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/dealDesk/customerStatusNotify', () => ({
  noteCustomerStatusChange: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/signedFm', () => ({
  ensureFinanceManagerForSigned: jest.fn().mockReturnValue(null),
}));

jest.mock('../../src/services/dealDesk/access', () => ({
  getSettings: jest.fn().mockResolvedValue({}),
  rolesFor: jest.fn().mockReturnValue({ isFm: true, isManager: true }),
}));

import { ACTIVE_STAGES, DEAL_STAGES, OPEN_STAGES, SLA_WATCH_STAGES, STAGE_LABELS, STAGE_TRANSITIONS } from '../../src/services/dealDesk/constants';
import { fiGateMessage, assertFiAdvance } from '../../src/services/dealDesk/completeness';
import { decideAdvance } from '../../src/services/dealDesk/autoAdvanceDecision';
import {
  FOLLOW_UP_STAGE,
  canLeaveFollowUpTo,
  followUpExitTargets,
  isFollowUpStage,
} from '../../src/services/dealDesk/followUp';
import { requeueDecision } from '../../src/services/dealDesk/requeueIncomplete';
import { slaStatus, transition } from '../../src/services/dealDesk/queue';
import { customerStage } from '../../src/services/dealDesk/customerStatus';
import { toDealSummary } from '../../src/services/dealDesk/serialize';
import { ApiError } from '../../src/utils/ApiError';
import { readFileSync } from 'fs';
import { join } from 'path';

const actor = { id: '64b000000000000000000001', name: 'Desk User', role: 'manager' as const, orgId: '64b000000000000000000099' };

function dealAt(stage: string, extra: Record<string, unknown> = {}) {
  const enteredAt = new Date('2026-12-01T00:00:00.000Z');
  return {
    _id: '64b000000000000000000010',
    organizationId: actor.orgId,
    dealNumber: 12,
    stage,
    stageEnteredAt: enteredAt,
    stageHistory: [{ stage, enteredAt }],
    customer: { firstName: 'Dana', lastName: 'Cole', phone: '+18015550142' },
    salesperson: { id: actor.id, name: actor.name },
    vehicle: { stockNumber: 'H1', vin: '1HGCM82633A004352', price: 18000 },
    fourSquare: { purchaseType: 'finance', downPayment: 1000, salePrice: 18000 },
    creditApp: { creditScore: 720, grossMonthlyIncome: 5000, consent: { granted: true } },
    documents: [
      { kind: 'credit_app' },
      { kind: 'drivers_license' },
      { kind: 'proof_income' },
      { kind: 'proof_residence' },
      { kind: 'insurance' },
    ],
    financeManager: { id: '64b000000000000000000002', name: 'Riley FM' },
    analysis: { computedAt: new Date(), amountFinanced: 17000 },
    ...extra,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFindOneAndUpdate.mockImplementation(async (_filter: unknown, update: any) => ({
    ...dealAt(update.$set.stage),
    ...update.$set,
    stage: update.$set.stage,
  }));
});

describe('Follow Up stage machine', () => {
  test('the stored value is follow_up and the label is Follow Up', () => {
    expect(DEAL_STAGES).toContain('follow_up');
    expect(STAGE_LABELS.follow_up).toBe('Follow Up');
    expect(OPEN_STAGES).not.toContain('follow_up');
    expect(ACTIVE_STAGES).toContain('follow_up');
    expect(SLA_WATCH_STAGES).not.toContain('follow_up');
  });

  test.each(DEAL_STAGES.filter((stage) => stage !== 'follow_up'))('a deal can move to follow_up from %s', (stage) => {
    expect(STAGE_TRANSITIONS[stage]).toContain('follow_up');
  });

  test.each(DEAL_STAGES.filter((stage) => stage !== 'follow_up'))('leaving follow_up can return to %s', (stage) => {
    expect(canLeaveFollowUpTo(stage, stage)).toBe(true);
    expect(followUpExitTargets(stage)).toContain(stage);
  });

  test('leaving follow_up cannot jump to a stage the previous status could not reach', () => {
    expect(canLeaveFollowUpTo('draft', 'in_fi')).toBe(false);
    expect(canLeaveFollowUpTo('submitted', 'funded')).toBe(false);
    expect(canLeaveFollowUpTo('in_fi', 'signed')).toBe(true);
    expect(canLeaveFollowUpTo('working', 'in_fi')).toBe(true);
  });
});

describe('Follow Up transitions', () => {
  test.each(DEAL_STAGES.filter((stage) => stage !== 'follow_up'))('transition parks a %s deal in follow_up without a gate', async (stage) => {
    const deal = dealAt(stage, {
      documents: [],
      creditApp: {},
      analysis: undefined,
      financeManager: undefined,
    });
    mockFindById.mockResolvedValue(deal);
    const updated = await transition(deal as any, 'follow_up', actor);
    expect(updated?.stage).toBe('follow_up');
    const set = mockFindOneAndUpdate.mock.calls[0][1].$set;
    expect(set.followUpFromStatus).toBe(stage);
    expect(set.followUpAt).toBeInstanceOf(Date);
    expect(set.followUpBy).toMatchObject({ name: actor.name });
    expect(mockEventCreate).toHaveBeenCalled();
  });

  test('returning from follow_up restores the previous status and clears park fields', async () => {
    const deal = dealAt('follow_up', { followUpFromStatus: 'working', followUpAt: new Date(), followUpBy: { name: actor.name } });
    mockFindById.mockResolvedValue(deal);
    const updated = await transition(deal as any, 'working', actor);
    expect(updated?.stage).toBe('working');
    const update = mockFindOneAndUpdate.mock.calls[0][1];
    expect(update.$unset.followUpFromStatus).toBe('');
    expect(update.$unset.followUpAt).toBe('');
    expect(update.$unset.followUpBy).toBe('');
  });

  test('leaving follow_up to In F&I still uses the completeness gate', async () => {
    const incomplete = dealAt('follow_up', {
      followUpFromStatus: 'working',
      documents: [],
      creditApp: {},
    });
    mockFindById.mockResolvedValue(incomplete);
    await expect(transition(incomplete as any, 'in_fi', actor)).rejects.toMatchObject({ statusCode: 400 });
    expect(fiGateMessage(incomplete, 'working', 'in_fi')).toMatch(/can't move to In F&I/);
    expect(() => assertFiAdvance(incomplete, 'working', 'in_fi')).toThrow(ApiError);
  });

  test('leaving follow_up to Signed still requires a finance manager', async () => {
    const { ensureFinanceManagerForSigned } = jest.requireMock('../../src/services/dealDesk/signedFm');
    ensureFinanceManagerForSigned.mockImplementation(() => {
      throw new ApiError(400, 'Assign a Finance Manager before marking this deal Signed.');
    });
    const deal = dealAt('follow_up', { followUpFromStatus: 'in_fi', financeManager: undefined });
    mockFindById.mockResolvedValue(deal);
    await expect(transition(deal as any, 'signed', actor)).rejects.toMatchObject({ statusCode: 400 });
  });

  test('entering follow_up from an incomplete draft is allowed', async () => {
    const deal = dealAt('draft', { documents: [], creditApp: {}, vehicle: {}, salesperson: undefined });
    mockFindById.mockResolvedValue(deal);
    await expect(transition(deal as any, 'follow_up', actor)).resolves.toMatchObject({ stage: 'follow_up' });
  });
});

describe('Follow Up sweeps and customer view', () => {
  test('SLA timers do not apply while a deal is in follow_up', () => {
    expect(slaStatus('follow_up', new Date(Date.now() - 10 * 60 * 60 * 1000), { submitted: 10 })).toBe('none');
    const scheduler = readFileSync(join(__dirname, '../../src/services/dealDesk/scheduler.ts'), 'utf8');
    expect(scheduler).toMatch(/SLA_WATCH_STAGES/);
    expect(scheduler).not.toMatch(/OPEN_STAGES\.filter\(\(s\) => s !== 'offered'\)/);
  });

  test('auto-advance, claim, and requeue skip follow_up', () => {
    expect(decideAdvance({ stage: 'follow_up' }).action).toBe('stop');
    expect(requeueDecision({ stage: 'follow_up', customer: { firstName: 'A' } }, { staffIds: new Set() })).toMatchObject({
      include: false,
      reason: 'excluded_stage',
    });
    const assignment = readFileSync(join(__dirname, '../../src/services/dealDesk/assignment.ts'), 'utf8');
    expect(assignment).toMatch(/\['ready_for_fi', 'offered'\]\.includes\(deal\.stage\)/);
    const scheduler = readFileSync(join(__dirname, '../../src/services/dealDesk/scheduler.ts'), 'utf8');
    expect(scheduler).toMatch(/stage: 'ready_for_fi'/);
    expect(scheduler).toMatch(/stage: 'offered'/);
  });

  test('customer status stays on the previous step and summary exposes park fields', () => {
    expect(customerStage({ stage: 'follow_up', followUpFromStatus: 'in_fi' })).toBe('ready_to_sign');
    const summary = toDealSummary(dealAt('follow_up', { followUpFromStatus: 'working', followUpAt: new Date('2026-12-02'), followUpBy: { id: actor.id, name: actor.name } }));
    expect(summary.stage).toBe('follow_up');
    expect(summary.stageLabel).toBe('Follow Up');
    expect(summary.followUpFromStatus).toBe('working');
    expect(isFollowUpStage(summary.stage)).toBe(true);
  });
});
