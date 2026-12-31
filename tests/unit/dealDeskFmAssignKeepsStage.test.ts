/**
 * Changing or reassigning the Finance Manager must not move the deal
 * or reset the stage timer. A stage move must leave the FM in place.
 */
const mockFindById = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockTransition = jest.fn();
const mockLogEvent = jest.fn();
const mockPostSystemMessage = jest.fn();
const mockPresenceUpdate = jest.fn();
const mockPresenceFind = jest.fn();
const mockSettingsFindOne = jest.fn();
const mockUserFind = jest.fn();
const mockAggregate = jest.fn();
const mockConversationFind = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockFindById(...args),
    findOneAndUpdate: (...args: unknown[]) => mockFindOneAndUpdate(...args),
    aggregate: (...args: unknown[]) => mockAggregate(...args),
    updateOne: jest.fn(),
  },
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskFmPresence: {
    updateOne: (...args: unknown[]) => mockPresenceUpdate(...args),
    find: (...args: unknown[]) => mockPresenceFind(...args),
  },
  DealDeskSettings: {
    findOne: (...args: unknown[]) => mockSettingsFindOne(...args),
  },
  DealDeskEvent: { findOne: jest.fn() },
}));

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockUserFind(...args), findById: jest.fn() },
}));

jest.mock('../../src/models/DealersCloudClosedDeal.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));

jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  default: { create: jest.fn() },
}));

jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockConversationFind(...args) },
}));

jest.mock('../../src/services/dealDesk/queue', () => ({
  transition: (...args: unknown[]) => mockTransition(...args),
  logEvent: (...args: unknown[]) => mockLogEvent(...args),
  postSystemMessage: (...args: unknown[]) => mockPostSystemMessage(...args),
}));

jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitToStaff: jest.fn(),
  emitToUser: jest.fn(),
  emitDealChanged: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/serialize', () => ({
  toDealSummary: (deal: unknown) => deal,
}));

jest.mock('../../src/utils/crmStaff', () => ({ orgIdVariants: (orgId: string) => [orgId] }));

import mongoose from 'mongoose';
import { assignDeal } from '../../src/services/dealDesk/assignment';
import { reassignOverdueDeal } from '../../src/services/dealDesk/fmResponseClock';
import type { Actor } from '../../src/services/dealDesk/access';

const orgId = new mongoose.Types.ObjectId().toHexString();
const dealId = new mongoose.Types.ObjectId().toHexString();
const dillonId = new mongoose.Types.ObjectId().toHexString();
const dakotaId = new mongoose.Types.ObjectId().toHexString();
const managerId = new mongoose.Types.ObjectId().toHexString();
const enteredAt = new Date('2026-12-30T16:00:00.000Z');
const history = [{ stage: 'structured', enteredAt, actorName: 'Desk' }];

const manager: Actor = { id: managerId, name: 'Jason Berry', email: 'jason@example.com', role: 'manager', orgId };

function structuredDeal(fmId = dillonId, fmName = 'Dillon') {
  return {
    _id: dealId,
    organizationId: orgId,
    dealNumber: 440,
    stage: 'structured',
    stageEnteredAt: enteredAt,
    stageHistory: history,
    financeManager: { id: fmId, name: fmName },
    customer: { firstName: 'Test', lastName: 'Customer' },
    fmClock: {
      hours: { timezone: 'America/Denver', days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '19:30' },
      reassignmentCount: 0,
      blocked: [],
    },
  };
}

function settingsQuery(doc: unknown) {
  return { select: () => ({ lean: async () => doc }) };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLogEvent.mockResolvedValue(undefined);
  mockPostSystemMessage.mockResolvedValue(undefined);
  mockPresenceUpdate.mockResolvedValue({});
  mockAggregate.mockResolvedValue([]);
  mockConversationFind.mockReturnValue({ limit: () => ({ lean: async () => [] }) });
  mockSettingsFindOne.mockReturnValue(settingsQuery({
    financeManagerIds: [dillonId, dakotaId],
    fmClockIgnoredUserIds: [managerId],
  }));
});

describe('manual FM change on a Structured deal', () => {
  it('swaps the Finance Manager and leaves stage, stageEnteredAt, and stage history alone', async () => {
    const deal = structuredDeal();
    mockFindById.mockResolvedValue(deal);
    mockFindOneAndUpdate.mockImplementation(async (_filter: unknown, update: any) => ({
      ...deal,
      financeManager: update.$set.financeManager,
      lastActivityAt: update.$set.lastActivityAt,
    }));

    const updated = await assignDeal(dealId, 'fm', { id: dakotaId, name: 'Dakota' }, manager, { force: true });

    expect(mockTransition).not.toHaveBeenCalled();
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(filter).toEqual(expect.objectContaining({ _id: dealId, stage: 'structured' }));
    expect(update.$set.financeManager).toEqual(expect.objectContaining({ name: 'Dakota' }));
    expect(update.$set.stage).toBeUndefined();
    expect(update.$set.stageEnteredAt).toBeUndefined();
    expect(update.$set.stageHistory).toBeUndefined();
    expect(updated.stage).toBe('structured');
    expect(updated.stageEnteredAt).toBe(enteredAt);
    expect(updated.stageHistory).toBe(history);
    expect(updated.financeManager.name).toBe('Dakota');
  });
});

describe('clock reassignment on a Structured deal', () => {
  it('moves the Finance Manager without changing stage or the stage timer', async () => {
    const deal = structuredDeal();
    mockPresenceFind.mockReturnValue({
      lean: async () => [{ userId: dakotaId, name: 'Dakota', available: true }],
    });
    mockUserFind.mockReturnValue({
      select: () => ({ lean: async () => [{ _id: dakotaId, isActive: true, fullName: 'Dakota', email: 'dakota@example.com' }] }),
    });
    mockFindOneAndUpdate.mockImplementation(async (_filter: unknown, update: any) => ({
      ...deal,
      financeManager: update.$set.financeManager,
      fmClock: update.$set.fmClock,
    }));

    const result = await reassignOverdueDeal(deal, new Date('2026-12-30T18:00:00.000Z'));

    expect(result).toBe('reassigned');
    expect(mockTransition).not.toHaveBeenCalled();
    const [filter, update] = mockFindOneAndUpdate.mock.calls[0];
    expect(filter).toEqual(expect.objectContaining({ stage: 'structured' }));
    expect(update.$set.stage).toBeUndefined();
    expect(update.$set.stageEnteredAt).toBeUndefined();
    expect(update.$set.stageHistory).toBeUndefined();
    expect(String(update.$set.financeManager.id)).toBe(dakotaId);
  });
});
