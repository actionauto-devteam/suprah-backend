import { envFlagEnabled } from './gates';
import type { ParsedDealersCloudDeal } from './types';

export const DEFAULT_CLOSED_STATUSES = ['Contracted', 'Funded'] as const;
export const EXCLUDED_DEAL_TYPES = ['Wholesale', 'Internal'] as const;
export const IGNORED_CLOSED_STATUSES = ['Prospect', 'Cancelled'] as const;

export function closedStatuses(env: NodeJS.ProcessEnv = process.env): string[] {
  const statuses: string[] = [...DEFAULT_CLOSED_STATUSES];
  if (envFlagEnabled(env.DEALERSCLOUD_DEALS_SYNC_INCLUDE_WORKING)) statuses.push('Working');
  return statuses;
}

export function normalizeStatus(value: unknown): string {
  return String(value || '').trim();
}

export function normalizeDealType(value: unknown): string {
  return String(value || '').trim();
}

export function isRetailDealType(dealTypeText: unknown): boolean {
  const type = normalizeDealType(dealTypeText);
  if (!type) return true;
  return !EXCLUDED_DEAL_TYPES.some((excluded) => excluded.toLowerCase() === type.toLowerCase());
}

export function isClosedRetailDeal(
  deal: Pick<ParsedDealersCloudDeal, 'dealStatusText' | 'dealTypeText'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const status = normalizeStatus(deal.dealStatusText);
  if (!closedStatuses(env).some((allowed) => allowed.toLowerCase() === status.toLowerCase())) return false;
  return isRetailDealType(deal.dealTypeText);
}

export function isIgnoredForClosedSelection(statusText: unknown): boolean {
  const status = normalizeStatus(statusText).toLowerCase();
  return IGNORED_CLOSED_STATUSES.some((ignored) => ignored.toLowerCase() === status);
}

export function isActiveOrClosedStatus(statusText: unknown): boolean {
  const status = normalizeStatus(statusText).toLowerCase();
  return ['working', 'contracted', 'funded', 'approved'].includes(status);
}
