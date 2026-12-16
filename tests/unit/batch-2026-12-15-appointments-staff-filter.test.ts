/**
 * Batch 2026-12-15: staff can look at the team's customer appointments, and
 * only the booker, the assigned person or a manager can change one. Runs the
 * real rules behind the real page handlers, with only the database mocked.
 */
const ME_CRM = '650000000000000000000001';
const ME_MAIN = '650000000000000000000002';
const REP_CRM = '650000000000000000000003';
const REP_MAIN = '650000000000000000000004';
const STRANGER = '650000000000000000000005';
const ADMIN_MAIN = '650000000000000000000006';
const ORG = '650000000000000000000099';
const APT = '650000000000000000000777';

const mockAppointment = { find: jest.fn(), findOne: jest.fn(), countDocuments: jest.fn(), findOneAndUpdate: jest.fn() };
const mockUserFindOne = jest.fn();
const mockCrmFindOne = jest.fn();
const mockService = { updateAppointment: jest.fn(), cancelAppointment: jest.fn(), deleteAppointment: jest.fn() };
const mockViewer = jest.fn();
const mockRole = jest.fn();
const mockPeople = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({ __esModule: true, default: mockAppointment }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findOne: mockUserFindOne } }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { findOne: mockCrmFindOne } }));
jest.mock('../../src/services/appointment.service', () => ({ __esModule: true, default: mockService }));
jest.mock('../../src/services/googleCalendar.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/appointmentTexts.service', () => ({ sendBookedText: jest.fn(), sendStaffCancelText: jest.fn() }));
jest.mock('../../src/services/appointmentPlace.service', () => ({ refreshAppointmentMeetRoom: jest.fn() }));
jest.mock('../../src/services/appointmentBookedToday.service', () => ({ bookedToday: jest.fn() }));
jest.mock('../../src/services/leaderboardAccess.service', () => ({ leaderboardViewer: mockViewer, leaderboardRole: mockRole }));
jest.mock('../../src/services/leaderboardStats.service', () => ({ loadPeople: mockPeople }));
jest.mock('../../src/services/appointmentHistory.service', () => ({
  appointmentSnapshot: jest.fn(() => ({})), diffAppointment: jest.fn(() => []), recordAppointmentHistory: jest.fn(),
}));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn(), emitToUser: jest.fn() }));

import { crmCalendarController } from '../../src/controllers/crmCalendar.controller';
import { getAppointmentAccess, getAppointmentStaff } from '../../src/controllers/appointmentAccess.controller';
import { NOT_YOURS_MESSAGE, canChangeAppointment, canRemoveAppointment, isOpenWebsiteBooking } from '../../src/services/appointmentAccess.service';

const me = { _id: ME_CRM, email: 'Me@Dealer.com', role: 'employee', organizationId: ORG };
const answer = (row: unknown) => ({ select: () => ({ lean: () => Promise.resolve(row) }) });

const PEOPLE = [
  { crm: ME_CRM, main: ME_MAIN, email: 'me@dealer.com' },
  { crm: REP_CRM, main: REP_MAIN, email: 'rep@dealer.com' },
];

/** Answers like the database: by id or email, only inside the same dealership. */
function people(kind: 'crm' | 'main') {
  return (filter: { _id?: string; email?: string; organizationId?: string }) => {
    if (filter.organizationId !== ORG) return answer(null);
    const row = PEOPLE.find((person) => (filter._id ? person[kind] === filter._id : person.email === filter.email));
    return answer(row ? { _id: row[kind], email: row.email } : null);
  };
}

function call(handler: (req: any, res: any, next: any) => unknown, req: Record<string, unknown>) {
  return new Promise<any>((resolve, reject) => {
    const res: any = { set: jest.fn(), status: jest.fn(() => res), json: resolve };
    void handler({ crmUser: me, params: { id: APT }, query: {}, body: {}, ...req }, res, reject);
  });
}

/** `shown` is what the list reads (names filled in); `saved` is the same appointments with their saved ids. */
async function listFilter(query: Record<string, unknown>, shown: unknown[] = [], saved: unknown[] = []) {
  const chain: any = {};
  for (const step of ['populate', 'sort', 'skip', 'limit']) chain[step] = jest.fn(() => chain);
  chain.lean = jest.fn().mockResolvedValue(shown);
  mockAppointment.find.mockReturnValueOnce(chain).mockReturnValueOnce(answer(saved));
  mockAppointment.countDocuments.mockResolvedValue(shown.length);
  const body = await call(crmCalendarController.getAppointments, { query });
  const filter = mockAppointment.find.mock.calls[0][0];
  expect(mockAppointment.countDocuments).toHaveBeenCalledWith(filter);
  return { filter, chain, body };
}

