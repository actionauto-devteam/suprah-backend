import CustomerActivityEvent from '../../models/CustomerActivityEvent.model';
import CustomerAppLink from '../../models/CustomerAppLink.model';
import CustomerOnboarding from '../../models/CustomerOnboarding.model';
import CustomerPerkCost from '../../models/CustomerPerkCost.model';

/** On account deletion, drop usage events and strip the app user from analytics links. */
export async function forgetDeletedCustomerAccount(userId: string): Promise<void> {
  const now = new Date();
  await Promise.all([
    CustomerActivityEvent.deleteMany({ userId }),
    CustomerAppLink.updateMany({ userId }, { $set: { userId: null, deidentifiedAt: now } }),
    CustomerOnboarding.updateMany({ userId }, { $set: { userId: null, accountDeidentifiedAt: now } }),
    CustomerPerkCost.updateMany({ userId }, { $set: { userId: null } }),
  ]);
}
