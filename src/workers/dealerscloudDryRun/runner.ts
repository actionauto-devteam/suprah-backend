import fs from 'fs';
import path from 'path';
import { parseSnapshot } from './snapshot';
import { buildFillPlan } from './fillPlan';
import { loadWorkerEnv } from './env';
import { createSuprahClient, type SuprahDealDeskClient } from './suprahClient';
import { loadPlaywright } from './playwrightLoader';
import { wrapPlaywrightPage } from './pageAdapter';
import { DC_MODALS, DC_PATHS, SELECTORS, selectorSpec } from './selectors';
import { assertPlanNeverTargetsSave, rejectLiveFlag } from './safety';
import { fieldLogLine } from './redact';
import { buildReport, planToFieldResults, writeReport } from './report';
import type { CliArgs } from './cliArgs';
import type {
  ControlMetadata,
  DcBrowserPage,
  DcHandoffSnapshot,
  DryRunReport,
  FieldResult,
  FillFieldPlan,
  FillPlan,
} from './types';

export interface RunnerDeps {
  env?: NodeJS.ProcessEnv;
  client?: SuprahDealDeskClient;
  launchPage?: (headless: boolean) => Promise<DcBrowserPage>;
  log?: (line: string) => void;
  readFile?: (file: string) => string;
}

function logLine(deps: RunnerDeps, line: string) {
  (deps.log || console.log)(line);
}

async function defaultLaunch(headless: boolean): Promise<DcBrowserPage> {
  const playwright = loadPlaywright();
  const browser = await playwright.chromium.launch({ headless });
  const page = await browser.newPage();
  return wrapPlaywrightPage(page, browser);
}

function joinUrl(base: string, pathName: string): string {
  return `${base.replace(/\/$/, '')}${pathName}`;
}

async function login(page: DcBrowserPage, baseUrl: string, username: string, password: string): Promise<void> {
  await page.goto(joinUrl(baseUrl, DC_PATHS.login));
  const userSel = await page.fillFirst(SELECTORS.loginUsername.fallbacks, username);
  const passSel = await page.fillFirst(SELECTORS.loginPassword.fallbacks, password);
  if (!userSel || !passSel) throw new Error('DealersCloud login fields were not found. Run --probe-selectors after login markup is confirmed.');
  const clicked = await page.clickFirst(SELECTORS.loginSubmit.fallbacks, 'login');
  if (!clicked) throw new Error('DealersCloud login submit was not found.');
  await page.waitForTimeout(1500);
}

async function openCreate(page: DcBrowserPage, baseUrl: string): Promise<void> {
  await page.goto(joinUrl(baseUrl, DC_PATHS.dealCreate));
  await page.waitForTimeout(1000);
}

