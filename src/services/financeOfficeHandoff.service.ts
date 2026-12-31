/**
 * Finance-office handoff: after a deal is signed, staff invite that buyer
 * into the customer app. Accepting the invite puts the purchased VIN in
 * My Garage through the same GarageTransfer record Garage Review writes.
 *
 * Staff-initiated only. Signing a deal never creates or sends an invite.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import config from '../config';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import CustomerInviteToken from '../models/CustomerInviteToken.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import FinanceOfficeHandoff, { IFinanceOfficeHandoff } from '../models/FinanceOfficeHandoff.model';
import GarageTransfer from '../models/GarageTransfer.model';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import Vehicle from '../models/Vehicle.model';
import { OwnedVehicle } from '../models/OwnedVehicle.model';
import emailService from './email.service';
import notificationService from './notification.service';
import cacheService from './cache.service';
import { contextFromRequest } from './dealDesk/access';
import { scopedDealFilter } from './dealDesk/customerStatus';
import {
  HANDOFF_INVITE_TTL_MS,
  HANDOFF_PURPOSE,
  MY_GARAGE_PATH,
  buyerEmailOf,
  buyerNameOf,
  buyerPhoneOf,
  canIssueHandoff,
  dealEligibleForHandoff,
  dealHandoffBlockers,
  emailsMatch,
  handoffExpired,
  inviteLinkFor,
  maskEmail,
  normalizeEmail,
  normalizeVin,
  payloadLeaksFinancing,
  type HandoffDelivery,
} from './financeOfficeHandoff.rules';
import type { Request } from 'express';

const OPEN_STATUSES = ['pending', 'registered'] as const;

function generateShortCode(): string {
  return crypto.randomBytes(6).toString('base64url').slice(0, 8);
}

const vehicleLabel = (v: { year?: unknown; make?: string; modelName?: string; model?: string }) =>
  `${v.year ?? ''} ${v.make ?? ''} ${v.modelName ?? v.model ?? ''}`.replace(/\s+/g, ' ').trim();

const cleanImages = (images: unknown): string[] =>
  Array.isArray(images) ? images.filter((i): i is string => typeof i === 'string' && i.trim().length > 0) : [];

function orgObjectId(orgId: string) {
  return new mongoose.Types.ObjectId(orgId);
}

async function loadDealInOrg(orgId: string, dealId: string) {
  if (!mongoose.Types.ObjectId.isValid(dealId)) throw new ApiError(404, 'Deal not found');
  const deal = await DealDeskDeal.findOne(scopedDealFilter(orgId, dealId));
  if (!deal) throw new ApiError(404, 'Deal not found');
  return deal;
}

async function findInventoryVehicle(orgId: string, vin: string) {
  const normalized = normalizeVin(vin);
  if (!normalized) return null;
  return Vehicle.findOne({
    vin: normalized,
    organizationId: orgId,
    isDeleted: { $ne: true },
  });
}

async function latestHandoff(orgId: string, dealId: unknown) {
  return FinanceOfficeHandoff.findOne({
    organizationId: orgObjectId(orgId),
    dealDeskDealId: dealId,
  }).sort({ createdAt: -1 });
}

async function openHandoff(orgId: string, dealId: unknown) {
  return FinanceOfficeHandoff.findOne({
    organizationId: orgObjectId(orgId),
    dealDeskDealId: dealId,
    status: { $in: OPEN_STATUSES },
  });
}

async function markExpiredIfNeeded(handoff: IFinanceOfficeHandoff | null) {
  if (!handoff) return null;
  if (!OPEN_STATUSES.includes(handoff.status as typeof OPEN_STATUSES[number])) return handoff;
  if (!handoffExpired(handoff.expiresAt)) return handoff;
  handoff.status = 'expired';
  await handoff.save();
  if (handoff.inviteTokenId) {
    await CustomerInviteToken.updateOne(
      { _id: handoff.inviteTokenId, isUsed: false },
      { $set: { revokedAt: new Date(), isUsed: true } },
    );
  }
  return handoff;
}

export async function revokePendingHandoffsForDeal(
  deal: { _id: unknown; organizationId: unknown; stage?: string; followUpFromStatus?: string | null; dead?: { at?: unknown } | null },
  reason: string,
): Promise<number> {
  if (dealEligibleForHandoff(deal)) return 0;
  const orgId = String(deal.organizationId || '');
  if (!orgId || !deal._id) return 0;
  const open = await FinanceOfficeHandoff.find({
    organizationId: orgObjectId(orgId),
    dealDeskDealId: deal._id,
    status: { $in: OPEN_STATUSES },
  });
  let revoked = 0;
  for (const handoff of open) {
    await revokeHandoffRecord(handoff, reason);
    revoked += 1;
  }
  return revoked;
}

export async function revokePendingHandoffsForDealSafe(deal: any, reason: string): Promise<void> {
  try {
    await revokePendingHandoffsForDeal(deal, reason);
  } catch (err) {
    logger.error(
      { err: (err as Error)?.message || String(err), dealId: deal?._id ? String(deal._id) : undefined },
      '[finance-handoff] Could not revoke pending invites after the deal changed',
    );
  }
}

async function revokeHandoffRecord(handoff: IFinanceOfficeHandoff, reason: string) {
  if (!OPEN_STATUSES.includes(handoff.status as typeof OPEN_STATUSES[number])) return handoff;
  handoff.status = 'revoked';
  handoff.revokedAt = new Date();
  handoff.revokeReason = reason;
  await handoff.save();
  if (handoff.inviteTokenId) {
    await CustomerInviteToken.updateOne(
      { _id: handoff.inviteTokenId },
      { $set: { revokedAt: new Date(), isUsed: true, expiresAt: new Date() } },
    );
  } else if (handoff.shortCode) {
    await CustomerInviteToken.updateOne(
      { shortCode: handoff.shortCode },
      { $set: { revokedAt: new Date(), isUsed: true, expiresAt: new Date() } },
    );
  }
  return handoff;
}

async function syncDealHandoff(deal: any) {
  const orgId = String(deal.organizationId);
  if (!dealEligibleForHandoff(deal)) {
    await revokePendingHandoffsForDeal(deal, deal?.dead?.at ? 'deal_dead' : 'deal_unwound');
  }
  const current = await markExpiredIfNeeded(await latestHandoff(orgId, deal._id));
  return current;
}

function staffVehicleView(deal: any, vehicle: any | null) {
  return {
    vin: normalizeVin(deal?.vehicle?.vin || vehicle?.vin),
    year: vehicle?.year ?? deal?.vehicle?.year ?? null,
    make: vehicle?.make ?? deal?.vehicle?.make ?? null,
    model: vehicle?.modelName ?? deal?.vehicle?.model ?? null,
    trim: vehicle?.trim ?? deal?.vehicle?.trim ?? '',
    stockNumber: vehicle?.stockNumber ?? deal?.vehicle?.stockNumber ?? '',
    label: vehicle ? vehicleLabel(vehicle) : vehicleLabel({
      year: deal?.vehicle?.year,
      make: deal?.vehicle?.make,
      model: deal?.vehicle?.model,
    }),
  };
}

export function toStaffHandoffView(input: {
  deal: any;
  handoff: IFinanceOfficeHandoff | null;
  vehicle: any | null;
  canIssue: boolean;
  blockers: string[];
  existingAccount: 'none' | 'same_dealership' | 'other_dealership' | 'unassigned';
}) {
  const { deal, handoff, vehicle, canIssue, blockers, existingAccount } = input;
  const link = handoff?.shortCode && OPEN_STATUSES.includes(handoff.status as typeof OPEN_STATUSES[number])
    ? inviteLinkFor(config.frontendUrl, handoff.shortCode)
    : null;
  const view = {
    dealId: String(deal._id),
    dealNumber: deal.dealNumber ?? null,
    stage: deal.stage,
    eligible: blockers.length === 0,
    blockers,
    canIssue,
    buyer: {
      name: buyerNameOf(deal) || handoff?.buyerName || '',
      email: buyerEmailOf(deal) || handoff?.boundEmail || '',
      smsAvailable: Boolean(buyerPhoneOf(deal) || handoff?.boundPhone),
    },
    vehicle: staffVehicleView(deal, vehicle),
    existingAccount,
    nextPath: MY_GARAGE_PATH,
    handoff: handoff
      ? {
          id: String(handoff._id),
          status: handoff.status,
          expiresAt: handoff.expiresAt,
          lastSentAt: handoff.lastSentAt ?? null,
          lastSentChannel: handoff.lastSentChannel ?? null,
          acceptedAt: handoff.acceptedAt ?? null,
          revokedAt: handoff.revokedAt ?? null,
          revokeReason: handoff.revokeReason ?? null,
          garageTransferId: handoff.garageTransferId ? String(handoff.garageTransferId) : null,
          link,
          qrPayload: link,
        }
      : null,
  };
  if (payloadLeaksFinancing(view)) {
    throw new ApiError(500, 'Handoff status could not be returned safely.');
  }
  return view;
}

async function existingAccountState(orgId: string, email: string): Promise<'none' | 'same_dealership' | 'other_dealership' | 'unassigned'> {
  if (!email) return 'none';
  const user = await User.findOne({ email }).select('organizationId role').lean<{ organizationId?: unknown; role?: string }>();
  if (!user || user.role !== 'customer') return user ? 'other_dealership' : 'none';
  const userOrg = String(user.organizationId ?? '').trim();
  if (!userOrg) return 'unassigned';
  return userOrg === String(orgId) ? 'same_dealership' : 'other_dealership';
}

async function staffContext(req: Request, dealId: string) {
  const ctx = await contextFromRequest(req);
  const deal = await loadDealInOrg(ctx.actor.orgId, dealId);
  return { ...ctx, deal };
}

export async function getHandoffStatus(req: Request, dealId: string) {
  const { actor, roles, deal } = await staffContext(req, dealId);
  const { canViewDeal } = await import('./dealDesk/access');
  if (!canViewDeal(actor, roles, deal) && !canIssueHandoff(actor, roles, deal)) {
    throw new ApiError(404, 'Deal not found');
  }
  const handoff = await syncDealHandoff(deal);
  const vin = normalizeVin(deal.vehicle?.vin);
  const vehicle = vin ? await findInventoryVehicle(actor.orgId, vin) : null;
  const blockers = dealHandoffBlockers(deal);
  if (!vehicle && vin) blockers.push('vehicle_not_in_inventory');
  const email = buyerEmailOf(deal);
  const existingAccount = await existingAccountState(actor.orgId, email);
  if (existingAccount === 'other_dealership') blockers.push('buyer_belongs_to_another_dealership');
  return toStaffHandoffView({
    deal,
    handoff,
    vehicle,
    canIssue: canIssueHandoff(actor, roles, deal),
    blockers,
    existingAccount,
  });
}

async function assertCanIssue(req: Request, dealId: string) {
  const ctx = await staffContext(req, dealId);
  if (!canIssueHandoff(ctx.actor, ctx.roles, ctx.deal)) {
    throw new ApiError(403, 'Only a finance manager, manager, admin, or this deal’s salesperson can invite the buyer.');
  }
  return ctx;
}

async function createInviteToken(input: {
  orgId: string;
  actorId: string;
  email: string;
  handoffId: mongoose.Types.ObjectId;
  expiresAt: Date;
}) {
  let shortCode = generateShortCode();
  let attempts = 0;
  while (await CustomerInviteToken.exists({ shortCode }) && attempts < 5) {
    shortCode = generateShortCode();
    attempts += 1;
  }
  const token = await CustomerInviteToken.create({
    shortCode,
    organizationId: orgObjectId(input.orgId),
    createdBy: mongoose.Types.ObjectId.isValid(input.actorId) ? new mongoose.Types.ObjectId(input.actorId) : undefined,
    email: input.email,
    expiresAt: input.expiresAt,
    multiUse: false,
    accountType: 'customer',
    purpose: HANDOFF_PURPOSE,
    financeHandoffId: input.handoffId,
  });
  return token;
}

async function deliverInvite(input: {
  deal: any;
  actor: { id: string; name: string };
  orgId: string;
  handoff: IFinanceOfficeHandoff;
  delivery: HandoffDelivery;
}) {
  const link = inviteLinkFor(config.frontendUrl, String(input.handoff.shortCode));
  if (input.delivery === 'link') {
    input.handoff.lastSentAt = new Date();
    input.handoff.lastSentChannel = 'link';
    await input.handoff.save();
    return { sent: false, channel: 'link' as const, link };
  }

  const org = await Organization.findById(input.orgId).select('name').lean<{ name?: string }>();
  const dealer = String(org?.name || 'your dealership');
  const buyer = input.handoff.buyerName || 'there';

  if (input.delivery === 'email') {
    await emailService.sendEmail({
      to: input.handoff.boundEmail,
      subject: `${dealer}: your vehicle is ready in the app`,
      text: `Hello ${buyer},\n\n${dealer} invited you to open My Garage and see the vehicle you purchased.\n\n${link}\n\nThis link expires in 7 days and only works for this email address.\n`,
      html: `<p>Hello ${buyer},</p><p>${dealer} invited you to open My Garage and see the vehicle you purchased.</p><p><a href="${link}">Open your invite</a></p><p>This link expires in 7 days and only works for this email address.</p>`,
      organizationId: input.orgId,
    });
  } else {
    const phone = buyerPhoneOf(input.deal) || String(input.handoff.boundPhone || '');
    if (!phone) throw new ApiError(400, 'This deal has no buyer phone number to text.');
    const comm = await import('./communication.service');
    if (await comm.isSmsOptedOut(input.orgId, phone)) {
      throw new ApiError(400, 'This buyer opted out of text messages.');
    }
    const sent = await comm.sendStaffAttributedSms({
      orgId: input.orgId,
      toPhone: phone,
      body: `${dealer}: open My Garage for the vehicle you purchased. ${link}`,
      customerName: input.handoff.buyerName || undefined,
      leadId: input.deal?.customer?.leadId,
      actor: { userId: input.actor.id, name: input.actor.name },
    });
    if (sent === false) throw new ApiError(400, 'This buyer opted out of text messages.');
  }

  input.handoff.lastSentAt = new Date();
  input.handoff.lastSentChannel = input.delivery;
  await input.handoff.save();
  return { sent: true, channel: input.delivery, link };
}

export async function issueHandoffInvite(req: Request, dealId: string, delivery: HandoffDelivery = 'link') {
  const { actor, deal } = await assertCanIssue(req, dealId);
  await syncDealHandoff(deal);
  if (!dealEligibleForHandoff(deal)) {
    throw new ApiError(409, 'Invite the buyer after this deal is signed.');
  }
  const blockers = dealHandoffBlockers(deal);
  if (blockers.includes('buyer_email_required')) {
    throw new ApiError(400, 'Add the buyer’s email on the deal before inviting them. The invite is bound to that email.');
  }
  if (blockers.includes('vehicle_vin_required')) {
    throw new ApiError(400, 'This deal has no VIN to put in My Garage.');
  }
  const vin = normalizeVin(deal.vehicle?.vin);
  const vehicle = await findInventoryVehicle(actor.orgId, vin);
  if (!vehicle) throw new ApiError(404, 'The purchased vehicle is not in this dealership’s inventory.');

  const email = buyerEmailOf(deal);
  const existingAccount = await existingAccountState(actor.orgId, email);
  if (existingAccount === 'other_dealership') {
    throw new ApiError(409, 'This buyer already has an account at another dealership. The account cannot be moved.');
  }

  let handoff = await markExpiredIfNeeded(await openHandoff(actor.orgId, deal._id));
  if (handoff && handoff.status === 'completed') {
    return { ...(await getHandoffStatus(req, dealId)), delivery: { sent: false, channel: delivery, reused: true } };
  }

  if (!handoff || !OPEN_STATUSES.includes(handoff.status as typeof OPEN_STATUSES[number])) {
    const completed = await FinanceOfficeHandoff.findOne({
      organizationId: orgObjectId(actor.orgId),
      dealDeskDealId: deal._id,
      status: 'completed',
    });
    if (completed) {
      return { ...(await getHandoffStatus(req, dealId)), delivery: { sent: false, channel: delivery, reused: true } };
    }

    const expiresAt = new Date(Date.now() + HANDOFF_INVITE_TTL_MS);
    handoff = await FinanceOfficeHandoff.create({
      organizationId: orgObjectId(actor.orgId),
      dealDeskDealId: deal._id,
      boundEmail: email,
      boundPhone: buyerPhoneOf(deal) || null,
      buyerName: buyerNameOf(deal),
      vin,
      vehicleId: vehicle._id,
      vehicleLabel: vehicleLabel(vehicle as any),
      status: 'pending',
      issuedBy: actor.id,
      issuedByName: actor.name,
      expiresAt,
    });
    const token = await createInviteToken({
      orgId: actor.orgId,
      actorId: actor.id,
      email,
      handoffId: handoff._id as mongoose.Types.ObjectId,
      expiresAt,
    });
    handoff.inviteTokenId = token._id as mongoose.Types.ObjectId;
    handoff.shortCode = token.shortCode;
    await handoff.save();
  } else if (!handoff.shortCode) {
    const token = await createInviteToken({
      orgId: actor.orgId,
      actorId: actor.id,
      email: handoff.boundEmail,
      handoffId: handoff._id as mongoose.Types.ObjectId,
      expiresAt: handoff.expiresAt,
    });
    handoff.inviteTokenId = token._id as mongoose.Types.ObjectId;
    handoff.shortCode = token.shortCode;
    await handoff.save();
  }

  const deliveryResult = await deliverInvite({ deal, actor, orgId: actor.orgId, handoff, delivery });
  const status = await getHandoffStatus(req, dealId);
  return { ...status, delivery: { ...deliveryResult, reused: Boolean(handoff.lastSentAt && delivery === 'link') } };
}

export async function resendHandoffInvite(req: Request, dealId: string, delivery: HandoffDelivery = 'email') {
  const { actor, deal } = await assertCanIssue(req, dealId);
  await syncDealHandoff(deal);
  const handoff = await markExpiredIfNeeded(await openHandoff(actor.orgId, deal._id));
  if (!handoff || !OPEN_STATUSES.includes(handoff.status as typeof OPEN_STATUSES[number])) {
    return issueHandoffInvite(req, dealId, delivery);
  }
  if (!emailsMatch(handoff.boundEmail, buyerEmailOf(deal))) {
    throw new ApiError(409, 'The buyer email on this deal changed. Revoke the invite and send a new one.');
  }
  const deliveryResult = await deliverInvite({ deal, actor, orgId: actor.orgId, handoff, delivery });
  const status = await getHandoffStatus(req, dealId);
  return { ...status, delivery: deliveryResult };
}

export async function revokeHandoffInvite(req: Request, dealId: string, reason = 'staff_revoked') {
  const { actor, deal } = await assertCanIssue(req, dealId);
  const handoff = await openHandoff(actor.orgId, deal._id);
  if (handoff) await revokeHandoffRecord(handoff, reason);
  return getHandoffStatus(req, dealId);
}

export async function inspectHandoffToken(shortCode: string) {
  const token = await CustomerInviteToken.findOne({ shortCode });
  if (!token || token.purpose !== HANDOFF_PURPOSE) return null;
  const handoff = token.financeHandoffId
    ? await FinanceOfficeHandoff.findById(token.financeHandoffId)
    : await FinanceOfficeHandoff.findOne({ shortCode });
  return { token, handoff };
}

export async function publicHandoffState(shortCode: string): Promise<
  | { kind: 'not_handoff' }
  | { kind: 'invalid'; reason: 'not_found' | 'used' | 'expired' }
  | { kind: 'valid'; orgName: string; orgLogo: string | null; expiresAt: Date; boundEmailMasked: string }
> {
  const found = await inspectHandoffToken(shortCode);
  if (!found) return { kind: 'not_handoff' };
  const { token, handoff } = found;
  if (!handoff) return { kind: 'invalid', reason: 'not_found' };
  const deal = await DealDeskDeal.findOne({ _id: handoff.dealDeskDealId, organizationId: handoff.organizationId });
  if (!deal || !dealEligibleForHandoff(deal) || handoff.status === 'revoked' || token.revokedAt) {
    if (handoff.status === 'pending' || handoff.status === 'registered') {
      await revokeHandoffRecord(handoff, !deal || deal.dead?.at ? 'deal_dead' : 'deal_unwound');
    }
    return { kind: 'invalid', reason: 'expired' };
  }
  if (handoff.status === 'completed' || (!token.multiUse && token.isUsed && handoff.status !== 'registered')) {
    return { kind: 'invalid', reason: 'used' };
  }
  if (handoffExpired(token.expiresAt) || handoffExpired(handoff.expiresAt) || handoff.status === 'expired') {
    await markExpiredIfNeeded(handoff);
    return { kind: 'invalid', reason: 'expired' };
  }
  const org = await Organization.findById(token.organizationId).select('name logoUrl').lean<{ name?: string; logoUrl?: string }>();
  if (!org) return { kind: 'invalid', reason: 'not_found' };
  return {
    kind: 'valid',
    orgName: String(org.name || ''),
    orgLogo: org.logoUrl ?? null,
    expiresAt: token.expiresAt,
    boundEmailMasked: maskEmail(handoff.boundEmail),
  };
}

export function assertHandoffRegistrationEmail(token: { purpose?: string; email?: string }, email: string) {
  if (token.purpose !== HANDOFF_PURPOSE && !token.email) return;
  if (token.purpose === HANDOFF_PURPOSE || token.email) {
    if (!emailsMatch(token.email, email)) {
      throw new ApiError(403, 'This invite is bound to a different email address.');
    }
  }
}

export async function markHandoffRegistered(token: { financeHandoffId?: unknown; purpose?: string }, userId: unknown) {
  if (token.purpose !== HANDOFF_PURPOSE || !token.financeHandoffId) return;
  const handoff = await FinanceOfficeHandoff.findById(token.financeHandoffId);
  if (!handoff || !OPEN_STATUSES.includes(handoff.status as typeof OPEN_STATUSES[number])) return;
  handoff.status = 'registered';
  handoff.customerUserId = userId as mongoose.Types.ObjectId;
  handoff.registeredAt = new Date();
  await handoff.save();
}

async function transferPurchasedVehicle(handoff: IFinanceOfficeHandoff, customer: { _id: unknown; name?: string; email?: string }) {
  const orgId = String(handoff.organizationId);
  const vehicle = handoff.vehicleId
    ? await Vehicle.findOne({ _id: handoff.vehicleId, organizationId: orgId, isDeleted: { $ne: true } })
    : await findInventoryVehicle(orgId, handoff.vin);
  if (!vehicle) throw new ApiError(404, 'The purchased vehicle is not in this dealership’s inventory.');

  const mileage = Number((vehicle as any).mileage || 0);
  const org = await Organization.findById(orgId).select('name').lean<{ name?: string }>().catch(() => null);
  const dealershipName = String(org?.name ?? '').trim() || undefined;

  let owned = await OwnedVehicle.findOne({ userId: customer._id, vin: vehicle.vin });
  const alreadyExisted = Boolean(owned);
  if (owned) {
    owned.status = 'ACTIVE';
    owned.currentMileage = Math.max(owned.currentMileage || 0, Number.isFinite(mileage) ? mileage : 0);
    owned.source = 'DEALERSHIP_TRANSFER';
    if (dealershipName) owned.dealershipName = dealershipName;
    owned.transferredAt = new Date();
    if ((!owned.images || owned.images.length === 0) && cleanImages((vehicle as any).images).length) {
      owned.images = cleanImages((vehicle as any).images);
    }
    await owned.save();
  } else {
    try {
      owned = await OwnedVehicle.create({
        userId: customer._id,
        vin: vehicle.vin,
        make: vehicle.make,
        model: (vehicle as any).modelName,
        year: String(vehicle.year),
        trim: (vehicle as any).trim || undefined,
        color: (vehicle as any).exteriorColor || undefined,
        currentMileage: Number.isFinite(mileage) && mileage >= 0 ? mileage : 0,
        images: cleanImages((vehicle as any).images),
        status: 'ACTIVE',
        purchaseDate: new Date(),
        source: 'DEALERSHIP_TRANSFER',
        dealershipName,
        transferredAt: new Date(),
      });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
      owned = await OwnedVehicle.findOne({ userId: customer._id, vin: vehicle.vin });
      if (!owned) throw err;
    }
  }

  let vehicleMarkedSold = false;
  if (vehicle.status !== 'Sold' || !(vehicle as any).manualStatusLock) {
    if (vehicle.status !== 'Sold') {
      vehicle.status = 'Sold';
      (vehicle as any).dateSold = new Date();
      vehicleMarkedSold = true;
    }
    (vehicle as any).manualStatusLock = true;
    await vehicle.save();
    await cacheService.invalidateByPrefix('veh:').catch(() => undefined);
  }

  const existingTransfer = await GarageTransfer.findOne({
    organizationId: handoff.organizationId,
    customerId: customer._id,
    vin: vehicle.vin,
    ownedVehicleId: owned._id,
  }).sort({ createdAt: -1 });

  const record = existingTransfer || await GarageTransfer.create({
    organizationId: handoff.organizationId,
    vehicleId: vehicle._id,
    ownedVehicleId: owned._id,
    customerId: customer._id,
    dealId: null,
    vin: vehicle.vin,
    vehicleLabel: vehicleLabel(vehicle as any) || handoff.vehicleLabel,
    customerName: String(customer.name ?? handoff.buyerName ?? ''),
    customerEmail: String(customer.email ?? handoff.boundEmail),
    mileageAtTransfer: Number.isFinite(mileage) && mileage >= 0 ? mileage : 0,
    vehicleMarkedSold,
    performedBy: handoff.issuedBy,
    performedByName: handoff.issuedByName,
    status: alreadyExisted ? 'already_in_garage' : 'transferred',
  });

  if (!alreadyExisted) {
    try {
      await notificationService.createNotification({
        userId: String(customer._id),
        organizationId: orgId,
        type: 'vehicle_added',
        title: 'Added to My Garage',
        message: `${dealershipName || 'The dealership'} added your ${vehicleLabel(vehicle as any) || 'vehicle'} to My Garage.`,
        metadata: { vehicleId: String(vehicle._id), route: MY_GARAGE_PATH },
      } as any);
    } catch (err) {
      logger.error({ err, handoffId: String(handoff._id) }, '[finance-handoff] Non-fatal: garage notification failed');
    }
  }

  return { record, owned, alreadyExisted };
}

async function completeHandoffForUser(handoff: IFinanceOfficeHandoff, user: any) {
  if (handoff.status === 'completed') {
    if (handoff.customerUserId && String(handoff.customerUserId) !== String(user._id)) {
      throw new ApiError(409, 'This invite was already accepted.');
    }
    return { completed: true, reused: true, nextPath: MY_GARAGE_PATH, garageTransferId: handoff.garageTransferId };
  }
  if (!OPEN_STATUSES.includes(handoff.status as typeof OPEN_STATUSES[number])) {
    throw new ApiError(410, 'This invite is no longer available.');
  }
  if (handoffExpired(handoff.expiresAt)) {
    await markExpiredIfNeeded(handoff);
    throw new ApiError(410, 'This invite link has expired.');
  }

  const deal = await DealDeskDeal.findOne({ _id: handoff.dealDeskDealId, organizationId: handoff.organizationId });
  if (!deal || !dealEligibleForHandoff(deal)) {
    await revokeHandoffRecord(handoff, deal?.dead?.at ? 'deal_dead' : 'deal_unwound');
    throw new ApiError(410, 'This invite is no longer available.');
  }
  if (!emailsMatch(user.email, handoff.boundEmail)) {
    throw new ApiError(403, 'This invite is bound to a different email address.');
  }
  if (user.role !== 'customer') {
    throw new ApiError(403, 'Sign in with the buyer’s customer account to accept this invite.');
  }
  if (!user.emailVerified) {
    throw new ApiError(403, 'Confirm your email before opening My Garage.');
  }

  const userOrg = String(user.organizationId ?? '').trim();
  const inviteOrg = String(handoff.organizationId);
  if (userOrg && userOrg !== inviteOrg) {
    throw new ApiError(403, 'This account belongs to another dealership.');
  }
  if (!userOrg) {
    user.organizationId = handoff.organizationId;
    await user.save();
  }

  const transferred = await transferPurchasedVehicle(handoff, user);
  handoff.status = 'completed';
  handoff.customerUserId = user._id;
  handoff.garageTransferId = transferred.record._id;
  handoff.ownedVehicleId = transferred.owned._id;
  handoff.acceptedAt = new Date();
  await handoff.save();

  if (handoff.inviteTokenId) {
    await CustomerInviteToken.updateOne(
      { _id: handoff.inviteTokenId },
      { $set: { isUsed: true, usedAt: new Date(), usedBy: user._id } },
    );
  }

  return {
    completed: true,
    reused: transferred.alreadyExisted,
    nextPath: MY_GARAGE_PATH,
    garageTransferId: transferred.record._id,
    vehicle: {
      vin: handoff.vin,
      label: handoff.vehicleLabel,
    },
  };
}

export async function acceptHandoffInvite(user: any, shortCode: string) {
  if (!user) throw new ApiError(401, 'Please sign in to continue.');
  const found = await inspectHandoffToken(shortCode);
  if (!found?.handoff) throw new ApiError(404, "This invite link isn't valid. Ask the person who sent it for a new one.");
  const result = await completeHandoffForUser(found.handoff, user);
  if (payloadLeaksFinancing(result)) throw new ApiError(500, 'Handoff could not be completed safely.');
  return result;
}

/**
 * After a verified customer signs in, finish any staff-issued invite bound to
 * that exact email and dealership. Failures never block login.
 */
export async function completeFinanceHandoffsForCustomerSafe(user: any): Promise<void> {
  try {
    if (!user || user.role !== 'customer' || !user.emailVerified) return;
    const email = normalizeEmail(user.email);
    if (!email) return;
    const orgId = String(user.organizationId ?? '').trim();
    const filter: Record<string, unknown> = {
      boundEmail: email,
      status: { $in: OPEN_STATUSES },
    };
    if (orgId) filter.organizationId = orgObjectId(orgId);
    const pending = await FinanceOfficeHandoff.find(filter).limit(5);
    for (const handoff of pending) {
      try {
        await completeHandoffForUser(handoff, user);
      } catch (err) {
        logger.info(
          { err: (err as Error)?.message || String(err), handoffId: String(handoff._id) },
          '[finance-handoff] Pending invite was not completed on sign-in',
        );
      }
    }
  } catch (err) {
    logger.error({ err: (err as Error)?.message || String(err) }, '[finance-handoff] Sign-in completion failed');
  }
}
