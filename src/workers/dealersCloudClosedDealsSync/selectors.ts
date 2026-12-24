import { SELECTORS as DRY_RUN_SELECTORS } from '../dealerscloudDryRun/selectors';

export const DC_DEALS_PATHS = {
  login: '/',
  dealsIndex: '/sales/deal/index',
  employeesIndex: '/setup_businessparty/employee/index',
} as const;

export const DEALS_SELECTORS = {
  loginUsername: DRY_RUN_SELECTORS.loginUsername.fallbacks,
  loginPassword: DRY_RUN_SELECTORS.loginPassword.fallbacks,
  loginSubmit: DRY_RUN_SELECTORS.loginSubmit.fallbacks,
  dealsForm: ['#fViewDeals', 'form#fViewDeals', 'form[action*="/sales/deal/index"]'],
  dateFrom: ['[name="FilterDeal.DateRangeFrom"]', '#FilterDeal_DateRangeFrom'],
  dateTo: ['[name="FilterDeal.DateRangeTo"]', '#FilterDeal_DateRangeTo'],
  pageSize: ['[name="FilterDeal.PageSize"]', '#FilterDeal_PageSize'],
  soldAtId: ['[name="FilterDeal.SoldAtID"]', '#FilterDeal_SoldAtID'],
  employeeTable: ['#datatable_orders', 'table#datatable_orders'],
} as const;

export function buildDealsIndexUrl(
  baseUrl: string,
  input: { dateFrom: string; dateTo: string; soldAtId: string; pageSize?: number },
): string {
  const url = new URL('/sales/deal/index', `${baseUrl.replace(/\/$/, '')}/`);
  url.searchParams.set('FilterDeal.DateRangeFrom', input.dateFrom);
  url.searchParams.set('FilterDeal.DateRangeTo', input.dateTo);
  url.searchParams.set('FilterDeal.PageSize', String(input.pageSize ?? 10000));
  url.searchParams.set('FilterDeal.SoldAtID', input.soldAtId);
  return url.toString();
}
