import mongoose from 'mongoose';
import Customer from '../../models/Customer.model';
import CustomerPurchase from '../../models/CustomerPurchase.model';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import Lead from '../../models/lead.model';
import { isClosedRetailDeal } from '../dealersCloudClosedDeals/closedDealRules';
import { isTrackingEnabled, getLifetimeValueSettings } from './settings';
import {
  isCompletedSale,
  paidThirdPartyFromSource,
  preferAuthority,
  deductiblePerkCostDollars,
  headlineLifetimeValue,
  realizedProfitFromFields,
  saleKeyFor,
  salePriceMeaning,
} from './rules';
import CustomerPerkCost from '../../models/CustomerPerkCost.model';

export interface SaleUpsertInput {
  organizationId: string;
  customerId?: string | null;
  leadId?: string | null;
  purchaseId?: string | null;
  crmDealId?: string | null;
  dealDeskDealId?: string | null;
  dealersCloudDealId?: string | null;
  dealNumber?: string | null;
  vin?: string | null;
  stock?: string | null;
  soldAt: Date;
  salePrice?: number | null;
  authority: string;
  leadSource?: string | null;
  leadChannel?: string | null;
  sourceProvider?: string | null;
  tradeIn?: boolean;
  profit?: { vgp?: number | null; netPl?: number | null; backendProducts?: number | null; meaning: string } | null;
}

async function attachDealersCloudProfit(organizationId: string, vin?: string | null, stock?: string | null, dealNumber?: string | null) {
  const or: Record<string, unknown>[] = [];
  if (vin) or.push({ vin: String(vin).trim().toUpperCase() }, { vin: String(vin).trim() });
  if (stock) or.push({ stockNumber: String(stock).trim() });
  if (dealNumber) or.push({ dealId: String(dealNumber).trim() });
  if (!or.length) return null;
  const orgFilter = mongoose.isValidObjectId(organizationId)
    ? { $in: [organizationId, new mongoose.Types.ObjectId(organizationId)] }
    : organizationId;
  const deal = await DealersCloudClosedDeal.findOne({
    organizationId: orgFilter,
    $or: or,
  }).select('dealId vin stockNumber salePrice vgp netPl leadSourceName dealStatusText dealTypeText dealDate').lean();
  if (!deal || !isClosedRetailDeal({ dealStatusText: deal.dealStatusText ?? null, dealTypeText: deal.dealTypeText ?? null })) return null;
  return deal;
}

export async function refreshCustomerLifetimeStats(organizationId: string, customerId: string): Promise<void> {
  if (!customerId || !mongoose.isValidObjectId(customerId)) return;
  const settings = await getLifetimeValueSettings(organizationId);
  const sales = await CustomerPurchase.find({
    organizationId,
    customerId,
    completed: true,
  }).select('soldAt profit salePrice').lean();

  let realized = 0;
  let withProfit = 0;
  let lastPurchaseAt: Date | undefined;
  for (const sale of sales) {
    const profit = realizedProfitFromFields(sale.profit);
    if (profit !== null) {
      realized += profit;
      withProfit += 1;
    }
    if (sale.soldAt && (!lastPurchaseAt || sale.soldAt > lastPurchaseAt)) lastPurchaseAt = sale.soldAt;
  }

  const complete = sales.length > 0 && withProfit === sales.length;
  const grossProfit = withProfit ? realized : null;
  const perkRows = await CustomerPerkCost.find({ organizationId, customerId })
    .select('amount amountMeaning alreadyInSaleProfit')
    .lean();
  const perkCost = deductiblePerkCostDollars(perkRows);
  await Customer.updateOne(
    { _id: customerId, organizationId },
    {
      $set: {
        'stats.purchaseCount': sales.length,
        'stats.lastPurchaseAt': lastPurchaseAt || null,
        'stats.realizedValue': grossProfit,
        'stats.realizedValueComplete': complete,
        'stats.perkCost': perkCost,
        // Headline is net of deductible perk cost. Unknown profit stays unknown.
        'stats.lifetimeValue': headlineLifetimeValue(grossProfit, perkCost),
      },
    },
  );
  void settings;
}

