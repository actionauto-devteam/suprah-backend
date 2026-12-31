import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import LoyaltyPerk from '../models/LoyaltyPerk.model';
import LoyaltyCostRecord from '../models/LoyaltyCostRecord.model';
import PerkHonorReport from '../models/PerkHonorReport.model';
import User from '../models/User.model';
import Transaction from '../models/transaction.model';
import MembershipPoints from '../models/MembershipPoints.model';
import Payment from '../models/Payment.model';
import {
  getLaunchSettings,
  moneyOrNull,
  perkIsActivatable,
  recordDealerCost,
  serializePerk,
  shareOrNull,
  upsertLaunchSettings,
  dealerFundedSpendForCustomer,
  applyRewardCaps,
} from '../services/loyaltyLaunch.service';

function requireCrmAdmin(req: Request) {
  const actor = req.crmUser;
  if (!actor) throw new ApiError(401, 'Please sign in to continue.');
  if (!actor.organizationId) throw new ApiError(403, 'Account not linked to an organization');
  if (actor.role !== 'admin') throw new ApiError(403, 'Only dealership admins can configure loyalty.');
  return { actor, organizationId: actor.organizationId.toString() };
}

export const getLoyaltySettings = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireCrmAdmin(req);
  const settings = await getLaunchSettings(organizationId);
  res.json(new ApiResponse(200, settings, 'Loyalty settings fetched'));
});

export const updateLoyaltySettings = asyncHandler(async (req: Request, res: Response) => {
  const { actor, organizationId } = requireCrmAdmin(req);
  const settings = await upsertLaunchSettings(organizationId, req.body || {}, actor._id.toString());
  res.json(new ApiResponse(200, settings, 'Loyalty settings saved'));
});

export const listLoyaltyPerks = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireCrmAdmin(req);
  const perks = await LoyaltyPerk.find({ organizationId }).sort({ createdAt: -1 }).lean();
  res.json(new ApiResponse(200, perks.map(serializePerk), 'Perks fetched'));
});

export const createLoyaltyPerk = asyncHandler(async (req: Request, res: Response) => {
  const { actor, organizationId } = requireCrmAdmin(req);
  const funding = req.body?.funding === 'dealer' ? 'dealer' : req.body?.funding === 'partner' ? 'partner' : null;
  if (!funding) throw new ApiError(400, 'funding must be partner or dealer');
  const name = String(req.body?.name || '').trim();
  if (!name) throw new ApiError(400, 'name is required');

  const perk = await LoyaltyPerk.create({
    organizationId,
    name,
    description: String(req.body?.description || '').trim(),
    terms: String(req.body?.terms || '').trim(),
    funding,
    partnerName: String(req.body?.partnerName || '').trim(),
    costAmount: funding === 'dealer' ? moneyOrNull(req.body?.costAmount) : null,
    capPerCustomer: moneyOrNull(req.body?.capPerCustomer),
    maxShareOfMargin: shareOrNull(req.body?.maxShareOfMargin),
    active: false,
    counterVisible: Boolean(req.body?.counterVisible),
    createdBy: actor._id,
    updatedBy: actor._id,
  });

  res.status(201).json(new ApiResponse(201, serializePerk(perk), 'Perk created. It stays inactive until an admin activates it.'));
});

export const updateLoyaltyPerk = asyncHandler(async (req: Request, res: Response) => {
  const { actor, organizationId } = requireCrmAdmin(req);
  const perk = await LoyaltyPerk.findOne({ _id: req.params.id, organizationId });
  if (!perk) throw new ApiError(404, 'Perk not found');

  if (req.body?.name !== undefined) perk.name = String(req.body.name).trim();
  if (req.body?.description !== undefined) perk.description = String(req.body.description).trim();
  if (req.body?.terms !== undefined) perk.terms = String(req.body.terms).trim();
  if (req.body?.partnerName !== undefined) perk.partnerName = String(req.body.partnerName).trim();
  if (req.body?.costAmount !== undefined) perk.costAmount = moneyOrNull(req.body.costAmount);
  if (req.body?.capPerCustomer !== undefined) perk.capPerCustomer = moneyOrNull(req.body.capPerCustomer);
  if (req.body?.maxShareOfMargin !== undefined) perk.maxShareOfMargin = shareOrNull(req.body.maxShareOfMargin);
  if (req.body?.counterVisible !== undefined) perk.counterVisible = Boolean(req.body.counterVisible);

  if (req.body?.active !== undefined) {
    const wantActive = Boolean(req.body.active);
    if (wantActive) {
      const problem = perkIsActivatable(perk);
      if (problem) throw new ApiError(400, problem);
    }
    perk.active = wantActive;
  }

  perk.updatedBy = actor._id as any;
  await perk.save();
  res.json(new ApiResponse(200, serializePerk(perk), 'Perk saved'));
});

