/**
 * Batch 2026-12-15: staff can look at the team's customer appointments. Since
 * 2026-12-19 every one of them can also edit, mark and cancel one; deleting
 * stays with the booker, the assigned person or a manager. Runs the real rules
 * behind the real page handlers, with only the database mocked.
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
const mockVehicleFind = jest.fn();
const mockLeadFind = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({ __esModule: true, default: mockAppointment }));
jest.mock('../../src/models/Vehicle.model', () => ({ __esModule: true, default: { find: mockVehicleFind } }));
jest.mock('../../src/models/lead.model', () => ({ __esModule: true, default: { find: mockLeadFind } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findOne: mockUserFindOne } }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { findOne: mockCrmFindOne } }));
jest.mock('../../src/services/appointment.service', () => ({ __esModule: true, default: mockService }));
jest.mock('../../src/services/googleCalendar.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/appointmentTexts.service', () => ({ sendBookedText: jest.fn(), sendStaffCancelText: jest.fn().mockResolvedValue(true) }));
jest.mock('../../src/services/appointmentPlace.service', () => ({ refreshAppointmentMeetRoom: jest.fn() }));
jest.mock('../../src/services/appointmentBookedToday.service', () => ({ bookedToday: jest.fn() }));
jest.mock('../../src/services/leaderboardAccess.service', () => ({ leaderboardViewer: mockViewer, leaderboardRole: mockRole }));
jest.mock('../../src/services/leaderboardStats.service', () => ({ loadPeople: mockPeople }));
jest.mock('../../src/services/appointmentHistory.service', () => ({
  appointmentSnapshot: jest.fn(() => ({})), diffAppointment: jest.fn(() => []), recordAppointmentHistory: jest.fn(),
}));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn(), emitToUser: jest.fn() }));

import { sendStaffCancelText } from '../../src/services/appointmentTexts.service';
import { crmCalendarController } from '../../src/controllers/crmCalendar.controller';
import { getAppointmentAccess, getAppointmentCars, getAppointmentStaff } from '../../src/controllers/appointmentAccess.controller';
import { NOT_YOURS_MESSAGE, canCancelAppointment, canChangeAppointment, canRemoveAppointment, isOpenWebsiteBooking } from '../../src/services/appointmentAccess.service';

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

/** `shown` is what the list reads (names filled in). */
async function listFilter(query: Record<string, unknown>, shown: unknown[] = []) {
  const chain: any = {};
  for (const step of ['populate', 'sort', 'skip', 'limit', 'select']) chain[step] = jest.fn(() => chain);
  chain.lean = jest.fn().mockResolvedValue(shown);
  mockAppointment.find.mockReturnValue(chain);
  mockAppointment.countDocuments.mockResolvedValue(shown.length);
  const body = await call(crmCalendarController.getAppointments, { query });
  const filter = mockAppointment.find.mock.calls[0][0];
  expect(mockAppointment.find).toHaveBeenCalled();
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
      .toMatchObject({ organizationId: ORG, status: finished, 'customerBooking.isCustomerBooking': true });
    mockAppointment.find.mockReset();
    const theirs = await listFilter({ history: 'true', staff: REP_CRM });
    expect(theirs.filter).toMatchObject({ organizationId: ORG, status: finished });
    expect(idsIn(theirs.filter).sort()).toEqual([REP_CRM, REP_MAIN].sort());
  });

  it('reads the appointments once: everything listed can be marked', async () => {
    const { body } = await listFilter({ staff: 'all' }, [{ _id: 'b', title: 'Theirs', createdBy: { _id: STRANGER } }]);
    expect(body.data).toEqual([{ _id: 'b', title: 'Theirs', createdBy: { _id: STRANGER }, cars: [] }]);
    expect(mockAppointment.find).toHaveBeenCalledTimes(2);
  });

  it('keeps the dates and reads in a fixed order', async () => {
    const { filter, chain } = await listFilter({ staff: 'all', startDate: '2026-12-15T07:00:00.000Z', sort: 'desc' });
    expect(filter.startTime).toEqual({ $gte: new Date('2026-12-15T07:00:00.000Z') });
    expect(chain.sort).toHaveBeenCalledWith({ startTime: -1, _id: -1 });
  });

  it('has an index, with the start time, for every way an appointment can match', async () => {
    const { default: Appointment } = jest.requireActual('../../src/models/Appointment.model');
    const indexed = Appointment.schema.indexes()
      .map(([keys]: [Record<string, number>]) => Object.keys(keys))
      .filter((fields: string[]) => fields.length === 2 && fields[1] === 'startTime')
      .map((fields: string[]) => fields[0]);
    const { filter } = await listFilter({ staff: 'all' });
    // One way without an index makes the database read every appointment in the dates.
    const searched = filter.$or.map((part: Record<string, unknown>) => Object.keys(part)[0]);
    expect(searched).toEqual(['participants', 'salesperson.userId', 'salesperson.crmUserId', 'customerBooking.isCustomerBooking']);
    expect(indexed).toEqual(expect.arrayContaining(searched));
  });
});

