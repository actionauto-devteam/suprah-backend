/**
 * Playwright is intentionally not a dependency of the API package.
 * Production `npm ci --omit=dev`, Docker builds, and VPS deploys must not
 * download Chromium. The worker host installs Playwright separately.
 */

export const PLAYWRIGHT_MISSING_MESSAGE =
  'Playwright is not installed on this machine. The API server does not need it. On the dry-run worker host only: npm install playwright && npx playwright install chromium';

export interface PlaywrightChromium {
  launch(opts: { headless: boolean }): Promise<PlaywrightBrowser>;
}

export interface PlaywrightBrowser {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

export interface PlaywrightPage {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  url(): string;
  locator(selector: string): PlaywrightLocator;
  keyboard: { press(key: string): Promise<void> };
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<unknown>;
  evaluate<T>(fn: (scope: string | null) => T, arg: string | null): Promise<T>;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}

export interface PlaywrightLocator {
  first(): PlaywrightLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  fill(value: string): Promise<void>;
  click(): Promise<void>;
  selectOption(value: string | { label: string }): Promise<unknown>;
  check(): Promise<void>;
  uncheck(): Promise<void>;
}

export function loadPlaywright(): { chromium: PlaywrightChromium } {
  try {
    // Dynamic require keeps tsc and the API bundle from depending on Playwright.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('playwright') as { chromium: PlaywrightChromium };
    if (!mod?.chromium?.launch) throw new Error('playwright.chromium missing');
    return mod;
  } catch {
    throw new Error(PLAYWRIGHT_MISSING_MESSAGE);
  }
}
