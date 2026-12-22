const mockLeadFindOne = jest.fn();
const mockDealFindOne = jest.fn();
const mockTakeDealSalesperson = jest.fn();

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockLeadFindOne(...args) },
}));

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockDealFindOne(...args) },
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  nextDealNumber: jest.fn(),
}));

jest.mock('../../src/models/Vehicle.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/models/Customer.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));

jest.mock('../../src/utils/crmStaff', () => ({
  orgIdVariants: (orgId: string) => [orgId],
}));

jest.mock('../../src/services/dealDesk/queue', () => ({ logEvent: jest.fn() }));
jest.mock('../../src/services/dealDesk/realtime', () => ({ emitDealChanged: jest.fn() }));
jest.mock('../../src/services/dealDesk/localityTax', () => ({ syncDealLocalityTax: jest.fn() }));
jest.mock('../../src/services/smsConsent', () => ({ lookupSmsConsentBadge: jest.fn() }));
jest.mock('../../src/services/dealDesk/takeSalesperson', () => ({
  takeDealSalesperson: (...args: unknown[]) => mockTakeDealSalesperson(...args),
}));

jest.mock('../../src/services/dealDesk/ownerFallback', () => ({
  ownerFromLead: jest.fn().mockResolvedValue(null),
  ownerForLeadDeal: jest.fn().mockResolvedValue(null),
}));

import mongoose from 'mongoose';
import { startDealForLead } from '../../src/services/dealDesk/fromLead';
import { rolesFor, type Actor } from '../../src/services/dealDesk/access';

const orgId = new mongoose.Types.ObjectId().toHexString();
const salesId = new mongoose.Types.ObjectId().toHexString();
const otherId = new mongoose.Types.ObjectId().toHexString();
const leadId = new mongoose.Types.ObjectId().toHexString();
const dealId = new mongoose.Types.ObjectId().toHexString();

const actor: Actor = { id: salesId, name: 'Sam Sales', email: 'sam@example.com', role: 'employee', orgId };
const roles = rolesFor(actor, { managerIds: [], reviewerIds: [], financeManagerIds: [] } as any);
const settings = { defaultTaxRate: 7.25, defaultDocFee: 399 } as any;

const leadQuery = (lead: unknown) => ({ select: () => ({ lean: async () => lead }) });
const dealQuery = (deal: unknown) => ({ sort: async () => deal });

beforeEach(() => {
  jest.clearAllMocks();
  mockLeadFindOne.mockReturnValue(leadQuery({ _id: leadId, firstName: 'Dana', lastName: 'Cole' }));
});

describe('startDealForLead unassigned open deals', () => {
  it('lets a salesperson open and claim an unassigned open deal instead of returning 409', async () => {
    const open = { _id: dealId, dealNumber: 44, stage: 'draft', salesperson: undefined };
    const claimed = { ...open, salesperson: { id: salesId, name: actor.name } };
    mockDealFindOne.mockReturnValue(dealQuery(open));
    mockTakeDealSalesperson.mockResolvedValue(claimed);

    await expect(startDealForLead(actor, roles, settings, leadId)).resolves.toEqual({ deal: claimed, reused: true });
    expect(mockTakeDealSalesperson).toHaveBeenCalledWith(actor, dealId);
  });

  it('still returns 409 when the open deal already belongs to another salesperson', async () => {
    mockDealFindOne.mockReturnValue(dealQuery({
      _id: dealId,
      dealNumber: 44,
      stage: 'submitted',
      salesperson: { id: otherId, name: 'Toni Sales' },
    }));

    await expect(startDealForLead(actor, roles, settings, leadId)).rejects.toMatchObject({
      statusCode: 409,
      message: 'Deal #44 for this customer is already open with Toni Sales.',
    });
    expect(mockTakeDealSalesperson).not.toHaveBeenCalled();
  });
});
