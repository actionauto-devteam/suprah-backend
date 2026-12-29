import CustomerActivityEvent from '../../models/CustomerActivityEvent.model';
import LifetimeValueSettings from '../../models/LifetimeValueSettings.model';
import { clampRetentionDays } from './rules';

export async function purgeExpiredActivityEvents(now = new Date()): Promise<number> {
  const settings = await LifetimeValueSettings.find({}).select('organizationId activityRetentionDays').lean();
  let removed = 0;
  for (const row of settings) {
    const days = clampRetentionDays(row.activityRetentionDays);
    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const result = await CustomerActivityEvent.deleteMany({
      organizationId: row.organizationId,
      occurredAt: { $lt: cutoff },
    });
    removed += result.deletedCount || 0;
  }
  return removed;
}

export async function forgetCustomerActivityForUser(userId: string): Promise<void> {
  await CustomerActivityEvent.deleteMany({ userId });
}
