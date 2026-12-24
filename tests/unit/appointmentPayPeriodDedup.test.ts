import { getPayPeriodBounds } from '../../src/utils/payPeriod';
import { getCompanyDayRange, toCompanyDateStr } from '../../src/utils/companyTimezone';
import {
  applyAppointmentPeriod,
  currentPayPeriodBounds,
  lastPayPeriodBounds,
  resolveAppointmentPeriod,
} from '../../src/services/appointmentPeriod';
import {
  appointmentDedupKey,
  dedupeAppointments,
  groupDuplicateAppointments,
  summarizeAppointmentCounts,
} from '../../src/services/appointmentDedup';
import { isPastAppointmentDay, shouldSilencePastClose } from '../../src/services/appointmentSilentClose';

describe('appointment pay-period windows in America/Denver', () => {
  it('uses the 1st–15th and 16th–end of month from the existing pay-period helper', () => {
    const firstHalf = resolveAppointmentPeriod({}, new Date('2026-12-10T18:00:00.000Z'));
    expect(firstHalf.key).toBe('pay_period');
    expect(firstHalf.from).toBe('2026-12-01');
    expect(firstHalf.to).toBe('2026-12-15');
    expect(firstHalf.start?.toISOString()).toBe(getPayPeriodBounds(new Date('2026-12-10T18:00:00.000Z')).periodStart.toISOString());
    expect(firstHalf.end?.toISOString()).toBe(getPayPeriodBounds(new Date('2026-12-10T18:00:00.000Z')).periodEnd.toISOString());

    const secondHalf = resolveAppointmentPeriod({ period: 'pay_period' }, new Date('2026-12-24T18:00:00.000Z'));
    expect(secondHalf.from).toBe('2026-12-16');
    expect(secondHalf.to).toBe('2026-12-31');
  });

  it('rolls the period on the 1st and 16th in America/Denver, including UTC midnight edges', () => {
    const stillDec15 = resolveAppointmentPeriod({}, new Date('2026-12-16T06:30:00.000Z'));
    expect(stillDec15.from).toBe('2026-12-01');
    expect(stillDec15.to).toBe('2026-12-15');

    const dec16 = resolveAppointmentPeriod({}, new Date('2026-12-16T07:30:00.000Z'));
    expect(dec16.from).toBe('2026-12-16');
    expect(dec16.to).toBe('2026-12-31');

    const jan1 = resolveAppointmentPeriod({}, new Date('2027-01-01T18:00:00.000Z'));
    expect(jan1.from).toBe('2027-01-01');
    expect(jan1.to).toBe('2027-01-15');

    const lastOnJan1 = resolveAppointmentPeriod({ period: 'last_pay_period' }, new Date('2027-01-01T18:00:00.000Z'));
    expect(lastOnJan1.from).toBe('2026-12-16');
    expect(lastOnJan1.to).toBe('2026-12-31');
  });

  it('covers February month-end and leap years', () => {
    const feb2026 = resolveAppointmentPeriod({}, new Date('2026-02-20T18:00:00.000Z'));
    expect(feb2026.from).toBe('2026-02-16');
    expect(feb2026.to).toBe('2026-02-28');

    const feb2024 = resolveAppointmentPeriod({}, new Date('2024-02-20T18:00:00.000Z'));
    expect(feb2024.to).toBe('2024-02-29');
  });

  it('keeps Denver midnight across the March and November DST changes', () => {
    const march = resolveAppointmentPeriod({}, new Date('2026-03-10T18:00:00.000Z'));
    expect(march.start?.toISOString()).toBe(getCompanyDayRange('2026-03-01').start.toISOString());
    expect(march.end?.toISOString()).toBe(getCompanyDayRange('2026-03-16').start.toISOString());

    const november = resolveAppointmentPeriod({}, new Date('2026-11-20T18:00:00.000Z'));
    expect(november.start?.toISOString()).toBe(getCompanyDayRange('2026-11-16').start.toISOString());
    expect(november.end?.toISOString()).toBe(getCompanyDayRange('2026-12-01').start.toISOString());
  });

  it('lets startDate/endDate, from/to, and period=all override the default window', () => {
    const instant = resolveAppointmentPeriod({ startDate: '2026-12-12T07:00:00.000Z' }, new Date('2026-12-24T18:00:00.000Z'));
    expect(instant.key).toBe('instant');
    expect(instant.start?.toISOString()).toBe('2026-12-12T07:00:00.000Z');

    const custom = resolveAppointmentPeriod({ from: '2026-11-01', to: '2026-11-30' });
    expect(custom.key).toBe('custom');
    expect(custom.start?.toISOString()).toBe(getCompanyDayRange('2026-11-01').start.toISOString());
    expect(custom.end?.toISOString()).toBe(getCompanyDayRange('2026-11-30').end.toISOString());

    const all = resolveAppointmentPeriod({ period: 'all' });
    expect(all.key).toBe('all');
    expect(all.start).toBeNull();

    const filter: Record<string, unknown> = { organizationId: 'org' };
    applyAppointmentPeriod(filter, { period: 'all' });
    expect(filter.startTime).toBeUndefined();
  });

  it('reuses getPayPeriodBounds for the current and previous windows', () => {
    const now = new Date('2026-12-24T18:00:00.000Z');
    expect(currentPayPeriodBounds(now)).toEqual(getPayPeriodBounds(now));
    expect(toCompanyDateStr(lastPayPeriodBounds(now).periodStart)).toBe('2026-12-01');
  });
});

