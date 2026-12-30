import { loadPlaywright, type PlaywrightBrowser, type PlaywrightPage } from '../dealerscloudDryRun/playwrightLoader';
import { assertClickAllowed, assertGetOnly, assertReadOnlyDealersCloudUrl } from './safety';
import { DC_DEALS_PATHS, DEALS_SELECTORS, buildDealsIndexUrl } from './selectors';
import type { DealsBrowserPage } from './types';
import type { DealersCloudStoreCode } from '../../services/dealersCloudClosedDeals/types';
import { soldAtIdForStore } from '../../services/dealersCloudClosedDeals/storeMap';

async function firstVisible(page: PlaywrightPage, selectors: string[]): Promise<string | null> {
  for (const selector of selectors) {
    try {
      const loc = page.locator(selector).first();
      if ((await loc.count()) > 0 && (await loc.isVisible())) return selector;
    } catch {
      // Try the next fallback.
    }
  }
  return null;
}

export function wrapDealsPlaywrightPage(page: PlaywrightPage, browser: PlaywrightBrowser): DealsBrowserPage {
  return {
    async goto(url: string) {
      assertReadOnlyDealersCloudUrl(url);
      assertGetOnly('GET', url);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    },
    async currentUrl() {
      return page.url();
    },
    async fillFirst(selectors: string[], value: string) {
      const selector = await firstVisible(page, selectors);
      if (!selector) return null;
      await page.locator(selector).first().fill(value);
      return selector;
    },
    async clickFirst(selectors: string[], purpose: 'login' | 'read') {
      const selector = await firstVisible(page, selectors);
      if (!selector) return null;
      assertClickAllowed(selector, purpose);
      await page.locator(selector).first().click();
      return selector;
    },
    async content() {
      return page.evaluate((_scope) => {
        const doc = (globalThis as unknown as { document: { documentElement: { outerHTML: string } } }).document;
        return doc.documentElement.outerHTML;
      }, null);
    },
    async dumpControls() {
      return page.evaluate((_scope) => {
        const doc = (globalThis as unknown as { document: any }).document;
        const nodes = Array.from(doc.querySelectorAll('input, select, textarea, button, table')) as any[];
        return nodes.map((el) => ({
          tag: String(el.tagName || '').toLowerCase(),
          id: el.id || null,
          name: el.getAttribute('name'),
          label: el.getAttribute('aria-label') || el.getAttribute('placeholder'),
          type: el.getAttribute('type'),
        }));
      }, null);
    },
    async waitForTimeout(ms: number) {
      await page.waitForTimeout(ms);
    },
    async close() {
      await page.close();
      await browser.close();
    },
  };
}

export async function defaultLaunch(headless: boolean): Promise<DealsBrowserPage> {
  const playwright = loadPlaywright();
  const browser = await playwright.chromium.launch({ headless });
  const page = await browser.newPage();
  return wrapDealsPlaywrightPage(page, browser);
}

function joinUrl(base: string, pathName: string): string {
  return `${base.replace(/\/$/, '')}${pathName}`;
}

export async function login(page: DealsBrowserPage, baseUrl: string, username: string, password: string): Promise<void> {
  await page.goto(joinUrl(baseUrl, DC_DEALS_PATHS.login));
  const userSel = await page.fillFirst(DEALS_SELECTORS.loginUsername, username);
  const passSel = await page.fillFirst(DEALS_SELECTORS.loginPassword, password);
  if (!userSel || !passSel) {
    throw new Error('DealersCloud login fields were not found. Run --probe-selectors after login markup is confirmed.');
  }
  const clicked = await page.clickFirst(DEALS_SELECTORS.loginSubmit, 'login');
  if (!clicked) throw new Error('DealersCloud login submit was not found.');
  await page.waitForTimeout(1500);
}

export async function fetchStoreDealsHtml(
  page: DealsBrowserPage,
  baseUrl: string,
  store: DealersCloudStoreCode,
  dateFrom: string,
  dateTo: string,
): Promise<string> {
  const url = buildDealsIndexUrl(baseUrl, {
    dateFrom,
    dateTo,
    soldAtId: soldAtIdForStore(store),
    pageSize: 10000,
  });
  assertReadOnlyDealersCloudUrl(url);
  await page.goto(url);
  await page.waitForTimeout(800);
  return page.content();
}

export async function fetchDealEditHtml(page: DealsBrowserPage, baseUrl: string, dealId: string): Promise<string> {
  const id = String(dealId || '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('DealersCloud deal id is not safe to open.');
  const url = joinUrl(baseUrl, `/sales/deal/edit/${encodeURIComponent(id)}`);
  assertReadOnlyDealersCloudUrl(url);
  await page.goto(url);
  await page.waitForTimeout(600);
  return page.content();
}

export async function fetchEmployeesHtml(page: DealsBrowserPage, baseUrl: string): Promise<string> {
  await page.goto(joinUrl(baseUrl, DC_DEALS_PATHS.employeesIndex));
  await page.waitForTimeout(800);
  return page.content();
}

export async function probeDealsSelectors(page: DealsBrowserPage, baseUrl: string): Promise<DealsBrowserPage extends { dumpControls: () => Promise<infer T> } ? T : never> {
  await page.goto(joinUrl(baseUrl, DC_DEALS_PATHS.dealsIndex));
  await page.waitForTimeout(500);
  const deals = await page.dumpControls();
  await page.goto(joinUrl(baseUrl, DC_DEALS_PATHS.employeesIndex));
  await page.waitForTimeout(500);
  const employees = await page.dumpControls();
  return [...deals, ...employees] as any;
}
