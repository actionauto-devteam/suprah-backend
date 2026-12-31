const mockLeadFind = jest.fn();
const mockVehicleFind = jest.fn();
const mockVehicleFindOne = jest.fn();
const mockUserFind = jest.fn();

jest.mock('../../src/models/lead.model', () => ({ __esModule: true, default: { find: mockLeadFind } }));
jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: { find: mockVehicleFind, findOne: mockVehicleFindOne },
}));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { find: mockUserFind } }));

import {
  VEHICLE_LEAD_SUMMARY_ID_CAP,
  dedupeMatchedLeads,
  lastContactAt,
  listLeadsForVehicle,
  matchLeadToVehicle,
  parseVehicleLeadSummaryIds,
  parseVehicleLeadsQuery,
  summarizeLeadsForVehicles,
  visibleLeadFilter,
} from '../../src/services/vehicleLeads.service';
import { MY_LEADS_CLOSED_STATUSES, NON_CUSTOMER_LEAD_STATUSES } from '../../src/constants/leadStatus';

const ORG = '507f1f77bcf86cd799439011';
const VEHICLE_ID = '665f0c2a9b1e4a0012ab34cd';
const OTHER_VEHICLE_ID = '665f0c2a9b1e4a0012ab34ce';
const LEAD_A = '665f0c2a9b1e4a0012ab99aa';
const LEAD_B = '665f0c2a9b1e4a0012ab99ab';
const LEAD_C = '665f0c2a9b1e4a0012ab99ac';
const USER_ID = '665f0c2a9b1e4a0012ab11bb';

function selectLean(value: unknown) {
  return { select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(value) })) };
}

const vehicle = {
  _id: VEHICLE_ID,
  vin: '1HGCM82633A004352',
  stockNumber: 'P1234',
  organizationId: ORG,
  isDeleted: false,
};

function lead(overrides: Record<string, unknown> = {}) {
  return {
    _id: LEAD_A,
    firstName: 'Alex',
    lastName: 'Rivera',
    phone: '8015550100',
    source: 'Cars.com',
    channel: 'adf',
    status: 'Working',
    vehicleId: null,
    vehicle: {},
    assignedTo: USER_ID,
    createdAt: new Date('2026-12-18T16:04:00.000Z'),
    updatedAt: new Date('2026-12-18T17:00:00.000Z'),
    followUp: { lastActivityAt: new Date('2026-12-18T18:22:00.000Z') },
    organizationId: ORG,
    ...overrides,
  };
}

describe('vehicle lead matching', () => {
  it('matches vehicleId before VIN and stock', () => {
    expect(matchLeadToVehicle(lead({ vehicleId: VEHICLE_ID, vehicle: { vin: 'OTHER', stock: 'ZZ' } }), vehicle)).toBe('vehicleId');
  });

  it('matches VIN case-insensitively after trimming', () => {
    expect(matchLeadToVehicle(lead({ vehicle: { vin: '  1hgcm82633a004352 ' } }), vehicle)).toBe('vin');
  });

  it('matches stock case-insensitively after trimming', () => {
    expect(matchLeadToVehicle(lead({ vehicle: { stock: ' p1234 ' } }), vehicle)).toBe('stock');
  });

  it('does not match empty or N/A stock numbers', () => {
    expect(matchLeadToVehicle(lead({ vehicle: { stock: 'N/A' } }), { ...vehicle, stockNumber: 'N/A' })).toBeNull();
    expect(matchLeadToVehicle(lead({ vehicle: { stock: '' } }), { ...vehicle, stockNumber: '' })).toBeNull();
  });

  it('dedupes a lead that matches on more than one rule', () => {
    const matched = dedupeMatchedLeads(
      [
        lead({ vehicleId: VEHICLE_ID, vehicle: { vin: vehicle.vin, stock: vehicle.stockNumber } }),
        lead({ vehicleId: VEHICLE_ID, vehicle: { vin: vehicle.vin, stock: vehicle.stockNumber } }),
      ],
      vehicle,
    );
    expect(matched).toHaveLength(1);
    expect(matched[0].match).toBe('vehicleId');
  });

  it('uses lastActivityAt, then lastCustomerActivityAt, then updatedAt', () => {
    expect(lastContactAt(lead())).toBe('2026-12-18T18:22:00.000Z');
    expect(
      lastContactAt(lead({ followUp: { lastCustomerActivityAt: new Date('2026-12-17T00:00:00.000Z') } })),
    ).toBe('2026-12-17T00:00:00.000Z');
    expect(lastContactAt(lead({ followUp: {} }))).toBe('2026-12-18T17:00:00.000Z');
  });
});

