import { bookableDays, mapsUrl, parseBookingSettingsInput } from '../../src/services/onlineBooking.service';

const weekdays = (open: string, close: string) => [1, 2, 3, 4, 5, 6].map((day) => ({ day, open, close }));
const denver = (iso: string) => new Date(iso);

describe('Online booking open times', () => {
  test('starts after the shortest notice, steps by the slot length and skips the rep’s busy time', () => {
    const now = denver('2026-12-01T15:00:00Z');
    const days = bookableDays(
      { hours: weekdays('09:00', '18:00'), slotMinutes: 60, daysAhead: 3, minNoticeMinutes: 120 },
      [{ start: denver('2026-12-01T20:00:00Z'), end: denver('2026-12-01T21:30:00Z') }],
      now,
    );
    expect(days.map((d) => d.date)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(days[0].label).toBe('Tue, Dec 1');
    expect(days[0].slots).toEqual([
      '2026-12-01T17:00:00.000Z',
      '2026-12-01T18:00:00.000Z',
      '2026-12-01T19:00:00.000Z',
      '2026-12-01T22:00:00.000Z',
      '2026-12-01T23:00:00.000Z',
      '2026-12-02T00:00:00.000Z',
    ]);
    expect(days[1].slots).toHaveLength(9);
    expect(days[1].slots[0]).toBe('2026-12-02T16:00:00.000Z');
  });

  test('leaves out days the store is closed and days with no time left', () => {
    const now = denver('2026-12-06T00:30:00Z');
    const days = bookableDays({ hours: weekdays('09:00', '17:00'), slotMinutes: 30, daysAhead: 3, minNoticeMinutes: 60 }, [], now);
    expect(days.map((d) => d.label)).toEqual(['Mon, Dec 7']);
    expect(days[0].slots).toHaveLength(16);
  });

  test('keeps store hours in Utah time across the daylight saving change', () => {
    const now = denver('2027-03-12T18:00:00Z');
    const days = bookableDays({ hours: weekdays('09:00', '10:00'), slotMinutes: 60, daysAhead: 4, minNoticeMinutes: 0 }, [], now);
    expect(days.find((d) => d.date === '2027-03-13')?.slots).toEqual(['2027-03-13T16:00:00.000Z']);
    expect(days.find((d) => d.date === '2027-03-15')?.slots).toEqual(['2027-03-15T15:00:00.000Z']);
  });
});

describe('Online booking settings', () => {
  const valid = { slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 120, stores: [{ code: 'Orem', address: ' 1 Main St, Orem, UT ', hours: [{ day: 2, open: '09:00', close: '18:00' }, { day: 1, open: '10:00', close: '17:30' }] }] };

  test('cleans the input and sorts the days', () => {
    expect(parseBookingSettingsInput(valid)).toEqual({
      slotMinutes: 30,
      daysAhead: 14,
      minNoticeMinutes: 120,
      stores: [{ code: 'orem', address: '1 Main St, Orem, UT', hours: [{ day: 1, open: '10:00', close: '17:30' }, { day: 2, open: '09:00', close: '18:00' }] }],
    });
  });

  test('refuses settings that cannot work', () => {
    expect(() => parseBookingSettingsInput({ ...valid, slotMinutes: 20 })).toThrow('15, 30, 45 or 60');
    expect(() => parseBookingSettingsInput({ ...valid, daysAhead: 0 })).toThrow('1 to 60 days');
    expect(() => parseBookingSettingsInput({ ...valid, stores: [{ code: 'orem', hours: [{ day: 1, open: '18:00', close: '09:00' }] }] })).toThrow('after opening');
    expect(() => parseBookingSettingsInput({ ...valid, stores: [{ code: 'orem', hours: [{ day: 1, open: '9am', close: '17:00' }] }] })).toThrow('09:00');
    expect(() => parseBookingSettingsInput({ ...valid, stores: [{ code: 'orem', hours: [{ day: 1, open: '09:00', close: '17:00' }, { day: 1, open: '10:00', close: '11:00' }] }] })).toThrow('one set of hours');
    expect(() => parseBookingSettingsInput({ ...valid, stores: [{ code: 'orem', hours: [] }, { code: 'OREM', hours: [] }] })).toThrow('listed twice');
  });

  test('builds a Google Maps directions link from the address', () => {
    expect(mapsUrl('1 Main St, Orem, UT 84057')).toBe('https://www.google.com/maps/search/?api=1&query=1%20Main%20St%2C%20Orem%2C%20UT%2084057');
  });
});
