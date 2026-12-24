import mongoose from 'mongoose';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import DealersCloudEmployee from '../../models/DealersCloudEmployee.model';
import { isClosedRetailDeal, isRetailDealType } from './closedDealRules';
import { dealRevenue, salesCreditSharesForDeal } from './credit';
import { isDealersCloudSalesLeaderboardEnabled } from './gates';
import { normalizePersonName, parseDealsStaffMap } from './staffMap';
import { applyEffectiveFields } from './effective';
import { loadSalesRosterClassification } from './rosterClassification';
import type { ClosedRetailDealView, DealersCloudStoreCode } from './types';

export interface SalesLeaderboardPerson {
  key: string;
  ids: string[];
  name: string;
  email?: string;
  department: string | null;
  title: string;
  active?: boolean;
}

export interface DealersCloudSalesCredit {
  personKey: string;
  dealId: string;
  credit: number;
  revenue: number | null;
  storeCode: DealersCloudStoreCode;
  soldAt: Date | null;
  vin: string | null;
  stockNumber: string | null;
}

export interface DealersCloudSalesCreditResult {
  enabled: boolean;
  credits: DealersCloudSalesCredit[];
  closedDealCount: number;
  unmatchedSellerNames: string[];
  wholesaleSellerNames: string[];
  financeSignerNames: string[];
  salesRepNames: string[];
}

function isOnlineDepartment(department: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const config = loadSalesRosterClassification(env);
  return config.excludeDepartments.includes(String(department || '').trim().toLowerCase());
}

function isFinancePerson(person: SalesLeaderboardPerson, env: NodeJS.ProcessEnv = process.env): boolean {
  const config = loadSalesRosterClassification(env);
  const department = String(person.department || '').trim().toLowerCase();
  const title = String(person.title || '').trim().toLowerCase();
  if (config.financeDepartments.includes(department)) return true;
  const pattern = new RegExp(config.financeTitlePattern, 'i');
  if (pattern.test(title)) return true;
  if (pattern.test(department) && !/\bsales\b/.test(department)) return true;
  return false;
}

export function isTestLeaderboardAccount(
  person: Pick<SalesLeaderboardPerson, 'name' | 'email' | 'title' | 'department'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const haystack = [person.name, person.email, person.title, person.department]
    .map((value) => String(value || '').trim().toLowerCase())
    .join(' ');
  if (!haystack.trim()) return false;
  return loadSalesRosterClassification(env).testAccountNeedles.some((needle) => haystack.includes(needle.toLowerCase()));
}

function personForMatch(
  people: SalesLeaderboardPerson[],
  match: { userId?: string | null; crmUserId?: string | null; name?: string | null } | null | undefined,
  sellerName: string,
): SalesLeaderboardPerson | null {
  const ids = [match?.userId, match?.crmUserId].filter(Boolean).map(String);
  if (ids.length) {
    const byId = people.find((person) => person.ids.some((id) => ids.includes(id)));
    if (byId) return byId;
  }
  const key = normalizePersonName(sellerName);
  const byName = people.filter((person) => normalizePersonName(person.name) === key);
  return byName.length === 1 ? byName[0] : null;
}

export function boardStoreCodeForDeal(
  storeCode: string,
  stores: Array<{ code: string; name: string; keys: string[] }>,
): string {
  const needle = storeCode.trim().toLowerCase();
  const match = stores.find((store) =>
    store.code === needle
    || store.keys.includes(needle)
    || store.name.toLowerCase().includes(needle),
  );
  return match?.code || needle;
}

function staffMapSalesRepNames(env: NodeJS.ProcessEnv): Set<string> {
  const names = new Set<string>();
  try {
    const staffMap = parseDealsStaffMap(env.DEALERSCLOUD_DEALS_SYNC_STAFF_MAP);
    for (const entry of Object.values(staffMap)) {
      if (entry.salesRep) names.add(normalizePersonName(entry.sellerName));
    }
  } catch {
    // Invalid staff maps are reported by the sync worker; leaderboard stays conservative.
  }
  const extra = String(env.DEALERSCLOUD_SALES_REP_ALLOWLIST || '')
    .split(',')
    .map((name) => normalizePersonName(name))
    .filter(Boolean);
  extra.forEach((name) => names.add(name));
  return names;
}

