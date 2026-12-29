import User from '../models/User.model';
import Organization from '../models/Organization.model';
import Referral from '../models/referral.model';
import Transaction from '../models/transaction.model';
import AuditLog from '../models/AuditLog.model';
import Load from '../models/Load.model';
import { IPayment } from '../models/Payment.model';
import notificationService from './notification.service';
import { notificationTemplates } from '../utils/notificationTemplates';
import activityService from './activity.service';
import {
    applyRewardCaps,
    dealerFundedSpendForCustomer,
    getLaunchSettings,
    isRealizedVehicleBusiness,
    recordDealerCost,
} from './loyaltyLaunch.service';

export class ReferralService {
    static async processPaymentReward(payment: IPayment, performedBy?: string) {
        let quoteId = payment.quoteId;

        const transportId = payment.loadId;
        if (!quoteId && transportId) {
            console.log(`[ReferralService] Payment ${payment._id} missing quoteId. Checking transport record ${transportId}...`);
            
            const load = await Load.findById(transportId);
            if (load?.quoteId) {
                quoteId = load.quoteId;
                console.log(`[ReferralService] Resolved quoteId ${quoteId} from transport record.`);
            }
        }

        if (!quoteId) {
            console.log(`[ReferralService] Payment ${payment._id} is not linked to a quote or load. Skipping.`);
            return;
        }

        if (payment.status !== 'succeeded') {
            console.log(`[ReferralService] Payment ${payment._id} status is ${payment.status}. Skipping.`);
            return;
        }

        // 2. Identify the customer
        const customer = await User.findOne({ email: payment.customerEmail });
        if (!customer) {
            // The customer's email stays out of the server log (2026-11-30).
            console.log(`[ReferralService] Payment ${payment._id}: no account for the customer's email. Skipping.`);
            return;
        }

        // 3. Check if the customer was referred
        const referral = await Referral.findOne({ referredUserId: customer._id });
        if (!referral) {
            console.log(`[ReferralService] User ${customer._id} was not referred. Skipping.`);
            return;
        }

        // 4. Duplicate Prevention: Has a reward already been issued for this referral?
        // We check for a transaction of type 'deposit' with this referralId
        const existingReward = await Transaction.findOne({
            referralId: referral._id,
            type: 'deposit',
            status: 'completed'
        });

        if (existingReward) {
            console.log(`[ReferralService] Reward already issued for referral ${referral._id}. Skipping.`);
            return;
        }

        // 5. Identify the Referrer
        const referrer = await User.findById(referral.referrerId);
        if (!referrer) {
            console.log(`[ReferralService] Referrer (ID: ${referral.referrerId}) not found. Skipping.`);
            return;
        }

        // Launch default: referral tracking stays, automatic cash does not.
        // A payout happens only after realized vehicle business, and only when
        // the referrer's dealership admin has configured the amount and caps.
        if (!isRealizedVehicleBusiness(payment)) {
            console.log(`[ReferralService] Payment ${payment._id} is not realized vehicle business. Referral stays tracked; no cash reward.`);
            return;
        }

        const referrerOrgId = referrer.organizationId?.toString();
        const settings = await getLaunchSettings(referrerOrgId);
        if (!settings.automaticCashReferralPayouts || !settings.referralRewardEnabled || settings.referralRewardAmount == null) {
            console.log(`[ReferralService] Automatic cash referral payouts are off for this dealership. Skipping.`);
            return;
        }

        const alreadySpent = referrerOrgId
            ? await dealerFundedSpendForCustomer(referrerOrgId, referrer._id.toString())
            : 0;
        const capped = applyRewardCaps({
            requestedAmount: settings.referralRewardAmount,
            alreadySpent,
            capPerCustomer: settings.referralRewardCapPerCustomer,
            maxShareOfMargin: settings.referralRewardMaxShareOfMargin,
            saleMargin: null,
        });
        if (!capped.allowed) {
            console.log(`[ReferralService] Referral reward not issued (${capped.reason}).`);
            return;
        }
        const rewardAmount = capped.amount;

        // Only one payment can claim the reward, even when two are confirmed at
        // the same moment (2026-11-30): the claim is a single conditional update.
        const claimedAt = new Date();
        const claimed = await Referral.findOneAndUpdate(
            { _id: referral._id, rewardClaimedAt: null },
            { $set: { rewardClaimedAt: claimedAt } },
            { new: true }
        );
        if (!claimed) {
            console.log(`[ReferralService] Reward already claimed for referral ${referral._id}. Skipping.`);
            return;
        }

        // 6. Execute Reward
        // A. Create Transaction
        let transaction;
        try {
            transaction = await Transaction.create({
                organizationId: referrer.organizationId,
                userId: referrer._id,
                type: 'deposit',
                status: 'completed',
                amount: rewardAmount,
                note: `Referral Reward: ${customer.name || customer.email} purchased a vehicle.`,
                referralId: referral._id,
                paymentId: payment._id,
                loadId: payment.loadId
            });
        } catch (error) {
            // Nothing was paid: free the claim so the next confirmed payment can try again.
            await Referral.updateOne({ _id: referral._id, rewardClaimedAt: claimedAt }, { $set: { rewardClaimedAt: null } }).catch(() => undefined);
            throw error;
        }

        // B. Update Referrer Wallet
        await User.findByIdAndUpdate(
            referrer._id,
            {
                $inc: {
                    walletBalance: rewardAmount,
                    totalEarned: rewardAmount
                }
            }
        );

        if (referrerOrgId) {
            await recordDealerCost({
                organizationId: referrerOrgId,
                customerUserId: referrer._id.toString(),
                kind: 'referral_reward',
                amount: rewardAmount,
                sourceType: 'referral_reward',
                sourceId: referral._id.toString(),
                paymentId: payment._id?.toString(),
                referralId: referral._id.toString(),
                alreadyInSaleProfit: false,
                notes: 'Admin-configured referral reward after realized vehicle business',
            }).catch((err) => console.error('[ReferralService] Cost record failed:', err));
        }

        // G. Update Notification Preferences (Logic assumed to be elsewhere or here)
        // Ensure we find the right referral for final updates
        const finalReferral = await Referral.findById(referral._id);

        // Log activity (Persona: Referrer receiving reward)
        await activityService.logFinancialActivity(
            referrer._id.toString(),
            referrer.organizationId?.toString(),
            'referral_applied',
            rewardAmount,
            `Earned referral reward: ${customer.name || customer.email} purchased a vehicle.`,
            { referralId: referral._id.toString(), transactionId: transaction._id.toString() }
        );

        // C. Audit Log
        await AuditLog.create({
            entityType: 'Referral',
            entityId: referral._id,
            action: 'APPROVE_REWARD',
            reason: 'Automated referral reward for vehicle purchase',
            performedBy: performedBy,
            changes: {
                amount: rewardAmount,
                transactionId: transaction._id,
                paymentId: payment._id
            }
        });

        // D. Notify Referrer
        try {
            // Template names will be updated in next step
            if ((notificationTemplates as any).referral_rewarded) {
                const { title, message } = (notificationTemplates as any).referral_rewarded({
                    referredName: customer.name || customer.email,
                    amount: rewardAmount
                });

                await notificationService.createNotification({
                    userId: referrer._id.toString(),
                    organizationId: referrer.organizationId?.toString() || 'global',
                    type: 'referral_rewarded',
                    title,
                    message,
                    metadata: {
                        referralId: referral._id.toString(),
                        transactionId: transaction._id.toString(),
                        amount: rewardAmount
                    }
                });
            }
        } catch (error) {
            console.error('[ReferralService] Failed to send notification:', error);
        }

        console.log(`[ReferralService] Successfully issued $${rewardAmount} reward to ${referrer._id}`);
        return transaction;
    }

    /**
     * Notify referrer when a friend signs up.
     */
    static async notifyReferralSignup(referralId: string) {
        const referral = await Referral.findById(referralId);
        if (!referral) return;

        const referrer = await User.findById(referral.referrerId);
        const referredUser = await User.findById(referral.referredUserId);

        if (!referrer || !referredUser) return;

        try {
            if ((notificationTemplates as any).referral_joined) {
                const org = referrer.organizationId
                    ? await Organization.findById(referrer.organizationId).select('name').lean()
                    : null;

                const { title, message } = (notificationTemplates as any).referral_joined({
                    referredName: referredUser.name || referredUser.email,
                    dealerName: org?.name || 'Your Dealership'
                });

                await notificationService.createNotification({
                    userId: referrer._id.toString(),
                    organizationId: referrer.organizationId?.toString() || 'global',
                    type: 'referral_joined',
                    title,
                    message,
                    metadata: {
                        referralId: referral._id.toString(),
                        referrerId: referrer._id.toString(),
                        referredUserId: referredUser._id.toString()
                    }
                });
            }
        } catch (error) {
            console.error('[ReferralService] Failed to send signup notification:', error);
        }
    }
}

export default ReferralService;
