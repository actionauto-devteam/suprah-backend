const mockSignIn = { crmUser: null as any, orgId: '' };
jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    req.crmUser = mockSignIn.crmUser;
    req.orgId = mockSignIn.orgId;
    next();
  },
}));
jest.mock('../../src/utils/safeNotification', () => ({
  safeCreateNotification: jest.fn(async () => null),
  notifyUsers: jest.fn(),
  notifyOrgAdmins: jest.fn(),
}));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import CrmUser from '../../src/models/CrmUser.model';
import Department from '../../src/models/Department.model';
import EmployeeShiftSchedule from '../../src/models/EmployeeShiftSchedule.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import teamShiftsRoute from '../../src/routes/teamShifts.routes';
import { defaultWeekdayPattern } from '../../src/services/teamShifts/pattern';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';

const uiWeek = {
  sun: { off: true },
  mon: { off: false, startTime: '09:00', endTime: '18:00' },
  tue: { off: false, startTime: '09:00', endTime: '18:00' },
  wed: { off: false, startTime: '10:00', endTime: '19:00' },
  thu: { off: false, startTime: '09:00', endTime: '18:00' },
  fri: { off: false, startTime: '09:00', endTime: '18:00' },
  sat: { off: true },
};

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/crm/hr/shifts', teamShiftsRoute);
  server.use(errorHandler);
  return server;
}

async function makeUser(
  orgId: mongoose.Types.ObjectId,
  role: 'admin' | 'manager' | 'employee',
  label: string,
  extras: Record<string, unknown> = {},
) {
  const slug = `${label.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  return CrmUser.create({
    organizationId: orgId,
    fullName: label,
    username: slug,
    email: `${slug}@example.test`,
    password: 'password12',
    role,
    isActive: true,
    ...extras,
  });
}

function signIn(user: any) {
  mockSignIn.crmUser = user;
  mockSignIn.orgId = String(user.organizationId);
}

describe('team shifts weekly schedule UI contract', () => {
  const orgId = new mongoose.Types.ObjectId();
  let manager: any;
  let employeeA: any;
  let employeeB: any;
  let department: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    manager = await makeUser(orgId, 'manager', 'Shift Manager');
    department = await Department.create({
      organizationId: orgId,
      key: 'OpsTeam',
      label: 'Ops Team',
      isActive: true,
    });
    employeeA = await makeUser(orgId, 'employee', 'Staff One', { department: 'OpsTeam' });
    employeeB = await makeUser(orgId, 'employee', 'Staff Two', { department: 'OpsTeam' });
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      Department.deleteMany({ organizationId: orgId }),
      EmployeeShiftSchedule.deleteMany({ dealershipId: orgId }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('accepts the live UI weekly payload on PUT and stores the canonical pattern', async () => {
    signIn(manager);
    const saved = await request(app()).put(`/api/crm/hr/shifts/schedules/${employeeA._id}`).send({
      weekly: uiWeek,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.schedule.weeklyPattern['3']).toEqual({
      status: 'on_shift',
      startTime: '10:00',
      endTime: '19:00',
    });
    expect(saved.body.schedule.weekly.wed).toEqual({
      off: false,
      startTime: '10:00',
      endTime: '19:00',
    });

    const stored = await EmployeeShiftSchedule.findOne({ dealershipId: orgId, userId: employeeA._id }).lean();
    expect(stored?.weeklyPattern?.['0']?.status).toBe('day_off');
    expect(stored?.weeklyPattern?.['3']?.startTime).toBe('10:00');
  });

  it('accepts the live UI weekly payload on bulk POST for selected employees', async () => {
    signIn(manager);
    const bulk = await request(app()).post('/api/crm/hr/shifts/schedules/bulk').send({
      userIds: [String(employeeA._id), String(employeeB._id)],
      weekly: uiWeek,
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.updated).toBe(2);
    expect(bulk.body.weeklyPattern['1'].status).toBe('on_shift');
    expect(bulk.body.weekly.sun.off).toBe(true);

    const listed = await request(app()).get('/api/crm/hr/shifts/schedules');
    expect(listed.status).toBe(200);
    const row = listed.body.employees.find((item: any) => item.userId === String(employeeB._id));
    expect(row.weekly.mon).toEqual({ off: false, startTime: '09:00', endTime: '18:00' });
    expect(row.weeklyPattern['6'].status).toBe('day_off');
  });

  it('applies a bulk weekly schedule to a department when the UI omits userIds', async () => {
    signIn(manager);
    const bulk = await request(app()).post('/api/crm/hr/shifts/schedules/bulk').send({
      departmentId: String(department._id),
      weekly: uiWeek,
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.updated).toBe(2);
    expect(bulk.body.userIds.sort()).toEqual([String(employeeA._id), String(employeeB._id)].sort());
  });

  it('still accepts the canonical weeklyPattern contract', async () => {
    signIn(manager);
    const saved = await request(app()).put(`/api/crm/hr/shifts/schedules/${employeeA._id}`).send({
      weeklyPattern: defaultWeekdayPattern(),
    });
    expect(saved.status).toBe(200);
    expect(saved.body.schedule.weeklyPattern['1'].startTime).toBe('09:00');
  });

  it('rejects payloads that omit both weekly and weeklyPattern', async () => {
    signIn(manager);
    const missing = await request(app()).put(`/api/crm/hr/shifts/schedules/${employeeA._id}`).send({});
    expect(missing.status).toBe(400);
    expect(missing.body.message).toBe('weeklyPattern must be an object keyed by day of week 0 through 6.');

    const invalid = await request(app()).post('/api/crm/hr/shifts/schedules/bulk').send({
      userIds: [String(employeeA._id)],
      weekly: [{ off: true }],
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.message).toBe('weeklyPattern must be an object keyed by day of week 0 through 6.');
  });
});
