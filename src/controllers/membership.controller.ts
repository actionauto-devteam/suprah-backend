import { Request, Response } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { IUser } from '../models/User.model';
import PointTransaction from '../models/PointTransaction.model';
import membershipService from '../services/membership.service';
import { getLaunchSettings, listActivePerks, memberPricingForCustomer } from '../services/loyaltyLaunch.service';
import { resolveCustomerDealership } from '../services/customerDealership.service';
import {
  issueMemberVerificationToken,
  revokeMemberVerificationTokens,
} from '../services/memberVerification.service';
import PerkHonorReport from '../models/PerkHonorReport.model';
import LoyaltyPerk from '../models/LoyaltyPerk.model';
import ServiceLocation from '../models/ServiceLocation.model';
import CrmUser from '../models/CrmUser.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import { notifyOrgAdmins } from '../utils/safeNotification';
import logger from '../utils/logger';

export const discountTokenLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
keyGenerator: (req) =>
  (req.user as IUser)?._id?.toString() ??
  ipKeyGenerator(req.ip ?? 'unknown'),
  message: { success: false, message: 'Too many discount token requests, please wait a minute.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const getMyMembership = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as IUser;
  const userId = user._id.toString();
  const status = await membershipService.getMembershipStatus(userId);
  const dealership = await resolveCustomerDealership(user);
  const settings = await getLaunchSettings(dealership.organizationId);
  const pricing = await memberPricingForCustomer(userId, dealership.organizationId);
  const perks = dealership.organizationId ? await listActivePerks(dealership.organizationId) : [];

  const currentTier = {
    ...((status.currentTier as any)?.toObject?.() ?? status.currentTier),
    catalogDiscountPercent: status.currentTier?.discountPercent ?? 0,
    discountPercent: pricing.discountPercent,
  };

  res.json(new ApiResponse(200, {
    ...status,
    currentTier,
    launch: {
      mode: 'status_and_partner_perks',
      memberPricingEnabled: pricing.memberPricingEnabled && pricing.discountPercent > 0,
      effectiveDiscountPercent: pricing.discountPercent,
      perks,
      counterOfferText: settings.counterOfferText,
      counterOfferTerms: settings.counterOfferTerms,
    },
  }, 'Membership status fetched'));
});

export const getAllTiers = asyncHandler(async (_req: Request, res: Response) => {
  const tiers = await membershipService.getTierList();
  res.json(new ApiResponse(200, tiers, 'Tiers fetched'));
});

export const getMyHistory = asyncHandler(async (req: Request, res: Response) => {
  const userId = (req.user as IUser)._id.toString();
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
  const skip = (page - 1) * limit;

  const [transactions, total] = await Promise.all([
    PointTransaction.find({ userId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    PointTransaction.countDocuments({ userId }),
  ]);

  res.json(new ApiResponse(200, { transactions, total, page, limit }, 'History fetched'));
});

export const generateDiscountToken = asyncHandler(async (req: Request, res: Response) => {
  const userId = (req.user as IUser)._id.toString();
  const dealership = await resolveCustomerDealership(req.user as IUser);
  const orgId = dealership.organizationId ?? req.orgId ?? 'global';
  const result = await membershipService.generateDiscountToken(userId, orgId);
  res.json(new ApiResponse(200, result, 'Discount token generated'));
});

export const verifyDiscountToken = asyncHandler(async (req: Request, res: Response) => {
  const userId = (req.user as IUser)._id.toString();
  const { token } = req.body;
  if (!token) throw new ApiError(400, 'token is required');
  const result = await membershipService.verifyAndConsumeDiscountToken(token, userId);
  res.json(new ApiResponse(200, result, result.valid ? 'Token valid' : 'Token invalid'));
});

export const adminAdjustPoints = asyncHandler(async (req: Request, res: Response) => {
  const adminUserId = (req.user as IUser)._id.toString();
  const orgId = req.orgId ?? 'global';
  const { targetUserId, delta, reason } = req.body;

  if (!targetUserId || delta === undefined || !reason) {
    throw new ApiError(400, 'targetUserId, delta, and reason are required');
  }
  if (typeof delta !== 'number' || delta === 0) {
    throw new ApiError(400, 'delta must be a non-zero number');
  }

  const result = await membershipService.adminAdjustPoints({
    targetUserId,
    adminUserId,
    organizationId: orgId,
    delta,
    reason,
  });

  res.json(new ApiResponse(200, result, 'Points adjusted'));
});

export const getMyMembershipCard = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as IUser;
  const dealership = await resolveCustomerDealership(user);
  if (!dealership.linked || !dealership.organizationId) {
    throw new ApiError(403, dealership.fallback?.message || 'Your account is not linked to a dealership yet.');
  }
  const issued = await issueMemberVerificationToken(user._id.toString(), dealership.organizationId);
  const settings = await getLaunchSettings(dealership.organizationId);
  res.json(new ApiResponse(200, {
    token: issued.token,
    expiresAt: issued.expiresAt,
    verifyPath: `/api/public/members/${issued.token}`,
    firstName: (user as any).firstName || String(user.name || '').split(/\s+/)[0] || 'Member',
    dealership: dealership.dealershipName,
    offer: settings.counterOfferText || settings.counterOfferTerms
      ? { text: settings.counterOfferText, terms: settings.counterOfferTerms }
      : null,
  }, 'Membership card token issued'));
});