describe('who can change an appointment', () => {
  const changes: Array<[string, () => Promise<unknown>, jest.Mock]> = [
    ['edit', () => call(crmCalendarController.updateAppointment, { body: { title: 'New' } }), mockService.updateAppointment],
    ['cancel', () => call(crmCalendarController.cancelAppointment, {}), mockService.cancelAppointment],
    ['delete', () => call(crmCalendarController.deleteAppointment, {}), mockService.deleteAppointment],
    ['mark', () => call(crmCalendarController.updateStatus, { body: { status: 'completed' } }), mockAppointment.findOneAndUpdate],
  ];

  it.each(changes)('lets any staff member do it, except delete: %s', async (name, run, done) => {
    stored(booking());
    if (name === 'delete') await expect(run()).rejects.toMatchObject({ statusCode: 403, message: NOT_YOURS_MESSAGE });
    else await run();
    expect(done).toHaveBeenCalledTimes(name === 'delete' ? 0 : 1);
  });

  it('passes on whether the customer is told, and never saves that choice', async () => {
    stored(booking());
    for (const [sent, told] of [[undefined, true], [true, true], [false, false]]) {
      mockService.updateAppointment.mockClear();
      await call(crmCalendarController.updateAppointment, { body: { title: 'New', ...(sent === undefined ? {} : { notifyCustomer: sent }) } });
      expect(mockService.updateAppointment.mock.calls[0][3]).toEqual({ title: 'New' });
      expect(mockService.updateAppointment.mock.calls[0][4]).toMatchObject({ notifyCustomer: told });
    }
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
    const manager = { ids: [ADMIN_MAIN], canDeleteAll: true };
    const viewer = { ids: [ME_CRM, ME_MAIN], canDeleteAll: false };
    const meeting = booking({ customerBooking: undefined, participants: [STRANGER, ME_CRM] });
    expect(canChangeAppointment(meeting, viewer)).toBe(true);
    expect(canCancelAppointment(meeting, viewer)).toBe(false);
    expect(canRemoveAppointment(meeting, viewer)).toBe(false);
    expect(canCancelAppointment({ ...meeting, createdBy: ME_MAIN }, viewer)).toBe(true);
    expect(canRemoveAppointment({ ...meeting, createdBy: ME_MAIN }, viewer)).toBe(true);
    expect(canChangeAppointment(meeting, manager)).toBe(false);
    expect(canCancelAppointment(meeting, manager)).toBe(false);
    expect(canRemoveAppointment(meeting, manager)).toBe(false);

    stored(meeting);
    await changes[0][1]();
    expect(mockService.updateAppointment).toHaveBeenCalledTimes(1);
    await expect(changes[1][1]()).rejects.toMatchObject({ statusCode: 403 });
    await expect(changes[2][1]()).rejects.toMatchObject({ statusCode: 403 });
    expect(mockService.cancelAppointment).not.toHaveBeenCalled();
    expect(mockService.deleteAppointment).not.toHaveBeenCalled();
  });

  it('lets all staff delete a website test drive until someone is assigned', () => {
    const viewer = { ids: [ME_CRM], canDeleteAll: false };
    const open = booking({ createdBy: ADMIN_MAIN, participants: [ADMIN_MAIN], changeHistory: [websiteBooking] });
    expect(canRemoveAppointment(open, viewer)).toBe(true);
    expect(canRemoveAppointment({ ...open, salesperson: { userId: REP_MAIN } }, viewer)).toBe(false);
    // Booked by staff with no salesperson yet: still the booker's.
    expect(isOpenWebsiteBooking(booking())).toBe(false);
    // Someone on staff can't open it up by calling themselves "Website booking".
    expect(isOpenWebsiteBooking(booking({ changeHistory: [{ ...websiteBooking, byUserId: STRANGER }] }))).toBe(false);
  });

  it('tells the appointment window what I can do with it', async () => {
    stored(booking());
    expect((await call(getAppointmentAccess, {})).data).toEqual({ canChange: true, canCancel: true, canRemove: false });
    stored(booking({ createdBy: ME_CRM }));
    expect((await call(getAppointmentAccess, {})).data).toEqual({ canChange: true, canCancel: true, canRemove: true });
    stored(booking({ customerBooking: undefined, participants: [ME_CRM] }));
    expect((await call(getAppointmentAccess, {})).data).toEqual({ canChange: true, canCancel: false, canRemove: false });
    stored(null);
    await expect(call(getAppointmentAccess, {})).rejects.toMatchObject({ statusCode: 404 });
    await expect(call(getAppointmentAccess, { params: { id: '{"$ne":1}' } })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('gives no extra rights when the staff check refuses, and fails loudly on a real error', async () => {
    const { ApiError } = jest.requireActual('../../src/utils/ApiError');
    stored(booking());
    mockViewer.mockRejectedValueOnce(new ApiError(403, 'Active staff identity required'));
    expect((await call(getAppointmentAccess, {})).data.canRemove).toBe(false);
    mockViewer.mockRejectedValueOnce(new Error('database down'));
    await expect(call(getAppointmentAccess, {})).rejects.toThrow('database down');
  });
});

describe('cancelling from the Status list (2026-12-22)', () => {
  const put = (body: Record<string, unknown>) => call(crmCalendarController.updateAppointment, { body });
  const options = () => mockService.updateAppointment.mock.calls[0][4];

  it('follows the cancel rule, and an already cancelled one is just an edit', async () => {
    const meeting = { customerBooking: undefined, participants: [STRANGER, ME_CRM] };
    stored(booking({ ...meeting, status: 'scheduled' }));
    await expect(put({ status: 'cancelled' })).rejects.toMatchObject({ statusCode: 403 });
    expect(mockService.updateAppointment).not.toHaveBeenCalled();
    await put({ status: 'completed', outcomeNotes: 'Done' });
    stored(booking({ ...meeting, status: 'cancelled' }));
    await put({ status: 'cancelled', notes: 'Why' });
    expect(mockService.updateAppointment).toHaveBeenCalledTimes(2);
    expect(sendStaffCancelText).not.toHaveBeenCalled();
  });

  it.each([
    ['the box is ticked', { textCustomer: true }, 'scheduled', undefined, true, true],
    ['the box is ticked while messages are off', { textCustomer: true }, 'confirmed', true, true, true],
    ['the box is not ticked', { textCustomer: false }, 'scheduled', undefined, false, undefined],
    ['an older page sends it', {}, 'scheduled', undefined, true, true],
    ['an older page keeps it quiet', { notifyCustomer: false }, 'scheduled', undefined, false, false],
    ['messages are off', {}, 'scheduled', true, false, undefined],
    ['messages are turned off in the same edit', { customerMessagesOff: true }, 'scheduled', undefined, false, undefined],
  ])('texts the customer or not when %s', async (_when, body, status, customerMessagesOff, texts, told) => {
    stored(booking({ status, customerMessagesOff }));
    await put({ status: 'cancelled', ...body });
    expect(sendStaffCancelText).toHaveBeenCalledTimes(texts ? 1 : 0);
    expect(options().notifyCustomer).toBe(told);
  });

  it('a visit that was over gets no cancel text', async () => {
    stored(booking({ status: 'completed' }));
    await put({ status: 'cancelled', textCustomer: true });
    expect(sendStaffCancelText).not.toHaveBeenCalled();
  });

  it('the quick status buttons cancel the same way', async () => {
    stored(booking({ customerBooking: undefined, participants: [ME_CRM], status: 'scheduled' }));
    await expect(call(crmCalendarController.updateStatus, { body: { status: 'cancelled' } })).rejects.toMatchObject({ statusCode: 403 });
    stored(booking({ status: 'scheduled' }));
    mockService.cancelAppointment.mockResolvedValue({ _id: APT, createdBy: { _id: STRANGER } });
    await call(crmCalendarController.updateStatus, { body: { status: 'cancelled', textCustomer: true } });
    expect(mockService.cancelAppointment).toHaveBeenCalledTimes(1);
    expect(mockAppointment.findOneAndUpdate).not.toHaveBeenCalled();
    expect(sendStaffCancelText).toHaveBeenCalledTimes(1);
  });

  it('a visit from an earlier day is closed quietly, still under the cancel rule (2026-12-28)', async () => {
    const earlier = new Date(Date.now() - 3 * 86_400_000);
    stored(booking({ customerBooking: undefined, participants: [ME_CRM], status: 'scheduled', startTime: earlier }));
    await expect(call(crmCalendarController.updateStatus, { body: { status: 'cancelled' } })).rejects.toMatchObject({ statusCode: 403 });
    stored(booking({ status: 'scheduled', startTime: earlier }));
    await call(crmCalendarController.updateStatus, { body: { status: 'cancelled', textCustomer: true } });
    expect(mockService.cancelAppointment).not.toHaveBeenCalled();
    expect(mockAppointment.findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({ status: 'cancelled', customerMessagesOff: true });
    expect(sendStaffCancelText).not.toHaveBeenCalled();
  });

  it('a silent close tells the customer nothing, even with the box ticked', async () => {
    stored(booking({ status: 'scheduled', startTime: new Date(Date.now() + 3 * 86_400_000) }));
    mockService.cancelAppointment.mockResolvedValue({ _id: APT, createdBy: { _id: STRANGER } });
    await call(crmCalendarController.updateStatus, { body: { status: 'cancelled', textCustomer: true, customerMessagesOff: true } });
    expect(mockService.cancelAppointment.mock.calls[0][3]).toMatchObject({ notifyCustomer: false });
    expect(sendStaffCancelText).not.toHaveBeenCalled();
  });

  it('the quick status buttons put a cancelled one back on like the edit window does', async () => {
    mockService.updateAppointment.mockResolvedValue({ _id: APT, status: 'scheduled', createdBy: { _id: STRANGER } });
    stored(booking({ status: 'cancelled' }));
    await call(crmCalendarController.updateStatus, { body: { status: 'scheduled' } });
    expect(mockService.updateAppointment.mock.calls[0][3]).toEqual({ status: 'scheduled', outcomeNotes: undefined });
    expect(options()).toMatchObject({ staffEditor: true, accessChecked: true });
    expect(mockAppointment.findOneAndUpdate).not.toHaveBeenCalled();
    stored(booking({ status: 'scheduled' }));
    await call(crmCalendarController.updateStatus, { body: { status: 'confirmed' } });
    expect(mockService.updateAppointment).toHaveBeenCalledTimes(1);
    expect(mockAppointment.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('passes on what the window was showing, and keeps it out of the saved details', async () => {
    stored(booking());
    await put({ title: 'New', seenHistoryId: 'h1', seenParticipants: [ME_CRM], seenGuests: ['a@b.co'] });
    expect(mockService.updateAppointment.mock.calls[0][3]).toEqual({ title: 'New' });
    expect(options().seen).toEqual({ historyId: 'h1', participants: [ME_CRM], guestEmails: ['a@b.co'] });
  });
});

describe('the cars on each appointment', () => {
  const CIVIC = '650000000000000000000c01';
  const CAMRY = '650000000000000000000c02';
  const THEIRS = '650000000000000000000c03';
  const LEAD = '650000000000000000000d01';
  const TYPED_LEAD = '650000000000000000000d02';
  const INVENTORY = [
    { _id: CIVIC, organizationId: ORG, year: 2022, make: 'Honda', modelName: 'Civic', trim: 'EX', stockNumber: 'M21704', vin: '1hgcv1f34na123456', dealerCity: 'Orem', dealerState: 'UT', dealerZip: '84057', price: 21000, images: ['civic.jpg', 'b.jpg'] },
    { _id: CAMRY, organizationId: ORG, year: 2023, make: 'Toyota', modelName: 'Camry', stockNumber: 'M2', vin: '4T1B11HK5KU654321' },
    { _id: THEIRS, organizationId: 'another-dealership', year: 2020, make: 'Ford', modelName: 'F-150' },
  ];
  const LEADS = [
    { _id: LEAD, organizationId: ORG, vehicleId: CAMRY, vehicle: { year: '2023', make: 'toyota', model: 'camry' } },
    { _id: TYPED_LEAD, organizationId: ORG, vehicle: { year: '2019', make: 'Ford', model: 'F-150', stock: 'T9', vin: '1ftew1ep5kfa99887' } },
  ];
  beforeEach(() => {
    mockVehicleFind.mockImplementation((filter: any) => answer(INVENTORY.filter((car) => car.organizationId === filter.organizationId && filter._id.$in.includes(car._id))));
    mockLeadFind.mockImplementation((filter: any) => answer(LEADS.filter((lead) => filter.organizationId.$in.map(String).includes(lead.organizationId) && filter._id.$in.includes(lead._id))));
  });

  it('finds them on the appointment, a website booking or the lead, in that order, with few reads', async () => {
    const rows = [
      { _id: 'picked', vehicleIds: [CIVIC, CAMRY], leadId: TYPED_LEAD },
      { _id: 'website', vehicleId: CIVIC },
      { _id: 'lead', leadId: LEAD },
      { _id: 'typed', leadId: TYPED_LEAD, vehicleIds: [] },
      { _id: 'gone', vehicleIds: [THEIRS] },
      { _id: 'none' },
    ];
    const { body } = await listFilter({}, rows);
    const names = Object.fromEntries(body.data.map((row: any) => [row._id, row.cars.map((car: any) => `${car.name} (${car.source})`)]));
    expect(names).toEqual({
      picked: ['2022 Honda Civic EX (appointment)', '2023 Toyota Camry (appointment)'],
      website: ['2022 Honda Civic EX (appointment)'],
      lead: ['2023 Toyota Camry (lead)'],
      typed: ['2019 Ford F-150 (lead)'],
      gone: [],
      none: [],
    });
    expect(body.data[0].cars[0]).toEqual({
      key: CIVIC, vehicleId: CIVIC, name: '2022 Honda Civic EX', year: '2022', make: 'Honda', model: 'Civic', trim: 'EX',
      stockNumber: 'M21704', vin: '1HGCV1F34NA123456', inventoryLocation: 'Orem, UT, 84057', location: 'Orem, UT, 84057', source: 'appointment',
    });
    expect(body.data[3].cars[0]).toMatchObject({ key: 'lead:2019 ford f-150', vehicleId: null, stockNumber: 'T9', inventoryLocation: '' });
    expect(mockVehicleFind.mock.calls.length + mockLeadFind.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('opens one appointment\'s cars with a photo, price and where each one is for this visit', async () => {
    stored({ vehicleIds: [CIVIC], carLocations: [{ car: CIVIC, location: 'Lehi lot' }] });
    const { data } = await call(getAppointmentCars, {});
    expect(mockAppointment.findOne).toHaveBeenCalledWith({ _id: APT, organizationId: ORG });
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ location: 'Lehi lot', inventoryLocation: 'Orem, UT, 84057', image: 'civic.jpg', price: 21000 });
    stored(null);
    await expect(call(getAppointmentCars, {})).rejects.toMatchObject({ statusCode: 404 });
    await expect(call(getAppointmentCars, { params: { id: 'x' } })).rejects.toMatchObject({ statusCode: 404 });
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
