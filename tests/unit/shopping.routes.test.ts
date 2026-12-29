const mockLoadSettings = jest.fn();
const mockBuildStatus = jest.fn();
const mockListInventory = jest.fn();
const mockListJobs = jest.fn();
const mockSubmitJob = jest.fn();
const mockAuthValuationKey = jest.fn();
const mockListStaffCustomers = jest.fn();
const mockListHeld = jest.fn();
const mockListInterests = jest.fn();

jest.mock('../../src/middleware/auth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    const role = String(req.headers['x-test-role'] || '');
    if (!role || role === 'anonymous') {
      const { ApiError } = require('../../src/utils/ApiError');
      next(new ApiError(401, 'Please sign in to continue.'));
      return;
    }
    req.user = {
      _id: req.headers['x-test-user'] || 'user-1',
      role,
      organizationId: req.headers['x-test-org'] || 'org-a',
      organizationRole: role === 'admin' ? 'admin' : role === 'employee' ? 'member' : undefined,
      name: 'Test User',
      email: 'user@example.com',
    };
    req.orgId = req.headers['x-test-org'] || 'org-a';
    req.orgRole = req.user.organizationRole;
    next();
  },
}));

jest.mock('../../src/middleware/org.middleware', () => ({
  requireOrg: (req: any, _res: any, next: any) => {
    if (!req.orgId) {
      const { ApiError } = require('../../src/utils/ApiError');
      next(new ApiError(403, 'Organization context required.'));
      return;
    }
    next();
  },
}));

jest.mock('../../src/services/shopping/settings', () => {
  const actual = jest.requireActual('../../src/services/shopping/settings');
  return {
    ...actual,
    loadSettings: (...args: unknown[]) => mockLoadSettings(...args),
    getOrCreateSettings: jest.fn(),
  };
});

jest.mock('../../src/services/shopping/profile', () => ({
  buildShoppingStatus: (...args: unknown[]) => mockBuildStatus(...args),
  confirmMileage: jest.fn(),
  saveCustomerLoanInputs: jest.fn(),
  selectTradeVehicle: jest.fn(),
  getOrCreateProfile: jest.fn(),
}));

jest.mock('../../src/services/shopping/inventory', () => ({
  listShoppingInventory: (...args: unknown[]) => mockListInventory(...args),
  getShoppingVehicle: jest.fn(),
  estimateForVehicle: jest.fn(),
}));

jest.mock('../../src/services/shopping/valuation', () => ({
  listAssistantJobs: (...args: unknown[]) => mockListJobs(...args),
  submitAssistantValuation: (...args: unknown[]) => mockSubmitJob(...args),
  recordStaffValuation: jest.fn(),
  reviewHeldValuation: jest.fn(),
}));

jest.mock('../../src/services/shopping/staffLists', () => ({
  listStaffShoppingCustomers: (...args: unknown[]) => mockListStaffCustomers(...args),
  listHeldValuationsForStaff: (...args: unknown[]) => mockListHeld(...args),
  listShoppingInterestsForStaff: (...args: unknown[]) => mockListInterests(...args),
}));

jest.mock('../../src/services/shopping/apiKey', () => ({
  authenticateShoppingValuationApiKey: (...args: unknown[]) => mockAuthValuationKey(...args),
  createShoppingValuationApiKey: jest.fn(),
  listShoppingValuationApiKeys: jest.fn(),
  revokeShoppingValuationApiKey: jest.fn(),
}));

import express from 'express';
import request from 'supertest';
import customerShoppingRoute from '../../src/routes/customerShopping.route';
import shoppingEstimateAdminRoute from '../../src/routes/shoppingEstimateAdmin.route';
import shoppingValuationAssistantRoute from '../../src/routes/shoppingValuationAssistant.route';

function errorHandler(err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) {
  res.status(err?.statusCode || 500).json({ success: false, message: err?.message || 'error' });
}

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/customer/shopping', customerShoppingRoute);
  server.use('/api/shopping-estimates', shoppingEstimateAdminRoute);
  server.use('/api/shopping-valuation', shoppingValuationAssistantRoute);
  server.use(errorHandler);
  return server;
}

