import { assertClickAllowed } from './safety';
import type { PlaywrightBrowser, PlaywrightPage } from '../dealerscloudDryRun/playwrightLoader';
import type { ControlMetadata } from '../dealerscloudDryRun/types';
import type { ApptBrowserPage } from './types';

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

export function wrapApptPlaywrightPage(page: PlaywrightPage, browser: PlaywrightBrowser): ApptBrowserPage {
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
    async clickFirst(selectors: string[], allowWrite: boolean) {
      const selector = await firstVisible(page, selectors);
      if (!selector) return null;
      assertClickAllowed(selector, allowWrite);
      await page.locator(selector).first().click();
      return selector;
    },
    async selectFirst(selectors: string[], value: string) {
      const selector = await firstVisible(page, selectors);
      if (!selector) return null;
      const loc = page.locator(selector).first();
      try {
        await loc.selectOption(value);
      } catch {
        await loc.selectOption({ label: value });
      }
      return selector;
    },
    async isVisible(selector: string) {
      try {
        return await page.locator(selector).first().isVisible();
      } catch {
        return false;
      }
    },
    async evaluate<T>(fn: () => T) {
      return page.evaluate(fn as (scope: string | null) => T, null);
    },
    async dumpControls(scopeSelector?: string | null) {
      return page.evaluate((scope) => {
        const doc = (globalThis as unknown as { document: any }).document;
        const root = scope ? doc.querySelector(scope) || doc : doc;
        const nodes = Array.from(root.querySelectorAll('input, select, textarea, button, a')) as any[];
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
          return {
            tag: String(el.tagName || '').toLowerCase(),
            id,
            name: el.getAttribute('name'),
            label,
            type: el.getAttribute('type'),
            modal: el.closest('#responsive') ? '#responsive' : null,
          };
        });
      }, scopeSelector ?? null) as Promise<ControlMetadata[]>;
    },
    async screenshot(path: string) {
      await page.screenshot({ path, fullPage: true });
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