describe('appointment deduplication', () => {
  const start = new Date('2026-12-20T18:00:00.000Z');

  it('treats the same lead at the same start minute as one visit', () => {
    const a = { _id: '1', leadId: 'lead-1', startTime: start, createdAt: new Date('2026-12-18T10:00:00.000Z'), status: 'scheduled', customerBooking: { isCustomerBooking: true } };
    const b = { _id: '2', leadId: 'lead-1', startTime: new Date(start.getTime() + 20_000), createdAt: new Date('2026-12-18T11:00:00.000Z'), status: 'scheduled', customerBooking: { isCustomerBooking: true } };
    expect(appointmentDedupKey(a)).toBe(appointmentDedupKey(b));
    expect(dedupeAppointments([a, b]).map((row) => row._id)).toEqual(['1']);
    expect(groupDuplicateAppointments([a, b])).toEqual([{ key: appointmentDedupKey(a), ids: ['1', '2'], count: 2 }]);
  });

  it('keeps two salespeople for the same customer at the same time', () => {
    const alpha = { _id: '1', leadId: 'lead-1', startTime: start, salesperson: { userId: 'rep-a' }, status: 'scheduled', customerBooking: { isCustomerBooking: true } };
    const bravo = { _id: '2', leadId: 'lead-1', startTime: start, salesperson: { userId: 'rep-b' }, status: 'scheduled', customerBooking: { isCustomerBooking: true } };
    expect(appointmentDedupKey(alpha)).not.toBe(appointmentDedupKey(bravo));
    expect(dedupeAppointments([alpha, bravo])).toHaveLength(2);
  });

  it('does not collapse two different customers, or staff events with no customer identity', () => {
    const alex = { _id: '1', startTime: start, customerBooking: { isCustomerBooking: true, email: 'alex@example.com' } };
    const sam = { _id: '2', startTime: start, customerBooking: { isCustomerBooking: true, email: 'sam@example.com' } };
    const meetingA = { _id: '3', startTime: start, leadId: 'lead-1' };
    const meetingB = { _id: '4', startTime: start, leadId: 'lead-1' };
    expect(dedupeAppointments([alex, sam, meetingA, meetingB])).toHaveLength(4);
  });

  it('collapses a vehicle-attached booking with a vehicle-less copy of the same visit', () => {
    const staff = { userId: 'rep-a' };
    const withVehicle = {
      _id: 'with-car',
      leadId: 'lead-1',
      startTime: start,
      createdAt: new Date('2026-12-18T12:00:00.000Z'),
      status: 'scheduled',
      salesperson: staff,
      vehicleId: 'veh-1',
      customerBooking: { isCustomerBooking: true, email: 'pat@example.com', phone: '8015550100' },
    };
    const withoutVehicle = {
      _id: 'no-car',
      startTime: start,
      createdAt: new Date('2026-12-18T10:00:00.000Z'),
      status: 'scheduled',
      salesperson: staff,
      notes: 'Ask for Pat at the desk',
      customerBooking: { isCustomerBooking: true, email: 'pat@example.com', phone: '8015550100' },
    };
    const visible = dedupeAppointments([withoutVehicle, withVehicle]);
    expect(visible).toHaveLength(1);
    expect(visible[0]._id).toBe('with-car');
    expect(visible[0].vehicleId).toBe('veh-1');
    expect(visible[0].notes).toBe('Ask for Pat at the desk');
    expect(summarizeAppointmentCounts([withoutVehicle, withVehicle], new Date('2026-12-18T17:00:00.000Z'))).toMatchObject({
      total: 1,
      upcoming: 1,
      duplicatesDropped: 1,
    });
  });

  it('keeps two different vehicles for the same customer, time, and staff', () => {
    const staff = { userId: 'rep-a' };
    const civic = {
      _id: 'civic',
      leadId: 'lead-1',
      startTime: start,
      status: 'scheduled',
      salesperson: staff,
      vehicleId: 'veh-civic',
      customerBooking: { isCustomerBooking: true, email: 'pat@example.com' },
    };
    const accord = {
      _id: 'accord',
      leadId: 'lead-1',
      startTime: start,
      status: 'scheduled',
      salesperson: staff,
      vehicleId: 'veh-accord',
      customerBooking: { isCustomerBooking: true, email: 'pat@example.com' },
    };
    expect(dedupeAppointments([civic, accord]).map((row) => row._id).sort()).toEqual(['accord', 'civic']);
  });

  it('keeps the same customer at two different start times', () => {
    const morning = {
      _id: 'am',
      leadId: 'lead-1',
      startTime: start,
      status: 'scheduled',
      salesperson: { userId: 'rep-a' },
      customerBooking: { isCustomerBooking: true, email: 'pat@example.com' },
    };
    const afternoon = {
      ...morning,
      _id: 'pm',
      startTime: new Date(start.getTime() + 60 * 60 * 1000),
    };
    expect(dedupeAppointments([morning, afternoon])).toHaveLength(2);
  });

  it('drops duplicates from totals and keeps open, upcoming, and completed separate', () => {
    const now = new Date('2026-12-20T17:00:00.000Z');
    const rows = [
      { _id: '1', leadId: 'lead-1', startTime: new Date('2026-12-20T18:00:00.000Z'), status: 'scheduled', createdAt: new Date('2026-12-19'), customerBooking: { isCustomerBooking: true } },
      { _id: '2', leadId: 'lead-1', startTime: new Date('2026-12-20T18:00:00.000Z'), status: 'scheduled', createdAt: new Date('2026-12-19T01:00:00.000Z'), customerBooking: { isCustomerBooking: true } },
      { _id: '3', leadId: 'lead-2', startTime: new Date('2026-12-19T18:00:00.000Z'), status: 'completed', customerBooking: { isCustomerBooking: true } },
      { _id: '4', leadId: 'lead-3', startTime: new Date('2026-12-18T18:00:00.000Z'), status: 'no-show', customerBooking: { isCustomerBooking: true } },
      { _id: '5', leadId: 'lead-4', startTime: new Date('2026-12-21T18:00:00.000Z'), status: 'confirmed', customerBooking: { isCustomerBooking: true } },
    ];
    expect(summarizeAppointmentCounts(rows, now)).toEqual({
      total: 4,
      open: 2,
      upcoming: 2,
      completed: 1,
      cancelled: 0,
      noShow: 1,
      pastOpen: 0,
      duplicatesDropped: 1,
    });
  });
});

describe('silent close of past appointments', () => {
  const now = new Date('2026-12-24T18:00:00.000Z');

  it('treats a visit from a previous Denver day as past', () => {
    expect(isPastAppointmentDay('2026-12-23T18:00:00.000Z', now)).toBe(true);
    expect(isPastAppointmentDay('2026-12-24T16:00:00.000Z', now)).toBe(false);
    expect(isPastAppointmentDay('2026-12-25T18:00:00.000Z', now)).toBe(false);
  });

  it('silences completed, cancelled, and no-show only for past visits', () => {
    expect(shouldSilencePastClose('2026-12-20T18:00:00.000Z', 'completed', now)).toBe(true);
    expect(shouldSilencePastClose('2026-12-20T18:00:00.000Z', 'cancelled', now)).toBe(true);
    expect(shouldSilencePastClose('2026-12-20T18:00:00.000Z', 'no-show', now)).toBe(true);
    expect(shouldSilencePastClose('2026-12-20T18:00:00.000Z', 'scheduled', now)).toBe(false);
    expect(shouldSilencePastClose('2026-12-24T16:00:00.000Z', 'completed', now)).toBe(false);
  });
});
