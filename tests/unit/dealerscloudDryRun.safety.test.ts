import { parseSnapshot } from '../../src/workers/dealerscloudDryRun/snapshot';
import { buildFillPlan } from '../../src/workers/dealerscloudDryRun/fillPlan';
import {
  assertDryRunClick,
  assertLiveSaveDisabled,
  assertPlanNeverTargetsSave,
  assertReadOnlySuprahRequest,
  isSaveSelector,
  refusePatchEntered,
} from '../../src/workers/dealerscloudDryRun/safety';
import { parseCliArgs } from '../../src/workers/dealerscloudDryRun/cliArgs';
import { refuseHandoffPatch } from '../../src/workers/dealerscloudDryRun/suprahClient';
import { SAVE_SELECTOR_KEYS, SELECTORS } from '../../src/workers/dealerscloudDryRun/selectors';
import { loadWorkerEnv, dealDeskBaseUrl } from '../../src/workers/dealerscloudDryRun/env';
import { redactText, fieldLogLine } from '../../src/workers/dealerscloudDryRun/redact';
import { assertReportHasNoRawSecrets, buildReport, planToFieldResults } from '../../src/workers/dealerscloudDryRun/report';
import { loadPlaywright, PLAYWRIGHT_MISSING_MESSAGE } from '../../src/workers/dealerscloudDryRun/playwrightLoader';
import { runWorker } from '../../src/workers/dealerscloudDryRun/runner';
import type { DcBrowserPage } from '../../src/workers/dealerscloudDryRun/types';

const SNAPSHOT = parseSnapshot({
  buyer: { name: 'Dana Cole', cell: '+18015550142', email: 'dana@example.com', address: { street: '10 S Main', city: 'Lehi', state: 'UT', zip: '84043' } },
  coBuyer: null,
  salesperson: 'Sam Sales',
  leadSource: 'Website',
  vehicle: { stock: 'A2201', vin: '1HGBH41JXMN109186', year: 2021, make: 'Honda', model: 'Accord', mileage: 34021 },
  trades: [],
  sellingPrice: 21450,
  fees: { docFee: 399, otherFees: 0 },
  cashDown: 1500,
  rebates: [],
  lender: 'Cash',
  rate: null,
  term: null,
  payment: null,
  amountFinanced: null,
  cashDeal: true,
  backendProducts: [],
});

function mockPage(clicks: string[]): DcBrowserPage {
  return {
    goto: async () => undefined,
    currentUrl: async () => 'https://example.test/sales/deal/create',
    fillFirst: async (selectors) => selectors[0] || null,
    clickFirst: async (selectors, purpose) => {
      const selector = selectors[0];
      if (!selector) return null;
      assertDryRunClick(selector, purpose);
      clicks.push(`${purpose}:${selector}`);
      return selector;
    },
    selectFirst: async (selectors) => selectors[0] || null,
    checkFirst: async (selectors) => selectors[0] || null,
    isVisible: async () => true,
    count: async () => 0,
    press: async () => undefined,
    screenshot: async () => undefined,
    dumpControls: async () => [],
    waitForTimeout: async () => undefined,
    close: async () => undefined,
  };
}