export async function loadDealersCloudSalesCredits(input: {
  organizationId: string;
  start: Date;
  end: Date;
  people: SalesLeaderboardPerson[];
  env?: NodeJS.ProcessEnv;
  roster?: 'sales' | 'online';
}): Promise<DealersCloudSalesCreditResult> {
  const env = input.env || process.env;
  if (!isDealersCloudSalesLeaderboardEnabled(env)) {
    return {
      enabled: false,
      credits: [],
      closedDealCount: 0,
      unmatchedSellerNames: [],
      wholesaleSellerNames: [],
      financeSignerNames: [],
      salesRepNames: [],
    };
  }
  const orgObjectId = new mongoose.Types.ObjectId(input.organizationId);
  const rows = await DealersCloudClosedDeal.find({
    organizationId: orgObjectId,
    $or: [
      { effectiveDealDate: { $gte: input.start, $lt: input.end } },
      { dealDate: { $gte: input.start, $lt: input.end } },
    ],
  }).lean();

  const employees = await DealersCloudEmployee.find({ organizationId: orgObjectId })
    .select('name isSalesRep isFinanceRep')
    .lean();
  const salesRepNames = new Set<string>([
    ...staffMapSalesRepNames(env),
    ...(employees as any[]).filter((row) => row.isSalesRep).map((row) => normalizePersonName(row.name)),
  ]);

  const credits: DealersCloudSalesCredit[] = [];
  const unmatched = new Set<string>();
  const wholesaleSellerNames = new Set<string>();
  const financeSignerNames = new Set<string>();
  let closedDealCount = 0;

  for (const row of rows as any[]) {
    const deal = applyEffectiveFields(row as ClosedRetailDealView & Record<string, unknown>);
    const sellerName = String(deal.effectiveSellerName || deal.sellerName || '') || null;
    const secondSellerName = String(deal.effectiveSecondSellerName || deal.secondSellerName || '') || null;
    const signerName = String(deal.effectiveSignerName || deal.signerName || '') || null;
    const dealTypeText = String(deal.effectiveTypeOfDeal || deal.dealTypeText || '') || null;
    const dealStatusText = String(deal.effectiveDealStatus || deal.dealStatusText || '') || null;
    const effectiveDeal = {
      ...deal,
      sellerName,
      secondSellerName,
      signerName,
      dealTypeText,
      dealStatusText,
      salePrice: (deal.effectiveSalePrice as number | null) ?? deal.salePrice,
      storeCode: (deal.effectiveStore as ClosedRetailDealView['storeCode']) || deal.storeCode,
      dealDate: (deal.effectiveDealDate as Date | null) || deal.dealDate,
    };
    if (signerName) financeSignerNames.add(normalizePersonName(signerName));
    if (!isRetailDealType(dealTypeText)) {
      if (sellerName) wholesaleSellerNames.add(normalizePersonName(sellerName));
      if (secondSellerName) wholesaleSellerNames.add(normalizePersonName(secondSellerName));
      continue;
    }
    if (!isClosedRetailDeal(effectiveDeal, env)) continue;
    const soldAt = effectiveDeal.dealDate ? new Date(effectiveDeal.dealDate) : null;
    if (soldAt && (soldAt < input.start || soldAt >= input.end)) continue;
    closedDealCount += 1;
    const shares = salesCreditSharesForDeal(effectiveDeal, deal.sellerMatch || null, deal.secondSellerMatch || null).shares;
    const revenue = dealRevenue(effectiveDeal);
    for (const share of shares) {
      const person = personForMatch(input.people, share.match, share.sellerName);
      if (!person) {
        unmatched.add(share.sellerName);
        continue;
      }
      const onlinePerson = isOnlineDepartment(person.department);
      if (isTestLeaderboardAccount(person)) continue;
      if ((input.roster || 'sales') === 'online') {
        if (!onlinePerson) continue;
      } else if (onlinePerson) {
        continue;
      }
      credits.push({
        personKey: person.key,
        dealId: deal.dealId,
        credit: share.credit,
        revenue: revenue == null ? null : revenue * share.credit,
        storeCode: effectiveDeal.storeCode,
        soldAt,
        vin: deal.vin,
        stockNumber: deal.stockNumber,
      });
    }
  }

  return {
    enabled: true,
    credits,
    closedDealCount,
    unmatchedSellerNames: Array.from(unmatched).sort(),
    wholesaleSellerNames: Array.from(wholesaleSellerNames).sort(),
    financeSignerNames: Array.from(financeSignerNames).sort(),
    salesRepNames: Array.from(salesRepNames).sort(),
  };
}

export function shouldIncludeOnDealersCloudSalesRoster(input: {
  person: SalesLeaderboardPerson;
  hasClosedRetailCredit: boolean;
  employeeIsSalesRep?: boolean;
  employeeIsFinanceRep?: boolean;
  staffMapSalesRep?: boolean;
  wholesaleOnly?: boolean;
}): boolean {
  if (input.person.active === false) return false;
  if (isTestLeaderboardAccount(input.person)) return false;
  if (isOnlineDepartment(input.person.department)) return false;
  if (input.wholesaleOnly) return false;
  if (input.employeeIsFinanceRep || isFinancePerson(input.person)) return false;
  if (input.hasClosedRetailCredit) return true;
  if (input.employeeIsSalesRep || input.staffMapSalesRep) return true;
  return false;
}

export { isDealersCloudSalesLeaderboardEnabled };
