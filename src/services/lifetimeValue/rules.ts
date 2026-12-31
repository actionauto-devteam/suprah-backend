import { LEAD_SOURCE, normalizeLeadSourceForDisplay } from '../../constants/leadSource';
import type { SaleAuthority } from '../../models/LifetimeValueSettings.model';
import { CLIENT_ACTIVITY_TYPES, CUSTOMER_ACTIVITY_TYPES, type CustomerActivityType } from '../../models/CustomerActivityEvent.model';

export const REVIEWER_DEMO_ORG_SLUG = 'suprah-reviewer-demo';
export const DEFAULT_ACTIVITY_RETENTION_DAYS = 2555;
export const DEFAULT_SALE_AUTHORITY: SaleAuthority = 'funded';

export const AUTHORITY_RANK: Record<string, number> = {
  lead_sold: 1,
  crm_deal_won: 2,
  deal_desk_signed: 2,
  manual: 2,
  import: 2,
  deal_desk_funded: 3,
  dealerscloud_closed: 3,
};

export function isExcludedDemoOrg(org: { slug?: string | null; isDemoWorkspace?: boolean | null } | null | undefined): boolean {
  if (!org) return false;
  if (org.isDemoWorkspace === true) return true;
  return String(org.slug || '').trim().toLowerCase() === REVIEWER_DEMO_ORG_SLUG;
}

export function clampRetentionDays(value: unknown): number {
  const days = Number(value);
  if (!Number.isFinite(days)) return DEFAULT_ACTIVITY_RETENTION_DAYS;
  return Math.min(3650, Math.max(30, Math.round(days)));
}

export function parseSaleAuthority(value: unknown): SaleAuthority {
  return value === 'signed' || value === 'lead_sold' || value === 'funded' ? value : DEFAULT_SALE_AUTHORITY;
}

export function authorityRank(authority: unknown): number {
  return AUTHORITY_RANK[String(authority || '')] || 0;
}

export function isCompletedSale(authority: unknown, saleAuthority: SaleAuthority): boolean {
  const rank = authorityRank(authority);
  if (saleAuthority === 'lead_sold') return rank >= 1;
  if (saleAuthority === 'signed') return rank >= 2;
  return rank >= 3;
}

export function salePriceMeaning(salePrice: number | null | undefined): 'sale_price' | null {
  return typeof salePrice === 'number' && Number.isFinite(salePrice) ? 'sale_price' : null;
}

/** Profit is never inferred from sale price. */
export function realizedProfitFromFields(profit: { vgp?: number | null; netPl?: number | null; backendProducts?: number | null } | null | undefined): number | null {
  if (!profit) return null;
  if (typeof profit.netPl === 'number' && Number.isFinite(profit.netPl)) return profit.netPl;
  if (typeof profit.vgp === 'number' && Number.isFinite(profit.vgp)) return profit.vgp;
  return null;
}

/**
 * Dollar perk costs that are not already inside the sale's profit.
 * Percent-only discounts are excluded: a vehicle discount that changed the
 * deal price is already in VGP/netPl, and inventing a dollar amount would
 * double count it.
 */
export function deductiblePerkCostDollars(
  rows: Array<{ amount?: number | null; amountMeaning?: string | null; alreadyInSaleProfit?: boolean | null }>,
): number {
  return rows.reduce((sum, row) => {
    if (row.alreadyInSaleProfit) return sum;
    if (row.amountMeaning !== 'dollars' || typeof row.amount !== 'number' || !Number.isFinite(row.amount)) return sum;
    return sum + row.amount;
  }, 0);
}

/**
 * Headline realized lifetime value is gross profit minus deductible perk cost.
 * If profit is unknown, the headline stays unknown. It is never a cost-only negative.
 */
export function headlineLifetimeValue(grossProfit: number | null, perkCost: number): number | null {
  if (grossProfit === null || !Number.isFinite(grossProfit)) return null;
  const cost = Number.isFinite(perkCost) ? perkCost : 0;
  return grossProfit - cost;
}

export function isProvisionalLeadSold(authority: unknown, completed: unknown): boolean {
  return String(authority || '') === 'lead_sold' && completed !== true;
}

export function paidThirdPartyFromSource(source?: string | null, channel?: string | null, sourceProvider?: string | null): boolean {
  const normalized = normalizeLeadSourceForDisplay({ source, channel, sourceProvider });
  return normalized.source === LEAD_SOURCE.THIRD_PARTY_LEAD;
}

export function isAllowlistedActivityType(value: unknown): value is CustomerActivityType {
  return (CUSTOMER_ACTIVITY_TYPES as readonly string[]).includes(String(value || ''));
}

export function isClientActivityType(value: unknown): boolean {
  return (CLIENT_ACTIVITY_TYPES as readonly string[]).includes(String(value || ''));
}

export function dayKey(date: Date, timeZone = 'America/Denver'): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function saleKeyFor(input: {
  dealDeskDealId?: string | null;
  dealersCloudDealId?: string | null;
  crmDealId?: string | null;
  customerId?: string | null;
  vin?: string | null;
  stock?: string | null;
  soldAt?: Date | null;
  purchaseId?: string | null;
}): string {
  if (input.dealDeskDealId) return `dd:${input.dealDeskDealId}`;
  if (input.dealersCloudDealId) return `dc:${input.dealersCloudDealId}`;
  if (input.crmDealId) return `crm:${input.crmDealId}`;
  const vin = String(input.vin || '').trim().toUpperCase();
  const stock = String(input.stock || '').trim().toUpperCase();
  const customerId = String(input.customerId || '');
  const day = input.soldAt ? dayKey(input.soldAt) : '';
  if (customerId && (vin || stock) && day) return `veh:${customerId}:${vin || stock}:${day}`;
  if (input.purchaseId) return `cp:${input.purchaseId}`;
  return `tmp:${customerId || 'none'}:${vin || stock || 'unknown'}:${day || 'nodate'}`;
}

export function preferAuthority(current: unknown, incoming: unknown): string {
  return authorityRank(incoming) >= authorityRank(current) ? String(incoming || current || '') : String(current || '');
}