describe('DealersCloud dry-run safety guards', () => {
  test('save and submit selectors are recognized and never planned as actions', () => {
    expect(isSaveSelector('button:has-text("SAVE")')).toBe(true);
    expect(isSaveSelector('#btnSave')).toBe(true);
    expect(isSaveSelector(`${SELECTORS.searchCustomerSubmit.fallbacks[0]}`)).toBe(false);
    const plan = buildFillPlan(SNAPSHOT);
    assertPlanNeverTargetsSave(plan);
    for (const key of SAVE_SELECTOR_KEYS) {
      expect(plan.fields.some((field) => field.selectorKey === key)).toBe(false);
    }
    expect(plan.fields.filter((field) => field.kind === 'search').map((field) => field.selectorKey).sort()).toEqual([
      'searchCustomerSubmit',
      'searchVehicleSubmit',
    ]);
  });

  test('dry-run clicks refuse Save and allow only search submits plus navigation', () => {
    expect(() => assertDryRunClick('button:has-text("SAVE")', 'open_modal')).toThrow(/refused/);
    expect(() => assertDryRunClick('#BuyerInfo button:has-text("SAVE")', 'close_modal')).toThrow(/refused/);
    expect(() => assertDryRunClick(SELECTORS.searchCustomerSubmit.fallbacks[0], 'search_customer')).not.toThrow();
    expect(() => assertDryRunClick(SELECTORS.searchVehicleSubmit.fallbacks[0], 'search_vehicle')).not.toThrow();
  });

  test('PATCH entered is refused and live save stays disabled', () => {
    expect(() => assertReadOnlySuprahRequest('PATCH', '/api/crm/deal-desk/deals/abc/dc-handoff')).toThrow(/Only GET/);
    expect(() => refusePatchEntered('entered')).toThrow(/entered/);
    expect(() => refuseHandoffPatch('entered')).toThrow(/entered/);
    expect(() => assertLiveSaveDisabled()).toThrow(/dry-run only/);
    expect(() => parseCliArgs(['--snapshot-file', 'deal.json', '--live'])).toThrow(/dry-run only/);
  });

  test('CLI parsing accepts the documented flags and defaults headless to true', () => {
    expect(parseCliArgs(['--probe-selectors', '--out-dir', '/tmp/dc']).probeSelectors).toBe(true);
    expect(parseCliArgs(['--snapshot-file', 'snap.json', '--plan-only']).planOnly).toBe(true);
    expect(parseCliArgs(['--deal-number', '1042']).dealNumber).toBe(1042);
    expect(parseCliArgs(['--deal-id', '507f1f77bcf86cd799439099']).dealId).toBe('507f1f77bcf86cd799439099');
    expect(parseCliArgs(['--list-requested']).listRequested).toBe(true);
    expect(parseCliArgs(['--snapshot-file', 'snap.json']).headless).toBe(true);
    expect(parseCliArgs(['--snapshot-file', 'snap.json', '--headed']).headless).toBe(false);
    expect(() => parseCliArgs([])).toThrow(/Provide/);
    expect(() => parseCliArgs(['--snapshot-file', 'a.json', '--deal-id', 'x'])).toThrow(/only one/);
  });

  test('env validation requires worker secrets only when that mode needs them', () => {
    expect(() => loadWorkerEnv({}, { dealersCloud: true, suprahApi: false })).toThrow(/DEALERSCLOUD_BOT_URL/);
    expect(() => loadWorkerEnv({ DEALERSCLOUD_BOT_URL: 'https://actionauto.autodealerscloud.com' }, { dealersCloud: true, suprahApi: false })).toThrow(
      /DEALERSCLOUD_BOT_USERNAME/,
    );
    const env = loadWorkerEnv(
      {
        DEALERSCLOUD_BOT_URL: 'https://actionauto.autodealerscloud.com',
        DEALERSCLOUD_BOT_USERNAME: 'bot',
        DEALERSCLOUD_BOT_PASSWORD: 'secret',
        SUPRAH_API_URL: 'https://api.example.test',
        SUPRAH_BOT_TOKEN: 'token',
      },
      { dealersCloud: true, suprahApi: true },
    );
    expect(env.dealersCloudUrl).toBe('https://actionauto.autodealerscloud.com');
    expect(dealDeskBaseUrl('https://api.example.test')).toBe('https://api.example.test/api/crm/deal-desk');
    expect(dealDeskBaseUrl('https://api.example.test/api')).toBe('https://api.example.test/api/crm/deal-desk');
  });

  test('reports and logs redact PII and never include snapshot values', () => {
    expect(redactText('Call +18015550142 or dana@example.com')).toBe('Call [redacted-phone] or [redacted-email]');
    expect(fieldLogLine('buyer', 'buyer.email', 'filled')).toBe('[dc-dry-run] buyer.buyer.email filled');
    const plan = buildFillPlan(SNAPSHOT);
    const report = buildReport({
      mode: 'plan-only',
      cashDeal: true,
      fields: planToFieldResults(plan),
    });
    expect(JSON.stringify(report)).not.toContain('Dana Cole');
    expect(JSON.stringify(report)).not.toContain('dana@example.com');
    expect(JSON.stringify(report)).not.toContain('+18015550142');
    expect(JSON.stringify(report)).not.toContain('10 S Main');
    assertReportHasNoRawSecrets(report, ['Dana Cole', 'dana@example.com', '+18015550142', '10 S Main']);
    expect(report.saved).toBe(false);
    expect(report.patchedHandoff).toBe(false);
  });

  test('Playwright stays optional and missing installs fail with a worker-only message', () => {
    expect(() => loadPlaywright()).toThrow(PLAYWRIGHT_MISSING_MESSAGE);
  });

  test('runner dry-run never clicks Save and never patches the handoff', async () => {
    const clicks: string[] = [];
    const report = await runWorker(
      parseCliArgs(['--snapshot-file', 'unused.json']),
      {
        env: {
          DEALERSCLOUD_BOT_URL: 'https://actionauto.autodealerscloud.com',
          DEALERSCLOUD_BOT_USERNAME: 'bot',
          DEALERSCLOUD_BOT_PASSWORD: 'secret',
        },
        readFile: () => JSON.stringify(SNAPSHOT),
        launchPage: async () => mockPage(clicks),
        log: () => undefined,
      },
    );
    expect(report.saved).toBe(false);
    expect(report.patchedHandoff).toBe(false);
    expect(clicks.some((click) => /save/i.test(click) && !/search/i.test(click))).toBe(false);
    expect(clicks.some((click) => click.startsWith('search_customer:'))).toBe(true);
    expect(clicks.some((click) => click.startsWith('search_vehicle:'))).toBe(true);
    expect(JSON.stringify(report)).not.toContain('Dana Cole');
  });
});
