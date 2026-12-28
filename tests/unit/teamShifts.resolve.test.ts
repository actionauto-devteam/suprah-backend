import { resolveEmployeeDay } from '../../src/services/teamShifts/resolve';
import { defaultWeekdayPattern } from '../../src/services/teamShifts/pattern';
import { weekdayKeyForDate } from '../../src/services/teamShifts/dates';

const weekly = defaultWeekdayPattern();
const tuesday = '2026-12-22';
const sunday = '2026-12-20';

describe('team shift resolution priority', () => {
  it('uses approved time off before overrides and the weekly pattern', () => {
    const resolved = resolveEmployeeDay({
      date: tuesday,
      timezone: 'America/Denver',
      timeOff: {
        id: 'to-1',
        type: 'pto',
        partialDay: 'full',
        startDate: '2026-12-21',
        endDate: '2026-12-23',
      },
      override: { status: 'on_shift', startTime: '09:00', endTime: '18:00' },
      weeklyPattern: weekly,
    });
    expect(resolved.status).toBe('time_off');
    expect(resolved.source).toBe('time_off');
    expect(resolved.timeOff?.type).toBe('pto');
    expect(resolved.isOnShiftNow).toBe(false);
  });

  it('uses a date override before the weekly pattern', () => {
    const resolved = resolveEmployeeDay({
      date: tuesday,
      timezone: 'America/Denver',
      override: { status: 'day_off', note: 'Training' },
      weeklyPattern: weekly,
    });
    expect(resolved.status).toBe('day_off');
    expect(resolved.source).toBe('override');
    expect(resolved.note).toBe('Training');
  });

  it('falls back to the weekly pattern, then unscheduled', () => {
    expect(weekdayKeyForDate(tuesday)).toBe('2');
    const scheduled = resolveEmployeeDay({
      date: tuesday,
      timezone: 'America/Denver',
      weeklyPattern: weekly,
    });
    expect(scheduled.status).toBe('on_shift');
    expect(scheduled.source).toBe('weekly');
    expect(scheduled.startTime).toBe('09:00');

    const weekend = resolveEmployeeDay({
      date: sunday,
      timezone: 'America/Denver',
      weeklyPattern: weekly,
    });
    expect(weekend.status).toBe('day_off');

    const missing = resolveEmployeeDay({
      date: tuesday,
      timezone: 'America/Denver',
    });
    expect(missing.status).toBe('unscheduled');
    expect(missing.source).toBe('unscheduled');
  });

  it('marks isOnShiftNow only for today inside the local shift window', () => {
    const duringShift = new Date('2026-12-22T17:00:00.000Z'); // 10:00 America/Denver
    const afterShift = new Date('2026-12-23T03:00:00.000Z'); // 20:00 America/Denver
    const onNow = resolveEmployeeDay({
      date: tuesday,
      timezone: 'America/Denver',
      weeklyPattern: weekly,
      now: duringShift,
    });
    const later = resolveEmployeeDay({
      date: tuesday,
      timezone: 'America/Denver',
      weeklyPattern: weekly,
      now: afterShift,
    });
    expect(onNow.isOnShiftNow).toBe(true);
    expect(later.isOnShiftNow).toBe(false);
  });
});
