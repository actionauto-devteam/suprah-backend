import mongoose from 'mongoose';
import Customer from '../../models/Customer.model';
import CustomerPerkCost, { type PerkCostSource } from '../../models/CustomerPerkCost.model';
import { isTrackingEnabled } from './settings';
import { customerIdForAppUser } from './identityLink';

export async function recordPerkCost(input: {
  organizationId: string;
  userId?: string | null;
  customerId?: string | null;
  source: PerkCostSource;
  sourceId: string;
  amount: number | null;
  amountMeaning: 'dollars' | 'percent_only' | 'unknown';
  discountPercent?: number | null;
  occurredAt?: Date;
}): Promise<void> {
  if (!(await isTrackingEnabled(input.organizationId))) return;
  let customerId = input.customerId || null;
  if (!customerId && input.userId) customerId = await customerIdForAppUser(input.organizationId, input.userId);

  await CustomerPerkCost.updateOne(
    { organizationId: input.organizationId, source: input.source, sourceId: input.sourceId },
    {
      $setOnInsert: {
        organizationId: input.organizationId,
        customerId: customerId && mongoose.isValidObjectId(customerId) ? customerId : null,
        userId: input.userId && mongoose.isValidObjectId(input.userId) ? input.userId : null,
        source: input.source,
        sourceId: input.sourceId,
        amount: input.amount,
        amountMeaning: input.amountMeaning,
        discountPercent: input.discountPercent ?? null,
        occurredAt: input.occurredAt || new Date(),
      },
    },
    { upsert: true },
  );

  if (customerId) await refreshPerkCost(input.organizationId, customerId);
}

export async function refreshPerkCost(organizationId: string, customerId: string): Promise<void> {
  const rows = await CustomerPerkCost.find({ organizationId, customerId, amountMeaning: 'dollars' }).select('amount').lean();
  const perkCost = rows.reduce((sum, row) => sum + (typeof row.amount === 'number' ? row.amount : 0), 0);
  await Customer.updateOne({ _id: customerId, organizationId }, { $set: { 'stats.perkCost': perkCost } });
}