export const recordPerkRedemption = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireCrmAdmin(req);
  const perk = await LoyaltyPerk.findOne({ _id: req.params.id, organizationId, active: true });
  if (!perk) throw new ApiError(404, 'Active perk not found');

  const customerUserId = String(req.body?.customerUserId || '');
  const customer = await User.findOne({ _id: customerUserId, organizationId, role: 'customer' }).select('_id');
  if (!customer) throw new ApiError(404, 'Customer not found in this dealership');

  if (perk.funding !== 'dealer') {
    res.json(new ApiResponse(200, { recorded: false, funding: 'partner' }, 'Partner-funded perks do not record a dealer cost'));
    return;
  }

  if (perk.costAmount == null) throw new ApiError(400, 'This dealer-funded perk has no admin-entered cost.');
  const saleMargin = req.body?.saleMargin === undefined || req.body?.saleMargin === null || req.body?.saleMargin === ''
    ? null
    : Number(req.body.saleMargin);
  const alreadySpent = await dealerFundedSpendForCustomer(organizationId, customerUserId);
  const capped = applyRewardCaps({
    requestedAmount: perk.costAmount,
    alreadySpent,
    capPerCustomer: perk.capPerCustomer,
    maxShareOfMargin: perk.maxShareOfMargin,
    saleMargin,
  });
  if (!capped.allowed) throw new ApiError(400, `This redemption is blocked by the configured cap (${capped.reason}).`);

  const sourceId = String(req.body?.sourceId || `${perk._id}:${customerUserId}:${Date.now()}`);
  const recorded = await recordDealerCost({
    organizationId,
    customerUserId,
    kind: 'dealer_perk',
    amount: capped.amount,
    sourceType: 'dealer_perk',
    sourceId,
    perkId: perk._id.toString(),
    saleMargin,
    alreadyInSaleProfit: false,
    notes: `Dealer-funded perk: ${perk.name}`,
  });

  res.status(201).json(new ApiResponse(201, { ...recorded, amount: capped.amount }, 'Dealer-funded perk cost recorded'));
});

export const listLoyaltyCostRecords = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireCrmAdmin(req);
  const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
  const filter: Record<string, unknown> = { organizationId };
  if (req.query.customerUserId) filter.customerUserId = req.query.customerUserId;
  const [records, total] = await Promise.all([
    LoyaltyCostRecord.find(filter).sort({ occurredAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    LoyaltyCostRecord.countDocuments(filter),
  ]);
  res.json(new ApiResponse(200, { records, total, page, limit }, 'Cost records fetched'));
});

export const listPerkHonorReports = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireCrmAdmin(req);
  const reports = await PerkHonorReport.find({ organizationId }).sort({ createdAt: -1 }).limit(100).lean();
  res.json(new ApiResponse(200, reports, 'Perk reports fetched'));
});

export const getLoyaltyImpact = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireCrmAdmin(req);
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);

  const customers = await User.find({ organizationId, role: 'customer' }).select('_id walletBalance').lean();
  const customerIds = customers.map((row) => row._id);
  const withBalance = customers.filter((row) => (row.walletBalance || 0) > 0);
  const totalWalletBalance = withBalance.reduce((sum, row) => sum + (row.walletBalance || 0), 0);

  const pendingWithdrawals = await Transaction.find({
    organizationId: orgObjectId,
    userId: { $in: customerIds },
    type: 'withdrawal',
    status: 'pending',
  }).lean();

  const referralDeposits = await Transaction.find({
    organizationId: orgObjectId,
    type: 'deposit',
    status: 'completed',
    referralId: { $exists: true, $ne: null },
  }).lean();

  const shippingRelated = [];
  for (const deposit of referralDeposits) {
    if (deposit.loadId) {
      shippingRelated.push(deposit);
      continue;
    }
    if (deposit.paymentId) {
      const payment = await Payment.findById(deposit.paymentId).select('purpose loadId quoteId billedTo').lean();
      if (payment && (payment.purpose === 'shipping' || (payment.loadId && !payment.quoteId))) {
        shippingRelated.push(deposit);
      }
    }
  }

  const membersWithPoints = await MembershipPoints.countDocuments({
    userId: { $in: customerIds },
    lifetimePoints: { $gt: 0 },
  });

  const settings = await getLaunchSettings(organizationId);

  res.json(new ApiResponse(200, {
    organizationId,
    defaultsNowInEffect: {
      automaticCashReferralPayouts: settings.automaticCashReferralPayouts,
      cashWithdrawalsEnabled: settings.cashWithdrawalsEnabled,
      memberPricingEnabled: settings.memberPricingEnabled,
    },
    currentUsers: {
      customerCount: customers.length,
      customersWithWalletBalance: withBalance.length,
      totalWalletBalance: Math.round(totalWalletBalance * 100) / 100,
      pendingWithdrawalCount: pendingWithdrawals.length,
      pendingWithdrawalAmount: Math.round(pendingWithdrawals.reduce((sum, row) => sum + row.amount, 0) * 100) / 100,
      completedReferralRewardCount: referralDeposits.length,
      completedReferralRewardAmount: Math.round(referralDeposits.reduce((sum, row) => sum + row.amount, 0) * 100) / 100,
      shippingRelatedReferralRewardCount: shippingRelated.length,
      shippingRelatedReferralRewardAmount: Math.round(shippingRelated.reduce((sum, row) => sum + row.amount, 0) * 100) / 100,
      membersWithPoints,
    },
    preserved: {
      walletBalances: true,
      pendingWithdrawals: true,
      pointHistory: true,
    },
    notes: [
      'Existing wallet balances are kept.',
      'Already-submitted withdrawal requests stay pending so staff can settle them.',
      'Customers with an existing cash balance can still request a staff-reviewed withdrawal of that balance.',
      'Automatic cash referral payouts stay off until an admin turns them on.',
      'Uncapped member pricing on vehicles and parts is off until an admin enables it with caps.',
      'Shipping or load payments previously could trigger the hardcoded $100 referral credit; those automatic payouts stop.',
    ],
  }, 'Loyalty impact report'));
});