export async function upsertSaleRecord(input: SaleUpsertInput): Promise<string | null> {
  if (!(await isTrackingEnabled(input.organizationId))) return null;
  const settings = await getLifetimeValueSettings(input.organizationId);
  const vin = String(input.vin || '').trim().toUpperCase();
  const stock = String(input.stock || '').trim();
  const dc = await attachDealersCloudProfit(input.organizationId, vin, stock, input.dealNumber || input.dealersCloudDealId);
  const authority = dc ? preferAuthority(input.authority, 'dealerscloud_closed') : input.authority;
  const saleKey = saleKeyFor({
    dealDeskDealId: input.dealDeskDealId,
    dealersCloudDealId: dc?.dealId || input.dealersCloudDealId,
    crmDealId: input.crmDealId,
    customerId: input.customerId,
    vin,
    stock,
    soldAt: input.soldAt,
    purchaseId: input.purchaseId,
  });

  const existing = await CustomerPurchase.findOne({
    organizationId: input.organizationId,
    $or: [
      { saleKey },
      ...(input.purchaseId ? [{ _id: input.purchaseId }] : []),
      ...(input.customerId && vin ? [{ customerId: input.customerId, 'vehicle.vin': vin }] : []),
    ],
  });

  const profit = input.profit || (dc ? {
    vgp: dc.vgp ?? null,
    netPl: dc.netPl ?? null,
    backendProducts: null,
    meaning: 'dealerscloud_vgp_netpl',
  } : null);
  const salePrice = input.salePrice ?? dc?.salePrice ?? existing?.salePrice ?? null;
  const completed = isCompletedSale(authority, settings.saleAuthority);
  const leadSource = input.leadSource || dc?.leadSourceName || existing?.leadSource || '';
  const paidThirdParty = paidThirdPartyFromSource(leadSource, input.leadChannel, input.sourceProvider)
    || existing?.paidThirdParty === true;

  if (existing) {
    existing.saleKey = existing.saleKey || saleKey;
    existing.authority = preferAuthority(existing.authority, authority);
    existing.completed = isCompletedSale(existing.authority, settings.saleAuthority);
    existing.provisional = !existing.completed;
    if (salePrice !== null && salePrice !== undefined) {
      existing.salePrice = salePrice;
      existing.priceMeaning = 'sale_price';
    }
    if (profit) existing.profit = profit;
    if (leadSource) existing.leadSource = leadSource;
    existing.paidThirdParty = paidThirdParty;
    if (input.tradeIn) existing.tradeIn = true;
    if (input.dealDeskDealId) existing.dealDeskDealId = new mongoose.Types.ObjectId(input.dealDeskDealId);
    if (dc?.dealId || input.dealersCloudDealId) existing.dealersCloudDealId = String(dc?.dealId || input.dealersCloudDealId);
    if (input.dealNumber) existing.dealNumber = String(input.dealNumber);
    if (input.customerId && !existing.customerId) existing.customerId = new mongoose.Types.ObjectId(input.customerId);
    await existing.save();
    if (existing.customerId) await refreshCustomerLifetimeStats(input.organizationId, String(existing.customerId));
    return String(existing._id);
  }

  if (!input.customerId && !input.leadId) return null;

  const created = await CustomerPurchase.create({
    organizationId: input.organizationId,
    customerId: input.customerId || null,
    leadId: input.leadId || null,
    dealId: input.crmDealId || null,
    vehicle: {
      vehicleId: null,
      label: '',
      year: '',
      make: '',
      model: '',
      trim: '',
      vin,
      stock,
    },
    salePrice,
    soldAt: dc?.dealDate || input.soldAt,
    salespersonId: null,
    salespersonName: '',
    source: input.crmDealId ? 'deal' : input.authority === 'lead_sold' ? 'lead_sold' : 'import',
    notes: '',
    importKey: null,
    createdBy: { userId: 'lifetime-value', name: 'Lifetime value capture' },
    saleKey,
    completed,
    provisional: !completed,
    authority,
    priceMeaning: salePriceMeaning(salePrice),
    profit,
    leadSource,
    paidThirdParty,
    tradeIn: input.tradeIn === true,
    dealDeskDealId: input.dealDeskDealId || null,
    dealersCloudDealId: dc?.dealId || input.dealersCloudDealId || null,
    dealNumber: input.dealNumber || '',
  });
  if (created.customerId) await refreshCustomerLifetimeStats(input.organizationId, String(created.customerId));
  return String(created._id);
}

export async function captureSaleFromPurchase(purchase: any): Promise<void> {
  if (!purchase?.organizationId) return;
  let leadSource = purchase.leadSource || '';
  let channel: string | null = null;
  let provider: string | null = null;
  if (purchase.leadId) {
    const lead = await Lead.findById(purchase.leadId).select('source channel sourceProvider customerId').lean();
    if (lead) {
      leadSource = leadSource || lead.source || '';
      channel = lead.channel || null;
      provider = lead.sourceProvider || null;
    }
  }
  const authority = purchase.source === 'deal' ? 'crm_deal_won' : purchase.source === 'lead_sold' ? 'lead_sold' : purchase.source === 'import' ? 'import' : 'manual';
  await upsertSaleRecord({
    organizationId: String(purchase.organizationId),
    customerId: purchase.customerId ? String(purchase.customerId) : null,
    leadId: purchase.leadId ? String(purchase.leadId) : null,
    purchaseId: String(purchase._id),
    crmDealId: purchase.dealId ? String(purchase.dealId) : null,
    vin: purchase.vehicle?.vin,
    stock: purchase.vehicle?.stock,
    soldAt: purchase.soldAt || new Date(),
    salePrice: purchase.salePrice ?? null,
    authority,
    leadSource,
    leadChannel: channel,
    sourceProvider: provider,
  });
}

