const mockSendSms = jest.fn().mockResolvedValue({ id: 'msg-p93' });

jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550000',
  sendSms: mockSendSms,
}));
jest.mock('../src/services/googleCalendar.service', () => ({
  __esModule: true,
  default: {
    syncAppointmentToGoogleCalendar: jest.fn().mockResolvedValue(undefined),
    deleteFromGoogleCalendar: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../src/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue(true) }),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/utils/safeNotification', () => ({
  notifyOrgAdmins: jest.fn().mockResolvedValue(undefined),
  notifyUsers: jest.fn().mockResolvedValue(undefined),
  safeCreateNotification: jest.fn().mockResolvedValue(undefined),
}));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import UserActivity from '../src/models/UserActivity.model';
import appointmentService from '../src/services/appointment.service';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ids = {
  staffUser: new mongoose.Types.ObjectId(),
  staffCrm: new mongoose.Types.ObjectId(),
};
let leadId: mongoose.Types.ObjectId;

function daysAhead(days: number, hour: number, minute = 0) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  date.setUTCHours(hour, minute, 0, 0);
  return date;
}

async function cleanup() {
  await Promise.all([
    Organization.collection.deleteMany({ _id: orgId }),
    User.collection.deleteMany({ organizationId: orgId }),
    CrmUser.collection.deleteMany({ organizationId: orgId }),
    Lead.collection.deleteMany({ organizationId: orgId }),
    Appointment.collection.deleteMany({ organizationId: ORG }),
    UserActivity.collection.deleteMany({ organizationId: { $in: [orgId, ORG] } }),
  ]);
}

async function missedVisit(hour: number, followUp: Record<string, unknown> = {}) {
  const created: any = await appointmentService.createAppointment(String(ids.staffCrm), ORG, {
    title: 'Test Drive - 2021 Jeep Gladiator',
    startTime: daysAhead(1, hour),
    endTime: daysAhead(1, hour, 30),
    type: 'test-drive',
    entryType: 'appointment',
    participants: [],
    customerBooking: { isCustomerBooking: true, firstName: 'Dana', lastName: 'Cole', email: `dana-${hour}-${ORG}@example.com`, phone: '+18015557731' },
    leadId: String(leadId),
  } as any);
  await Appointment.collection.updateOne(
    { _id: created._id },
    {
      $set: {
        startTime: daysAhead(-1, hour),
        endTime: daysAhead(-1, hour, 30),
        status: 'no-show',
        statusHistory: [{ from: 'scheduled', to: 'no-show', changedAt: new Date(), changedBy: String(ids.staffCrm) }],
        ...followUp,
      },
    },
  );
  return String(created._id);
}

