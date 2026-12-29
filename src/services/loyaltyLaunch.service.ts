import mongoose from 'mongoose';
import LoyaltyLaunchSettings, { ILoyaltyLaunchSettings } from '../models/LoyaltyLaunchSettings.model';
import LoyaltyPerk, { ILoyaltyPerk } from '../models/LoyaltyPerk.model';
import LoyaltyCostRecord, { LoyaltyCostKind } from '../models/LoyaltyCostRecord.model';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';

export const LAUNCH_DEFAULTS = {
  memberPricingEnabled: false,
  memberPricingCapPerCustomer: null as number | null,
  memberPricingMaxShareOfMargin: null as number | null,
  automaticCashReferralPayouts: false,
  cashWithdrawalsEnabled: false,
  referralRewardEnabled: false,
  referralRewardAmount: null as number | null,
  referralRewardCapPerCustomer: null as number | null,
  referralRewardMaxShareOfMargin: null as number | null,
  counterOfferText: '',
  counterOfferTerms: '',
};

export type LaunchSettingsView = typeof LAUNCH_DEFAULTS & {
  organizationId: string | null;
  configured: boolean;
};

const REALIZED_PURPOSES = new Set(['vehicle', 'car_deposit', 'down_payment']);

export function moneyOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, 'Amounts and caps must be zero or a positive number.');
  return Math.round(n * 100) / 100;
}

export function shareOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new ApiError(400, 'Share of margin must be between 0 and 1.');
  }
  return n;
}

export function hasConfiguredCap(capPerCustomer?: number | null, maxShareOfMargin?: number | null): boolean {
  return (typeof capPerCustomer === 'number' && capPerCustomer >= 0)
    || (typeof maxShareOfMargin === 'number' && maxShareOfMargin >= 0);
}

export function viewSettings(doc: ILoyaltyLaunchSettings | null, organizationId?: string | null): LaunchSettingsView {
  if (!doc) {
    return { ...LAUNCH_DEFAULTS, organizationId: organizationId ?? null, configured: false };
  }
  return {
    organizationId: doc.organizationId.toString(),
    configured: true,
    memberPricingEnabled: Boolean(doc.memberPricingEnabled),
    memberPricingCapPerCustomer: doc.memberPricingCapPerCustomer ?? null,
    memberPricingMaxShareOfMargin: doc.memberPricingMaxShareOfMargin ?? null,
    automaticCashReferralPayouts: Boolean(doc.automaticCashReferralPayouts),
    cashWithdrawalsEnabled: Boolean(doc.cashWithdrawalsEnabled),
    referralRewardEnabled: Boolean(doc.referralRewardEnabled),
    referralRewardAmount: doc.referralRewardAmount ?? null,
    referralRewardCapPerCustomer: doc.referralRewardCapPerCustomer ?? null,
    referralRewardMaxShareOfMargin: doc.referralRewardMaxShareOfMargin ?? null,
    counterOfferText: doc.counterOfferText || '',
    counterOfferTerms: doc.counterOfferTerms || '',
  };
}

export async function getLaunchSettings(organizationId?: string | null): Promise<LaunchSettingsView> {
  if (!organizationId || !mongoose.isValidObjectId(organizationId)) {
    return viewSettings(null, organizationId);
  }
  const doc = await LoyaltyLaunchSettings.findOne({ organizationId }).lean() as ILoyaltyLaunchSettings | null;
  return viewSettings(doc, organizationId);
}