const idsIn = (filter: any) => filter.$or.filter((part: any) => part.participants).flatMap((part: any) => part.participants.$in.map(String));

const websiteBooking = { action: 'created', byName: 'Website booking', byUserId: null };
const booking = (over: Record<string, unknown> = {}) => ({
  createdBy: STRANGER, participants: [STRANGER], salesperson: null, changeHistory: [{ action: 'created', byName: 'Sam', byUserId: STRANGER }],
  customerBooking: { isCustomerBooking: true }, ...over,
});
const stored = (row: unknown) => mockAppointment.findOne.mockImplementation(() => {
  const found: any = Promise.resolve(row && { status: 'scheduled', ...(row as object) });
  found.select = () => ({ lean: () => Promise.resolve(row) });
  return found;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockAppointment.find.mockReset();
  mockUserFindOne.mockImplementation(people('main'));
  mockCrmFindOne.mockImplementation(people('crm'));
  mockViewer.mockResolvedValue({ kind: 'crm' });
  mockRole.mockResolvedValue({ view: false, edit: false });
  mockService.updateAppointment.mockResolvedValue({ _id: APT });
  mockService.cancelAppointment.mockResolvedValue({ _id: APT });
  mockService.deleteAppointment.mockResolvedValue({});
  mockAppointment.findOneAndUpdate.mockReturnValue({ populate: () => Promise.resolve({ _id: APT }), then: (done: any) => done({ _id: APT }) });
});

describe('whose appointments the list shows', () => {
  it('shows my own by default, under both of my sign-in accounts', async () => {
    const { filter } = await listFilter({});
    expect(idsIn(filter)).toEqual([ME_CRM, ME_MAIN]);
    expect(filter.status).toEqual({ $ne: 'cancelled' });
    expect(filter.$or).toHaveLength(3);
    expect(JSON.stringify(filter)).not.toContain('isCustomerBooking');
    mockAppointment.find.mockReset();
    expect((await listFilter({ staff: 'me' })).filter).toEqual(filter);
  });

  it('adds only customer appointments of my dealership for "all"', async () => {
    const { filter } = await listFilter({ staff: 'all' });
    expect(filter.organizationId).toBe(ORG);
    expect(filter.$or).toHaveLength(4);
    expect(filter.$or[3]).toEqual({ 'customerBooking.isCustomerBooking': true });
    expect(filter.status).toEqual({ $ne: 'cancelled' });
  });

  it.each([REP_CRM, REP_MAIN])('shows one person\'s customer appointments under both accounts (%s)', async (staff) => {
    const { filter } = await listFilter({ staff });
    expect(filter.organizationId).toBe(ORG);
    expect(filter['customerBooking.isCustomerBooking']).toBe(true);
    expect(idsIn(filter).sort()).toEqual([REP_CRM, REP_MAIN].sort());
  });

  it('treats picking myself as my own list, personal items included', async () => {
    const { filter } = await listFilter({ staff: ME_MAIN });
    expect(JSON.stringify(filter)).not.toContain('isCustomerBooking');
    expect(idsIn(filter)).toEqual([ME_CRM, ME_MAIN]);
  });

  it.each([STRANGER, 'nobody', { $ne: null }, ['all']])('refuses someone outside the team (%p)', async (staff) => {
    await expect(listFilter({ staff })).rejects.toMatchObject({ statusCode: 400 });
    expect(mockAppointment.find).not.toHaveBeenCalled();
  });

  it('lists finished customer appointments for History, the same people, newest change first', async () => {
    const finished = { $in: ['cancelled', 'completed', 'no-show'] };
    const mine = await listFilter({ history: 'true' });
    expect(mine.filter).toMatchObject({ status: finished, 'customerBooking.isCustomerBooking': true });
    expect(idsIn(mine.filter)).toEqual([ME_CRM, ME_MAIN]);
    expect(mine.chain.sort).toHaveBeenCalledWith({ updatedAt: -1, _id: -1 });
    mockAppointment.find.mockReset();
    expect((await listFilter({ history: 'true', staff: 'all' })).filter)
      .toEqual({ organizationId: ORG, status: finished, 'customerBooking.isCustomerBooking': true });
    mockAppointment.find.mockReset();
    const theirs = await listFilter({ history: 'true', staff: REP_CRM });
    expect(theirs.filter).toMatchObject({ organizationId: ORG, status: finished });
    expect(idsIn(theirs.filter).sort()).toEqual([REP_CRM, REP_MAIN].sort());
  });

  it('says on each listed appointment whether I can mark it, from the saved ids', async () => {
    const mine = { ...booking({ createdBy: ME_MAIN }), _id: 'a' };
    const theirs = { ...booking(), _id: 'b' };
    // The list shows names, and an account that can't be found comes back empty.
    const shown = [{ _id: 'a', title: 'Mine', createdBy: null, participants: [] }, { _id: 'b', title: 'Theirs', createdBy: { _id: STRANGER } }];
    const { body } = await listFilter({ staff: 'all' }, shown, [mine, theirs]);
    expect(body.data).toEqual([{ ...shown[0], canChange: true }, { ...shown[1], canChange: false }]);
    expect(mockAppointment.find.mock.calls[1][0]).toEqual({ _id: { $in: ['a', 'b'] } });

    mockAppointment.find.mockReset();
    mockRole.mockResolvedValue({ view: true, edit: false });
    expect((await listFilter({ staff: 'all' }, shown, [mine, theirs])).body.data.map((row: any) => row.canChange)).toEqual([true, true]);

    // My own list needs no second look.
    mockAppointment.find.mockReset();
    expect((await listFilter({}, [{ _id: 'a' }])).body.data).toEqual([{ _id: 'a', canChange: true }]);
    expect(mockAppointment.find).toHaveBeenCalledTimes(1);
  });

  it('keeps the dates and reads in a fixed order', async () => {
    const { filter, chain } = await listFilter({ staff: 'all', startDate: '2026-12-15T07:00:00.000Z', sort: 'desc' });
    expect(filter.startTime).toEqual({ $gte: new Date('2026-12-15T07:00:00.000Z') });
    expect(chain.sort).toHaveBeenCalledWith({ startTime: -1, _id: -1 });
  });
});