describe('Real-DB: moving a no-show appointment (local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await cleanup();
    await Organization.collection.insertOne({ _id: orgId, name: 'No Show Motors', slug: `p93-${orgId}`, status: 'active', metadata: {} } as any);
    await User.collection.insertOne({ _id: ids.staffUser, organizationId: orgId, name: 'Sam Staff', email: `sam-${ORG}@example.com`, role: 'employee', isActive: true, password: 'x' } as any);
    await CrmUser.collection.insertOne({ _id: ids.staffCrm, organizationId: orgId, fullName: 'Sam Staff', username: `u-${ids.staffCrm}`, email: `sam-${ORG}@example.com`, role: 'employee', isActive: true, password: 'x' } as any);
    const lead = await Lead.collection.insertOne({ organizationId: orgId, createdBy: ids.staffUser, firstName: 'Dana', lastName: 'Cole', phone: '+18015557731', status: 'Appointment Set', source: 'Website' } as any);
    leadId = lead.insertedId as mongoose.Types.ObjectId;
  });

  afterAll(async () => {
    await cleanup();
  });

  beforeEach(() => {
    mockSendSms.mockClear();
  });

  it('puts a no-show back on the schedule when it is moved to a new time', async () => {
    const id = await missedVisit(15, {
      noShowFollowUpStatus: 'failed',
      noShowFollowUpAttemptCount: 2,
      noShowFollowUpLastAttemptAt: new Date(),
      noShowFollowUpNextRetryAt: new Date(Date.now() + 60_000),
      noShowFollowUpFailureReason: 'Telnyx timeout',
    });
    await appointmentService.updateAppointment(id, ORG, String(ids.staffCrm), { startTime: daysAhead(2, 17), endTime: daysAhead(2, 17, 30) } as any);
    const moved: any = await Appointment.findById(id).lean();
    expect(moved.status).toBe('scheduled');
    expect(moved.statusHistory[moved.statusHistory.length - 1]).toMatchObject({ from: 'no-show', to: 'scheduled', changedBy: String(ids.staffCrm) });
    expect(moved.noShowFollowUpStatus).toBeUndefined();
    expect(moved.noShowFollowUpAttemptCount).toBeUndefined();
    expect(moved.noShowFollowUpNextRetryAt).toBeUndefined();
    expect(moved.noShowFollowUpFailureReason).toBeUndefined();
    expect(moved.changeHistory[moved.changeHistory.length - 1].changes).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'status' })]));
  });

  it('also resets it when the edit form sends the unchanged No-show status with the new time', async () => {
    const id = await missedVisit(16, { noShowFollowUpSentAt: new Date(), noShowFollowUpStatus: 'sent' });
    await appointmentService.updateAppointment(id, ORG, String(ids.staffCrm), { status: 'no-show', startTime: daysAhead(3, 17), endTime: daysAhead(3, 17, 30) } as any);
    const moved: any = await Appointment.findById(id).lean();
    expect(moved.status).toBe('scheduled');
    expect(moved.noShowFollowUpSentAt).toBeUndefined();
    expect(moved.noShowFollowUpStatus).toBeUndefined();
    expect(moved.statusHistory.filter((entry: any) => entry.to === 'scheduled')).toHaveLength(1);
  });

  it('keeps the status someone picks in the same edit', async () => {
    const id = await missedVisit(18);
    await appointmentService.updateAppointment(id, ORG, String(ids.staffCrm), { status: 'confirmed', startTime: daysAhead(4, 17), endTime: daysAhead(4, 17, 30) } as any);
    const moved: any = await Appointment.findById(id).lean();
    expect(moved.status).toBe('confirmed');
    const last = moved.statusHistory.slice(-1)[0];
    expect(last).toMatchObject({ from: 'no-show', to: 'confirmed' });
    expect(moved.statusHistory.filter((entry: any) => entry.from === 'no-show')).toHaveLength(1);
  });

  it('leaves a no-show alone when only other details change', async () => {
    const id = await missedVisit(19, { noShowFollowUpSentAt: new Date(), noShowFollowUpStatus: 'sent' });
    await appointmentService.updateAppointment(id, ORG, String(ids.staffCrm), { type: 'phone' } as any);
    const kept: any = await Appointment.findById(id).lean();
    expect(kept.status).toBe('no-show');
    expect(kept.noShowFollowUpStatus).toBe('sent');
    expect(kept.statusHistory).toHaveLength(1);
  });

  it('does not touch the status of a normal appointment that is moved', async () => {
    const created: any = await appointmentService.createAppointment(String(ids.staffCrm), ORG, {
      title: 'Walk-around',
      startTime: daysAhead(5, 16),
      endTime: daysAhead(5, 16, 30),
      type: 'in-person',
      entryType: 'appointment',
      participants: [],
      customerBooking: { isCustomerBooking: true, firstName: 'Dana', lastName: 'Cole', email: `dana-walk-${ORG}@example.com`, phone: '+18015557731' },
      leadId: String(leadId),
    } as any);
    await appointmentService.updateAppointment(String(created._id), ORG, String(ids.staffCrm), { startTime: daysAhead(6, 16), endTime: daysAhead(6, 16, 30) } as any);
    const moved: any = await Appointment.findById(created._id).lean();
    expect(moved.status).toBe('scheduled');
    expect(moved.statusHistory || []).toHaveLength(0);
  });
});
