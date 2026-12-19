/**
 * Deal Desk recipients for a customer SMS reply. Models are mocked so this
 * stays in the unit suite.
 */
const mockDealFindOne = jest.fn();
const mockDealFind = jest.fn();
const mockSettingsFindOne = jest.fn();
const mockUserExists = jest.fn();
const mockCrmUserExists = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockDealFindOne(...args),
    find: (...args: unknown[]) => mockDealFind(...args),
  },
}));
jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskSettings: { findOne: (...args: unknown[]) => mockSettingsFindOne(...args) },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { exists: (...args: unknown[]) => mockUserExists(...args) },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { exists: (...args: unknown[]) => mockCrmUserExists(...args) },
}));
jest.mock('../../src/models/lead.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/Organization.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/CrmLeadGroup.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/utils/safeNotification', () => ({ notifyUsers: jest.fn(), notifyOrgAdmins: jest.fn() }));
jest.mock('../../src/utils/crmNotificationRecipients', () => ({ crmNotificationRecipients: jest.fn() }));
jest.mock('../../src/utils/leadNote', () => ({ addLeadNoteAndNotify: jest.fn(), resolveGroupMemberIds: jest.fn() }));
jest.mock('../../src/utils/samePersonIds', () => ({ samePersonIds: jest.fn() }));

import { dealCustomerReplyIds, findOpenDealForLeadNotice } from '../../src/services/leadNoticeRouting.service';

const ORG = '507f1f77bcf86cd799439011';
const leadId = '507f1f77bcf86cd799439012';
const salesId = '507f1f77bcf86cd799439013';
const fmId = '507f1f77bcf86cd799439014';
const poolA = '507f1f77bcf86cd799439015';
const poolB = '507f1f77bcf86cd799439016';

function chain(result: unknown) {
  const query: any = {
    sort: () => query,
    select: () => query,
    lean: async () => result,
  };
  return query;
}

beforeEach(() => {
  mockDealFindOne.mockReset();
  mockDealFind.mockReset();
  mockSettingsFindOne.mockReset();
  mockUserExists.mockReset().mockImplementation(async (query: any) => String(query._id));
  mockCrmUserExists.mockReset().mockResolvedValue(null);
});

describe('deal reply recipients', () => {
  test('prefers the deal tied by lead id and does not fall through to phone', async () => {
    const deal = { salesperson: { id: salesId }, financeManager: { id: fmId }, customer: { leadId, phone: '8015550100' } };
    mockDealFindOne.mockReturnValue(chain(deal));
    const found = await findOpenDealForLeadNotice(ORG, { _id: leadId, phone: '+18015550100' });
    expect(found).toBe(deal);
    expect(mockDealFind).not.toHaveBeenCalled();
    const filter = mockDealFindOne.mock.calls[0][0];
    expect(String(filter['customer.leadId'])).toBe(leadId);
    expect(filter.stage.$nin).toEqual(['signed', 'funded', 'cancelled']);
  });

  test('matches an open deal by phone when no lead id is stored', async () => {
    mockDealFindOne.mockReturnValue(chain(null));
    mockDealFind.mockReturnValue(chain([
      { customer: { phone: '(801) 555-0199' }, salesperson: { id: salesId } },
      { customer: { phone: '801-555-0100' }, salesperson: { id: salesId }, financeManager: { id: fmId } },
    ]));
    const found: any = await findOpenDealForLeadNotice(ORG, { _id: leadId, phone: '+18015550100' });
    expect(found.financeManager.id).toBe(fmId);
  });

  test('returns the salesperson and the deal FM, deduped', async () => {
    mockDealFindOne.mockReturnValue(chain({
      salesperson: { id: salesId },
      financeManager: { id: salesId },
    }));
    await expect(dealCustomerReplyIds(ORG, { _id: leadId, phone: '8015550100' })).resolves.toEqual([salesId]);
    expect(mockSettingsFindOne).not.toHaveBeenCalled();
  });

  test('uses the FM pool when the deal has no FM', async () => {
    mockDealFindOne.mockReturnValue(chain({ salesperson: { id: salesId } }));
    mockSettingsFindOne.mockReturnValue(chain({ financeManagerIds: [poolA, poolB, poolA] }));
    await expect(dealCustomerReplyIds(ORG, { _id: leadId })).resolves.toEqual([salesId, poolA, poolB]);
  });

  test('a lead with no open deal adds nobody', async () => {
    mockDealFindOne.mockReturnValue(chain(null));
    mockDealFind.mockReturnValue(chain([]));
    await expect(dealCustomerReplyIds(ORG, { _id: leadId, phone: '8015550100' })).resolves.toEqual([]);
  });
});
