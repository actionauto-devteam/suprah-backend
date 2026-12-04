import { isWithinSendingHours, nextSendingDayStart } from '../../src/utils/sendingWindow';

describe('nextSendingDayStart', () => {
  it.each([
    ['a winter morning', '2026-12-03T17:00:00.000Z', '2026-12-04T16:00:00.000Z'],
    ['just before 8 PM', '2026-12-04T02:59:00.000Z', '2026-12-04T16:00:00.000Z'],
    ['late at night in Denver after UTC midnight', '2026-12-04T06:30:00.000Z', '2026-12-04T16:00:00.000Z'],
    ['a summer morning', '2026-07-15T16:00:00.000Z', '2026-07-16T15:00:00.000Z'],
    ['the Saturday before clocks spring forward', '2027-03-13T17:00:00.000Z', '2027-03-14T15:00:00.000Z'],
    ['the Saturday before clocks fall back', '2027-11-06T16:00:00.000Z', '2027-11-07T16:00:00.000Z'],
    ['the last day of the year', '2026-12-31T20:00:00.000Z', '2027-01-01T16:00:00.000Z'],
  ])('returns 9 AM Denver the next day for %s', (_label, from, expected) => {
    expect(nextSendingDayStart(new Date(from)).toISOString()).toBe(expected);
  });

  it('always lands inside the sending hours', () => {
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    for (let hour = 0; hour < 24 * 400; hour += 7) {
      const next = nextSendingDayStart(new Date(start + hour * 60 * 60 * 1000));
      expect(isWithinSendingHours(next)).toBe(true);
      expect(isWithinSendingHours(new Date(next.getTime() - 60 * 1000))).toBe(false);
    }
  });
});
