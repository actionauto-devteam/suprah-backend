import mongoose, { Types } from 'mongoose';
import CrmUser from '../../src/models/CrmUser.model';
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import { DealDeskEvent, DealDeskFmPresence, DealDeskSettings } from '../../src/models/DealDeskSupport.model';
import {
  evaluateDealClock,
  resetFmClockSweepStateForTests,
  restoreFmClockMoves,
  sweepFmClocks,
} from '../../src/services/dealDesk/fmResponseClock';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';
const hours = { timezone: 'America/Denver', days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '19:30' };
const now = new Date('2026-12-30T18:20:00.000Z'); // Wed 11:20 AM Denver

describe('FM clock guards and restore', () => {
  const orgId = new Types.ObjectId();
  let fmA: any;
  let fmB: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
  });

  afterAll(async () => {
    await cleanup();
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  beforeEach(async () => {
    resetFmClockSweepStateForTests();
    await cleanup();
    fmA = await CrmUser.create({
      organizationId: orgId,
      fullName: 'Ann FM',
      username: `ann-${orgId}`,
      email: `ann-${orgId}@example.test`,
      password: 'test-password',
      role: 'employee',
      isActive: true,
    });
    fmB = await CrmUser.create({
      organizationId: orgId,
      fullName: 'Bea FM',
      username: `bea-${orgId}`,
      email: `bea-${orgId}@example.test`,
      password: 'test-password',
      role: 'employee',
      isActive: true,
    });
    await DealDeskSettings.create({
      organizationId: orgId,
      financeManagerIds: [fmA._id, fmB._id],
      fmClockGoLiveAt: new Date('2026-12-29T17:00:00.000Z'),
      fmClockExistingGraceMinutes: 15,
      fmClockHours: hours,
      fmClockAutoReassign: true,
      fmClockIgnoredUserIds: [],
    });
    await DealDeskFmPresence.create([
      { organizationId: orgId, userId: fmA._id, name: 'Ann FM', available: true },
      { organizationId: orgId, userId: fmB._id, name: 'Bea FM', available: true },
    ]);
  });

  async function cleanup() {
    await Promise.all([
      DealDeskDeal.deleteMany({ organizationId: orgId }),
      DealDeskEvent.deleteMany({ organizationId: orgId }),
      DealDeskSettings.deleteMany({ organizationId: orgId }),
      DealDeskFmPresence.deleteMany({ organizationId: orgId }),
      CrmUser.deleteMany({ organizationId: orgId }),
    ]);
  }

  async function makeDeal(overrides: Record<string, unknown> = {}) {
    return DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 4401,
      stage: 'working',
      stageEnteredAt: new Date('2026-12-30T17:50:00.000Z'),
      financeManager: { id: fmA._id, name: 'Ann FM' },
      lastActivityAt: now,
      fmClock: {
        fmId: String(fmA._id),
        fmName: 'Ann FM',
        assignedAt: new Date('2026-12-30T18:00:00.000Z'),
        startedAt: new Date('2026-12-30T18:00:00.000Z'),
        lastActionAt: null,
        deadlineAt: new Date('2026-12-30T18:15:00.000Z'),
        phase: 'first',
        reassignmentCount: 0,
        hours,
      },
      ...overrides,
    });
  }

  test('kill switch leaves an overdue deal with its current FM', async () => {
    await DealDeskSettings.updateOne({ organizationId: orgId }, { $set: { fmClockAutoReassign: false } });
    const deal = await makeDeal();
    await evaluateDealClock(deal, now);
    const fresh: any = await DealDeskDeal.findById(deal._id).lean();
    expect(String(fresh.financeManager.id)).toBe(String(fmA._id));
    expect(fresh.fmClock?.jasonFlag).not.toBe(true);
  });

  test('a sweep gap over 3 minutes pushes the deadline and skips reassignment', async () => {
    await DealDeskSettings.updateOne({ organizationId: orgId }, { $set: { fmClockLastSweepAt: new Date('2026-12-30T18:10:00.000Z') } });
    const deal = await makeDeal();
    await sweepFmClocks(now);
    const fresh: any = await DealDeskDeal.findById(deal._id).lean();
    expect(String(fresh.financeManager.id)).toBe(String(fmA._id));
    expect(new Date(fresh.fmClock.deadlineAt).toISOString()).toBe('2026-12-30T18:25:00.000Z');
  });

  test('a deal is not clock-reassigned again within 30 business minutes of the last move', async () => {
    const deal = await makeDeal({
      fmClock: {
        fmId: String(fmA._id),
        fmName: 'Ann FM',
        assignedAt: new Date('2026-12-30T18:00:00.000Z'),
        startedAt: new Date('2026-12-30T18:00:00.000Z'),
        lastActionAt: null,
        deadlineAt: new Date('2026-12-30T18:15:00.000Z'),
        lastReassignedAt: new Date('2026-12-30T18:00:00.000Z'),
        phase: 'first',
        reassignmentCount: 1,
        hours,
      },
    });
    await evaluateDealClock(deal, now);
    const fresh: any = await DealDeskDeal.findById(deal._id).lean();
    expect(String(fresh.financeManager.id)).toBe(String(fmA._id));
  });

  test('a lastActivityAt bump is not FM action, so an untouched overdue clock can still move', async () => {
    const deal = await makeDeal({ lastActivityAt: now });
    await evaluateDealClock(deal, now);
    const fresh: any = await DealDeskDeal.findById(deal._id).lean();
    expect(String(fresh.financeManager.id)).toBe(String(fmB._id));
    expect(fresh.fmClock?.lastActionAt).toBeFalsy();
    expect(new Date(fresh.fmClock.deadlineAt).getTime()).toBeGreaterThan(now.getTime());
  });

  test('restore puts the first clock FM back, honors keep and dryRun, and lists every deal', async () => {
    const moved = await makeDeal({
      dealNumber: 4401,
      financeManager: { id: fmB._id, name: 'Bea FM' },
      stage: 'working',
      stageEnteredAt: new Date('2026-12-30T17:50:00.000Z'),
    });
    const kept = await makeDeal({
      dealNumber: 4402,
      financeManager: { id: fmB._id, name: 'Bea FM' },
    });
    const since = new Date('2026-12-30T17:59:00.000Z');
    await DealDeskEvent.create([
      {
        organizationId: orgId,
        dealId: moved._id,
        action: 'fm_clock_reassigned',
        createdAt: new Date('2026-12-30T18:00:00.000Z'),
        meta: { from: String(fmA._id), to: String(fmB._id) },
      },
      {
        organizationId: orgId,
        dealId: moved._id,
        action: 'fm_clock_reassigned',
        createdAt: new Date('2026-12-30T18:15:00.000Z'),
        meta: { from: String(fmB._id), to: String(fmA._id) },
      },
      {
        organizationId: orgId,
        dealId: kept._id,
        action: 'fm_clock_reassigned',
        createdAt: new Date('2026-12-30T18:01:00.000Z'),
        meta: { from: String(fmA._id), to: String(fmB._id) },
      },
    ]);
    await DealDeskDeal.updateOne({ _id: moved._id }, { $set: { financeManager: { id: fmB._id, name: 'Bea FM' } } });

    const dry = await restoreFmClockMoves({ orgId: String(orgId), since, dryRun: true, keep: [4402] });
    expect(dry).toHaveLength(2);
    expect(dry.map((row) => row.dealNumber).sort()).toEqual([4401, 4402]);
    expect(dry.find((row) => row.dealNumber === 4401)?.restoreToFm.id).toBe(String(fmA._id));
    expect(dry.find((row) => row.dealNumber === 4402)?.kept).toBe(true);
    const stillMoved: any = await DealDeskDeal.findById(moved._id).lean();
    expect(String(stillMoved.financeManager.id)).toBe(String(fmB._id));

    const restored = await restoreFmClockMoves({ orgId: String(orgId), since, dryRun: false, keep: [4402] });
    expect(restored).toHaveLength(2);
    const after: any = await DealDeskDeal.findById(moved._id).lean();
    const keptAfter: any = await DealDeskDeal.findById(kept._id).lean();
    expect(String(after.financeManager.id)).toBe(String(fmA._id));
    expect(after.financeManager.name).toBe('Ann FM');
    expect(after.stage).toBe('working');
    expect(new Date(after.stageEnteredAt).toISOString()).toBe('2026-12-30T17:50:00.000Z');
    expect(String(keptAfter.financeManager.id)).toBe(String(fmB._id));
    const events = await DealDeskEvent.find({ dealId: moved._id, action: 'fm_clock_restored' }).lean();
    expect(events).toHaveLength(1);
  });
});
