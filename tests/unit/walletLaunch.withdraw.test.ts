import { cashWithdrawalsAllowed, customerMayWithdrawExistingBalance, getLaunchSettings } from '../../src/services/loyaltyLaunch.service';

jest.mock('../../src/models/LoyaltyLaunchSettings.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(() => ({ lean: async () => null })),
  },
}));

describe('wallet launch withdrawals', () => {
  it('keeps the admin cash-withdrawal switch and automatic payouts off by default', async () => {
    await expect(cashWithdrawalsAllowed('64b0f0c2a1b2c3d4e5f60001')).resolves.toBe(false);
    const settings = await getLaunchSettings('64b0f0c2a1b2c3d4e5f60001');
    expect(settings.cashWithdrawalsEnabled).toBe(false);
    expect(settings.automaticCashReferralPayouts).toBe(false);
  });

  it('lets a customer withdraw an existing available cash balance', () => {
    expect(customerMayWithdrawExistingBalance(200, false)).toBe(true);
    expect(customerMayWithdrawExistingBalance(0, false)).toBe(false);
    expect(customerMayWithdrawExistingBalance(0, true)).toBe(true);
  });
});