describe('vehicle lead query parsing and caps', () => {
  it('defaults pagination and omits closed leads', () => {
    expect(parseVehicleLeadsQuery({})).toEqual({ page: 1, limit: 50, status: undefined, includeClosed: false });
  });

  it('rejects a limit above 100 and a non-integer page', () => {
    expect(() => parseVehicleLeadsQuery({ limit: '101' })).toThrow(/limit cannot exceed 100/);
    expect(() => parseVehicleLeadsQuery({ page: '0' })).toThrow(/page must be a positive integer/);
  });

  it('caps summary ids at 50 and rejects missing or invalid ids', () => {
    expect(VEHICLE_LEAD_SUMMARY_ID_CAP).toBe(50);
    expect(() => parseVehicleLeadSummaryIds('')).toThrow(/ids is required/);
    expect(() => parseVehicleLeadSummaryIds('not-an-id')).toThrow(/ids must be vehicle ids/);
    const tooMany = Array.from({ length: 51 }, (_, index) => `665f0c2a9b1e4a0012ab${String(index).padStart(4, '0')}`);
    expect(() => parseVehicleLeadSummaryIds(tooMany.join(','))).toThrow(/cannot include more than 50/);
  });

  it('dedupes repeated summary ids', () => {
    expect(parseVehicleLeadSummaryIds(`${VEHICLE_ID},${VEHICLE_ID}`)).toEqual([VEHICLE_ID]);
  });

  it('excludes combined leads, Not a Lead, Test Lead, and closed statuses by default', () => {
    expect(visibleLeadFilter({ includeClosed: false })).toEqual({
      'combinedInto.leadId': { $exists: false },
      status: { $nin: [...MY_LEADS_CLOSED_STATUSES, ...NON_CUSTOMER_LEAD_STATUSES] },
    });
    expect(visibleLeadFilter({ includeClosed: true })).toEqual({
      'combinedInto.leadId': { $exists: false },
      status: { $nin: NON_CUSTOMER_LEAD_STATUSES },
    });
  });
});

