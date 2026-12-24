import { parseDealList, parseDealsFromHtml } from '../../services/dealersCloudClosedDeals/parseDealsHtml';
import { parseEmployeeRecords, parseEmployeesFromHtml } from '../../services/dealersCloudClosedDeals/parseEmployeesHtml';
import { DEALERSCLOUD_STORES } from '../../services/dealersCloudClosedDeals/storeMap';
import type {
  DealersCloudClosedDealsSnapshot,
  DealersCloudStoreCode,
  ParsedDealersCloudDeal,
  ParsedDealersCloudEmployee,
} from '../../services/dealersCloudClosedDeals/types';

export function parseSnapshotPayload(raw: unknown): {
  deals: ParsedDealersCloudDeal[];
  employees: ParsedDealersCloudEmployee[];
  errors: string[];
  dateFrom: string | null;
  dateTo: string | null;
} {
  const snapshot = (raw || {}) as DealersCloudClosedDealsSnapshot;
  const deals: ParsedDealersCloudDeal[] = [];
  const employees: ParsedDealersCloudEmployee[] = [];
  const errors: string[] = [];

  for (const store of DEALERSCLOUD_STORES) {
    const entry = snapshot.stores?.[store];
    if (!entry) continue;
    try {
      if (entry.html) {
        const parsed = parseDealsFromHtml(entry.html, store);
        deals.push(...parsed.deals);
        errors.push(...parsed.errors.map((error) => `${store}: ${error}`));
      } else if (Array.isArray(entry.deals)) {
        const parsed = parseDealList(entry.deals, store);
        deals.push(...parsed.deals);
        errors.push(...parsed.errors.map((error) => `${store}: ${error}`));
      }
    } catch (err) {
      errors.push(`${store}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  try {
    if (snapshot.employeesHtml) {
      const parsed = parseEmployeesFromHtml(snapshot.employeesHtml);
      employees.push(...parsed.employees);
      errors.push(...parsed.errors);
    } else if (Array.isArray(snapshot.employees)) {
      employees.push(...parseEmployeeRecords(snapshot.employees));
    }
  } catch (err) {
    errors.push(`employees: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    deals,
    employees,
    errors,
    dateFrom: snapshot.dateFrom || null,
    dateTo: snapshot.dateTo || null,
  };
}

export function snapshotFromHtmlPages(input: {
  lehiHtml?: string;
  oremHtml?: string;
  employeesHtml?: string;
  dateFrom?: string;
  dateTo?: string;
}): DealersCloudClosedDealsSnapshot {
  const stores: DealersCloudClosedDealsSnapshot['stores'] = {};
  if (input.lehiHtml) stores.lehi = { html: input.lehiHtml };
  if (input.oremHtml) stores.orem = { html: input.oremHtml };
  return {
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    stores,
    employeesHtml: input.employeesHtml,
  };
}

export type { DealersCloudStoreCode };
