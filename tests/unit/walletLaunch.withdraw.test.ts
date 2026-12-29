import { cashWithdrawalsAllowed, getLaunchSettings } from '../../src/services/loyaltyLaunch.service';

jest.mock('../../src/models/LoyaltyLaunchSettings.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(() => ({ lean: async () => null })),
  },
}));

describe('wallet launch withdrawals', () => {
  it('keeps new cash withdrawals off when the dealership has not configured them', async () => {
    await expect(cashWithdrawalsAllowed('64b0f0c2a1b2c3d4e5f60001')).resolves.toBe(false);
    const settings = await getLaunchSettings('64b0f0c2a1b2c3d4e5f60001');
    expect(settings.cashWithdrawalsEnabled).toBe(false);
    expect(settings.automaticCashReferralPayouts).toBe(false);
  });
});