describe('vehicle lead queries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVehicleFindOne.mockReturnValue(selectLean(vehicle));
    mockVehicleFind.mockReturnValue(selectLean([vehicle]));
    mockLeadFind.mockReturnValue(selectLean([]));
    mockUserFind.mockReturnValue(selectLean([{ _id: USER_ID, name: 'Jordan Hale', email: 'jordan@example.test' }]));
  });

  it('scopes vehicle and lead lookups to the caller organization', async () => {
    mockLeadFind.mockReturnValue(selectLean([lead({ vehicleId: VEHICLE_ID })]));

    await listLeadsForVehicle(ORG, VEHICLE_ID, { page: 1, limit: 50, includeClosed: false });

    expect(mockVehicleFindOne).toHaveBeenCalledWith({
      _id: VEHICLE_ID,
      organizationId: ORG,
      isDeleted: false,
    });
    const leadQuery = mockLeadFind.mock.calls[0][0];
    expect(leadQuery.organizationId.$in.map(String)).toEqual(expect.arrayContaining([ORG]));
    expect(leadQuery['combinedInto.leadId']).toEqual({ $exists: false });
    expect(mockUserFind.mock.calls[0][0].organizationId.$in.map(String)).toEqual(expect.arrayContaining([ORG]));
  });

  it('returns 404 when the vehicle is not in this organization', async () => {
    mockVehicleFindOne.mockReturnValue(selectLean(null));
    await expect(listLeadsForVehicle(ORG, VEHICLE_ID, { page: 1, limit: 50, includeClosed: false })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(mockLeadFind).not.toHaveBeenCalled();
  });

  it('lists matching leads newest first and fills salesperson names', async () => {
    mockLeadFind.mockReturnValue(
      selectLean([
        lead({
          _id: LEAD_B,
          firstName: 'Older',
          createdAt: new Date('2026-12-17T16:04:00.000Z'),
          vehicle: { vin: '1hgcm82633a004352' },
        }),
        lead({
          _id: LEAD_A,
          vehicleId: VEHICLE_ID,
          vehicle: { vin: vehicle.vin, stock: vehicle.stockNumber },
        }),
        lead({
          _id: LEAD_C,
          firstName: 'Stock',
          createdAt: new Date('2026-12-16T16:04:00.000Z'),
          vehicle: { stock: 'p1234' },
        }),
      ]),
    );

    const result = await listLeadsForVehicle(ORG, VEHICLE_ID, { page: 1, limit: 50, includeClosed: false });

    expect(result.leads.map((row) => row.id)).toEqual([LEAD_A, LEAD_B, LEAD_C]);
    expect(result.leads[0]).toMatchObject({
      firstName: 'Alex',
      lastName: 'Rivera',
      salesperson: 'Jordan Hale',
      assignedTo: USER_ID,
      match: 'vehicleId',
      lastContactAt: '2026-12-18T18:22:00.000Z',
    });
    expect(result.leadCount).toBe(3);
    expect(result.newestLeadAt).toBe('2026-12-18T16:04:00.000Z');
    expect(result.total).toBe(3);
  });

  it('builds one batched lead query for a page of vehicles', async () => {
    mockVehicleFind.mockReturnValue(
      selectLean([
        vehicle,
        { _id: OTHER_VEHICLE_ID, vin: 'JH4KA7561PC008269', stockNumber: 'P9999', organizationId: ORG, isDeleted: false },
      ]),
    );
    mockLeadFind.mockReturnValue(
      selectLean([
        lead({ _id: LEAD_A, vehicleId: VEHICLE_ID }),
        lead({
          _id: LEAD_B,
          createdAt: new Date('2026-12-10T00:00:00.000Z'),
          vehicle: { vin: 'jh4ka7561pc008269' },
        }),
      ]),
    );

    const summaries = await summarizeLeadsForVehicles(ORG, [VEHICLE_ID, OTHER_VEHICLE_ID]);

    expect(mockVehicleFind).toHaveBeenCalledTimes(1);
    expect(mockLeadFind).toHaveBeenCalledTimes(1);
    expect(mockVehicleFind.mock.calls[0][0]).toMatchObject({ organizationId: ORG, isDeleted: false });
    expect(summaries).toEqual([
      { vehicleId: VEHICLE_ID, leadCount: 1, newestLeadAt: '2026-12-18T16:04:00.000Z' },
      { vehicleId: OTHER_VEHICLE_ID, leadCount: 1, newestLeadAt: '2026-12-10T00:00:00.000Z' },
    ]);
  });

  it('omits vehicles that are not in the caller organization from summaries', async () => {
    mockVehicleFind.mockReturnValue(selectLean([vehicle]));
    mockLeadFind.mockReturnValue(selectLean([lead({ vehicleId: VEHICLE_ID })]));

    const summaries = await summarizeLeadsForVehicles(ORG, [VEHICLE_ID, OTHER_VEHICLE_ID]);

    expect(summaries).toEqual([{ vehicleId: VEHICLE_ID, leadCount: 1, newestLeadAt: '2026-12-18T16:04:00.000Z' }]);
  });
});