describe('who can change an appointment', () => {
  const changes: Array<[string, () => Promise<unknown>, jest.Mock]> = [
    ['edit', () => call(crmCalendarController.updateAppointment, { body: { title: 'New' } }), mockService.updateAppointment],
    ['cancel', () => call(crmCalendarController.cancelAppointment, {}), mockService.cancelAppointment],
    ['delete', () => call(crmCalendarController.deleteAppointment, {}), mockService.deleteAppointment],
    ['mark', () => call(crmCalendarController.updateStatus, { body: { status: 'completed' } }), mockAppointment.findOneAndUpdate],
  ];

  it.each(changes)('stops another staff member from doing it: %s', async (_name, run, done) => {
    stored(booking());
    await expect(run()).rejects.toMatchObject({ statusCode: 403, message: NOT_YOURS_MESSAGE });
    expect(done).not.toHaveBeenCalled();
  });

  it.each(changes)('lets a manager or admin do it: %s', async (_name, run, done) => {
    mockRole.mockResolvedValue({ view: true, edit: false });
    stored(booking());
    await run();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it.each(changes)('lets the person who booked it do it: %s', async (_name, run, done) => {
    stored(booking({ createdBy: ME_MAIN }));
    await run();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it.each(changes)('lets the assigned person do it: %s', async (_name, run, done) => {
    stored(booking({ salesperson: { userId: ME_MAIN, crmUserId: null, name: 'Me' } }));
    await run();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it.each(changes)('says not found for another dealership: %s', async (_name, run, done) => {
    stored(null);
    await expect(run()).rejects.toMatchObject({ statusCode: 404 });
    expect(done).not.toHaveBeenCalled();
  });

  it('only ever looks inside my dealership', async () => {
    stored(booking({ createdBy: ME_CRM }));
    await changes[0][1]();
    expect(mockAppointment.findOne.mock.calls[0][0]).toEqual({ _id: APT, organizationId: ORG });
    expect(mockService.deleteAppointment).not.toHaveBeenCalled();
    expect(mockService.updateAppointment.mock.calls[0][4]).toMatchObject({ accessChecked: true });
  });

  it('keeps meetings without a customer to the people on them, and only their creator can end them', async () => {
    const manager = { ids: [ADMIN_MAIN], canChangeAll: true };
    const viewer = { ids: [ME_CRM, ME_MAIN], canChangeAll: false };
    const meeting = booking({ customerBooking: undefined, participants: [STRANGER, ME_CRM] });
    expect(canChangeAppointment(meeting, viewer)).toBe(true);
    expect(canRemoveAppointment(meeting, viewer)).toBe(false);
    expect(canRemoveAppointment({ ...meeting, createdBy: ME_MAIN }, viewer)).toBe(true);
    expect(canChangeAppointment(meeting, manager)).toBe(false);
    expect(canRemoveAppointment(meeting, manager)).toBe(false);

    stored(meeting);
    await changes[0][1]();
    expect(mockService.updateAppointment).toHaveBeenCalledTimes(1);
    await expect(changes[1][1]()).rejects.toMatchObject({ statusCode: 403 });
    await expect(changes[2][1]()).rejects.toMatchObject({ statusCode: 403 });
    expect(mockService.cancelAppointment).not.toHaveBeenCalled();
    expect(mockService.deleteAppointment).not.toHaveBeenCalled();
  });

  it('leaves website test drives open to all staff until someone is assigned', () => {
    const viewer = { ids: [ME_CRM], canChangeAll: false };
    const open = booking({ createdBy: ADMIN_MAIN, participants: [ADMIN_MAIN], changeHistory: [websiteBooking] });
    expect(canChangeAppointment(open, viewer)).toBe(true);
    expect(canChangeAppointment({ ...open, salesperson: { userId: REP_MAIN } }, viewer)).toBe(false);
    // Booked by staff with no salesperson yet: still the booker's.
    expect(isOpenWebsiteBooking(booking())).toBe(false);
    // Someone on staff can't open it up by calling themselves "Website booking".
    expect(isOpenWebsiteBooking(booking({ changeHistory: [{ ...websiteBooking, byUserId: STRANGER }] }))).toBe(false);
  });

  it('tells the appointment window what I can do with it', async () => {
    stored(booking());
    expect((await call(getAppointmentAccess, {})).data).toEqual({ canChange: false, canRemove: false });
    stored(booking({ createdBy: ME_CRM }));
    expect((await call(getAppointmentAccess, {})).data).toEqual({ canChange: true, canRemove: true });
    stored(booking({ customerBooking: undefined, participants: [ME_CRM] }));
    expect((await call(getAppointmentAccess, {})).data).toEqual({ canChange: true, canRemove: false });
    stored(null);
    await expect(call(getAppointmentAccess, {})).rejects.toMatchObject({ statusCode: 404 });
    await expect(call(getAppointmentAccess, { params: { id: '{"$ne":1}' } })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('gives no extra rights when the staff check refuses, and fails loudly on a real error', async () => {
    const { ApiError } = jest.requireActual('../../src/utils/ApiError');
    stored(booking());
    mockViewer.mockRejectedValueOnce(new ApiError(403, 'Active staff identity required'));
    expect((await call(getAppointmentAccess, {})).data).toEqual({ canChange: false, canRemove: false });
    mockViewer.mockRejectedValueOnce(new Error('database down'));
    await expect(call(getAppointmentAccess, {})).rejects.toThrow('database down');
  });
});

describe('the team picker', () => {
  it('lists each active person once, by name, and tells same names apart', async () => {
    const person = (name: string, email: string, ids: string[], active = true) => [email, { primaryId: ids[0], name, email, ids, active }];
    mockPeople.mockResolvedValue({ people: new Map([
      person('Me', 'me@dealer.com', [ME_MAIN, ME_CRM]), person('Jo', 'jo1@dealer.com', ['a']), person('jo', 'jo2@dealer.com', ['b']),
      person('Gone', 'gone@dealer.com', ['g'], false),
    ] as any) });
    const { data } = await call(getAppointmentStaff, {});
    expect(mockPeople).toHaveBeenCalledWith(ORG);
    expect(data).toEqual([
      { id: 'a', name: 'Jo (jo1@dealer.com)', isMe: false },
      { id: 'b', name: 'jo (jo2@dealer.com)', isMe: false },
      { id: ME_MAIN, name: 'Me', isMe: true },
    ]);
  });
});
