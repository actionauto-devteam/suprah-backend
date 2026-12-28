const appointmentFind = jest.fn();
const appointmentFindOne = jest.fn();
const appointmentFindOneAndUpdate = jest.fn();
const appointmentCount = jest.fn();
const sendBookedText = jest.fn();
const sendStaffCancelText = jest.fn();
const sendAutomatedSms = jest.fn();
const sendAppointmentUpdate = jest.fn();
const sendAppointmentCancellation = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({
  __esModule: true,
  default: {
    find: appointmentFind,
    findOne: appointmentFindOne,
    findOneAndUpdate: appointmentFindOneAndUpdate,
    countDocuments: appointmentCount,
  },
}));
jest.mock('../../src/services/googleCalendar.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/appointment.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/appointmentTexts.service', () => ({ sendBookedText, sendStaffCancelText }));
jest.mock('../../src/services/appointmentHistory.service', () => ({
  appointmentSnapshot: jest.fn(() => ({})),
  diffAppointment: jest.fn(() => []),
  recordAppointmentHistory: jest.fn(),
}));
jest.mock('../../src/services/appointmentPlace.service', () => ({ refreshAppointmentMeetRoom: jest.fn() }));
jest.mock('../../src/services/appointmentAccess.service', () => ({
  appointmentListFilter: jest.fn(),
  assertMayChangeAppointment: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn(), emitToUser: jest.fn() }));
jest.mock('../../src/services/communication.service', () => ({ sendAutomatedSms }));
jest.mock('../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendAppointmentUpdate, sendAppointmentCancellation },
}));

import { crmCalendarController } from '../../src/controllers/crmCalendar.controller';

function callStatus(body: Record<string, unknown>) {
  return new Promise<any>((resolve, reject) => {
    const req: any = {
      crmUser: { _id: 'staff-1', organizationId: 'org-1', fullName: 'Sam' },
      params: { id: 'apt-1' },
      body,
    };
    const res: any = { json: resolve };
    crmCalendarController.updateStatus(req, res, reject);
  });
}

describe('CRM status close of a past appointment', () => {
  const past = {
    _id: 'apt-1',
    organizationId: 'org-1',
    status: 'scheduled',
    startTime: new Date('2026-12-01T18:00:00.000Z'),
    customerBooking: { isCustomerBooking: true, phone: '+18015550142', email: 'alex@example.com' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    appointmentFindOne.mockResolvedValue(past);
    appointmentFindOneAndUpdate.mockResolvedValue({ ...past, status: 'completed', customerMessagesOff: true });
  });

  it.each(['completed', 'cancelled', 'no-show'])('marks %s with customer messages off and sends nothing', async (status) => {
    appointmentFindOneAndUpdate.mockResolvedValue({ ...past, status, customerMessagesOff: true });
    const body = await callStatus({ status });
    expect(body.success).toBe(true);
    expect(appointmentFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'apt-1', organizationId: 'org-1', status: 'scheduled' },
      expect.objectContaining({
        $set: expect.objectContaining({ status, customerMessagesOff: true }),
      }),
      { new: true },
    );
    expect(sendBookedText).not.toHaveBeenCalled();
    expect(sendStaffCancelText).not.toHaveBeenCalled();
    expect(sendAutomatedSms).not.toHaveBeenCalled();
    expect(sendAppointmentUpdate).not.toHaveBeenCalled();
    expect(sendAppointmentCancellation).not.toHaveBeenCalled();
  });

  it('lets staff force a silent close even on a same-day visit', async () => {
    appointmentFindOne.mockResolvedValue({ ...past, startTime: new Date() });
    await callStatus({ status: 'completed', customerMessagesOff: true });
    expect(appointmentFindOneAndUpdate.mock.calls[0][1].$set.customerMessagesOff).toBe(true);
    expect(sendAutomatedSms).not.toHaveBeenCalled();
  });
});
