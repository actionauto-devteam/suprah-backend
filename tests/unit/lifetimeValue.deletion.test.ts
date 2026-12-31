const deleteMany = jest.fn(async () => ({ deletedCount: 1 }));
const updateMany = jest.fn(async () => ({ modifiedCount: 1 }));

jest.mock('../../src/models/CustomerActivityEvent.model', () => ({
  __esModule: true,
  default: { deleteMany: (...args: unknown[]) => deleteMany(...args) },
}));
jest.mock('../../src/models/CustomerAppLink.model', () => ({
  __esModule: true,
  default: { updateMany: (...args: unknown[]) => updateMany(...args) },
}));
jest.mock('../../src/models/CustomerOnboarding.model', () => ({
  __esModule: true,
  default: { updateMany: (...args: unknown[]) => updateMany(...args) },
}));
jest.mock('../../src/models/CustomerPerkCost.model', () => ({
  __esModule: true,
  default: { updateMany: (...args: unknown[]) => updateMany(...args) },
}));

import { forgetDeletedCustomerAccount } from '../../src/services/lifetimeValue/deletion';

describe('lifetime value account deletion', () => {
  it('deletes usage events and de-identifies analytics links', async () => {
    await forgetDeletedCustomerAccount('user1');
    expect(deleteMany).toHaveBeenCalledWith({ userId: 'user1' });
    expect(updateMany).toHaveBeenCalled();
  });
});
