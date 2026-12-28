/**
 * Deal owner comes from the lead's sales rep, then online rep.
 * Assign writes the salesperson field the detail and summary read.
 */
const mockLeadFindOne = jest.fn();
const mockDealFindOne = jest.fn();
const mockDealFindOneAndUpdate = jest.fn();
const mockOwnerFromLead = jest.fn();
const mockOwnerForLeadDeal = jest.fn();
const mockTakeDealSalesperson = jest.fn();
const mockNextDealNumber = jest.fn();
const mockSave = jest.fn();
const saved: any[] = [];

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockLeadFindOne(...args) },
}));

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: Object.assign(
    function Deal(this: any, doc: any) {
      Object.assign(this, doc);
      this._id = 'deal-new';
      this.save = () => mockSave(this);
      saved.push(this);
    },
    {
      findOne: (...args: unknown[]) => mockDealFindOne(...args),
      findOneAndUpdate: (...args: unknown[]) => mockDealFindOneAndUpdate(...args),
      findById: jest.fn(),
    },
  ),
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  nextDealNumber: (...args: unknown[]) => mockNextDealNumber(...args),
}));
jest.mock('../../src/models/Vehicle.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/models/Customer.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/utils/crmStaff', () => ({ orgIdVariants: (orgId: string) => [orgId] }));
jest.mock('../../src/services/dealDesk/queue', () => ({ logEvent: jest.fn(), postSystemMessage: jest.fn() }));
jest.mock('../../src/services/dealDesk/realtime', () => ({ emitDealChanged: jest.fn(), emitToUser: jest.fn() }));
jest.mock('../../src/services/dealDesk/localityTax', () => ({ syncDealLocalityTax: jest.fn() }));
jest.mock('../../src/services/smsConsent', () => ({ lookupSmsConsentBadge: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/services/dealDesk/takeSalesperson', () => ({
  takeDealSalesperson: (...args: unknown[]) => mockTakeDealSalesperson(...args),
}));
jest.mock('../../src/services/dealDesk/vehicleSoldGuard', () => ({ assertVehicleAssignable: jest.fn() }));
jest.mock('../../src/services/dealDesk/ownerFallback', () => ({
  ownerFromLead: (...args: unknown[]) => mockOwnerFromLead(...args),
  ownerForLeadDeal: (...args: unknown[]) => mockOwnerForLeadDeal(...args),
}));

import mongoose from 'mongoose';
import { startDealForLead } from '../../src/services/dealDesk/fromLead';
import { assignDeal } from '../../src/services/dealDesk/assignment';
import { toDealDetail, toDealSummary } from '../../src/services/dealDesk/serialize';
import { rolesFor, type Actor } from '../../src/services/dealDesk/access';
const orgId = new mongoose.Types.ObjectId().toHexString();
const jasonId = new mongoose.Types.ObjectId().toHexString();
const repId = new mongoose.Types.ObjectId().toHexString();
const onlineId = new mongoose.Types.ObjectId().toHexString();
const leadId = new mongoose.Types.ObjectId().toHexString();

const jason: Actor = { id: jasonId, name: 'Jason Berry', email: 'jason@example.com', role: 'manager', orgId };
const roles = rolesFor(jason, { managerIds: [], reviewerIds: [], financeManagerIds: [] } as any);
const settings = { defaultTaxRate: 7.25, defaultDocFee: 399 } as any;
const leadQuery = (lead: unknown) => ({ select: () => ({ lean: async () => lead }) });
const dealQuery = (deal: unknown) => ({ sort: async () => deal });

beforeEach(() => {
  jest.clearAllMocks();
  saved.length = 0;
  mockNextDealNumber.mockResolvedValue(385);
  mockSave.mockResolvedValue(undefined);
  mockDealFindOne.mockReturnValue(dealQuery(null));
  mockOwnerFromLead.mockResolvedValue(null);
  mockOwnerForLeadDeal.mockResolvedValue({ id: repId, name: 'Toni Sales' });
  mockLeadFindOne.mockReturnValue(leadQuery({
    _id: leadId,
    firstName: 'Dana',
    lastName: 'Cole',
    assignedTo: repId,
    onlineRep: onlineId,
  }));
});

describe('startDealForLead owner', () => {
  it('sets the salesperson to the lead sales rep, not the logged-in manager', async () => {
    const { deal } = await startDealForLead(jason, roles, settings, leadId);
    expect(mockOwnerForLeadDeal).toHaveBeenCalledWith(orgId, expect.objectContaining({ assignedTo: repId }), jason);
    expect(String(deal.salesperson?.id)).toBe(repId);
    expect(deal.salesperson?.name).toBe('Toni Sales');
    expect(deal.createdBy?.name).toBe('Jason Berry');
    expect(deal.worksheet?.salesRepName).toBe('Toni Sales');
  });

  it('puts the lead sales rep on an unassigned open deal instead of the person who clicked', async () => {
    const open = { _id: 'deal-open', dealNumber: 387, stage: 'draft', salesperson: undefined };
    mockDealFindOne.mockReturnValue(dealQuery(open));
    mockOwnerFromLead.mockResolvedValue({ id: repId, name: 'Toni Sales' });
    mockDealFindOneAndUpdate.mockResolvedValue({ ...open, salesperson: { id: repId, name: 'Toni Sales' } });

    const result = await startDealForLead(jason, roles, settings, leadId);
    expect(result.reused).toBe(true);
    expect(mockTakeDealSalesperson).not.toHaveBeenCalled();
    expect(mockDealFindOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'deal-open' }),
      expect.objectContaining({ $set: expect.objectContaining({ salesperson: expect.objectContaining({ name: 'Toni Sales' }) }) }),
      { new: true },
    );
  });
});

describe('assign salesperson persists', () => {
  it('writes salesperson and salesRepName, and detail plus summary read that owner', async () => {
    const dealId = new mongoose.Types.ObjectId().toHexString();
    const DealDeskDeal = (await import('../../src/models/DealDeskDeal.model')).default as any;
    DealDeskDeal.findById = jest.fn().mockResolvedValue({
      _id: dealId,
      organizationId: orgId,
      stage: 'submitted',
      salesperson: { id: jasonId, name: 'Jason Berry' },
      worksheet: { salesRepName: 'Jason Berry' },
    });
    const updated = {
      _id: dealId,
      organizationId: orgId,
      dealNumber: 385,
      stage: 'submitted',
      salesperson: { id: repId, name: 'Toni Sales' },
      worksheet: { salesRepName: 'Toni Sales' },
      customer: { firstName: 'Dana', lastName: 'Cole' },
      fourSquare: {},
      documents: [],
    };
    DealDeskDeal.findOneAndUpdate = jest.fn().mockResolvedValue(updated);

    const result = await assignDeal(dealId, 'salesperson', { id: repId, name: 'Toni Sales' }, jason);
    expect(DealDeskDeal.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: dealId },
      { $set: expect.objectContaining({ salesperson: expect.objectContaining({ name: 'Toni Sales' }), 'worksheet.salesRepName': 'Toni Sales' }) },
      { new: true },
    );
    expect(toDealSummary(result).salesperson).toEqual({ id: repId, name: 'Toni Sales' });
    expect(toDealDetail(result).salesperson).toEqual({ id: repId, name: 'Toni Sales' });
  });
});
