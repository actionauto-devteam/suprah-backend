const mockListLeadsForVehicle = jest.fn();
const mockSummarizeLeadsForVehicles = jest.fn();

jest.mock('../../src/services/vehicleLeads.service', () => {
  const actual = jest.requireActual('../../src/services/vehicleLeads.service');
  return {
    ...actual,
    listLeadsForVehicle: mockListLeadsForVehicle,
    summarizeLeadsForVehicles: mockSummarizeLeadsForVehicles,
  };
});

import authorize from '../../src/middleware/role.middleware';
import { getVehicleLeadSummaries, getVehicleLeads } from '../../src/controllers/vehicleLeads.controller';

const ORG = '507f1f77bcf86cd799439011';
const VEHICLE_ID = '665f0c2a9b1e4a0012ab34cd';

function mockRes() {
  return { json: jest.fn(), status: jest.fn().mockReturnThis() };
}

async function run(handler: Function, req: any) {
  const res = mockRes();
  const next = jest.fn();
  handler(req, res, next);
  await new Promise((resolve) => setImmediate(resolve));
  return { res, next };
}

describe('vehicle leads permissions and request caps', () => {
  const staffOnly = authorize(
    ['super_admin', 'admin', 'employee'],
    "Only your organization's staff can view or change inventory details.",
  );

  beforeEach(() => {
    jest.clearAllMocks();
    mockListLeadsForVehicle.mockResolvedValue({ leads: [], leadCount: 0 });
    mockSummarizeLeadsForVehicles.mockResolvedValue([]);
  });

  it('lets inventory staff through and rejects customers', () => {
    const nextStaff = jest.fn();
    staffOnly({ user: { role: 'employee' }, orgRole: 'employee' } as any, {} as any, nextStaff);
    expect(nextStaff).toHaveBeenCalledWith();

    const nextCustomer = jest.fn();
    staffOnly({ user: { role: 'customer' }, orgRole: 'customer' } as any, {} as any, nextCustomer);
    expect(nextCustomer.mock.calls[0][0]).toEqual(expect.objectContaining({ statusCode: 403 }));
  });

  it('requires organization context before listing vehicle leads', async () => {
    const { next } = await run(getVehicleLeads, { params: { id: VEHICLE_ID }, query: {}, orgId: '' });
    expect(next.mock.calls[0][0]).toEqual(expect.objectContaining({ statusCode: 403 }));
    expect(mockListLeadsForVehicle).not.toHaveBeenCalled();
  });

  it('rejects a summary request with too many ids', async () => {
    const ids = Array.from({ length: 51 }, (_, index) => `665f0c2a9b1e4a0012ab${String(index).padStart(4, '0')}`).join(',');
    const { next } = await run(getVehicleLeadSummaries, { query: { ids }, orgId: ORG });
    expect(next.mock.calls[0][0]).toEqual(expect.objectContaining({ statusCode: 400 }));
    expect(mockSummarizeLeadsForVehicles).not.toHaveBeenCalled();
  });

  it('passes the caller organization into the lead list lookup', async () => {
    const { res, next } = await run(getVehicleLeads, {
      params: { id: VEHICLE_ID },
      query: { limit: '50' },
      orgId: ORG,
    });
    expect(next).not.toHaveBeenCalled();
    expect(mockListLeadsForVehicle).toHaveBeenCalledWith(ORG, VEHICLE_ID, {
      page: 1,
      limit: 50,
      status: undefined,
      includeClosed: false,
    });
    expect(res.json).toHaveBeenCalled();
  });
});
