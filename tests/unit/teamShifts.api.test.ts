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
import EmployeeShiftOverride from '../../src/models/EmployeeShiftOverride.model';
import EmployeeShiftSchedule from '../../src/models/EmployeeShiftSchedule.model';
import TimeOffRequest from '../../src/models/TimeOffRequest.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import teamShiftsRoute from '../../src/routes/teamShifts.routes';
import timeOffRoute from '../../src/routes/timeOff.routes';
import { defaultWeekdayPattern } from '../../src/services/teamShifts/pattern';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';
const BOARD_DATE = '2026-12-22'; // Tuesday

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/crm/hr/shifts', teamShiftsRoute);
  server.use('/api/crm/hr/time-off', timeOffRoute);
  server.use(errorHandler);
  return server;
}

async function makeUser(
  orgId: mongoose.Types.ObjectId,
  role: 'admin' | 'manager' | 'employee',
  name: string,
  extras: Record<string, unknown> = {},
) {
  return CrmUser.create({
    organizationId: orgId,
    fullName: name,
    username: `${name.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.com`,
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

describe('team shifts and time-off API', () => {
  const orgA = new mongoose.Types.ObjectId();
  const orgB = new mongoose.Types.ObjectId();
  let adminA: any;
  let managerA: any;
  let hrA: any;
  let employeeA: any;
  let coworkerA: any;
  let unscheduledA: any;
  let employeeB: any;
  let salesDeptA: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    adminA = await makeUser(orgA, 'admin', 'Admin A');
    managerA = await makeUser(orgA, 'manager', 'Manager A');
    hrA = await makeUser(orgA, 'employee', 'HR A', { department: 'Human Resources' });
    salesDeptA = await Department.create({
      organizationId: orgA,
      key: 'SalesAndFinance',
      label: 'Sales & Finance',
      isActive: true,
    });
    employeeA = await makeUser(orgA, 'employee', 'Alex Seller', { department: 'SalesAndFinance' });
    coworkerA = await makeUser(orgA, 'employee', 'Casey Seller', { department: 'SalesAndFinance' });
    unscheduledA = await makeUser(orgA, 'employee', 'Una Scheduled', { department: 'SalesAndFinance' });
    employeeB = await makeUser(orgB, 'employee', 'Blair Other', { department: 'SalesAndFinance' });
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: { $in: [orgA, orgB] } }),
      Department.deleteMany({ organizationId: { $in: [orgA, orgB] } }),
      EmployeeShiftSchedule.deleteMany({ dealershipId: { $in: [orgA, orgB] } }),
      EmployeeShiftOverride.deleteMany({ dealershipId: { $in: [orgA, orgB] } }),
      TimeOffRequest.deleteMany({ dealershipId: { $in: [orgA, orgB] } }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('lets managers bulk-apply a weekly schedule and keeps employees unscheduled until then', async () => {
    signIn(employeeA);
    const before = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}`);
    expect(before.status).toBe(200);
    expect(before.body.employees.find((row: any) => row.userId === String(employeeA._id)).status).toBe('unscheduled');
    expect(before.body.summary.unscheduled).toBeGreaterThan(0);

    signIn(employeeA);
    const denied = await request(app()).post('/api/crm/hr/shifts/schedules/bulk').send({
      userIds: [String(employeeA._id)],
      weeklyPattern: defaultWeekdayPattern(),
    });
    expect(denied.status).toBe(403);

    signIn(managerA);
    const bulk = await request(app()).post('/api/crm/hr/shifts/schedules/bulk').send({
      userIds: [String(employeeA._id), String(coworkerA._id)],
      weeklyPattern: defaultWeekdayPattern(),
      timezone: 'America/Denver',
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.updated).toBe(2);

    const board = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}`);
    expect(board.status).toBe(200);
    const alex = board.body.employees.find((row: any) => row.userId === String(employeeA._id));
    const una = board.body.employees.find((row: any) => row.userId === String(unscheduledA._id));
    expect(alex.status).toBe('on_shift');
    expect(alex.source).toBe('weekly');
    expect(una.status).toBe('unscheduled');
    expect(board.body.summary.onShift).toBeGreaterThanOrEqual(2);
    expect(board.body.timezone).toBe('America/Denver');
  });

  it('applies override and approved time off on the dashboard board with filtering', async () => {
    signIn(adminA);
    const override = await request(app()).put('/api/crm/hr/shifts/overrides').send({
      userId: String(coworkerA._id),
      date: BOARD_DATE,
      status: 'day_off',
      note: 'Inventory day',
    });
    expect(override.status).toBe(200);

    const created = await request(app()).post('/api/crm/hr/time-off').send({
      employeeUserId: String(employeeA._id),
      type: 'pto',
      startDate: BOARD_DATE,
      endDate: BOARD_DATE,
      reason: 'Family trip',
    });
    expect(created.status).toBe(201);
    const approved = await request(app()).patch(`/api/crm/hr/time-off/${created.body.request.id}/review`).send({
      decision: 'approved',
    });
    expect(approved.status).toBe(200);

    const board = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}&departmentId=${salesDeptA._id}&search=Seller`);
    expect(board.status).toBe(200);
    const alex = board.body.employees.find((row: any) => row.userId === String(employeeA._id));
    const casey = board.body.employees.find((row: any) => row.userId === String(coworkerA._id));
    expect(alex.status).toBe('time_off');
    expect(alex.source).toBe('time_off');
    expect(alex.timeOff.type).toBe('pto');
    expect(alex.reason).toBeUndefined();
    expect(casey.status).toBe('day_off');
    expect(casey.source).toBe('override');
    expect(board.body.employees.every((row: any) => row.reason === undefined)).toBe(true);

    const onlyTimeOff = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}&status=time_off`);
    expect(onlyTimeOff.body.employees.every((row: any) => row.status === 'time_off')).toBe(true);
    expect(onlyTimeOff.body.summary.timeOff).toBeGreaterThanOrEqual(1);
  });

  it('returns a 7-day grid with daily totals', async () => {
    signIn(employeeA);
    const week = await request(app()).get('/api/crm/hr/shifts/week?startDate=2026-12-20');
    expect(week.status).toBe(200);
    expect(week.body.dates).toHaveLength(7);
    expect(week.body.dates[0]).toBe('2026-12-20');
    const alex = week.body.employees.find((row: any) => row.userId === String(employeeA._id));
    expect(alex.days[BOARD_DATE].status).toBe('time_off');
    expect(week.body.dailySummary[BOARD_DATE].timeOff).toBeGreaterThanOrEqual(1);
    expect(week.body.dailySummary['2026-12-20'].dayOff).toBeGreaterThanOrEqual(1);
  });

  it('blocks overlapping time-off requests and reports department conflicts', async () => {
    signIn(coworkerA);
    const first = await request(app()).post('/api/crm/hr/time-off').send({
      type: 'sick',
      startDate: '2026-12-28',
      endDate: '2026-12-29',
      reason: 'Flu',
    });
    expect(first.status).toBe(201);

    const overlap = await request(app()).post('/api/crm/hr/time-off').send({
      type: 'personal',
      startDate: '2026-12-29',
      endDate: '2026-12-30',
    });
    expect(overlap.status).toBe(409);

    signIn(unscheduledA);
    const conflict = await request(app()).post('/api/crm/hr/time-off').send({
      type: 'pto',
      startDate: '2026-12-28',
      endDate: '2026-12-28',
    });
    expect(conflict.status).toBe(201);
    expect(conflict.body.departmentConflicts.some((row: any) => row.employeeUserId === String(coworkerA._id))).toBe(true);
    expect(conflict.body.departmentConflicts[0].reason).toBeUndefined();
  });

  it('hides other employees private time-off reasons from regular staff', async () => {
    signIn(employeeA);
    const mine = await request(app()).get('/api/crm/hr/time-off?scope=team&status=all');
    expect(mine.status).toBe(200);
    expect(mine.body.canManage).toBe(false);
    expect(mine.body.requests.every((row: any) => row.employeeUserId === String(employeeA._id))).toBe(true);
    expect(mine.body.requests.some((row: any) => row.reason === 'Flu')).toBe(false);

    const reviewDenied = await request(app()).patch(`/api/crm/hr/time-off/${mine.body.requests[0].id}/review`).send({
      decision: 'approved',
    });
    expect(reviewDenied.status).toBe(403);

    signIn(hrA);
    const team = await request(app()).get('/api/crm/hr/time-off?scope=team&status=pending');
    expect(team.status).toBe(200);
    expect(team.body.canManage).toBe(true);
    expect(team.body.requests.some((row: any) => row.reason === 'Flu')).toBe(true);
    expect(team.body.requests.some((row: any) => typeof row.departmentOverlapCount === 'number')).toBe(true);

    signIn(employeeA);
    const board = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}`);
    expect(board.body.summary.pendingTimeOffRequests).toBe(0);
    signIn(managerA);
    const managerBoard = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}`);
    expect(managerBoard.body.summary.pendingTimeOffRequests).toBeGreaterThan(0);
  });

  it('lets employees cancel pending requests and managers cancel approved ones', async () => {
    signIn(coworkerA);
    const pending = await request(app()).get('/api/crm/hr/time-off?scope=mine&status=pending');
    const pendingId = pending.body.requests.find((row: any) => row.startDate === '2026-12-28').id;
    const canceled = await request(app()).patch(`/api/crm/hr/time-off/${pendingId}/cancel`);
    expect(canceled.status).toBe(200);
    expect(canceled.body.request.status).toBe('canceled');

    signIn(employeeA);
    const approved = await request(app()).get('/api/crm/hr/time-off?scope=mine&status=approved');
    const approvedId = approved.body.requests[0].id;
    const employeeCancel = await request(app()).patch(`/api/crm/hr/time-off/${approvedId}/cancel`);
    expect(employeeCancel.status).toBe(403);

    signIn(adminA);
    const managerCancel = await request(app()).patch(`/api/crm/hr/time-off/${approvedId}/cancel`);
    expect(managerCancel.status).toBe(200);
    expect(managerCancel.body.request.status).toBe('canceled');

    const board = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}`);
    const alex = board.body.employees.find((row: any) => row.userId === String(employeeA._id));
    expect(alex.status).toBe('on_shift');
  });

  it('isolates dealerships and rejects cross-dealership schedule writes', async () => {
    signIn(employeeB);
    const board = await request(app()).get(`/api/crm/hr/shifts/board?date=${BOARD_DATE}`);
    expect(board.status).toBe(200);
    expect(board.body.employees.every((row: any) => row.userId !== String(employeeA._id))).toBe(true);
    expect(board.body.employees.some((row: any) => row.userId === String(employeeB._id))).toBe(true);

    signIn(adminA);
    const cross = await request(app()).put(`/api/crm/hr/shifts/schedules/${employeeB._id}`).send({
      weeklyPattern: defaultWeekdayPattern(),
    });
    expect(cross.status).toBe(404);

    const listed = await request(app()).get('/api/crm/hr/shifts/schedules');
    expect(listed.status).toBe(200);
    expect(listed.body.employees.some((row: any) => row.userId === String(employeeB._id))).toBe(false);

    signIn(employeeA);
    const schedulesDenied = await request(app()).get('/api/crm/hr/shifts/schedules');
    expect(schedulesDenied.status).toBe(403);
  });
});