async function screenshotStep(page: DcBrowserPage, outDir: string | null, name: string, shots: string[]): Promise<void> {
  if (!outDir) return;
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${name}.png`);
  await page.screenshot(file);
  shots.push(file);
}

async function applyField(page: DcBrowserPage, field: FillFieldPlan): Promise<FieldResult> {
  const base: FieldResult = {
    section: field.section,
    field: field.field,
    status: 'skipped_empty',
    selectorKey: field.selectorKey,
    modal: field.modal,
  };
  if (field.planStatus === 'not_implemented') return { ...base, status: 'not_implemented' };
  if (field.planStatus === 'skipped_empty') return { ...base, status: 'skipped_empty' };
  if (field.selectorKey === 'saveSkipped') return { ...base, status: 'not_implemented' };

  const spec = selectorSpec(field.selectorKey);
  if (!spec) return { ...base, status: 'missing_selector' };

  if (field.kind === 'open_modal') {
    const clicked = await page.clickFirst(spec.fallbacks, 'open_modal');
    return { ...base, status: clicked ? 'filled' : 'missing_selector' };
  }
  if (field.kind === 'close_modal') {
    const clicked = await page.clickFirst(spec.fallbacks, 'close_modal');
    if (!clicked) await page.press('Escape');
    return { ...base, status: clicked ? 'filled' : 'missing_selector' };
  }
  if (field.kind === 'search') {
    const purpose = field.selectorKey === 'searchVehicleSubmit' ? 'search_vehicle' : 'search_customer';
    const clicked = await page.clickFirst(spec.fallbacks, purpose);
    await page.waitForTimeout(800);
    return { ...base, status: clicked ? 'matched' : 'missing_selector' };
  }
  if (field.kind === 'check') {
    const checked = await page.checkFirst(spec.fallbacks, field.value === true);
    return { ...base, status: checked ? 'filled' : 'missing_selector' };
  }
  if (field.kind === 'select' || field.kind === 'set_status') {
    const selected = await page.selectFirst(spec.fallbacks, String(field.value));
    return { ...base, status: selected ? 'filled' : 'missing_selector' };
  }
  if (field.kind === 'fill') {
    const filled = await page.fillFirst(spec.fallbacks, String(field.value));
    return { ...base, status: filled ? 'filled' : 'missing_selector' };
  }
  return { ...base, status: 'not_implemented' };
}

async function runPlanOnPage(
  page: DcBrowserPage,
  plan: FillPlan,
  outDir: string | null,
  deps: RunnerDeps,
): Promise<{ fields: FieldResult[]; screenshots: string[]; matchCounts: Array<{ by: string; matches: number | null }> }> {
  const fields: FieldResult[] = [];
  const screenshots: string[] = [];
  const matchCounts: Array<{ by: string; matches: number | null }> = [];
  let lastSection = '';

  for (const field of plan.fields) {
    const result = await applyField(page, field);
    fields.push(result);
    logLine(deps, fieldLogLine(result.section, result.field, result.status));
    if (field.kind === 'search' && field.selectorKey === 'searchCustomerSubmit') {
      const matches = await page.count(SELECTORS.searchCustomerResults.fallbacks[0]);
      matchCounts.push({ by: 'combined', matches });
    }
    if (field.kind === 'search' && field.selectorKey === 'searchVehicleSubmit') {
      const matches = await page.count(SELECTORS.searchVehicleResults.fallbacks[0]);
      matchCounts.push({ by: 'vehicle', matches });
    }
    if (field.section !== lastSection && (field.kind === 'close_modal' || field.section === 'save_as_prospect_or_working')) {
      await screenshotStep(page, outDir, field.section, screenshots);
      lastSection = field.section;
    }
  }
  await screenshotStep(page, outDir, 'final-unsaved', screenshots);
  return { fields, screenshots, matchCounts };
}

async function probeSelectors(page: DcBrowserPage, outDir: string | null): Promise<{ probe: ControlMetadata[]; screenshots: string[] }> {
  const screenshots: string[] = [];
  const probe: ControlMetadata[] = [];
  probe.push(...(await page.dumpControls(null)));
  await screenshotStep(page, outDir, 'probe-main', screenshots);
  const openers: Array<{ modal: string; key: keyof typeof SELECTORS }> = [
    { modal: DC_MODALS.buyerInfo, key: 'openBuyer' },
    { modal: DC_MODALS.changeVehicle, key: 'changeVehicleButton' },
    { modal: DC_MODALS.feeTaxInfo, key: 'openFees' },
    { modal: DC_MODALS.tradeinInfo, key: 'openTrade' },
    { modal: DC_MODALS.aftermarketInfo, key: 'openAftermarket' },
    { modal: DC_MODALS.discountInfo, key: 'openDiscount' },
    { modal: DC_MODALS.otherInfo, key: 'openOther' },
    { modal: DC_MODALS.financeInfo, key: 'openFinance' },
  ];
  for (const opener of openers) {
    await page.clickFirst(SELECTORS[opener.key].fallbacks, 'open_modal');
    await page.waitForTimeout(400);
    probe.push(...(await page.dumpControls(opener.modal)));
    await screenshotStep(page, outDir, `probe-${opener.modal.replace('#', '')}`, screenshots);
    await page.press('Escape');
  }
  await page.clickFirst(SELECTORS.openBuyer.fallbacks, 'open_modal');
  await page.clickFirst(SELECTORS.selectBuyerButton.fallbacks, 'open_modal');
  await page.waitForTimeout(400);
  probe.push(...(await page.dumpControls(DC_MODALS.selectCustomer)));
  await screenshotStep(page, outDir, 'probe-SelectCustomer', screenshots);
  await page.press('Escape');
  return { probe, screenshots };
}

async function loadSnapshot(args: CliArgs, deps: RunnerDeps): Promise<{ snapshot: DcHandoffSnapshot; dealId: string | null; dealNumber: number | null }> {
  if (args.snapshotFile) {
    const raw = JSON.parse((deps.readFile || ((file: string) => fs.readFileSync(file, 'utf8')))(args.snapshotFile));
    return { snapshot: parseSnapshot(raw), dealId: null, dealNumber: null };
  }
  const env = loadWorkerEnv(deps.env || process.env, { dealersCloud: false, suprahApi: true });
  const client = deps.client || createSuprahClient({ apiUrl: env.suprahApiUrl, token: env.suprahBotToken });
  const dealId = args.dealId || (args.dealNumber != null ? await client.getDealIdByNumber(args.dealNumber) : '');
  if (!dealId) throw new Error('A deal id is required.');
  const loaded = await client.getSnapshotByDealId(dealId);
  return { snapshot: loaded.snapshot, dealId: loaded.dealId, dealNumber: loaded.dealNumber ?? args.dealNumber };
}

export async function runWorker(args: CliArgs, deps: RunnerDeps = {}): Promise<DryRunReport> {
  rejectLiveFlag(args.live);
  const outDir = args.outDir;

  if (args.listRequested) {
    const env = loadWorkerEnv(deps.env || process.env, { dealersCloud: false, suprahApi: true });
    const client = deps.client || createSuprahClient({ apiUrl: env.suprahApiUrl, token: env.suprahBotToken });
    const rows = await client.listRequested();
    logLine(deps, `[dc-dry-run] requested handoffs: ${rows.length}`);
    for (const row of rows) {
      logLine(deps, `[dc-dry-run] deal ${row.dealNumber ?? 'unknown'} stock ${row.stock ? 'set' : 'missing'} status ${row.status}`);
    }
    const report = buildReport({
      mode: 'list-requested',
      fields: [],
      notes: [`${rows.length} requested handoff(s). Buyer names are omitted from this report.`],
    });
    if (outDir) writeReport(outDir, report);
    return report;
  }

  if (args.probeSelectors) {
    const env = loadWorkerEnv(deps.env || process.env, { dealersCloud: true, suprahApi: false });
    const page = await (deps.launchPage || defaultLaunch)(args.headless);
    try {
      await login(page, env.dealersCloudUrl, env.dealersCloudUsername, env.dealersCloudPassword);
      await openCreate(page, env.dealersCloudUrl);
      const { probe, screenshots } = await probeSelectors(page, outDir);
      const report = buildReport({
        mode: 'probe-selectors',
        fields: [],
        screenshots,
        probe,
        notes: ['Probe dumps tag/id/name/label/type only. Values are never recorded.'],
      });
      if (outDir) {
        writeReport(outDir, report);
        fs.writeFileSync(path.join(outDir, 'selectors.json'), `${JSON.stringify(probe, null, 2)}\n`, 'utf8');
      }
      logLine(deps, `[dc-dry-run] probed ${probe.length} controls`);
      return report;
    } finally {
      await page.close();
    }
  }

  const loaded = await loadSnapshot(args, deps);
  const plan = buildFillPlan(loaded.snapshot);
  assertPlanNeverTargetsSave(plan);

  if (args.planOnly) {
    const report = buildReport({
      mode: 'plan-only',
      dealId: loaded.dealId,
      dealNumber: loaded.dealNumber,
      cashDeal: plan.cashDeal,
      fields: planToFieldResults(plan),
      customerSearch: {
        queriesAttempted: plan.customerSearch.queries.filter((q) => q.present).length,
        matchCounts: [],
      },
      notes: ['Plan only. No browser launched. Save is not planned.'],
    });
    if (outDir) writeReport(outDir, report);
    logLine(deps, `[dc-dry-run] plan-only fields=${plan.fields.length} save=false`);
    return report;
  }

  const env = loadWorkerEnv(deps.env || process.env, { dealersCloud: true, suprahApi: false });
  const page = await (deps.launchPage || defaultLaunch)(args.headless);
  try {
    await login(page, env.dealersCloudUrl, env.dealersCloudUsername, env.dealersCloudPassword);
    await openCreate(page, env.dealersCloudUrl);
    const ran = await runPlanOnPage(page, plan, outDir, deps);
    const report = buildReport({
      mode: 'dry-run',
      dealId: loaded.dealId,
      dealNumber: loaded.dealNumber,
      cashDeal: plan.cashDeal,
      fields: ran.fields,
      screenshots: ran.screenshots,
      customerSearch: {
        queriesAttempted: plan.customerSearch.queries.filter((q) => q.present).length,
        matchCounts: ran.matchCounts,
      },
      notes: [
        'Dry-run filled the unsaved New Deal form and closed modals without Save.',
        'Customer search Submit is used only to detect duplicates.',
        'PATCH dc-handoff entered was not called.',
      ],
    });
    if (outDir) writeReport(outDir, report);
    logLine(deps, `[dc-dry-run] filled=${report.fieldCounts.filled} missing_selector=${report.fieldCounts.missing_selector} saved=false`);
    return report;
  } finally {
    await page.close();
  }
}