export async function captureSaleFromDealDesk(deal: any): Promise<void> {
  if (!deal?.organizationId) return;
  const stage = String(deal.stage || '');
  if (stage !== 'signed' && stage !== 'funded') return;
  const authority = stage === 'funded' ? 'deal_desk_funded' : 'deal_desk_signed';
  let customerId: string | null = null;
  if (deal.customer?.leadId) {
    const lead = await Lead.findById(deal.customer.leadId).select('customerId source channel sourceProvider').lean();
    customerId = lead?.customerId ? String(lead.customerId) : null;
    await upsertSaleRecord({
      organizationId: String(deal.organizationId),
      customerId,
      leadId: String(deal.customer.leadId),
      dealDeskDealId: String(deal._id),
      dealNumber: deal.dealNumber != null ? String(deal.dealNumber) : null,
      vin: deal.vehicle?.vin,
      stock: deal.vehicle?.stockNumber,
      soldAt: deal.timestamps?.fundedAt || deal.timestamps?.signedAt || deal.worksheet?.dealDate || new Date(),
      salePrice: deal.fourSquare?.salePrice ?? null,
      authority,
      leadSource: deal.worksheet?.leadSource || lead?.source,
      leadChannel: lead?.channel,
      sourceProvider: deal.worksheet?.sourceProvider || lead?.sourceProvider,
      tradeIn: deal.tradeIn?.present === true || (Array.isArray(deal.trades) && deal.trades.length > 0),
      profit: typeof deal.fourSquare?.backendProducts === 'number'
        ? { backendProducts: deal.fourSquare.backendProducts, vgp: null, netPl: null, meaning: 'deal_desk_backend_products_only' }
        : null,
    });
    return;
  }
  await upsertSaleRecord({
    organizationId: String(deal.organizationId),
    customerId,
    dealDeskDealId: String(deal._id),
    dealNumber: deal.dealNumber != null ? String(deal.dealNumber) : null,
    vin: deal.vehicle?.vin,
    stock: deal.vehicle?.stockNumber,
    soldAt: deal.timestamps?.fundedAt || deal.timestamps?.signedAt || new Date(),
    salePrice: deal.fourSquare?.salePrice ?? null,
    authority,
    leadSource: deal.worksheet?.leadSource,
    sourceProvider: deal.worksheet?.sourceProvider,
    tradeIn: deal.tradeIn?.present === true,
    profit: typeof deal.fourSquare?.backendProducts === 'number'
      ? { backendProducts: deal.fourSquare.backendProducts, vgp: null, netPl: null, meaning: 'deal_desk_backend_products_only' }
      : null,
  });
}

export async function captureClosedDealersCloudDeal(deal: any): Promise<void> {
  if (!deal?.organizationId) return;
  if (!isClosedRetailDeal({ dealStatusText: deal.dealStatusText ?? null, dealTypeText: deal.dealTypeText ?? null })) return;
  // Buyer identity is not on this record. Join only by VIN, stock, or deal number
  // onto an existing CRM sale. Do not create a customer from DealersCloud.
  const existing = await CustomerPurchase.findOne({
    organizationId: String(deal.organizationId),
    $or: [
      ...(deal.vin ? [{ 'vehicle.vin': String(deal.vin).toUpperCase() }] : []),
      ...(deal.stockNumber ? [{ 'vehicle.stock': String(deal.stockNumber) }] : []),
      ...(deal.dealId ? [{ dealNumber: String(deal.dealId) }, { dealersCloudDealId: String(deal.dealId) }] : []),
    ],
  });
  if (!existing) return;
  await upsertSaleRecord({
    organizationId: String(deal.organizationId),
    customerId: existing.customerId ? String(existing.customerId) : null,
    leadId: existing.leadId ? String(existing.leadId) : null,
    purchaseId: String(existing._id),
    dealersCloudDealId: String(deal.dealId),
    dealNumber: String(deal.dealId),
    vin: deal.vin,
    stock: deal.stockNumber,
    soldAt: deal.dealDate || existing.soldAt || new Date(),
    salePrice: deal.salePrice ?? existing.salePrice ?? null,
    authority: 'dealerscloud_closed',
    leadSource: deal.leadSourceName || existing.leadSource,
    profit: { vgp: deal.vgp ?? null, netPl: deal.netPl ?? null, backendProducts: existing.profit?.backendProducts ?? null, meaning: 'dealerscloud_vgp_netpl' },
  });
}

export async function findDealDeskDeal(dealId: string) {
  return DealDeskDeal.findById(dealId).lean();
}
