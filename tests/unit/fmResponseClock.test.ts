import {
  addBusinessMinutes,
  blockedFmIds,
  businessMinutesBetween,
  clockOverdueFromRealInactivity,
  clockReassignCooldownActive,
  currentFmActionAt,
  customerSuppressesChannel,
  existingDealDeadline,
  fmClockAutoReassignOn,
  isBusinessOpen,
  isExistingFmDeal,
  fmEligibleForClock,
  isJasonBerryAccount,
  isUneditedNineAmDefault,
  pushDeadlineByGap,
  shouldExtendExistingDeadline,
  pickLightestOnDutyFm,
  publicFmClock,
  shouldEscalate,
  sweepGapIsDowntime,
  sweepGapMs,
} from '../../src/services/dealDesk/fmResponseClock';
import { readFileSync } from 'fs';
import { join } from 'path';

const hours = { timezone: 'America/Denver', days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '19:30' };

describe('FM response clock business hours', () => {
  test('Monday 10:00 Denver is open, 9:00 is still closed, and Sunday is closed', () => {
    expect(isBusinessOpen(new Date('2026-12-28T16:00:00Z'), hours)).toBe(false); // Mon 9:00 MST
    expect(isBusinessOpen(new Date('2026-12-28T17:00:00Z'), hours)).toBe(true); // Mon 10:00 MST
    expect(isBusinessOpen(new Date('2026-12-27T18:00:00Z'), hours)).toBe(false); // Sunday
    expect(isBusinessOpen(new Date('2026-12-29T02:40:00Z'), hours)).toBe(false); // Mon 19:40 MST
  });

  test('15 business minutes stay inside the same morning', () => {
    const start = new Date('2026-12-28T17:00:00Z');
    const deadline = addBusinessMinutes(start, 15, hours);
    expect(deadline.toISOString()).toBe('2026-12-28T17:15:00.000Z');
    expect(businessMinutesBetween(start, deadline, hours)).toBe(15);
  });

  test('the clock pauses overnight and resumes at the next open', () => {
    const start = new Date('2026-12-29T02:20:00Z'); // Mon 19:20 MST, 10 business minutes left in the day
    const deadline = addBusinessMinutes(start, 15, hours);
    // 10 minutes Monday evening, then 5 minutes after Tuesday 10:00 MST (17:00 UTC)
    expect(deadline.toISOString()).toBe('2026-12-29T17:05:00.000Z');
    const overnight = new Date('2026-12-29T08:00:00Z');
    expect(isBusinessOpen(overnight, hours)).toBe(false);
    expect(businessMinutesBetween(overnight, deadline, hours)).toBe(5);
  });

  test('a deal assigned before 10:00 gets its 15 minutes counted from 10:00', () => {
    const assigned = new Date('2026-12-30T15:30:00.000Z'); // 8:30 AM Denver
    expect(addBusinessMinutes(assigned, 15, hours).toISOString()).toBe('2026-12-30T17:15:00.000Z');
  });

  test('the shipped 9:00 default is migrated, and an edited start is left alone', () => {
    expect(isUneditedNineAmDefault({ timezone: 'America/Denver', days: [1, 2, 3, 4, 5, 6], start: '09:00', end: '19:30' })).toBe(true);
    expect(isUneditedNineAmDefault({ timezone: 'America/Denver', days: [1, 2, 3, 4, 5, 6], start: '09:30', end: '19:30' })).toBe(false);
    expect(isUneditedNineAmDefault({ timezone: 'America/Denver', days: [1, 2, 3, 4, 5], start: '09:00', end: '19:30' })).toBe(false);
  });
});

