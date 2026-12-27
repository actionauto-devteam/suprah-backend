jest.mock('../src/services/googleCalendar.service', () => ({
  __esModule: true,
  default: {
    syncAppointmentToGoogleCalendar: jest.fn().mockResolvedValue(undefined),
    deleteFromGoogleCalendar: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
}));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import CrmUser from '../src/models/CrmUser.model';
import Appointment from '../src/models/Appointment.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import crmCalendarRoutes from '../src/routes/crmCalendar.routes';
import { getPayPeriodBounds } from '../src/utils/payPeriod';

const app = express();
app.use(express.json());
app.use('/api/crm/calendar', crmCalendarRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const staffCrm = new mongoose.Types.ObjectId();
const staffUser = new mongoose.Types.ObjectId();
const leadId = new mongoose.Types.ObjectId();
const vehicleA = new mongoose.Types.ObjectId();
const vehicleB = new mongoose.Types.ObjectId();
const MINUTE_MS = 60 * 1000;

/**
 * Upcoming counts require startTime >= now, and period=pay_period only returns
 * visits inside the current America/Denver 1st–15th or 16th–EOM window.
 * Keep SLOT and LATER in different minutes so the two-time case stays distinct.
 */
function futureSlotsInCurrentPayPeriod(now: Date = new Date()): { slot: Date; later: Date } {
  const { periodEnd } = getPayPeriodBounds(now);
  const preferredSlot = Math.ceil((now.getTime() + 10 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS;
  const preferredLater = preferredSlot + 90 * MINUTE_MS;
  if (preferredLater < periodEnd.getTime()) {
    return { slot: new Date(preferredSlot), later: new Date(preferredLater) };
  }

  const lastMinuteStart = Math.floor((periodEnd.getTime() - 1) / MINUTE_MS) * MINUTE_MS;
  let laterMs = lastMinuteStart;
  let slotMs = laterMs - MINUTE_MS;
  if (slotMs <= now.getTime()) {
    slotMs = Math.min(lastMinuteStart, Math.ceil((now.getTime() + 1) / MINUTE_MS) * MINUTE_MS);
    laterMs = Math.min(lastMinuteStart, slotMs + MINUTE_MS);
  }
  return { slot: new Date(slotMs), later: new Date(laterMs) };
}

const { slot: SLOT, later: LATER } = futureSlotsInCurrentPayPeriod();
let token = '';

const customer = {
  isCustomerBooking: true,
  firstName: 'Pat',
  lastName: 'Lee',
  email: 'pat.lee.upcoming@example.com',
  phone: '+18015550199',
};

async function insertAppointment(extra: Record<string, unknown>) {
  const _id = new mongoose.Types.ObjectId();
  const createdAt = (extra.createdAt as Date) || new Date('2026-12-20T16:00:00.000Z');
  await Appointment.collection.insertOne({
    _id,
    organizationId: ORG,
    title: 'Visit',
    type: 'test-drive',
    status: 'scheduled',
    entryType: 'appointment',
    startTime: SLOT,
    endTime: new Date(SLOT.getTime() + 30 * 60 * 1000),
    createdBy: staffCrm,
    createdByModel: 'CrmUser',
    participants: [staffCrm],
    participantModel: 'CrmUser',
    salesperson: { userId: staffUser, crmUserId: staffCrm, name: 'Riley Rep' },
    customerBooking: customer,
    createdAt,
    updatedAt: createdAt,
    ...extra,
  } as any);
  return _id;
}

async function listUpcoming() {
  const response = await request(app)
    .get('/api/crm/calendar/appointments')
    .query({ staff: 'all', period: 'pay_period' })
    .set({ Authorization: `Bearer ${token}` });
  expect(response.status).toBe(200);
  return response.body as {
    data: Array<{ _id: string; vehicleId?: string; leadId?: string; notes?: string; startTime: string }>;
    counts: { duplicatesDropped: number; upcoming: number; total: number };
  };
}

describe('Real-DB: Upcoming appointment read-side dedup (local MongoDB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) {
      throw new Error('Local test DB only');
    }
    await Organization.collection.insertOne({ _id: orgId, name: 'Upcoming Motors', slug: `upcoming-${orgId}`, status: 'active', metadata: {} } as any);
    await CrmUser.collection.insertOne({
      _id: staffCrm,
      organizationId: orgId,
      fullName: 'Riley Rep',
      username: `riley-${staffCrm}`,
      email: `riley-${staffCrm}@example.com`,
      role: 'admin',
      isActive: true,
      password: 'x',
    } as any);
    token = generateCrmToken(String(staffCrm));
  });

  afterEach(async () => {
    await Appointment.collection.deleteMany({ organizationId: ORG });
  });

  afterAll(async () => {
    await Promise.all([
      Organization.collection.deleteMany({ _id: orgId }),
      CrmUser.collection.deleteMany({ organizationId: orgId }),
      Appointment.collection.deleteMany({ organizationId: ORG }),
    ]);
  });

  it('collapses the same customer, time, and staff when only one copy has a vehicle', async () => {
    const withVehicle = await insertAppointment({
      leadId,
      vehicleId: vehicleA,
      createdAt: new Date('2026-12-20T18:00:00.000Z'),
    });
    await insertAppointment({
      createdAt: new Date('2026-12-20T16:00:00.000Z'),
      notes: 'Customer asked for a quieter bay',
      customerBooking: customer,
    });

    const body = await listUpcoming();
    const upcoming = body.data.filter((row) => new Date(row.startTime).getTime() === SLOT.getTime());
    expect(upcoming).toHaveLength(1);
    expect(String(upcoming[0]._id)).toBe(String(withVehicle));
    expect(String(upcoming[0].vehicleId)).toBe(String(vehicleA));
    expect(upcoming[0].notes).toBe('Customer asked for a quieter bay');
    expect(body.counts.duplicatesDropped).toBe(1);
    expect(body.counts.upcoming).toBe(1);

    const stored = await Appointment.collection.find({ organizationId: ORG }).toArray();
    expect(stored).toHaveLength(2);
  });

  it('keeps two different vehicles for the same customer, time, and staff', async () => {
    await insertAppointment({ leadId, vehicleId: vehicleA });
    await insertAppointment({ leadId, vehicleId: vehicleB, createdAt: new Date('2026-12-20T17:00:00.000Z') });

    const body = await listUpcoming();
    const upcoming = body.data.filter((row) => new Date(row.startTime).getTime() === SLOT.getTime());
    expect(upcoming).toHaveLength(2);
    expect(new Set(upcoming.map((row) => String(row.vehicleId)))).toEqual(new Set([String(vehicleA), String(vehicleB)]));
    expect(body.counts.duplicatesDropped).toBe(0);
    expect(body.counts.upcoming).toBe(2);
  });

  it('keeps the same customer and staff at two different times', async () => {
    await insertAppointment({ leadId, vehicleId: vehicleA });
    await insertAppointment({
      leadId,
      vehicleId: vehicleA,
      startTime: LATER,
      endTime: new Date(LATER.getTime() + 30 * 60 * 1000),
    });

    const body = await listUpcoming();
    expect(body.data).toHaveLength(2);
    expect(body.counts.duplicatesDropped).toBe(0);
    expect(body.counts.upcoming).toBe(2);
  });
});
