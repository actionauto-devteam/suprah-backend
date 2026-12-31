import mongoose from 'mongoose';
import CustomerOnboarding, { type OnboardingStatus } from '../../models/CustomerOnboarding.model';
import { isTrackingEnabled } from './settings';
import { linkAppUserToCustomer } from './identityLink';
import { recordCustomerActivity } from './activity';

function nextStatus(current: OnboardingStatus | undefined, incoming: OnboardingStatus): OnboardingStatus {
  const order: OnboardingStatus[] = ['invite_issued', 'invite_used', 'account_created', 'garage_transferred'];
  const currentRank = current ? order.indexOf(current) : -1;
  const incomingRank = order.indexOf(incoming);
  return incomingRank >= currentRank ? incoming : (current as OnboardingStatus);
}

export async function recordInviteIssued(input: {
  organizationId: string;
  inviteTokenId: string;
  issuedAt?: Date;
  multiUse?: boolean;
}): Promise<void> {
  if (!(await isTrackingEnabled(input.organizationId))) return;
  if (!mongoose.isValidObjectId(input.inviteTokenId)) return;
  await CustomerOnboarding.findOneAndUpdate(
    { organizationId: input.organizationId, inviteTokenId: input.inviteTokenId },
    {
      $setOnInsert: {
        organizationId: input.organizationId,
        inviteTokenId: input.inviteTokenId,
        inviteIssuedAt: input.issuedAt || new Date(),
        inviteMultiUse: input.multiUse === true,
        status: 'invite_issued',
      },
    },
    { upsert: true },
  );
}

export async function recordAccountCreated(input: {
  organizationId: string;
  userId: string;
  inviteTokenId?: string | null;
  via: 'invite' | 'bulk' | 'referral' | 'other';
  createdAt?: Date;
}): Promise<void> {
  if (!(await isTrackingEnabled(input.organizationId))) return;
  if (!mongoose.isValidObjectId(input.userId)) return;
  const now = input.createdAt || new Date();
  const link = await linkAppUserToCustomer(input.organizationId, input.userId);

  if (input.inviteTokenId && mongoose.isValidObjectId(input.inviteTokenId)) {
    const existing = await CustomerOnboarding.findOne({ organizationId: input.organizationId, inviteTokenId: input.inviteTokenId });
    if (existing) {
      existing.inviteUsedAt = existing.inviteUsedAt || now;
      existing.userId = existing.userId || new mongoose.Types.ObjectId(input.userId);
      existing.accountCreatedAt = existing.accountCreatedAt || now;
      existing.accountCreatedVia = existing.accountCreatedVia || input.via;
      existing.customerId = existing.customerId || (link.customerId ? new mongoose.Types.ObjectId(link.customerId) : null);
      existing.status = nextStatus(existing.status, 'account_created');
      await existing.save();
    } else {
      await CustomerOnboarding.create({
        organizationId: input.organizationId,
        inviteTokenId: input.inviteTokenId,
        inviteUsedAt: now,
        userId: input.userId,
        accountCreatedAt: now,
        accountCreatedVia: input.via,
        customerId: link.customerId || null,
        status: 'account_created',
      });
    }
  } else {
    await CustomerOnboarding.findOneAndUpdate(
      { organizationId: input.organizationId, userId: input.userId },
      {
        $setOnInsert: {
          organizationId: input.organizationId,
          userId: input.userId,
          accountCreatedAt: now,
          accountCreatedVia: input.via,
          customerId: link.customerId || null,
          status: 'account_created',
        },
      },
      { upsert: true },
    );
  }

  await recordCustomerActivity({
    organizationId: input.organizationId,
    userId: input.userId,
    customerId: link.customerId,
    type: input.inviteTokenId ? 'invite_used' : 'account_created',
    source: 'server',
    occurredAt: now,
  });
}

export async function recordGarageTransfer(input: {
  organizationId: string;
  userId: string;
  garageTransferId: string;
  vin?: string;
  transferredAt?: Date;
  purchaseId?: string | null;
  leadId?: string | null;
}): Promise<void> {
  if (!(await isTrackingEnabled(input.organizationId))) return;
  if (!mongoose.isValidObjectId(input.userId)) return;
  const now = input.transferredAt || new Date();
  const link = await linkAppUserToCustomer(input.organizationId, input.userId);
  const existing = await CustomerOnboarding.findOne({ organizationId: input.organizationId, userId: input.userId });
  if (existing) {
    existing.garageTransferId = new mongoose.Types.ObjectId(input.garageTransferId);
    existing.garageTransferredAt = now;
    existing.vin = input.vin || existing.vin || '';
    existing.customerId = existing.customerId || (link.customerId ? new mongoose.Types.ObjectId(link.customerId) : null);
    existing.purchaseId = input.purchaseId ? new mongoose.Types.ObjectId(input.purchaseId) : existing.purchaseId;
    existing.leadId = input.leadId ? new mongoose.Types.ObjectId(input.leadId) : existing.leadId;
    existing.status = nextStatus(existing.status, 'garage_transferred');
    await existing.save();
  } else {
    await CustomerOnboarding.create({
      organizationId: input.organizationId,
      userId: input.userId,
      garageTransferId: input.garageTransferId,
      garageTransferredAt: now,
      vin: input.vin || '',
      customerId: link.customerId || null,
      purchaseId: input.purchaseId || null,
      leadId: input.leadId || null,
      status: 'garage_transferred',
    });
  }
  await recordCustomerActivity({
    organizationId: input.organizationId,
    userId: input.userId,
    customerId: link.customerId,
    type: 'garage_transfer',
    source: 'server',
    occurredAt: now,
  });
}
