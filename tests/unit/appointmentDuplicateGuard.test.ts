const appointmentFindOne = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({
  __esModule: true,
  default: { findOne: appointmentFindOne },
}));

import { assertNoDuplicateVisit, findDuplicateVisit } from '../../src/services/appointmentDedup';

const chain = (value: unknown) => {
  const query: any = {};
  query.select = jest.fn(() => query);
  query.lean = jest.fn().mockResolvedValue(value);
  return query;
};

describe('duplicate visit guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('finds an existing non-cancelled visit for the same lead and start minute', async () => {
    appointmentFindOne.mockReturnValue(chain({ _id: 'existing' }));
    const found = await findDuplicateVisit({
      organizationId: 'org-1',
      startTime: new Date('2026-12-20T18:00:20.000Z'),
      leadId: '64b0000000000000000000aa',
    });
    expect(found).toEqual({ _id: 'existing' });
    expect(appointmentFindOne).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-1',
      status: { $ne: 'cancelled' },
      startTime: {
        $gte: new Date('2026-12-20T18:00:00.000Z'),
        $lt: new Date('2026-12-20T18:01:00.000Z'),
      },
    }));
    const filter = appointmentFindOne.mock.calls[0][0];
    expect(filter['customerBooking.isCustomerBooking']).toBe(true);
    expect(filter.$and[1].$or).toEqual(expect.arrayContaining([{ salesperson: null }]));
  });

  it('looks for the same salesperson when one is assigned', async () => {
    appointmentFindOne.mockReturnValue(chain(null));
    await findDuplicateVisit({
      organizationId: 'org-1',
      startTime: new Date('2026-12-20T18:00:00.000Z'),
      leadId: '64b0000000000000000000aa',
      salespersonUserId: '64b0000000000000000000bb',
    });
    const filter = appointmentFindOne.mock.calls[0][0];
    expect(String(filter.$and[1]['salesperson.userId'])).toBe('64b0000000000000000000bb');
  });

  it('rejects a second create for that visit', async () => {
    appointmentFindOne.mockReturnValue(chain({ _id: 'existing' }));
    await expect(assertNoDuplicateVisit({
      organizationId: 'org-1',
      startTime: new Date('2026-12-20T18:00:00.000Z'),
      email: 'alex@example.com',
    })).rejects.toMatchObject({ statusCode: 409, message: 'This customer already has an appointment at that time.' });
  });

  it('does not query when there is no lead or customer identity', async () => {
    expect(await findDuplicateVisit({
      organizationId: 'org-1',
      startTime: new Date('2026-12-20T18:00:00.000Z'),
    })).toBeNull();
    expect(appointmentFindOne).not.toHaveBeenCalled();
  });
});
