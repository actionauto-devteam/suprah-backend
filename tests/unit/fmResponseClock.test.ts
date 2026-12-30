import {
  addBusinessMinutes,
  blockedFmIds,
  businessMinutesBetween,
  isBusinessOpen,
  pickLightestOnDutyFm,
  publicFmClock,
  shouldEscalate,
} from '../../src/services/dealDesk/fmResponseClock';

const hours = { timezone: 'America/Denver', days: [1, 2, 3, 4, 5, 6], start: '09:00', end: '19:30' };

describe('FM response clock business hours', () => {
  test('Monday 9:00 Denver is open and Sunday is closed', () => {
    expect(isBusinessOpen(new Date('2026-12-28T16:00:00Z'), hours)).toBe(true); // Mon 9:00 MST
    expect(isBusinessOpen(new Date('2026-12-27T18:00:00Z'), hours)).toBe(false); // Sunday
    expect(isBusinessOpen(new Date('2026-12-29T02:40:00Z'), hours)).toBe(false); // Mon 19:40 MST
  });

  test('15 business minutes stay inside the same morning', () => {
    const start = new Date('2026-12-28T16:00:00Z');
    const deadline = addBusinessMinutes(start, 15, hours);
    expect(deadline.toISOString()).toBe('2026-12-28T16:15:00.000Z');
    expect(businessMinutesBetween(start, deadline, hours)).toBe(15);
  });

  test('the clock pauses overnight and resumes at the next open', () => {
    const start = new Date('2026-12-29T02:20:00Z'); // Mon 19:20 MST, 10 business minutes left in the day
    const deadline = addBusinessMinutes(start, 15, hours);
    // 10 minutes Monday evening, then 5 minutes after Tuesday 9:00 MST (16:00 UTC)
    expect(deadline.toISOString()).toBe('2026-12-29T16:05:00.000Z');
    const overnight = new Date('2026-12-29T08:00:00Z');
    expect(isBusinessOpen(overnight, hours)).toBe(false);
    expect(businessMinutesBetween(overnight, deadline, hours)).toBe(5);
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

  test('a signed deal has no clock chip', () => {
    const clock = publicFmClock({
      stage: 'signed',
      financeManager: { id: 'fm1' },
      fmClock: { deadlineAt: new Date().toISOString(), hours },
    });
    expect(clock).toBeNull();
  });
});
