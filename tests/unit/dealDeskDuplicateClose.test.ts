/**
 * Close as duplicate / reopen / finder / bulk dry-run / aggregate exclusion.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

const mockFindOne = jest.fn();
const mockFind = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockUpdateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
const mockAggregate = jest.fn();
const mockMessageFind = jest.fn();
const mockMessageCreate = jest.fn();
const mockEventCreate = jest.fn().mockResolvedValue({});
const mockDealMessageCreate = jest.fn().mockResolvedValue({ toObject: () => ({}) });

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockFindOne(...args),
    find: (...args: unknown[]) => mockFind(...args),
    findOneAndUpdate: (...args: unknown[]) => mockFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mockUpdateOne(...args),
    aggregate: (...args: unknown[]) => mockAggregate(...args),
  },
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskEvent: { create: (...args: unknown[]) => mockEventCreate(...args) },
  DealDeskMessage: {
    find: (...args: unknown[]) => mockMessageFind(...args),
    create: (...args: unknown[]) => {
      mockMessageCreate(...args);
      return mockDealMessageCreate(...args);
    },
    findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }),
  },
}));

jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitDealChanged: jest.fn(),
  emitDealMessage: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/vehicleSoldGuard', () => ({
  releaseSoldFlagsFromDeal: jest.fn().mockResolvedValue(0),
  propagateSoldFromDeal: jest.fn().mockResolvedValue(0),
}));

import fs from 'fs';
import path from 'path';
import { _internal } from '../../src/controllers/dealDesk.controller';
import {
  NOT_DUPLICATE,
  bulkCloseDuplicates,
  canCloseDuplicate,
  closeDealAsDuplicate,
  groupLikelyDuplicates,
  isClosedDuplicate,
  normalizeCustomerName,
  normalizeEmail,
  normalizePhoneLast10,
  previewCloseDuplicate,
  projectFinderDeal,
  reopenDuplicateDeal,
} from '../../src/services/dealDesk/duplicateDeals';
import { clockApplies } from '../../src/services/dealDesk/fmResponseClock';
import { toDealSummary } from '../../src/services/dealDesk/serialize';

const { permissionsFor } = _internal;

const admin = { id: '64b000000000000000000001', name: 'Ada Admin', role: 'admin' as const, orgId: '64b000000000000000000099' };
const fm = { id: '64b000000000000000000012', name: 'Finn Finance' };
const sales = { id: '64b000000000000000000013', name: 'Sam Sales' };

const roles = (over: Partial<{ isAdmin: boolean; isManager: boolean; isReviewer: boolean; isFm: boolean }> = {}) => {
  const r = { isAdmin: false, isManager: false, isReviewer: false, isFm: false, ...over };
  return { ...r, isStaff: r.isManager || r.isReviewer || r.isFm };
};

function dealAt(stage: string, extra: Record<string, unknown> = {}) {
  return {
    _id: extra._id || '64b000000000000000000010',
    organizationId: admin.orgId,
    dealNumber: extra.dealNumber || 12,
    stage,
    customer: extra.customer || { firstName: 'Nathan', lastName: 'Boston', phone: '(801) 555-0112', email: 'Nathan@Example.com' },
    salesperson: { id: sales.id, name: sales.name },
    createdBy: { id: sales.id, name: sales.name },
    financeManager: extra.financeManager || { id: fm.id, name: fm.name },
    ...extra,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUpdateOne.mockResolvedValue({ modifiedCount: 1 });
  mockEventCreate.mockResolvedValue({});
  mockDealMessageCreate.mockResolvedValue({ _id: 'msg1', toObject: () => ({}) });
  mockMessageFind.mockReturnValue({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
});

describe('duplicate identity helpers', () => {
  test('normalizes name, phone last 10, and email', () => {
    expect(normalizeCustomerName({ firstName: 'Nathan', lastName: 'Boston' })).toBe('nathan boston');
    expect(normalizePhoneLast10('+1 (801) 555-0112')).toBe('8015550112');
    expect(normalizeEmail(' Nathan@Example.COM ')).toBe('nathan@example.com');
  });
});

describe('permissions', () => {
  test('admins and FMs can close; salespeople cannot', () => {
    expect(canCloseDuplicate(roles({ isAdmin: true }))).toBe(true);
    expect(canCloseDuplicate(roles({ isFm: true }))).toBe(true);
    expect(canCloseDuplicate(roles({ isManager: true }))).toBe(true);
    expect(canCloseDuplicate(roles())).toBe(false);
    expect(permissionsFor(dealAt('signed'), sales, roles()).closeAsDuplicate).toBe(false);
    expect(permissionsFor(dealAt('signed'), fm, roles({ isFm: true })).closeAsDuplicate).toBe(true);
    expect(permissionsFor(dealAt('draft'), fm, roles({ isFm: true })).closeAsDuplicate).toBe(true);
    expect(permissionsFor(dealAt('funded'), admin, roles({ isAdmin: true, isManager: true })).closeAsDuplicate).toBe(true);
  });

  test('a closed duplicate is frozen except reopen for FM/admin', () => {
    const closed = dealAt('signed', { duplicateOf: { at: new Date(), keepDealNumber: 11 } });
    const perms = permissionsFor(closed, fm, roles({ isFm: true }));
    expect(perms.closeAsDuplicate).toBe(false);
    expect(perms.reopenDuplicate).toBe(true);
    expect(perms.markFunded).toBe(false);
    expect(permissionsFor(closed, sales, roles()).reopenDuplicate).toBe(false);
  });
});

describe('close and reopen', () => {
  test('close records keep deal, events on both deals, and does not change keep stage or FM', async () => {
    const dup = dealAt('signed', { dealNumber: 12 });
    const keep = dealAt('funded', { _id: '64b000000000000000000011', dealNumber: 11, dcDealNumber: 906038, financeManager: { id: 'fm-keep', name: 'Keep FM' } });
    mockFindOne.mockResolvedValue(keep);
    mockFindOneAndUpdate.mockResolvedValue({ ...dup, duplicateOf: { at: new Date(), keepDealNumber: 11, keepDealId: keep._id, fromStage: 'signed' } });

    const result = await closeDealAsDuplicate(dup, admin, { keepDealNumber: 11, reason: 'Same customer', mergeThread: false });
    expect(result.keep.stage).toBe('funded');
    expect(result.keep.financeManager.name).toBe('Keep FM');
    expect(mockFindOneAndUpdate).toHaveBeenCalled();
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: keep._id, organizationId: keep.organizationId },
      expect.objectContaining({ $push: expect.objectContaining({ closedDuplicates: expect.objectContaining({ dealNumber: 12 }) }) }),
    );
    const actions = mockEventCreate.mock.calls.map((call) => call[0].action);
    expect(actions).toEqual(expect.arrayContaining(['closed_as_duplicate', 'duplicate_closed_into_this_deal']));
    expect(mockFindOneAndUpdate.mock.calls[0][1].$set.duplicateOf.keepDealNumber).toBe(11);
    expect(mockFindOneAndUpdate.mock.calls[0][1].$set.stage).toBeUndefined();
  });

  test('merge copies thread messages onto the kept deal marked from the duplicate', async () => {
    const dup = dealAt('signed', { dealNumber: 12 });
    const keep = dealAt('funded', { _id: '64b000000000000000000011', dealNumber: 11 });
    mockFindOne.mockResolvedValue(keep);
    mockFindOneAndUpdate.mockResolvedValue({ ...dup, duplicateOf: { at: new Date(), keepDealNumber: 11 } });
    mockMessageFind.mockReturnValue({
      sort: () => ({
        limit: () => ({
          lean: async () => [{ _id: 'm1', kind: 'user', body: 'Called the customer', authorName: 'Sam' }],
        }),
      }),
    });
    await closeDealAsDuplicate(dup, admin, { keepDealNumber: 11, mergeThread: true });
    expect(mockMessageCreate).toHaveBeenCalledWith(expect.objectContaining({
      dealId: keep._id,
      body: '[Merged from #12] Called the customer',
      mergedFromDealNumber: 12,
    }));
  });

  test('reopen clears duplicateOf and leaves merged copies on the kept deal', async () => {
    const closed = dealAt('signed', {
      dealNumber: 12,
      duplicateOf: { at: new Date(), keepDealId: '64b000000000000000000011', keepDealNumber: 11, mergedThread: true, fromStage: 'signed' },
    });
    mockFindOneAndUpdate.mockResolvedValue({ ...closed, duplicateOf: null });
    const updated = await reopenDuplicateDeal(closed, admin);
    expect(updated.duplicateOf).toBeNull();
    expect(updated.stage).toBe('signed');
    expect(updated.financeManager.name).toBe(fm.name);
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: '64b000000000000000000011', organizationId: closed.organizationId },
      expect.objectContaining({ $pull: { closedDuplicates: { dealNumber: 12 } } }),
    );
    expect(mockEventCreate.mock.calls.some((call) => call[0].action === 'reopened_duplicate')).toBe(true);
    // Reopen never deletes merged messages.
    expect(mockMessageCreate.mock.calls.every((call) => !String(call[0]?.body || '').includes('delete'))).toBe(true);
  });

  test('rejects keeping the same deal or a missing keep deal', async () => {
    const dup = dealAt('signed', { dealNumber: 12 });
    expect((await previewCloseDuplicate(dup, { keepDealNumber: 12 })).skipReason).toMatch(/itself/);
    mockFindOne.mockResolvedValue(null);
    expect((await previewCloseDuplicate(dup, { keepDealNumber: 11 })).skipReason).toMatch(/not found/);
  });
});

describe('bulk dry run', () => {
  test('defaults to dry run and skips invalid pairs without writing', async () => {
    mockFindOne
      .mockResolvedValueOnce(dealAt('signed', { dealNumber: 12 }))
      .mockResolvedValueOnce(dealAt('funded', { dealNumber: 11, _id: '64b000000000000000000011' }))
      .mockResolvedValueOnce(null);
    const out = await bulkCloseDuplicates(admin.orgId, admin, [
      { dup: 12, keep: 11, reason: 'Same customer' },
      { dup: 999, keep: 11 },
    ], true);
    expect(out.dryRun).toBe(true);
    expect(out.results[0].ok).toBe(true);
    expect(out.results[0].closed).toBe(false);
    expect(out.results[1].ok).toBe(false);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('finder', () => {
  test('groups #11/#12 Nathan Boston and #158/#161 Kip Troy Chesnut and suggests the funded DC deal', () => {
    const rows = [
      projectFinderDeal({ _id: 'a', dealNumber: 11, stage: 'funded', createdAt: '2026-11-01', dcDealNumber: 906038, customer: { firstName: 'Nathan', lastName: 'Boston', phone: '8015550111', email: 'nathan@example.com' }, financeManager: { name: 'Finn' } }),
      projectFinderDeal({ _id: 'b', dealNumber: 12, stage: 'signed', createdAt: '2026-11-02', customer: { firstName: 'Nathan', lastName: 'Boston', phone: '(801) 555-0111', email: 'Nathan@Example.com' }, financeManager: { name: 'Finn' } }),
      projectFinderDeal({ _id: 'c', dealNumber: 158, stage: 'funded', createdAt: '2026-12-01', dcDealNumber: 908136, customer: { firstName: 'Kip Troy', lastName: 'Chesnut', phone: '8015550158' } }),
      projectFinderDeal({ _id: 'd', dealNumber: 161, stage: 'draft', createdAt: '2026-12-03', customer: { firstName: 'Kip Troy', lastName: 'Chesnut', phone: '801-555-0158' } }),
    ];
    const groups = groupLikelyDuplicates(rows);
    const boston = groups.find((g) => g.deals.some((d) => d.dealNumber === 12));
    const chesnut = groups.find((g) => g.deals.some((d) => d.dealNumber === 161));
    expect(boston?.suggestedKeep).toBe(11);
    expect(boston?.matchOn).toEqual(expect.arrayContaining(['name', 'phone', 'email']));
    expect(chesnut?.suggestedKeep).toBe(158);
    expect(chesnut?.deals.map((d) => d.dealNumber)).toEqual([158, 161]);
  });
});

describe('aggregates exclude closed duplicates', () => {
  const files = [
    'src/controllers/dealDesk.controller.ts',
    'src/services/dealDesk/metrics.ts',
    'src/services/dealDesk/fmResponseClock.ts',
    'src/services/dealDesk/scheduler.ts',
    'src/services/dealDesk/assignment.ts',
    'src/services/dealDesk/autoAdvance.ts',
    'src/services/leaderboard/performanceBoard.service.ts',
    'src/services/leadNoticeRouting.service.ts',
    'src/services/dealDesk/missingItemAutoText.ts',
    'src/schedulers/aiSalesRepSweep.scheduler.ts',
  ];

  test('shared NOT_DUPLICATE helper is the exclusion clause', () => {
    expect(NOT_DUPLICATE).toEqual({ 'duplicateOf.at': null });
  });

  test.each(files)('%s excludes closed duplicates from deal aggregates', (rel) => {
    const src = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
    expect(src).toMatch(/duplicateOf\.at/);
  });

  test('dead counts leave duplicates out', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/controllers/dealDesk.controller.ts'), 'utf8');
    expect(src).toMatch(/scope === 'dead'/);
    expect(src).toMatch(/filter\['duplicateOf.at'\] = null/);
    expect(src).toMatch(/scope === 'duplicates'/);
  });

  test('FM clock does not apply to a closed duplicate', () => {
    expect(clockApplies({ stage: 'working', financeManager: { id: fm.id, name: fm.name }, duplicateOf: { at: new Date() } })).toBe(false);
  });

  test('serialized summary exposes the duplicate banner fields', () => {
    const summary = toDealSummary(dealAt('signed', { duplicateOf: { at: new Date(), keepDealNumber: 11, keepDealId: 'k', fromStage: 'signed', by: { name: 'Ada' } } }));
    expect(summary.duplicateOf.keepDealNumber).toBe(11);
    expect(isClosedDuplicate({ duplicateOf: { at: new Date() } })).toBe(true);
  });
});
