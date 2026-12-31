const mockDealFindOne = jest.fn();
const mockHandoffFindOne = jest.fn();
const mockHandoffFind = jest.fn();
const mockHandoffCreate = jest.fn();
const mockTokenFindOne = jest.fn();
const mockTokenCreate = jest.fn();
const mockTokenExists = jest.fn();
const mockTokenUpdateOne = jest.fn();
const mockUserFindOne = jest.fn();
const mockVehicleFindOne = jest.fn();
const mockOrgFindById = jest.fn();
const mockOwnedFindOne = jest.fn();
const mockOwnedCreate = jest.fn();
const mockTransferFindOne = jest.fn();
const mockTransferCreate = jest.fn();
const mockContextFromRequest = jest.fn();
const mockCanViewDeal = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockDealFindOne(...args) },
}));
jest.mock('../../src/models/FinanceOfficeHandoff.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockHandoffFindOne(...args),
    find: (...args: unknown[]) => mockHandoffFind(...args),
    findById: jest.fn(),
    create: (...args: unknown[]) => mockHandoffCreate(...args),
  },
}));
jest.mock('../../src/models/CustomerInviteToken.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockTokenFindOne(...args),
    create: (...args: unknown[]) => mockTokenCreate(...args),
    exists: (...args: unknown[]) => mockTokenExists(...args),
    updateOne: (...args: unknown[]) => mockTokenUpdateOne(...args),
  },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockUserFindOne(...args) },
}));
jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockVehicleFindOne(...args) },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => mockOrgFindById(...args) },
}));
jest.mock('../../src/models/OwnedVehicle.model', () => ({
  OwnedVehicle: {
    findOne: (...args: unknown[]) => mockOwnedFindOne(...args),
    create: (...args: unknown[]) => mockOwnedCreate(...args),
  },
}));
jest.mock('../../src/models/GarageTransfer.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockTransferFindOne(...args),
    create: (...args: unknown[]) => mockTransferCreate(...args),
  },
}));
jest.mock('../../src/services/dealDesk/access', () => ({
  contextFromRequest: (...args: unknown[]) => mockContextFromRequest(...args),
  canViewDeal: (...args: unknown[]) => mockCanViewDeal(...args),
}));
jest.mock('../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendEmail: jest.fn() },
}));
jest.mock('../../src/services/notification.service', () => ({
  __esModule: true,
  default: { createNotification: jest.fn() },
}));
jest.mock('../../src/services/cache.service', () => ({
  __esModule: true,
  default: { invalidateByPrefix: jest.fn() },
}));
jest.mock('../../src/config', () => ({
  __esModule: true,
  default: {
    frontendUrl: 'https://www.suprah-app.com',
    push: { vapidSubject: 'mailto:unit-tests@example.test', vapidPublicKey: '', vapidPrivateKey: '' },
  },
}));

import {
  acceptHandoffInvite,
  getHandoffStatus,
  issueHandoffInvite,
  revokePendingHandoffsForDeal,
} from '../../src/services/financeOfficeHandoff.service';
import FinanceOfficeHandoff from '../../src/models/FinanceOfficeHandoff.model';

const ORG = '64b0000000000000000000aa';
const OTHER_ORG = '64b0000000000000000000bb';
const DEAL_ID = '64b0000000000000000000cc';

const signedDeal = {
  _id: DEAL_ID,
  organizationId: ORG,
  dealNumber: 12,
  stage: 'signed',
  customer: { email: 'alex@example.com', phone: '8015550100', firstName: 'Alex', lastName: 'Rivera' },
  vehicle: { vin: '1HGCM82633A004352', year: 2022, make: 'Honda', model: 'Civic' },
  salesperson: { id: 'sales-1' },
  financeManager: { id: 'fm-1' },
};

function req(actor: Record<string, unknown> = {}) {
  return { crmUser: { _id: 'sales-1', role: 'employee', ...actor }, orgId: ORG } as any;
}

function findOneResult(value: unknown) {
  const result: any = Promise.resolve(value);
  result.sort = () => Promise.resolve(value);
  result.select = () => ({ lean: async () => value });
  return result;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockContextFromRequest.mockResolvedValue({
    actor: { id: 'sales-1', name: 'Sam Sales', role: 'employee', orgId: ORG },
    roles: { isAdmin: false, isManager: false, isFm: false, isStaff: false },
  });
  mockCanViewDeal.mockReturnValue(true);
  mockDealFindOne.mockResolvedValue(signedDeal);
  mockHandoffFindOne.mockReturnValue(findOneResult(null));
  mockHandoffFind.mockResolvedValue([]);
  mockUserFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
  mockVehicleFindOne.mockResolvedValue({
    _id: 'veh-1',
    vin: '1HGCM82633A004352',
    year: 2022,
    make: 'Honda',
    modelName: 'Civic',
    mileage: 12,
    status: 'Ready for Sale',
    images: [],
    save: jest.fn(),
  });
  mockOrgFindById.mockReturnValue({ select: () => ({ lean: async () => ({ name: 'Sample Motors' }) }) });
  mockTokenExists.mockResolvedValue(null);
  mockTokenCreate.mockResolvedValue({ _id: 'tok-1', shortCode: 'Ab12Cd34' });
  mockTokenUpdateOne.mockResolvedValue({});
});

