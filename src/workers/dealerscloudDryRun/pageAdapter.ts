import { assertDryRunClick } from './safety';
import { ALL_MODAL_IDS } from './selectors';
import type { ClickPurpose, ControlMetadata, DcBrowserPage } from './types';
import type { PlaywrightBrowser, PlaywrightPage } from './playwrightLoader';

async function firstVisible(page: PlaywrightPage, selectors: string[]): Promise<string | null> {
  for (const selector of selectors) {
    try {
      const loc = page.locator(selector).first();
      if ((await loc.count()) > 0 && (await loc.isVisible())) return selector;
    } catch {
      // Invalid or unsupported selector; try the next fallback.
    }
  }
  return null;
}

export function wrapPlaywrightPage(page: PlaywrightPage, browser: PlaywrightBrowser): DcBrowserPage {
  return {
    async goto(url: string) {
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
    async clickFirst(selectors: string[], purpose: ClickPurpose) {
      const selector = await firstVisible(page, selectors);
      if (!selector) return null;
      assertDryRunClick(selector, purpose);
      await page.locator(selector).first().click();
      return selector;
    },
    async selectFirst(selectors: string[], value: string) {
      const selector = await firstVisible(page, selectors);
      if (!selector) return null;
      const loc = page.locator(selector).first();
      try {
        await loc.selectOption({ label: value });
      } catch {
        try {
          await loc.selectOption(value);
        } catch {
          await loc.fill(value);
        }
      }
      return selector;
    },
    async checkFirst(selectors: string[], checked: boolean) {
      const selector = await firstVisible(page, selectors);
      if (!selector) return null;
      const loc = page.locator(selector).first();
      if (checked) await loc.check();
      else await loc.uncheck();
      return selector;
    },
    async isVisible(selector: string) {
      try {
        return await page.locator(selector).first().isVisible();
      } catch {
        return false;
      }
    },
    async count(selector: string) {
      try {
        return await page.locator(selector).count();
      } catch {
        return 0;
      }
    },
    async press(key: string) {
      await page.keyboard.press(key);
    },
    async screenshot(path: string) {
      await page.screenshot({ path, fullPage: true });
    },
    async dumpControls(scopeSelector?: string | null) {
      return page.evaluate((scope) => {
        const doc = (globalThis as unknown as { document: any }).document;
        const root = scope ? doc.querySelector(scope) || doc : doc;
        const nodes = Array.from(root.querySelectorAll('input, select, textarea, button')) as any[];
        const modalIds = ['#BuyerInfo', '#SelectCustomer', '#ChangeVehicle', '#FeeTaxInfo', '#AftermarketInfo', '#TradeinInfo', '#FinanceInfo', '#DiscountInfo', '#OtherInfo'];
        return nodes.map((el) => {
          const id = el.id || null;
          let label: string | null = null;
          if (id) {
            const lab = doc.querySelector(`label[for="${id}"]`);
            label = lab?.textContent?.trim() || null;
          }
          if (!label) {
            const parentLabel = el.closest('label');
            label = parentLabel?.textContent?.trim() || el.getAttribute('aria-label') || el.getAttribute('placeholder');
          }
          let modal: string | null = null;
          for (const modalId of modalIds) {
            if (el.closest(modalId)) {
              modal = modalId;
              break;
            }
          }
          return {
            tag: String(el.tagName || '').toLowerCase(),
            id,
            name: el.getAttribute('name'),
            label,
            type: el.getAttribute('type'),
            modal,
          };
        });
      }, scopeSelector ?? null);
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

export function modalScopeList(): string[] {
  return [...ALL_MODAL_IDS];
}

export type { ControlMetadata };
