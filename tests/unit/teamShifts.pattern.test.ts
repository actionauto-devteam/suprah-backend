import { ApiError } from '../../src/utils/ApiError';
import {
  defaultWeekdayPattern,
  parseWeeklyPattern,
  toUiWeeklySchedule,
  weeklyPatternFromBody,
} from '../../src/services/teamShifts/pattern';

const uiWeek = {
  sun: { off: true },
  mon: { off: false, startTime: '09:00', endTime: '18:00' },
  tue: { off: false, startTime: '09:00', endTime: '18:00' },
  wed: { off: false, startTime: '09:00', endTime: '18:00' },
  thu: { off: false, startTime: '09:00', endTime: '18:00' },
  fri: { off: false, startTime: '09:00', endTime: '18:00' },
  sat: { off: true },
};

describe('weeklyPattern parsing', () => {
  it('keeps the canonical 0-6 status contract', () => {
    expect(parseWeeklyPattern(defaultWeekdayPattern())).toEqual(defaultWeekdayPattern());
  });

  it('accepts numeric object keys the same way JSON serialization does', () => {
    const numericKeys = {
      0: { status: 'day_off' },
      1: { status: 'on_shift', startTime: '08:00', endTime: '17:00' },
      2: { status: 'on_shift', startTime: '08:00', endTime: '17:00' },
      3: { status: 'on_shift', startTime: '08:00', endTime: '17:00' },
      4: { status: 'on_shift', startTime: '08:00', endTime: '17:00' },
      5: { status: 'on_shift', startTime: '08:00', endTime: '17:00' },
      6: { status: 'day_off' },
    };
    const parsed = parseWeeklyPattern(numericKeys);
    expect(parsed['1']).toEqual({ status: 'on_shift', startTime: '08:00', endTime: '17:00' });
    expect(parsed['0'].status).toBe('day_off');
  });

  it('normalizes the live UI weekly shape keyed by sun through sat', () => {
    const parsed = parseWeeklyPattern(uiWeek);
    expect(parsed).toEqual(defaultWeekdayPattern());
  });

  it('reads weeklyPattern first and falls back to weekly', () => {
    expect(weeklyPatternFromBody({ weeklyPattern: defaultWeekdayPattern(), weekly: uiWeek })).toEqual(defaultWeekdayPattern());
    expect(weeklyPatternFromBody({ weekly: uiWeek })).toEqual(uiWeek);
    expect(weeklyPatternFromBody({})).toBeUndefined();
  });

  it('converts a stored canonical pattern into the UI weekly shape', () => {
    expect(toUiWeeklySchedule(defaultWeekdayPattern())).toEqual({
      sun: { off: true, startTime: null, endTime: null },
      mon: { off: false, startTime: '09:00', endTime: '18:00' },
      tue: { off: false, startTime: '09:00', endTime: '18:00' },
      wed: { off: false, startTime: '09:00', endTime: '18:00' },
      thu: { off: false, startTime: '09:00', endTime: '18:00' },
      fri: { off: false, startTime: '09:00', endTime: '18:00' },
      sat: { off: true, startTime: null, endTime: null },
    });
  });

  it('still rejects missing, array, and incomplete payloads', () => {
    expect(() => parseWeeklyPattern(undefined)).toThrow(ApiError);
    expect(() => parseWeeklyPattern(undefined)).toThrow('weeklyPattern must be an object keyed by day of week 0 through 6.');
    expect(() => parseWeeklyPattern([{ status: 'day_off' }])).toThrow('weeklyPattern must be an object keyed by day of week 0 through 6.');
    expect(() => parseWeeklyPattern({ sun: { off: true } })).toThrow("weeklyPattern['1'] is required.");
    expect(() => parseWeeklyPattern({
      ...defaultWeekdayPattern(),
      '1': { status: 'vacation' },
    })).toThrow("weeklyPattern['1'].status must be on_shift or day_off.");
    expect(() => parseWeeklyPattern({
      ...uiWeek,
      mon: { off: false, startTime: '9am', endTime: '18:00' },
    })).toThrow("weeklyPattern['1'].startTime must be a HH:MM time.");
  });
});
