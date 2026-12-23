import { dcStatusToSuprah, suprahStatusToDc } from '../../src/services/dealersCloudApptSync/statusMap';
import { dcLocalToUtc, denverOffsetLabel, utcToDcLocal } from '../../src/services/dealersCloudApptSync/timezone';
import { hashSyncedFields } from '../../src/services/dealersCloudApptSync/hash';
import { parseStaffMap } from '../../src/services/dealersCloudApptSync/staffMap';
import { snapshotFromRawDc } from '../../src/services/dealersCloudApptSync/normalize';

describe('DealersCloud appointment status and timezone mapping', () => {
  test('maps DC outcome ids onto Suprah statuses', () => {
    expect(dcStatusToSuprah('7')).toBe('scheduled');
    expect(dcStatusToSuprah('30')).toBe('confirmed');
    expect(dcStatusToSuprah('8')).toBe('completed');
    expect(dcStatusToSuprah('12')).toBe('no-show');
    expect(dcStatusToSuprah('28')).toBe('scheduled');
    expect(dcStatusToSuprah('')).toBe('scheduled');
  });

  test('maps Suprah statuses back to DC outcome ids', () => {
    expect(suprahStatusToDc('scheduled')).toBe('7');
    expect(suprahStatusToDc('confirmed')).toBe('30');
    expect(suprahStatusToDc('completed')).toBe('8');
    expect(suprahStatusToDc('no-show')).toBe('12');
    expect(suprahStatusToDc('scheduled', { rescheduled: true })).toBe('28');
    expect(suprahStatusToDc('cancelled')).toBe('cancelled');
  });

  test('converts America/Denver standard and daylight times to UTC', () => {
    const winter = dcLocalToUtc('01/15/2026', '10:00 AM');
    const summer = dcLocalToUtc('07/15/2026', '10:00 AM');
    expect(winter.toISOString()).toBe('2026-01-15T17:00:00.000Z');
    expect(summer.toISOString()).toBe('2026-07-15T16:00:00.000Z');
    expect(denverOffsetLabel(winter)).toBe('-07:00');
    expect(denverOffsetLabel(summer)).toBe('-06:00');
    expect(utcToDcLocal(summer).date).toBe('07/15/2026');
  });

  test('rejects the spring-forward DST gap and keeps a fall-back instant stable', () => {
    expect(() => dcLocalToUtc('03/08/2026', '2:30 AM')).toThrow(/DST gap/);
    const before = dcLocalToUtc('11/01/2026', '12:30 AM');
    const after = dcLocalToUtc('11/01/2026', '3:30 AM');
    expect(after.getTime() - before.getTime()).toBe(4 * 60 * 60 * 1000);
  });

  test('hash stays stable across equivalent field formatting', () => {
    const a = hashSyncedFields({
      title: ' Test Drive ',
      startTimeUtc: '2026-12-23T18:00:12.000Z',
      endTimeUtc: '2026-12-23T19:00:00.000Z',
      status: 'scheduled',
      location: 'Lehi',
      description: 'Bring   license',
      salespersonKey: 'ABC',
    });
    const b = hashSyncedFields({
      title: 'test drive',
      startTimeUtc: '2026-12-23T18:00:00.000Z',
      endTimeUtc: '2026-12-23T19:00:00.000Z',
      status: 'scheduled',
      location: 'lehi',
      description: 'bring license',
      salespersonKey: 'abc',
    });
    expect(a).toBe(b);
  });

  test('normalizes a raw DC row through timezone, status, and staff maps', () => {
    const snapshot = snapshotFromRawDc(
      {
        taskId: '501',
        leadId: '9001',
        attendeeId: '44',
        title: 'Visit',
        date: '12/23/2026',
        time: '11:00 AM',
        statusId: '30',
        location: 'lehi',
      },
      { '44': { dcAttendeeId: '44', userId: 'user-1', name: 'Alex Rep' } },
      { lehi: 'Lehi' },
    );
    expect(snapshot.fields.status).toBe('confirmed');
    expect(snapshot.fields.salespersonKey).toBe('user-1');
    expect(snapshot.fields.location).toBe('Lehi');
    expect(snapshot.fields.startTimeUtc).toBe('2026-12-23T18:00:00.000Z');
  });

  test('parses a staff map without embedding secrets', () => {
    const map = parseStaffMap('{"44":{"userId":"user-1","name":"Alex Rep"}}');
    expect(map['44'].userId).toBe('user-1');
  });
});
