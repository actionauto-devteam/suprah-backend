const mockFindOne = jest.fn();
const mockLeadFindOne = jest.fn();
const mockLeadUpdate = jest.fn();
const mockCrmFind = jest.fn();
const mockUserFindOne = jest.fn();
const mockVehicleFindOne = jest.fn();
const mockCustomerFindOne = jest.fn();
const mockGetSettings = jest.fn();
const mockNextDealNumber = jest.fn();
const mockLogEvent = jest.fn();
const mockEmit = jest.fn();
const mockSave = jest.fn();
const mockSaved: any[] = [];
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: Object.assign(
    function Deal(this: any, doc: any) {
      Object.assign(this, doc);
      this._id = 'deal-1';
      this.save = () => mockSave(this);
      mockSaved.push(this);
    },
    { findOne: (...args: unknown[]) => mockFindOne(...args) },
  ),
}));

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockLeadFindOne(...args),
    updateOne: (...args: unknown[]) => mockLeadUpdate(...args),
    find: jest.fn(),
  },
}));

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockCrmFind(...args) },
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockUserFindOne(...args) },
}));

jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockVehicleFindOne(...args) },
}));

jest.mock('../../src/models/Customer.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockCustomerFindOne(...args) },
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  nextDealNumber: (...args: unknown[]) => mockNextDealNumber(...args),
}));

jest.mock('../../src/services/dealDesk/access', () => ({
  getSettings: (...args: unknown[]) => mockGetSettings(...args),
}));

jest.mock('../../src/services/dealDesk/queue', () => ({
  logEvent: (...args: unknown[]) => mockLogEvent(...args),
}));

jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitDealChanged: (...args: unknown[]) => mockEmit(...args),
}));

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: mockLogger,
}));

import { ensureDealersCloudCreditDeal, finishDealersCloudCreditApp } from '../../src/services/dealersCloud/creditAppDeal';
import { toDealSummary } from '../../src/services/dealDesk/serialize';

const ORG = '507f1f77bcf86cd799439011';
const LEAD = '507f1f77bcf86cd799439012';
const USER = '507f1f77bcf86cd799439013';

const query = (value: unknown) => ({
  select: () => ({ lean: async () => value }),
});

const leadDoc = {
  _id: LEAD,
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane.doe@example.com',
  phone: '801-555-0148',
  status: 'New',
  source: 'Third-Party Lead',
  comments: 'SSN: 123-45-6789 DOB: 01/02/1980 Monthly income: $4,200',
  vehicle: { year: '2022', make: 'Toyota', model: 'Camry', vin: '1HGBH41JXMN109186' },
};