export const revokeMyMembershipCard = asyncHandler(async (req: Request, res: Response) => {
  const userId = (req.user as IUser)._id.toString();
  const revoked = await revokeMemberVerificationTokens(userId);
  res.json(new ApiResponse(200, { revoked }, 'Membership verification tokens revoked'));
});

export const reportPerkNotHonored = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as IUser;
  const dealership = await resolveCustomerDealership(user);
  if (!dealership.linked || !dealership.organizationId) {
    throw new ApiError(403, dealership.fallback?.message || 'Your account is not linked to a dealership yet.');
  }

  const locationName = String(req.body?.locationName || '').trim();
  const details = String(req.body?.details || '').trim();
  if (!locationName) throw new ApiError(400, 'locationName is required');

  let perkId = req.body?.perkId ? String(req.body.perkId) : null;
  if (perkId) {
    const perk = await LoyaltyPerk.findOne({ _id: perkId, organizationId: dealership.organizationId });
    if (!perk) throw new ApiError(404, 'Perk not found');
  }

  let locationId = req.body?.locationId ? String(req.body.locationId) : null;
  if (locationId) {
    const location = await ServiceLocation.findById(locationId).select('_id name');
    if (!location) throw new ApiError(404, 'Service location not found');
  }

  const staff = await CrmUser.find({ organizationId: dealership.organizationId, isActive: true }).select('_id').lean();
  const staffIds = staff.map((row: any) => row._id);
  const customerName = user.name || 'Customer';
  const conversation = await SupraSpaceConversation.create({
    type: 'group',
    name: `${customerName} — Perk not honored`,
    members: staffIds,
    admins: [],
    createdBy: staffIds[0] || user._id,
    metadata: {
      type: 'customer_concern',
      organizationId: dealership.organizationId,
      kind: 'perk_not_honored',
      customerUserId: user._id.toString(),
      customerName,
      customerEmail: user.email || null,
    },
  });

  const message = await SupraSpaceMessage.create({
    conversationId: conversation._id,
    sender: staffIds[0] || user._id,
    type: 'text',
    content: `Perk not honored at ${locationName}.${details ? ` ${details}` : ''}`,
    readBy: [],
    metadata: {
      isCustomerMessage: true,
      customerUserId: user._id.toString(),
      customerName,
      customerEmail: user.email || null,
    },
  });
  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  await conversation.save();

  const report = await PerkHonorReport.create({
    organizationId: dealership.organizationId,
    customerUserId: user._id,
    perkId,
    locationId,
    locationName,
    details,
    conversationId: conversation._id,
  });

  notifyOrgAdmins(
    dealership.organizationId,
    'system',
    'Perk not honored',
    `${customerName} reported that a perk was not honored at ${locationName}.`,
    { reportId: report._id.toString(), conversationId: conversation._id.toString(), route: '/crm/support-center' },
  ).catch((err) => logger.error({ err }, 'Failed to notify admins of perk report'));

  res.status(201).json(new ApiResponse(201, {
    id: report._id,
    organizationId: dealership.organizationId,
    conversationId: conversation._id,
    status: report.status,
  }, 'Report sent to your dealership'));
});