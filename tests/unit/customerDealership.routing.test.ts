const userUpdateOne = jest.fn();
const inviteFindOne = jest.fn();
const customerFind = jest.fn();
const orgFindById = jest.fn();

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { updateOne: (...args: unknown[]) => userUpdateOne(...args) },
}));

jest.mock('../../src/models/CustomerInviteToken.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => inviteFindOne(...args) },
}));

jest.mock('../../src/models/Customer.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => customerFind(...args) },
}));

jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => orgFindById(...args) },
}));

import { resolveCustomerDealership, SUPPORT_FALLBACK_EMAIL } from '../../src/services/customerDealership.service';

function lean(value: unknown) {
  return { select: () => ({ lean: async () => value }), lean: async () => value, sort: () => ({ lean: async () => value }) };
}

describe('customer dealership routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    userUpdateOne.mockResolvedValue({});
  });

  it('uses the organization already stored on an invited buyer', async () => {
    orgFindById.mockReturnValue(lean({ name: 'Sample Motors', status: 'active' }));
    const link = await resolveCustomerDealership({
      _id: '64b0f0c2a1b2c3d4e5f60789',
      email: 'alex@example.test',
      organizationId: '64b0f0c2a1b2c3d4e5f60001',
      role: 'customer',
    });
    expect(link).toMatchObject({ linked: true, organizationId: '64b0f0c2a1b2c3d4e5f60001', dealershipName: 'Sample Motors' });
    expect(inviteFindOne).not.toHaveBeenCalled();
  });

  it('repairs a missing org from the invite the buyer used', async () => {
    orgFindById.mockReturnValue(lean({ name: 'Sample Motors', status: 'active' }));
    inviteFindOne.mockReturnValue({
      sort: () => ({ lean: async () => ({ organizationId: '64b0f0c2a1b2c3d4e5f60001' }) }),
    });
    const link = await resolveCustomerDealership({
      _id: '64b0f0c2a1b2c3d4e5f60789',
      email: 'alex@example.test',
      role: 'customer',
    });
    expect(link.linked).toBe(true);
    expect(link.repaired).toBe(true);
    expect(userUpdateOne).toHaveBeenCalled();
  });

  it('returns the existing support email when the account is unlinked', async () => {
    inviteFindOne.mockReturnValue({ sort: () => ({ lean: async () => null }) });
    customerFind.mockReturnValue({ select: () => ({ limit: () => ({ lean: async () => [] }) }) });
    const link = await resolveCustomerDealership({
      _id: '64b0f0c2a1b2c3d4e5f60789',
      email: 'alex@example.test',
      role: 'customer',
    });
    expect(link.linked).toBe(false);
    expect(link.fallback?.email).toBe(SUPPORT_FALLBACK_EMAIL);
  });
});