describe('DealersCloud credit app deal creation', () => {
  const savedFlag = process.env.DEALERS_CLOUD_CREDIT_APP_DEALS;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSaved.length = 0;
    process.env.DEALERS_CLOUD_CREDIT_APP_DEALS = 'true';
    mockSave.mockResolvedValue(undefined);
    mockNextDealNumber.mockResolvedValue(17);
    mockGetSettings.mockResolvedValue({ defaultTaxRate: 7.25, defaultDocFee: 399 });
    mockLeadUpdate.mockResolvedValue({ modifiedCount: 1 });
    mockLeadFindOne.mockReturnValue({ select: () => ({ lean: async () => leadDoc }) });
    mockCrmFind.mockReturnValue({
      select: () => ({ limit: () => ({ lean: async () => [{ _id: USER, fullName: 'Leonardo Filadoro', email: 'lj@example.com' }] }) }),
    });
    mockFindOne.mockReturnValue(query(null));
    mockUserFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
  });

  afterAll(() => {
    if (savedFlag === undefined) delete process.env.DEALERS_CLOUD_CREDIT_APP_DEALS;
    else process.env.DEALERS_CLOUD_CREDIT_APP_DEALS = savedFlag;
  });

  it('does nothing while the feature flag is off', async () => {
    process.env.DEALERS_CLOUD_CREDIT_APP_DEALS = 'false';
    await expect(ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366807', source: 'DealersCloud' },
      salespersonName: 'LJ',
    })).resolves.toEqual({ status: 'skipped', reason: 'flag_off' });
    expect(mockFindOne).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('creates one draft deal, maps the salesperson, and emits the live update', async () => {
    const result = await ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366807', source: 'DealersCloud', provider: 'Credit Application', leadType: 'Credit Application' },
      salespersonName: 'LJ',
    });

    expect(result).toEqual({ status: 'created', reason: 'created', dealId: 'deal-1' });
    expect(mockSaved).toHaveLength(1);
    const deal = mockSaved[0];
    expect(deal).toMatchObject({
      source: 'dealerscloud',
      stage: 'draft',
      dealNumber: 17,
      salesperson: { name: 'Leonardo Filadoro' },
      externalRefs: { dealersCloud: { id: '6366807', source: 'DealersCloud', provider: 'Credit Application' } },
      worksheet: { leadSource: 'DealersCloud', sourceProvider: 'DealersCloud' },
      fourSquare: expect.objectContaining({ purchaseType: 'finance' }),
      customer: expect.objectContaining({ firstName: 'Jane', lastName: 'Doe', email: 'jane.doe@example.com', leadId: LEAD }),
    });
    const summary = toDealSummary(deal);
    expect(summary.creditAppReceived).toBe(true);
    expect(summary.missingItems.map((item) => item.code)).toEqual(
      expect.arrayContaining(['sale_price', 'gross_monthly_income', 'credit_app', 'drivers_license']),
    );
    expect(summary.missingItems.map((item) => item.code)).not.toEqual(
      expect.arrayContaining(['customer_name', 'customer_contact', 'salesperson']),
    );
    expect(deal.financeManager).toBeUndefined();
    expect(deal.creditApp).toBeUndefined();
    expect(deal.coBuyer).toBeUndefined();
    const stored = JSON.stringify(deal);
    expect(stored).not.toContain('123-45-6789');
    expect(stored).not.toContain('01/02/1980');
    expect(stored).not.toContain('4,200');
    expect(mockEmit).toHaveBeenCalledWith(deal, 'created');
    expect(mockLogEvent).toHaveBeenCalledWith(deal, null, 'created', expect.objectContaining({ source: 'dealerscloud', dealersCloudId: '6366807' }));
  });

  it('does not create a second deal for the same DealersCloud credit app', async () => {
    mockFindOne.mockImplementation((filter: any) => {
      if (filter['externalRefs.dealersCloud.id']) return query({ _id: 'existing-deal' });
      return query(null);
    });
    await expect(ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366807', source: 'DealersCloud' },
    })).resolves.toEqual({ status: 'skipped', reason: 'duplicate_dealerscloud_id', dealId: 'existing-deal' });
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('does not create a second open deal for the same lead', async () => {
    mockFindOne.mockImplementation((filter: any) => {
      if (filter['customer.leadId']) return query({ _id: 'open-deal' });
      return query(null);
    });
    await expect(ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366808', source: 'DealersCloud' },
    })).resolves.toEqual({ status: 'skipped', reason: 'open_deal_exists', dealId: 'open-deal' });
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('treats a unique-index collision as the same credit app', async () => {
    mockSave.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 11000 }));
    mockFindOne
      .mockReturnValueOnce(query(null))
      .mockReturnValueOnce(query(null))
      .mockReturnValueOnce(query({ _id: 'raced-deal' }));
    await expect(ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366807', source: 'DealersCloud' },
      salespersonName: 'LJ',
    })).resolves.toEqual({ status: 'skipped', reason: 'duplicate_dealerscloud_id', dealId: 'raced-deal' });
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('leaves the salesperson unassigned when the ADF name does not match', async () => {
    const result = await ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366811', source: 'DealersCloud' },
      salespersonName: 'Not On The Roster',
    });
    expect(result.status).toBe('created');
    expect(mockSaved[0].salesperson).toBeUndefined();
    expect(mockSaved[0].financeManager).toBeUndefined();
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ salesperson: 'Not On The Roster', reason: 'no_match' }),
      expect.stringContaining('did not match'),
    );
  });

  it('stamps the lead and still will not duplicate an existing deal', async () => {
    mockFindOne.mockImplementation((filter: any) => {
      if (filter['externalRefs.dealersCloud.id']) return query({ _id: 'existing-deal' });
      return query(null);
    });
    const result = await finishDealersCloudCreditApp({
      organizationId: ORG,
      leadId: LEAD,
      salespersonName: 'LJ',
      leadDraft: {
        dealersCloudCreditApp: true,
        externalRefs: { dealersCloud: { id: '6366807', source: 'DealersCloud', provider: 'Credit Application' } },
      },
    });
    expect(result).toEqual({ status: 'skipped', reason: 'duplicate_dealerscloud_id', dealId: 'existing-deal' });
    expect(mockLeadUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: LEAD }),
      expect.objectContaining({ $addToSet: { labels: 'Credit Application' } }),
    );
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('records the co-applicant on the draft deal without credit-file fields', async () => {
    const result = await ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366820', source: 'DealersCloud' },
      salespersonName: 'LJ',
      coApplicants: [{
        firstName: 'Jordan',
        lastName: 'Nguyen',
        email: 'family@example.com',
        phone: '801-555-0161',
        relationship: 'co-applicant',
      }],
    });
    expect(result.status).toBe('created');
    expect(mockSaved[0].coBuyer).toEqual({
      present: true,
      firstName: 'Jordan',
      lastName: 'Nguyen',
      email: 'family@example.com',
      phone: '801-555-0161',
      relationship: 'co-applicant',
    });
    expect(mockSaved[0].coBuyer.grossMonthlyIncome).toBeUndefined();
    expect(JSON.stringify(mockSaved[0])).not.toMatch(/ssn|dateOfBirth|driversLicense/i);
  });

  it('does not open a deal for a sold lead', async () => {
    mockLeadFindOne.mockReturnValue({
      select: () => ({ lean: async () => ({ ...leadDoc, status: 'Sold' }) }),
    });
    await expect(ensureDealersCloudCreditDeal({
      organizationId: ORG,
      leadId: LEAD,
      dealersCloud: { id: '6366812', source: 'DealersCloud' },
    })).resolves.toEqual({ status: 'skipped', reason: 'lead_closed' });
    expect(mockSave).not.toHaveBeenCalled();
  });
});