describe('FM response clock reassignment', () => {
  test('picks the on-duty FM with the lightest open-deal load', () => {
    const pick = pickLightestOnDutyFm(
      [
        { id: 'a', name: 'Ann', available: true, openDealCount: 4 },
        { id: 'b', name: 'Bea', available: false, openDealCount: 0 },
        { id: 'c', name: 'Cam', available: true, openDealCount: 1 },
      ],
      new Set(),
      'z',
    );
    expect(pick?.id).toBe('c');
  });

  test('the original FM cannot reclaim the deal for the rest of the local day', () => {
    const blocked = blockedFmIds({ blocked: [{ fmId: 'orig', day: '2026-12-28' }] }, '2026-12-28');
    expect(blocked.has('orig')).toBe(true);
    const pick = pickLightestOnDutyFm(
      [
        { id: 'orig', name: 'Original', available: true, openDealCount: 0 },
        { id: 'next', name: 'Next', available: true, openDealCount: 2 },
      ],
      blocked,
      'other',
    );
    expect(pick?.id).toBe('next');
    expect(blockedFmIds({ blocked: [{ fmId: 'orig', day: '2026-12-28' }] }, '2026-12-29').has('orig')).toBe(false);
  });

  test('escalates after 2 reassignments and does not choose another FM', () => {
    expect(shouldEscalate(1)).toBe(false);
    expect(shouldEscalate(2)).toBe(true);
  });

  test('existing deals get 15 business minutes from go-live, and a pre-open go-live lands at 10:15', () => {
    const goLive = new Date('2026-12-30T15:00:00.000Z'); // 8:00 AM Denver
    expect(isExistingFmDeal('2026-12-29T18:00:00.000Z', goLive)).toBe(true);
    expect(isExistingFmDeal('2026-12-30T15:00:01.000Z', goLive)).toBe(false);
    expect(existingDealDeadline(goLive, 15, hours).toISOString()).toBe('2026-12-30T17:15:00.000Z');
    expect(existingDealDeadline(new Date('2026-12-30T17:00:00.000Z'), 15, hours).toISOString()).toBe('2026-12-30T17:15:00.000Z');
  });

  test('an untouched existing deal with the live 15-minute deadline is extended to the grace deadline', () => {
    const goLive = '2026-12-30T15:00:00.000Z';
    const graceDeadline = new Date('2026-12-30T17:15:00.000Z');
    expect(shouldExtendExistingDeadline({
      assignedAt: '2026-12-29T18:00:00.000Z',
      goLiveAt: goLive,
      lastActionAt: null,
      deadlineAt: '2026-12-30T16:15:00.000Z',
      graceDeadline,
    })).toBe(true);
    expect(shouldExtendExistingDeadline({
      assignedAt: '2026-12-29T18:00:00.000Z',
      goLiveAt: goLive,
      lastActionAt: '2026-12-30T16:05:00.000Z',
      deadlineAt: '2026-12-30T16:15:00.000Z',
      graceDeadline,
    })).toBe(false);
  });

  test('customer names starting with TEST space suppress the channel post', () => {
    expect(customerSuppressesChannel({ customer: { firstName: 'TEST', lastName: 'FM CLOCK' } })).toBe(true);
    expect(customerSuppressesChannel({ customer: { firstName: 'Travis', lastName: 'Dyson' } })).toBe(false);
  });

  test('Jason Berry and non-FM accounts are not clock FMs or reassignment targets', () => {
    expect(isJasonBerryAccount({ name: 'Jason Berry' })).toBe(true);
    expect(fmEligibleForClock({ id: 'jason', active: true, isFinanceManager: true, ignoredIds: ['jason'] })).toBe(false);
    expect(fmEligibleForClock({ id: 'owner', active: true, isFinanceManager: false, ignoredIds: [] })).toBe(false);
    expect(fmEligibleForClock({ id: 'fm1', active: true, isFinanceManager: true, ignoredIds: ['jason'] })).toBe(true);
    expect(publicFmClock({
      stage: 'working',
      financeManager: { id: 'jason', name: 'Jason Berry' },
      fmClock: { deadlineAt: new Date().toISOString(), hours },
    })).toBeNull();
    const pick = pickLightestOnDutyFm(
      [
        { id: 'jason', name: 'Jason Berry', available: true, openDealCount: 0 },
        { id: 'fm1', name: 'Ann', available: true, openDealCount: 2 },
      ].filter((row) => fmEligibleForClock({ id: row.id, active: true, isFinanceManager: row.id !== 'jason', ignoredIds: ['jason'] })),
      new Set(),
      'other',
    );
    expect(pick?.id).toBe('fm1');
  });

  test('a signed deal has no clock chip', () => {
    const clock = publicFmClock({
      stage: 'signed',
      financeManager: { id: 'fm1' },
      fmClock: { deadlineAt: new Date().toISOString(), hours },
    });
    expect(clock).toBeNull();
  });
});