export async function upsertLaunchSettings(
  organizationId: string,
  patch: Record<string, unknown>,
  updatedBy?: string,
): Promise<LaunchSettingsView> {
  if (!mongoose.isValidObjectId(organizationId)) throw new ApiError(400, 'A dealership is required.');

  const next: Record<string, unknown> = {};
  if (patch.memberPricingEnabled !== undefined) next.memberPricingEnabled = Boolean(patch.memberPricingEnabled);
  if (patch.automaticCashReferralPayouts !== undefined) next.automaticCashReferralPayouts = Boolean(patch.automaticCashReferralPayouts);
  if (patch.cashWithdrawalsEnabled !== undefined) next.cashWithdrawalsEnabled = Boolean(patch.cashWithdrawalsEnabled);
  if (patch.referralRewardEnabled !== undefined) next.referralRewardEnabled = Boolean(patch.referralRewardEnabled);
  if (patch.memberPricingCapPerCustomer !== undefined) next.memberPricingCapPerCustomer = moneyOrNull(patch.memberPricingCapPerCustomer);
  if (patch.memberPricingMaxShareOfMargin !== undefined) next.memberPricingMaxShareOfMargin = shareOrNull(patch.memberPricingMaxShareOfMargin);
  if (patch.referralRewardAmount !== undefined) next.referralRewardAmount = moneyOrNull(patch.referralRewardAmount);
  if (patch.referralRewardCapPerCustomer !== undefined) next.referralRewardCapPerCustomer = moneyOrNull(patch.referralRewardCapPerCustomer);
  if (patch.referralRewardMaxShareOfMargin !== undefined) next.referralRewardMaxShareOfMargin = shareOrNull(patch.referralRewardMaxShareOfMargin);
  if (patch.counterOfferText !== undefined) next.counterOfferText = String(patch.counterOfferText ?? '').trim().slice(0, 500);
  if (patch.counterOfferTerms !== undefined) next.counterOfferTerms = String(patch.counterOfferTerms ?? '').trim().slice(0, 4000);
  if (updatedBy && mongoose.isValidObjectId(updatedBy)) next.updatedBy = updatedBy;

  const current = await getLaunchSettings(organizationId);
  const merged = { ...current, ...next } as LaunchSettingsView;

  if (merged.memberPricingEnabled && !hasConfiguredCap(merged.memberPricingCapPerCustomer, merged.memberPricingMaxShareOfMargin)) {
    throw new ApiError(400, 'Member pricing stays off until a per-customer cap or a share-of-margin cap is set.');
  }
  if (merged.referralRewardEnabled) {
    if (merged.referralRewardAmount == null) {
      throw new ApiError(400, 'A referral reward amount must be entered by an admin. No default amount is used.');
    }
    if (!hasConfiguredCap(merged.referralRewardCapPerCustomer, merged.referralRewardMaxShareOfMargin)) {
      throw new ApiError(400, 'A referral reward needs a per-customer cap or a share-of-margin cap.');
    }
  }
  if (merged.automaticCashReferralPayouts && !merged.referralRewardEnabled) {
    throw new ApiError(400, 'Automatic cash referral payouts can turn on only after a referral reward is configured.');
  }

  const saved = await LoyaltyLaunchSettings.findOneAndUpdate(
    { organizationId },
    { $set: next, $setOnInsert: { organizationId } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
  return viewSettings(saved, organizationId);
}

export function isRealizedVehicleBusiness(payment: {
  status?: string;
  billedTo?: string;
  purpose?: string;
  source?: string;
  quoteId?: unknown;
  loadId?: unknown;
}): boolean {
  if (payment.status !== 'succeeded') return false;
  if (payment.billedTo === 'dealership') return false;
  if (payment.purpose === 'shipping' || payment.source === 'aftermarket' || payment.purpose === 'aftermarket' || payment.purpose === 'service') {
    return false;
  }
  if (payment.purpose && REALIZED_PURPOSES.has(payment.purpose)) return true;
  if (payment.quoteId && !payment.loadId) return true;
  return false;
}

export function isShippingRelatedPayment(payment: { purpose?: string; loadId?: unknown; quoteId?: unknown }): boolean {
  if (payment.purpose === 'shipping') return true;
  return Boolean(payment.loadId) && !payment.quoteId;
}

export function remainingCap(alreadySpent: number, cap?: number | null): number | null {
  if (typeof cap !== 'number') return null;
  return Math.max(0, Math.round((cap - alreadySpent) * 100) / 100);
}

export function applyRewardCaps(params: {
  requestedAmount: number;
  alreadySpent: number;
  capPerCustomer?: number | null;
  maxShareOfMargin?: number | null;
  saleMargin?: number | null;
}): { allowed: boolean; amount: number; reason?: string } {
  const requested = Math.round(params.requestedAmount * 100) / 100;
  if (!(requested > 0)) return { allowed: false, amount: 0, reason: 'amount_missing' };

  let amount = requested;
  const remaining = remainingCap(params.alreadySpent, params.capPerCustomer);
  if (remaining !== null) {
    if (remaining <= 0) return { allowed: false, amount: 0, reason: 'customer_cap_reached' };
    amount = Math.min(amount, remaining);
  }

  if (typeof params.maxShareOfMargin === 'number') {
    if (typeof params.saleMargin !== 'number' || !Number.isFinite(params.saleMargin)) {
      return { allowed: false, amount: 0, reason: 'margin_unknown' };
    }
    const marginCap = Math.max(0, Math.round(params.saleMargin * params.maxShareOfMargin * 100) / 100);
    if (marginCap <= 0) return { allowed: false, amount: 0, reason: 'margin_cap_reached' };
    amount = Math.min(amount, marginCap);
  }

  if (!(amount > 0)) return { allowed: false, amount: 0, reason: 'capped_to_zero' };
  return { allowed: true, amount };
}

export async function dealerFundedSpendForCustomer(organizationId: string, customerUserId: string): Promise<number> {
  const rows = await LoyaltyCostRecord.aggregate([
    {
      $match: {
        organizationId: new mongoose.Types.ObjectId(organizationId),
        customerUserId: new mongoose.Types.ObjectId(customerUserId),
        funding: 'dealer',
      },
    },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return rows[0]?.total ?? 0;
}

export async function recordDealerCost(params: {
  organizationId: string;
  customerUserId: string;
  kind: LoyaltyCostKind;
  amount: number;
  sourceType: string;
  sourceId: string;
  alreadyInSaleProfit?: boolean;
  paymentId?: string;
  referralId?: string;
  perkId?: string;
  saleMargin?: number | null;
  notes?: string;
  customerId?: string | null;
}): Promise<{ recorded: boolean; id?: string }> {
  if (!(params.amount > 0)) return { recorded: false };
  try {
    const created = await LoyaltyCostRecord.create({
      organizationId: params.organizationId,
      customerUserId: params.customerUserId,
      customerId: params.customerId ?? null,
      kind: params.kind,
      funding: 'dealer',
      amount: Math.round(params.amount * 100) / 100,
      currency: 'usd',
      alreadyInSaleProfit: Boolean(params.alreadyInSaleProfit),
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      paymentId: params.paymentId || null,
      referralId: params.referralId || null,
      perkId: params.perkId || null,
      saleMargin: params.saleMargin ?? null,
      notes: params.notes || '',
      occurredAt: new Date(),
    });
    return { recorded: true, id: created._id.toString() };
  } catch (err: any) {
    if (err?.code === 11000) return { recorded: false };
    throw err;
  }
}

export async function memberPricingForCustomer(userId: string, organizationId?: string | null): Promise<{
  discountPercent: number;
  tierName: string;
  tierSlug: string;
  memberPricingEnabled: boolean;
}> {
  const membershipService = (await import('./membership.service')).default;
  const user = organizationId
    ? null
    : await User.findById(userId).select('organizationId').lean();
  const orgId = organizationId || user?.organizationId?.toString() || null;
  const settings = await getLaunchSettings(orgId);
  const tier = await membershipService.getTierPricingForUser(userId);

  const capsReady = hasConfiguredCap(settings.memberPricingCapPerCustomer, settings.memberPricingMaxShareOfMargin);
  if (!settings.memberPricingEnabled || !capsReady) {
    return { discountPercent: 0, tierName: tier.tierName, tierSlug: tier.tierSlug, memberPricingEnabled: false };
  }

  if (typeof settings.memberPricingCapPerCustomer === 'number' && orgId) {
    const spent = await dealerFundedSpendForCustomer(orgId, userId);
    if (spent >= settings.memberPricingCapPerCustomer) {
      return { discountPercent: 0, tierName: tier.tierName, tierSlug: tier.tierSlug, memberPricingEnabled: true };
    }
  }

  return {
    discountPercent: tier.discountPercent,
    tierName: tier.tierName,
    tierSlug: tier.tierSlug,
    memberPricingEnabled: true,
  };
}

export function perkIsActivatable(perk: {
  funding: string;
  costAmount?: number | null;
  capPerCustomer?: number | null;
  maxShareOfMargin?: number | null;
  name?: string;
}): string | null {
  if (!perk.name?.trim()) return 'A perk name is required.';
  if (perk.funding === 'dealer') {
    if (perk.costAmount == null) return 'A dealer-funded perk needs an admin-entered cost before it can be activated.';
    if (!hasConfiguredCap(perk.capPerCustomer, perk.maxShareOfMargin)) {
      return 'A dealer-funded perk needs a per-customer cap or a share-of-margin cap.';
    }
  }
  return null;
}

export async function listActivePerks(organizationId: string) {
  const perks = await LoyaltyPerk.find({ organizationId, active: true }).sort({ createdAt: 1 }).lean();
  return perks.map(serializePerk);
}

export function serializePerk(perk: ILoyaltyPerk | Record<string, any>) {
  return {
    id: String(perk._id),
    name: perk.name,
    description: perk.description || '',
    terms: perk.terms || '',
    funding: perk.funding,
    partnerName: perk.partnerName || '',
    costAmount: perk.funding === 'dealer' ? (perk.costAmount ?? null) : null,
    capPerCustomer: perk.capPerCustomer ?? null,
    maxShareOfMargin: perk.maxShareOfMargin ?? null,
    active: Boolean(perk.active),
    counterVisible: Boolean(perk.counterVisible),
  };
}

export async function cashWithdrawalsAllowed(organizationId?: string | null): Promise<boolean> {
  const settings = await getLaunchSettings(organizationId);
  return settings.cashWithdrawalsEnabled === true;
}

/**
 * Customer-facing withdraw flag. Admin `cashWithdrawalsEnabled` still defaults
 * off for new cash programs. A customer who already has an available cash
 * balance may still request a staff-reviewed withdrawal of that balance.
 */
export function customerMayWithdrawExistingBalance(availableBalance: number, adminCashWithdrawalsEnabled = false): boolean {
  return availableBalance > 0 || adminCashWithdrawalsEnabled === true;
}
