import CustomerActivityEvent from '../../models/CustomerActivityEvent.model';
import CustomerOnboarding from '../../models/CustomerOnboarding.model';
import CustomerPurchase from '../../models/CustomerPurchase.model';
import CustomerPerkCost from '../../models/CustomerPerkCost.model';
import InventorySnapshot from '../../models/InventorySnapshot.model';
import { deductiblePerkCostDollars, headlineLifetimeValue, isProvisionalLeadSold, realizedProfitFromFields } from './rules';
import { getLifetimeValueSettings } from './settings';

function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export async function buildCohortSummary(organizationId: string, from: Date, to: Date) {
  const settings = await getLifetimeValueSettings(organizationId);
  const [sales, onboarding, events, perks, snapshots] = await Promise.all([
    CustomerPurchase.find({ organizationId, soldAt: { $gte: from, $lte: to } })
      .select('customerId soldAt completed provisional authority salePrice priceMeaning profit leadSource paidThirdParty tradeIn')
      .lean(),
    CustomerOnboarding.find({
      organizationId,
      $or: [
        { inviteIssuedAt: { $gte: from, $lte: to } },
        { accountCreatedAt: { $gte: from, $lte: to } },
        { garageTransferredAt: { $gte: from, $lte: to } },
      ],
    }).lean(),
    CustomerActivityEvent.find({ organizationId, occurredAt: { $gte: from, $lte: to } })
      .select('userId customerId type occurredAt')
      .lean(),
    CustomerPerkCost.find({ organizationId, occurredAt: { $gte: from, $lte: to } }).select('amount amountMeaning alreadyInSaleProfit').lean(),
    InventorySnapshot.find({ organizationId, capturedAt: { $gte: from, $lte: to } }).sort({ snapshotDate: 1 }).lean(),
  ]);

  const completedSales = sales.filter((sale) => sale.completed === true);
  const customersWithSale = new Map<string, number>();
  for (const sale of completedSales) {
    const id = sale.customerId ? String(sale.customerId) : '';
    if (!id) continue;
    customersWithSale.set(id, (customersWithSale.get(id) || 0) + 1);
  }
  const repeatCustomers = [...customersWithSale.values()].filter((count) => count > 1).length;

  const sourceMix: Record<string, number> = {};
  let paidThirdPartySales = 0;
  let realizedValue = 0;
  let salesWithProfit = 0;
  let salesWithPriceOnly = 0;
  for (const sale of completedSales) {
    const source = sale.leadSource || 'Unknown';
    sourceMix[source] = (sourceMix[source] || 0) + 1;
    if (sale.paidThirdParty) paidThirdPartySales += 1;
    const profit = realizedProfitFromFields(sale.profit);
    if (profit !== null) {
      realizedValue += profit;
      salesWithProfit += 1;
    } else if (sale.salePrice !== null && sale.salePrice !== undefined) {
      salesWithPriceOnly += 1;
    }
  }

  const invited = onboarding.filter((row) => row.inviteIssuedAt).length;
  const accountsCreated = onboarding.filter((row) => row.accountCreatedAt).length;
  const garageTransferred = onboarding.filter((row) => row.garageTransferredAt).length;

  const activatedUsers = new Set(
    events.filter((event) => ['garage_view', 'shop_view', 'garage_transfer', 'vehicle_saved'].includes(event.type) && event.userId)
      .map((event) => String(event.userId)),
  );
  const loginUsers = new Set(events.filter((event) => event.type === 'login' && event.userId).map((event) => String(event.userId)));
  const retainedUsers = new Set<string>();
  const loginsByUser = new Map<string, Date[]>();
  for (const event of events.filter((row) => row.type === 'login' && row.userId)) {
    const id = String(event.userId);
    const list = loginsByUser.get(id) || [];
    list.push(event.occurredAt);
    loginsByUser.set(id, list);
  }
  for (const [userId, dates] of loginsByUser) {
    dates.sort((a, b) => a.getTime() - b.getTime());
    if (dates.length >= 2 && dates[dates.length - 1].getTime() - dates[0].getTime() >= 7 * 24 * 60 * 60 * 1000) {
      retainedUsers.add(userId);
    }
  }

  const perkCostDollars = deductiblePerkCostDollars(perks);
  const grossProfit = salesWithProfit ? realizedValue : null;
  const provisionalLeadSold = sales.filter((sale) => isProvisionalLeadSold(sale.authority, sale.completed)).length;

  const cohorts: Record<string, { sales: number; completedSales: number; provisionalLeadSold: number; accountsCreated: number }> = {};
  for (const sale of sales) {
    const key = monthKey(sale.soldAt);
    cohorts[key] = cohorts[key] || { sales: 0, completedSales: 0, provisionalLeadSold: 0, accountsCreated: 0 };
    cohorts[key].sales += 1;
    if (sale.completed) cohorts[key].completedSales += 1;
    if (isProvisionalLeadSold(sale.authority, sale.completed)) cohorts[key].provisionalLeadSold += 1;
  }
  for (const row of onboarding) {
    if (!row.accountCreatedAt) continue;
    const key = monthKey(row.accountCreatedAt);
    cohorts[key] = cohorts[key] || { sales: 0, completedSales: 0, provisionalLeadSold: 0, accountsCreated: 0 };
    cohorts[key].accountsCreated += 1;
  }

  return {
    settings: {
      trackingEnabled: settings.trackingEnabled,
      saleAuthority: settings.saleAuthority,
      activityRetentionDays: settings.activityRetentionDays,
      unit: 'customer',
    },
    range: { from: from.toISOString(), to: to.toISOString() },
    onboarding: {
      invitesIssued: invited,
      accountsCreated,
      garageTransferred,
      onboardingRate: invited ? accountsCreated / invited : null,
    },
    activation: {
      customersWithLogin: loginUsers.size,
      activatedCustomers: activatedUsers.size,
      activationRate: accountsCreated ? activatedUsers.size / accountsCreated : null,
    },
    retention: {
      customersWithRepeatLoginAfter7Days: retainedUsers.size,
      retentionRate: loginUsers.size ? retainedUsers.size / loginUsers.size : null,
    },
    sales: {
      recordedSales: sales.length,
      completedSales: completedSales.length,
      provisionalSales: sales.filter((sale) => sale.provisional).length,
      provisionalLeadSold,
      provisionalLeadSoldNote: settings.saleAuthority === 'funded'
        ? 'Leads marked Sold with no funded Deal Desk or DealersCloud close stay visible as provisional sales. They are not counted as completed sales or in realized value until a funded/finalized record exists.'
        : null,
      customersWithCompletedSale: customersWithSale.size,
      repeatCustomers,
      repeatRate: customersWithSale.size ? repeatCustomers / customersWithSale.size : null,
      paidThirdPartySales,
      unpaidOrUnknownSales: completedSales.length - paidThirdPartySales,
      sourceMix,
      salesWithProfit,
      salesWithPriceOnly,
      priceIsNotProfit: true,
    },
    realizedValue: {
      grossProfit,
      perkCost: perkCostDollars,
      amount: headlineLifetimeValue(grossProfit, perkCostDollars),
      meaning: 'headline is known gross profit minus deductible perk cost; unknown profit stays unknown; sale price is excluded',
      complete: completedSales.length > 0 && salesWithProfit === completedSales.length,
    },
    perkCost: {
      dollars: perkCostDollars,
      meaning: 'dollar rewards not already inside sale profit; percent-only discounts are listed on the perk records and are not subtracted again',
    },
    inventorySnapshots: snapshots.map((row) => ({
      snapshotDate: row.snapshotDate,
      readyForSale: row.readyForSale,
      totalLive: row.totalLive,
    })),
    cohorts,
  };
}