describe('finance-office handoff service', () => {
  it('does not return a deal from another organization', async () => {
    mockDealFindOne.mockResolvedValue(null);
    await expect(getHandoffStatus(req(), DEAL_ID)).rejects.toMatchObject({ statusCode: 404 });
    expect(mockDealFindOne).toHaveBeenCalledWith(expect.objectContaining({ _id: DEAL_ID }));
  });

  it('blocks an unrelated employee from inviting the buyer', async () => {
    mockContextFromRequest.mockResolvedValue({
      actor: { id: 'emp-9', name: 'Other', role: 'employee', orgId: ORG },
      roles: { isAdmin: false, isManager: false, isFm: false },
    });
    await expect(issueHandoffInvite(req({ _id: 'emp-9' }), DEAL_ID, 'link')).rejects.toMatchObject({ statusCode: 403 });
    expect(mockHandoffCreate).not.toHaveBeenCalled();
  });

  it('refuses to invite before the deal is signed', async () => {
    mockDealFindOne.mockResolvedValue({ ...signedDeal, stage: 'in_fi' });
    await expect(issueHandoffInvite(req(), DEAL_ID, 'link')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses to attach a buyer who already belongs to another dealership', async () => {
    mockUserFindOne.mockReturnValue({
      select: () => ({ lean: async () => ({ role: 'customer', organizationId: OTHER_ORG }) }),
    });
    await expect(issueHandoffInvite(req(), DEAL_ID, 'link')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('reuses a pending invite instead of creating a second one', async () => {
    const pending = {
      _id: 'hand-1',
      status: 'pending',
      shortCode: 'Ab12Cd34',
      boundEmail: 'alex@example.com',
      expiresAt: new Date(Date.now() + 86400000),
      lastSentAt: null,
      save: jest.fn(),
    };
    mockHandoffFindOne.mockReturnValue(findOneResult(pending));
    mockHandoffCreate.mockResolvedValue(pending);
    const result = await issueHandoffInvite(req(), DEAL_ID, 'link');
    expect(mockHandoffCreate).not.toHaveBeenCalled();
    expect(result.handoff?.link).toContain('/join/Ab12Cd34');
  });

  it('rejects accept when the signed-in email is not the bound buyer', async () => {
    mockTokenFindOne.mockResolvedValue({
      purpose: 'finance_handoff',
      financeHandoffId: 'hand-1',
      shortCode: 'Ab12Cd34',
    });
    (FinanceOfficeHandoff.findById as jest.Mock).mockResolvedValue({
      status: 'pending',
      boundEmail: 'alex@example.com',
      organizationId: ORG,
      dealDeskDealId: DEAL_ID,
      expiresAt: new Date(Date.now() + 86400000),
      save: jest.fn(),
    });
    mockDealFindOne.mockResolvedValue(signedDeal);
    await expect(
      acceptHandoffInvite(
        { _id: 'cust-2', email: 'other@example.com', role: 'customer', organizationId: ORG, emailVerified: true },
        'Ab12Cd34',
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects accept when the customer belongs to another dealership', async () => {
    mockTokenFindOne.mockResolvedValue({
      purpose: 'finance_handoff',
      financeHandoffId: 'hand-1',
    });
    (FinanceOfficeHandoff.findById as jest.Mock).mockResolvedValue({
      status: 'pending',
      boundEmail: 'alex@example.com',
      organizationId: ORG,
      dealDeskDealId: DEAL_ID,
      expiresAt: new Date(Date.now() + 86400000),
      save: jest.fn(),
    });
    await expect(
      acceptHandoffInvite(
        { _id: 'cust-1', email: 'alex@example.com', role: 'customer', organizationId: OTHER_ORG, emailVerified: true, save: jest.fn() },
        'Ab12Cd34',
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('returns the completed handoff again without transferring twice', async () => {
    mockTokenFindOne.mockResolvedValue({
      purpose: 'finance_handoff',
      financeHandoffId: 'hand-1',
    });
    (FinanceOfficeHandoff.findById as jest.Mock).mockResolvedValue({
      status: 'completed',
      customerUserId: 'cust-1',
      garageTransferId: 'xfer-1',
      boundEmail: 'alex@example.com',
    });
    const result = await acceptHandoffInvite(
      { _id: 'cust-1', email: 'alex@example.com', role: 'customer', organizationId: ORG, emailVerified: true },
      'Ab12Cd34',
    );
    expect(result.reused).toBe(true);
    expect(mockTransferCreate).not.toHaveBeenCalled();
  });

  it('revokes pending invites when a signed deal is unwound', async () => {
    const pending = {
      status: 'pending',
      inviteTokenId: 'tok-1',
      save: jest.fn(),
    };
    mockHandoffFind.mockResolvedValue([pending]);
    const count = await revokePendingHandoffsForDeal({ ...signedDeal, stage: 'in_fi' }, 'deal_unwound');
    expect(count).toBe(1);
    expect(pending.status).toBe('revoked');
    expect(mockTokenUpdateOne).toHaveBeenCalled();
  });

  it('does not revoke invites while the deal is still signed', async () => {
    const count = await revokePendingHandoffsForDeal(signedDeal, 'deal_unwound');
    expect(count).toBe(0);
    expect(mockHandoffFind).not.toHaveBeenCalled();
  });
});
