/**
 * Batch of 2026-11-30: the referral reward is paid once per referral even
 * when two payments are confirmed at the same moment, and the customer's
 * email never goes to the server log. The database and notices are stand-ins.
 */
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findById: jest.fn(), findByIdAndUpdate: jest.fn() } }));
jest.mock('../../src/models/referral.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findById: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() } }));
jest.mock('../../src/models/transaction.model', () => ({ __esModule: true, default: { findOne: jest.fn(), create: jest.fn() } }));
jest.mock('../../src/models/AuditLog.model', () => ({ __esModule: true, default: { create: jest.fn() } }));
jest.mock('../../src/models/Load.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/services/notification.service', () => ({ __esModule: true, default: { createNotification: jest.fn() } }));
jest.mock('../../src/services/activity.service', () => ({ __esModule: true, default: { logFinancialActivity: jest.fn() } }));
jest.mock('../../src/services/loyaltyLaunch.service', () => ({
  isRealizedVehicleBusiness: jest.fn(() => true),
  getLaunchSettings: jest.fn(async () => ({
    automaticCashReferralPayouts: true,
    referralRewardEnabled: true,
    referralRewardAmount: 100,
    referralRewardCapPerCustomer: 1000,
    referralRewardMaxShareOfMargin: null,
  })),
  dealerFundedSpendForCustomer: jest.fn(async () => 0),
  applyRewardCaps: jest.fn(({ requestedAmount }: { requestedAmount: number }) => ({ allowed: true, amount: requestedAmount })),
  recordDealerCost: jest.fn(async () => ({ recorded: true })),
}));

import User from '../../src/models/User.model';
import Referral from '../../src/models/referral.model';
import Transaction from '../../src/models/transaction.model';
import ReferralService from '../../src/services/referral.service';
import {
  applyRewardCaps,
  dealerFundedSpendForCustomer,
  getLaunchSettings,
  isRealizedVehicleBusiness,
  recordDealerCost,
} from '../../src/services/loyaltyLaunch.service';

const users = User as unknown as Record<string, jest.Mock>;
const referrals = Referral as unknown as Record<string, jest.Mock>;
const transactions = Transaction as unknown as Record<string, jest.Mock>;

const EMAIL = 'pat.customer@example.com';
const payment = { _id: 'pay1', quoteId: 'q1', status: 'succeeded', customerEmail: EMAIL, loadId: null } as any;

function setUp() {
  (isRealizedVehicleBusiness as jest.Mock).mockReturnValue(true);
  (getLaunchSettings as jest.Mock).mockResolvedValue({
    automaticCashReferralPayouts: true,
    referralRewardEnabled: true,
    referralRewardAmount: 100,
    referralRewardCapPerCustomer: 1000,
    referralRewardMaxShareOfMargin: null,
  });
  (dealerFundedSpendForCustomer as jest.Mock).mockResolvedValue(0);
  (applyRewardCaps as jest.Mock).mockImplementation(({ requestedAmount }: { requestedAmount: number }) => ({ allowed: true, amount: requestedAmount }));
  (recordDealerCost as jest.Mock).mockResolvedValue({ recorded: true });
  users.findOne.mockResolvedValue({ _id: 'cust1', name: 'Pat', email: EMAIL });
  referrals.findOne.mockResolvedValue({ _id: 'ref1', referrerId: 'refr1' });
  referrals.findById.mockResolvedValue({ _id: 'ref1' });
  transactions.findOne.mockResolvedValue(null);
  users.findById.mockResolvedValue({ _id: 'refr1', organizationId: 'org1' });
  users.findByIdAndUpdate.mockResolvedValue({});
  transactions.create.mockResolvedValue({ _id: 'tx1' });
  referrals.updateOne.mockReturnValue({ catch: () => undefined });
}

let logs: jest.SpyInstance;
beforeEach(() => {
  jest.resetAllMocks();
  setUp();
  logs = jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => logs.mockRestore());

describe('referral reward (2026-11-30, for sir RJ review)', () => {
  it('claims the referral with one conditional update before paying, so it is paid once', async () => {
    referrals.findOneAndUpdate.mockResolvedValueOnce({ _id: 'ref1' });
    const paid = await ReferralService.processPaymentReward(payment, 'u1');
    expect(paid).toEqual({ _id: 'tx1' });
    expect(referrals.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'ref1', rewardClaimedAt: null },
      { $set: { rewardClaimedAt: expect.any(Date) } },
      { new: true },
    );
    expect(transactions.create).toHaveBeenCalledTimes(1);
    expect(users.findByIdAndUpdate).toHaveBeenCalledWith('refr1', { $inc: { walletBalance: 100, totalEarned: 100 } });
  });

  it('a second payment confirmed at the same moment finds the reward already claimed and pays nothing', async () => {
    referrals.findOneAndUpdate.mockResolvedValueOnce({ _id: 'ref1' }).mockResolvedValueOnce(null);
    await Promise.all([ReferralService.processPaymentReward(payment), ReferralService.processPaymentReward({ ...payment, _id: 'pay2' })]);
    expect(transactions.create).toHaveBeenCalledTimes(1);
    expect(users.findByIdAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('if saving the reward fails, the claim is freed so a later payment can try again', async () => {
    referrals.findOneAndUpdate.mockResolvedValueOnce({ _id: 'ref1' });
    transactions.create.mockRejectedValueOnce(new Error('database down'));
    await expect(ReferralService.processPaymentReward(payment)).rejects.toThrow('database down');
    expect(referrals.updateOne).toHaveBeenCalledWith({ _id: 'ref1', rewardClaimedAt: expect.any(Date) }, { $set: { rewardClaimedAt: null } });
    expect(users.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it("a referral rewarded before this change (its reward already saved) is never paid again", async () => {
    transactions.findOne.mockResolvedValueOnce({ _id: 'old-tx' });
    expect(await ReferralService.processPaymentReward(payment)).toBeUndefined();
    expect(referrals.findOneAndUpdate).not.toHaveBeenCalled();
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it('does not pay an automatic cash reward when the dealership has not configured one', async () => {
    (getLaunchSettings as jest.Mock).mockResolvedValueOnce({
      automaticCashReferralPayouts: false,
      referralRewardEnabled: false,
      referralRewardAmount: null,
    });
    expect(await ReferralService.processPaymentReward(payment)).toBeUndefined();
    expect(referrals.findOneAndUpdate).not.toHaveBeenCalled();
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it("the customer's email never goes to the server log", async () => {
    users.findOne.mockResolvedValueOnce(null);
    await ReferralService.processPaymentReward(payment);
    referrals.findOneAndUpdate.mockResolvedValueOnce({ _id: 'ref1' });
    await ReferralService.processPaymentReward(payment);
    const logged = logs.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).not.toContain(EMAIL);
    expect(logged).toContain("Payment pay1: no account for the customer's email");
  });
});
