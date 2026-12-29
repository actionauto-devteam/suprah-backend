import mongoose from 'mongoose';
import CustomerActivityEvent, { type CustomerActivityType } from '../../models/CustomerActivityEvent.model';
import { isClientActivityType, isAllowlistedActivityType } from './rules';
import { isTrackingEnabled } from './settings';
import { customerIdForAppUser } from './identityLink';

export async function recordCustomerActivity(input: {
  organizationId: string;
  userId?: string | null;
  customerId?: string | null;
  type: CustomerActivityType;
  source: 'server' | 'client';
  occurredAt?: Date;
  vehicleId?: string | null;
}): Promise<boolean> {
  if (!input.organizationId || !(await isTrackingEnabled(input.organizationId))) return false;
  if (!isAllowlistedActivityType(input.type)) return false;
  if (input.source === 'client' && !isClientActivityType(input.type)) return false;

  let customerId = input.customerId || null;
  if (!customerId && input.userId) {
    customerId = await customerIdForAppUser(input.organizationId, input.userId);
  }

  await CustomerActivityEvent.create({
    organizationId: input.organizationId,
    userId: input.userId && mongoose.isValidObjectId(input.userId) ? input.userId : null,
    customerId: customerId && mongoose.isValidObjectId(customerId) ? customerId : null,
    type: input.type,
    source: input.source,
    occurredAt: input.occurredAt || new Date(),
    vehicleId: input.vehicleId && mongoose.isValidObjectId(input.vehicleId) ? input.vehicleId : null,
  });
  return true;
}

export async function recordClientActivityBatch(
  organizationId: string,
  userId: string,
  events: unknown,
): Promise<{ recorded: number; ignored: number }> {
  if (!(await isTrackingEnabled(organizationId))) return { recorded: 0, ignored: 0 };
  const rows = Array.isArray(events) ? events.slice(0, 10) : [];
  let recorded = 0;
  let ignored = 0;
  for (const row of rows) {
    const type = (row as any)?.type;
    if (!isClientActivityType(type)) {
      ignored += 1;
      continue;
    }
    const occurredAtRaw = (row as any)?.occurredAt;
    const occurredAt = occurredAtRaw ? new Date(occurredAtRaw) : new Date();
    const safeOccurredAt = Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt;
    const vehicleId = typeof (row as any)?.vehicleId === 'string' ? (row as any).vehicleId : null;
    const wrote = await recordCustomerActivity({
      organizationId,
      userId,
      type,
      source: 'client',
      occurredAt: safeOccurredAt,
      vehicleId,
    });
    if (wrote) recorded += 1;
    else ignored += 1;
  }
  return { recorded, ignored };
}
