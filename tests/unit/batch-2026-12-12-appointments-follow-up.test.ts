/**
 * Batch 2026-12-12: the Appointments page reads upcoming appointments oldest
 * first and past appointments newest first, so a long history never hides
 * the recent ones (the page used to get only the oldest 500).
 */
const appointmentFind = jest.fn();
const appointmentCount = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({
  __esModule: true,
  default: { find: appointmentFind, countDocuments: appointmentCount },
}));
jest.mock('../../src/services/googleCalendar.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/appointment.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/appointmentTexts.service', () => ({ sendBookedText: jest.fn(), sendStaffCancelText: jest.fn() }));
jest.mock('../../src/services/appointmentHistory.service', () => ({
  appointmentSnapshot: jest.fn(),
  diffAppointment: jest.fn(),
  recordAppointmentHistory: jest.fn(),
}));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn(), emitToUser: jest.fn() }));

import { crmCalendarController } from '../../src/controllers/crmCalendar.controller';

function query(rows: unknown[]) {
  const chain: any = {};
  for (const step of ['populate', 'sort', 'skip', 'limit', 'select']) chain[step] = jest.fn(() => chain);
  chain.lean = jest.fn().mockResolvedValue(rows);
  return chain;
}

function list(params: Record<string, string>) {
  return new Promise<any>((resolve, reject) => {
    const req: any = { crmUser: { _id: 'staff-1' }, query: params };
    const res: any = { json: resolve };
    crmCalendarController.getAppointments(req, res, reject);
  });
}

describe('the Appointments page lists', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    appointmentCount.mockResolvedValue(812);
  });

  it('keeps upcoming appointments oldest first, as before', async () => {
    const chain = query([{ _id: 'a' }]);
    appointmentFind.mockReturnValue(chain);
    const body = await list({ startDate: '2026-12-12T07:00:00.000Z', limit: '500' });
    expect(chain.sort).toHaveBeenCalledWith({ startTime: 1, _id: 1 });
    expect(appointmentFind.mock.calls[0][0]).toEqual({
      $or: [{ participants: { $in: ['staff-1'] } }, { 'salesperson.userId': { $in: ['staff-1'] } }, { 'salesperson.crmUserId': { $in: ['staff-1'] } }],
      status: { $ne: 'cancelled' },
      startTime: { $gte: new Date('2026-12-12T07:00:00.000Z') },
    });
    expect(body).toMatchObject({ data: [{ _id: 'a' }], total: 1, limit: 500 });
    expect(body.period.key).toBe('instant');
  });

  it('gives past appointments newest first when asked', async () => {
    const chain = query([]);
    appointmentFind.mockReturnValue(chain);
    await list({ endDate: '2026-12-12T06:59:59.999Z', sort: 'desc', limit: '500' });
    expect(chain.sort).toHaveBeenCalledWith({ startTime: -1, _id: -1 });
    expect(chain.limit).toHaveBeenCalledWith(500);
    expect(appointmentFind.mock.calls[0][0].startTime).toEqual({ $lte: new Date('2026-12-12T06:59:59.999Z') });
  });

  it('ignores any other sort value', async () => {
    const chain = query([]);
    appointmentFind.mockReturnValue(chain);
    await list({ sort: '{"$where":"1"}' });
    expect(chain.sort).toHaveBeenCalledWith({ startTime: 1, _id: 1 });
  });
});