describe('payment-difference shopping auth and isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLoadSettings.mockResolvedValue({
      enabled: true,
      standardTermMonths: 72,
      assumedAprPercent: 7.5,
      docFee: 399,
      otherFees: 0,
      taxRatePercent: 7.45,
      taxTradeCredit: true,
      valuationMaxAgeDays: 14,
      mileageConfirmationMaxAgeDays: 30,
      mileageToleranceMiles: 500,
      maxImplausibleJumpMiles: 3000,
      maxSwingPercent: 25,
      assistantValuationSource: 'carketa',
    });
    mockBuildStatus.mockResolvedValue({ state: 'ready', featureEnabled: true });
    mockListInventory.mockResolvedValue({
      vehicles: [{ id: 'car-1', paymentDifference: 60, estimateAvailable: true }],
      total: 1,
      pagination: { page: 1, limit: 12, total: 1, totalPages: 1 },
    });
    mockListJobs.mockResolvedValue([{ lookupId: 'vl_1', vin: 'VIN', mileage: 1000, requestedGrade: 4 }]);
    mockSubmitJob.mockResolvedValue({ status: 'accepted', lookupId: 'vl_1' });
    mockListStaffCustomers.mockResolvedValue({
      customers: [{ userId: 'cust-1', name: 'Alex Buyer', email: 'alex@example.com', state: 'valuation_pending' }],
      total: 1,
      pagination: { page: 1, limit: 25, total: 1, totalPages: 1 },
    });
    mockListHeld.mockResolvedValue([
      {
        id: 'held-1',
        previousValue: 12000,
        customer: { userId: 'cust-1', name: 'Alex Buyer', email: 'alex@example.com' },
        tradeVehicle: { ownedVehicleId: 'ov-1', year: '2019', make: 'Honda', model: 'Civic', trim: 'LX', vin: 'VIN' },
      },
    ]);
    mockListInterests.mockResolvedValue([
      {
        id: 'int-1',
        customer: { userId: 'cust-1', name: 'Alex Buyer', email: 'alex@example.com' },
        tradeVehicle: { ownedVehicleId: 'ov-1', year: '2019', make: 'Honda', model: 'Civic', trim: 'LX', vin: 'VIN' },
        listing: { vehicleId: 'car-1', year: 2022, make: 'Toyota', model: 'RAV4', trim: 'XLE', stockNumber: 'L1' },
      },
    ]);
    mockAuthValuationKey.mockImplementation(async (authorization: unknown) => {
      const { ApiError } = require('../../src/utils/ApiError');
      if (typeof authorization !== 'string' || !authorization.startsWith('Bearer svk_')) {
        throw new ApiError(401, 'Unauthorized');
      }
      if (authorization.includes('revoked')) throw new ApiError(401, 'Unauthorized');
      return {
        id: 'key-1',
        organizationId: 'org-a',
        scopes: ['valuation:list', 'valuation:submit'],
      };
    });
  });

  test('customer shopping requires a signed-in customer', async () => {
    await request(app()).get('/api/customer/shopping/status').expect(401);
    await request(app()).get('/api/customer/shopping/status').set('x-test-role', 'employee').expect(403);
  });

  test('inventory is requested only for the customer organization', async () => {
    const res = await request(app())
      .get('/api/customer/shopping/inventory')
      .set('x-test-role', 'customer')
      .set('x-test-org', 'org-a')
      .expect(200);
    expect(mockListInventory).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-a', userId: 'user-1' }));
    expect(res.body.data.hideStickerPrice).toBe(true);
    expect(res.body.data.vehicles[0].price).toBeUndefined();
    expect(res.body.data.vehicles[0].cost).toBeUndefined();
  });

  test('staff settings stay on the staff org and customers cannot open them', async () => {
    await request(app()).get('/api/shopping-estimates/settings').set('x-test-role', 'customer').expect(403);
    await request(app())
      .put('/api/shopping-estimates/settings')
      .set('x-test-role', 'employee')
      .send({ assumedAprPercent: 7.5 })
      .expect(403);
  });

  test('assistant key can list jobs for its org and cannot use a customer token', async () => {
    await request(app()).get('/api/shopping-valuation/jobs').expect(401);
    const res = await request(app())
      .get('/api/shopping-valuation/jobs')
      .set('Authorization', 'Bearer svk_test')
      .expect(200);
    expect(mockAuthValuationKey).toHaveBeenCalled();
    expect(mockListJobs).toHaveBeenCalledWith('org-a');
    expect(res.body.data.jobs[0].lookupId).toBe('vl_1');
    expect(JSON.stringify(res.body)).not.toMatch(/email|phone|userId|payoff/i);
  });

  test('staff customer and recognition lists stay staff-only and org-scoped', async () => {
    await request(app()).get('/api/shopping-estimates/customers').set('x-test-role', 'customer').expect(403);
    await request(app())
      .get('/api/shopping-valuation/jobs')
      .set('Authorization', 'Bearer svk_test')
      .expect(200);
    await request(app()).get('/api/shopping-estimates/customers').set('Authorization', 'Bearer svk_test').expect(401);

    const customers = await request(app())
      .get('/api/shopping-estimates/customers?scope=needs_valuation&q=alex&page=1&limit=25')
      .set('x-test-role', 'employee')
      .set('x-test-org', 'org-a')
      .expect(200);
    expect(mockListStaffCustomers).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-a', scope: 'needs_valuation', q: 'alex' }),
    );
    expect(customers.body.data.customers[0].email).toBe('alex@example.com');
    expect(customers.body.data.pagination.limit).toBe(25);

    const held = await request(app())
      .get('/api/shopping-estimates/valuations/held')
      .set('x-test-role', 'employee')
      .set('x-test-org', 'org-a')
      .expect(200);
    expect(mockListHeld).toHaveBeenCalledWith('org-a');
    expect(held.body.data[0].customer.name).toBe('Alex Buyer');
    expect(held.body.data[0].previousValue).toBe(12000);

    const interests = await request(app())
      .get('/api/shopping-estimates/interests')
      .set('x-test-role', 'admin')
      .set('x-test-org', 'org-a')
      .expect(200);
    expect(mockListInterests).toHaveBeenCalledWith('org-a');
    expect(interests.body.data[0].listing.stockNumber).toBe('L1');
  });

  test('revoked or missing assistant keys are rejected', async () => {
    const { ApiError } = require('../../src/utils/ApiError');
    mockAuthValuationKey.mockRejectedValue(new ApiError(401, 'Unauthorized'));
    await request(app())
      .post('/api/shopping-valuation/jobs/vl_1')
      .set('Authorization', 'Bearer svk_revoked')
      .send({ source: 'carketa', grade: 4, value: 12000, asOf: '2026-12-28' })
      .expect(401);
  });
});
