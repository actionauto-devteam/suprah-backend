import {
  appointmentEmailIntro,
  appointmentMessagesOff,
  customerMessagesOffFromBody,
  normalizeAppointmentType,
} from '../../src/utils/appointmentType';
import {
  buildBookedText,
  buildDayBeforeText,
  buildSoonText,
  visitLabel,
  type AppointmentTextFacts,
} from '../../src/utils/appointmentText';
import {
  buildConfirmReplyMessage,
  buildRescheduleNoticeMessage,
} from '../../src/services/communication.service';
import { fromZonedTime } from 'date-fns-tz';

const start = fromZonedTime('2026-12-10T14:00:00', 'America/Denver');
const sameDay = fromZonedTime('2026-12-10T12:00:00', 'America/Denver');

const facts = (kind: string, over: Partial<AppointmentTextFacts> = {}): AppointmentTextFacts => ({
  firstName: 'Pat',
  visit: visitLabel(kind),
  kind,
  start,
  vehicleName: '2023 Ford F-150 XLT',
  vinTail: 'A12345',
  moreVehicles: 0,
  storeName: 'Action Auto Orem',
  address: '123 State St, Orem, UT 84057',
  directionsUrl: 'https://maps.example/orem',
  repFirstName: 'Beth',
  remote: kind === 'phone' || kind === 'video' || kind === 'video-walkaround',
  ...over,
});

describe('appointment type customer messages', () => {
  test('normalizes aliases and keeps existing stored values', () => {
    expect(normalizeAppointmentType('Test Drive')).toBe('test-drive');
    expect(normalizeAppointmentType('phone call')).toBe('phone');
    expect(normalizeAppointmentType('video walk around')).toBe('video-walkaround');
    expect(normalizeAppointmentType('video')).toBe('video');
    expect(normalizeAppointmentType('in-person')).toBe('in-person');
  });

  test('test drive confirmation keeps vehicle, address, and time', () => {
    const text = buildBookedText(facts('test-drive'));
    expect(text).toContain('Test drive: Thu, Dec 10 at 2:00 PM');
    expect(text).toContain('This is an in-person test drive at the dealership.');
    expect(text).toContain('Vehicle: 2023 Ford F-150 XLT, VIN ending A12345');
    expect(text).toContain('Address: Action Auto Orem, 123 State St, Orem, UT 84057');
    expect(text).not.toMatch(/video walkaround|will call you/i);
  });

  test('phone call confirmation says the sales agent will call', () => {
    const text = buildBookedText(facts('phone'));
    expect(text).toContain('Phone call: Thu, Dec 10 at 2:00 PM');
    expect(text).toContain('Beth will call you at that time.');
    expect(text).not.toMatch(/Address:|Directions:|dealership|See you/);
  });

  test('video walkaround confirmation is a short send-videos note', () => {
    const text = buildBookedText(facts('video-walkaround'));
    expect(text).toContain('Video walkaround: Thu, Dec 10 at 2:00 PM');
    expect(text).toContain('Beth will send your video walkaround(s) at that time.');
    expect(text).not.toMatch(/Address:|Directions:|test drive|dealership|See you|come in/i);
  });

  test('reminders stay consistent with the appointment type', () => {
    expect(buildDayBeforeText(facts('test-drive'))).toContain('in-person test drive');
    expect(buildDayBeforeText(facts('phone'))).toContain('Beth will call you tomorrow');
    expect(buildSoonText(facts('video-walkaround'), sameDay)).toContain('Beth will send your video walkaround(s) today at 2:00 PM');
    expect(buildSoonText(facts('video-walkaround'), sameDay)).not.toMatch(/See you soon|Address:|test drive/i);
  });

  test('reschedule and confirm replies name the appointment type', () => {
    expect(buildRescheduleNoticeMessage('Action Auto', 'Pat', 'Fri, Dec 18 at 3:00 PM', '', 'phone', 'Beth'))
      .toBe('Hi Pat, this is Action Auto. Your phone call has been moved to Fri, Dec 18 at 3:00 PM. Beth will call you at that time. Reply STOP to opt out.');
    expect(buildRescheduleNoticeMessage('Action Auto', 'Pat', 'Fri, Dec 18 at 3:00 PM', 'Address: Lehi', 'video-walkaround', 'Beth'))
      .toBe('Hi Pat, this is Action Auto. Your video walkaround has been moved to Fri, Dec 18 at 3:00 PM. Beth will send your video walkaround(s) at that time. Reply STOP to opt out.');
    expect(buildConfirmReplyMessage('Thu, Dec 10 at 2:00 PM', 'test-drive'))
      .toBe("You're confirmed for your in-person test drive at the dealership on Thu, Dec 10 at 2:00 PM! See you then.");
    expect(buildConfirmReplyMessage('Thu, Dec 10 at 2:00 PM', 'video-walkaround', 'Beth'))
      .toBe("You're confirmed for Thu, Dec 10 at 2:00 PM. Beth will send your video walkaround(s) at that time.");
  });

  test('email intros name each sales appointment kind', () => {
    expect(appointmentEmailIntro('test-drive', 'Thursday, December 10 at 2:00 PM'))
      .toBe('This confirms your in-person test drive at the dealership on Thursday, December 10 at 2:00 PM.');
    expect(appointmentEmailIntro('phone', 'Thursday, December 10 at 2:00 PM', 'Beth'))
      .toBe('This confirms your phone call appointment. Beth will call you on Thursday, December 10 at 2:00 PM.');
    expect(appointmentEmailIntro('video-walkaround', 'Thursday, December 10 at 2:00 PM', 'Beth'))
      .toBe('This confirms your video walkaround appointment. Beth will send your video walkaround(s) on Thursday, December 10 at 2:00 PM.');
  });
});

describe('notify customer flag', () => {
  test('defaults to notify, and notifyCustomer false turns messages off', () => {
    expect(customerMessagesOffFromBody({})).toBeUndefined();
    expect(customerMessagesOffFromBody({ notifyCustomer: true })).toBe(false);
    expect(customerMessagesOffFromBody({ notifyCustomer: false })).toBe(true);
    expect(customerMessagesOffFromBody({ customerMessagesOff: true })).toBe(true);
    expect(appointmentMessagesOff({})).toBe(false);
    expect(appointmentMessagesOff({ customerMessagesOff: true })).toBe(true);
    expect(appointmentMessagesOff({ notifyCustomer: false })).toBe(true);
  });
});
