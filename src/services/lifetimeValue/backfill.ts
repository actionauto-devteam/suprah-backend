import CustomerPurchase from '../../models/CustomerPurchase.model';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import GarageTransfer from '../../models/GarageTransfer.model';
import User from '../../models/User.model';
import { isClosedRetailDeal } from '../dealersCloudClosedDeals/closedDealRules';
import { captureClosedDealersCloudDeal, captureSaleFromDealDesk, captureSaleFromPurchase } from './sales';
import { recordGarageTransfer, recordAccountCreated } from './onboarding';
import { linkAppUserToCustomer } from './identityLink';
import { snapshotInventoryForOrg } from './inventory';
import { isTrackingEnabled } from './settings';

export interface BackfillResult {
  skipped: boolean;
  reason?: string;
  purchases: number;
  dealDesk: number;
  dealersCloud: number;
  garageTransfers: number;
  accounts: number;
  links: number;
}

export async function backfillLifetimeValue(organizationId: string, options: { dryRun?: boolean } = {}): Promise<BackfillResult> {
  const empty: BackfillResult = { skipped: true, purchases: 0, dealDesk: 0, dealersCloud: 0, garageTransfers: 0, accounts: 0, links: 0 };
  if (!(await isTrackingEnabled(organizationId))) {
    return { ...empty, reason: 'tracking_off' };
  }
  if (options.dryRun) {
    const [purchases, dealDesk, dealersCloud, garageTransfers, accounts] = await Promise.all([
      CustomerPurchase.countDocuments({ organizationId }),
      DealDeskDeal.countDocuments({ organizationId, stage: { $in: ['signed', 'funded'] } }),
      DealersCloudClosedDeal.countDocuments({ organizationId }),
      GarageTransfer.countDocuments({ organizationId }),
      User.countDocuments({ organizationId, role: 'customer' }),
    ]);
    return { skipped: false, reason: 'dry_run', purchases, dealDesk, dealersCloud, garageTransfers, accounts, links: 0 };
  }

  const result: BackfillResult = { skipped: false, purchases: 0, dealDesk: 0, dealersCloud: 0, garageTransfers: 0, accounts: 0, links: 0 };

  const purchases = await CustomerPurchase.find({ organizationId }).lean();
  for (const purchase of purchases) {
    await captureSaleFromPurchase(purchase);
    result.purchases += 1;
  }

  const deals = await DealDeskDeal.find({ organizationId, stage: { $in: ['signed', 'funded'] } }).lean();
  for (const deal of deals) {
    await captureSaleFromDealDesk(deal);
    result.dealDesk += 1;
  }

  const closed = await DealersCloudClosedDeal.find({ organizationId }).lean();
  for (const deal of closed) {
    if (!isClosedRetailDeal({ dealStatusText: deal.dealStatusText ?? null, dealTypeText: deal.dealTypeText ?? null })) continue;
    await captureClosedDealersCloudDeal(deal);
    result.dealersCloud += 1;
  }

  const transfers = await GarageTransfer.find({ organizationId }).lean();
  for (const transfer of transfers) {
    await recordGarageTransfer({
      organizationId,
      userId: String(transfer.customerId),
      garageTransferId: String(transfer._id),
      vin: transfer.vin,
      transferredAt: transfer.createdAt,
    });
    result.garageTransfers += 1;
  }

  const users = await User.find({ organizationId, role: 'customer' }).select('_id createdAt').lean();
  for (const user of users) {
    await recordAccountCreated({
      organizationId,
      userId: String(user._id),
      via: 'other',
      createdAt: user.createdAt,
    });
    const linked = await linkAppUserToCustomer(organizationId, String(user._id));
    result.accounts += 1;
    if (linked.linked) result.links += 1;
  }

  await snapshotInventoryForOrg(organizationId);
  return result;
}