describe('FM clock kill switch, downtime, cooldown, and real inactivity', () => {
  const overdueDeal = {
    stage: 'working',
    financeManager: { id: 'fm1', name: 'Ann' },
    lastActivityAt: new Date('2026-12-30T18:20:00.000Z'),
    fmClock: {
      startedAt: '2026-12-30T18:00:00.000Z',
      assignedAt: '2026-12-30T18:00:00.000Z',
      deadlineAt: '2026-12-30T18:15:00.000Z',
      hours,
    },
  };

  test('auto-reassign defaults on and turns off only when the setting is false', () => {
    expect(fmClockAutoReassignOn(undefined)).toBe(true);
    expect(fmClockAutoReassignOn({})).toBe(true);
    expect(fmClockAutoReassignOn({ fmClockAutoReassign: true })).toBe(true);
    expect(fmClockAutoReassignOn({ fmClockAutoReassign: false })).toBe(false);
    const model = readFileSync(join(__dirname, '../../src/models/DealDeskSupport.model.ts'), 'utf8');
    const controller = readFileSync(join(__dirname, '../../src/controllers/dealDesk.controller.ts'), 'utf8');
    expect(model).toContain('fmClockAutoReassign: { type: Boolean, default: true }');
    expect(controller).toContain('fmClockAutoReassign: z.boolean()');
    expect(controller).toContain('fmClockAutoReassign: s.fmClockAutoReassign !== false');
  });

  test('a sweep gap over 3 minutes is downtime and deadlines move forward by that gap', () => {
    const now = new Date('2026-12-30T18:20:00.000Z');
    expect(sweepGapMs('2026-12-30T18:18:00.000Z', now)).toBe(2 * 60 * 1000);
    expect(sweepGapIsDowntime('2026-12-30T18:18:00.000Z', now)).toBe(false);
    expect(sweepGapIsDowntime('2026-12-30T18:16:00.000Z', now)).toBe(true);
    expect(sweepGapIsDowntime(null, now)).toBe(false);
    expect(pushDeadlineByGap('2026-12-30T18:15:00.000Z', 10 * 60 * 1000).toISOString()).toBe('2026-12-30T18:25:00.000Z');
  });

  test('a clock cannot move again within 30 business minutes of the last clock reassignment', () => {
    const moved = {
      ...overdueDeal,
      fmClock: { ...overdueDeal.fmClock, lastReassignedAt: '2026-12-30T18:00:00.000Z' },
    };
    expect(clockReassignCooldownActive(moved, new Date('2026-12-30T18:20:00.000Z'))).toBe(true);
    expect(clockReassignCooldownActive(moved, new Date('2026-12-30T18:30:00.000Z'))).toBe(false);
    expect(addBusinessMinutes(new Date('2026-12-30T18:00:00.000Z'), 15, hours).toISOString()).toBe('2026-12-30T18:15:00.000Z');
  });

  test('lastActivityAt and a missing noteFmAction do not count as FM action', () => {
    const now = new Date('2026-12-30T18:20:00.000Z');
    expect(currentFmActionAt(overdueDeal)).toBeNull();
    expect(clockOverdueFromRealInactivity(overdueDeal, now)).toBe(true);
    const acted = {
      ...overdueDeal,
      fmClock: {
        ...overdueDeal.fmClock,
        lastActionAt: '2026-12-30T18:05:00.000Z',
        deadlineAt: '2026-12-30T18:35:00.000Z',
        phase: 'step',
      },
    };
    expect(currentFmActionAt(acted)?.toISOString()).toBe('2026-12-30T18:05:00.000Z');
    expect(clockOverdueFromRealInactivity(acted, now)).toBe(false);
  });
});

describe('FM clock restore tool wiring', () => {
  test('restore is admin-guarded, listed on the clock routes, and reports every deal', () => {
    const controller = readFileSync(join(__dirname, '../../src/controllers/dealDesk.controller.ts'), 'utf8');
    const routes = readFileSync(join(__dirname, '../../src/routes/dealDesk.routes.ts'), 'utf8');
    const clock = readFileSync(join(__dirname, '../../src/services/dealDesk/fmResponseClock.ts'), 'utf8');
    expect(routes).toContain("router.post('/fm-clock/restore', c.restoreFmClockHandler)");
    expect(controller).toContain('Only an admin can restore FM clock reassignments.');
    expect(controller).toContain('userCanToggleGrok');
    expect(clock).toContain("'fm_clock_restored'");
    expect(clock).toContain('meta?.from');
    expect(clock).not.toContain('postDealDeskChannel(deal.organizationId, `Deal #${deal.dealNumber}: restored');
  });
});
