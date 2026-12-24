import fs from 'fs';
import mongoose from 'mongoose';
import { mergeStoreDealLists } from '../../services/dealersCloudClosedDeals/parseDealsHtml';
import { parseDealsFromHtml } from '../../services/dealersCloudClosedDeals/parseDealsHtml';
import { parseEmployeesFromHtml } from '../../services/dealersCloudClosedDeals/parseEmployeesHtml';
import { canApplySuprah, readDealsSyncGates } from '../../services/dealersCloudClosedDeals/gates';
import {
  createMemoryOverlapLock,
  processOverlapLock,
  withOverlapLock,
  type OverlapLock,
} from '../../services/dealersCloudClosedDeals/overlapLock';
import { resolveDealStaff, summarizeResolvedDeals } from '../../services/dealersCloudClosedDeals/resolveDeals';
import { DEALERSCLOUD_STORES } from '../../services/dealersCloudClosedDeals/storeMap';
import type { ParsedDealersCloudDeal, ParsedDealersCloudEmployee, StaffDirectoryPerson } from '../../services/dealersCloudClosedDeals/types';
import {
  defaultLaunch,
  fetchEmployeesHtml,
  fetchStoreDealsHtml,
  login,
  probeDealsSelectors,
} from './browser';
import type { DealsSyncCliArgs } from './cliArgs';
import { loadDealsSyncEnv } from './env';
import { buildDealsSyncReport, writeDealsSyncReport } from './report';
import { parseSnapshotPayload } from './snapshot';
import type { DealsBrowserPage, DealsSyncReport } from './types';

export interface DealsSyncRunnerDeps {
  env?: NodeJS.ProcessEnv;
  launchPage?: (headless: boolean) => Promise<DealsBrowserPage>;
  log?: (line: string) => void;
  readFile?: (file: string) => string;
  loadDirectory?: () => Promise<StaffDirectoryPerson[]>;
  applyStore?: {
    upsertClosedDeals: (organizationId: string, deals: ReturnType<typeof resolveDealStaff>) => Promise<{ upserted: number; errors: string[] }>;
    upsertEmployees: (organizationId: string, employees: ParsedDealersCloudEmployee[]) => Promise<{ upserted: number; errors: string[] }>;
  };
  lock?: OverlapLock;
  persistRun?: boolean;
}

function logLine(deps: DealsSyncRunnerDeps, line: string) {
  (deps.log || console.log)(line);
}

function modeFromArgs(args: DealsSyncCliArgs): 'probe-selectors' | 'dry-run' | 'apply-suprah' {
  if (args.probeSelectors) return 'probe-selectors';
  if (args.applySuprah) return 'apply-suprah';
  return 'dry-run';
}

async function ensureMongo(uri: string): Promise<void> {
  if (mongoose.connection.readyState === 1) return;
  if (!uri) throw new Error('MONGODB_URI is required when snapshots are not provided and Suprah apply/directory lookup is needed.');
  await mongoose.connect(uri);
}

export async function runClosedDealsSync(args: DealsSyncCliArgs, deps: DealsSyncRunnerDeps = {}): Promise<DealsSyncReport> {
  const envVars = deps.env || process.env;
  const gates = readDealsSyncGates(envVars);
  const mode = modeFromArgs(args);
  if (mode === 'apply-suprah' && !canApplySuprah(mode, envVars)) {
    throw new Error('Suprah apply is disabled. Set DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH=true after a verified dry-run.');
  }

  const lock = deps.lock || processOverlapLock;
  const owner = `dc-deals-sync-${Date.now()}`;

  return withOverlapLock(lock, owner, async () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const notes: string[] = [
      'DealersCloud access is strictly read-only GET + HTML parse.',
      'DealStatusID is never sent; closed status is applied in code.',
      'Customer PII is stripped during parse and never written to reports or Mongo.',
      'Sales attribution uses SellerName and SecondSellerName only. SignerName is stored as the finance manager.',
    ];

    if (mode === 'probe-selectors') {
      const env = loadDealsSyncEnv(envVars, { dealersCloud: true, suprahApi: false });
      const page = await (deps.launchPage || defaultLaunch)(args.headless);
      try {
        await login(page, env.dealersCloudUrl, env.dealersCloudUsername, env.dealersCloudPassword);
        const probe = await probeDealsSelectors(page, env.dealersCloudUrl);
        const report = buildDealsSyncReport({
          mode,
          wroteSuprah: false,
          dateFrom: env.dateFrom,
          dateTo: env.dateTo,
          counts: { probe: probe.length },
          unmatchedSellerNames: [],
          unmatchedSignerNames: [],
          integrity: [],
          duplicateVehicles: [],
          employees: [],
          probe,
          warnings,
          errors,
          notes: [...notes, 'Probe dumps tag/id/name/label/type only and never submits the deals form.'],
        });
        if (args.outDir) writeDealsSyncReport(args.outDir, report);
        logLine(deps, `[dc-deals-sync] probed ${probe.length} controls`);
        return report;
      } finally {
        await page.close();
      }
    }

    const env = loadDealsSyncEnv(envVars, {
      dealersCloud: !args.snapshotFile,
      suprahApi: false,
      org: mode === 'apply-suprah' || Boolean(envVars.DEALERSCLOUD_DEALS_SYNC_ORG_ID),
      mongo: mode === 'apply-suprah' || (!args.snapshotFile && Boolean(envVars.MONGODB_URI)),
    });

    let parsedDeals: ParsedDealersCloudDeal[] = [];
    let employees: ParsedDealersCloudEmployee[] = [];
    let dateFrom = env.dateFrom;
    let dateTo = env.dateTo;
    let page: DealsBrowserPage | null = null;

    try {
      if (args.snapshotFile) {
        const raw = (deps.readFile || ((file: string) => fs.readFileSync(file, 'utf8')))(args.snapshotFile);
        const snapshot = parseSnapshotPayload(JSON.parse(raw));
        parsedDeals = snapshot.deals;
        employees = snapshot.employees;
        errors.push(...snapshot.errors);
        dateFrom = snapshot.dateFrom || dateFrom;
        dateTo = snapshot.dateTo || dateTo;
        notes.push('Offline snapshot mode did not open a browser.');
      } else {
        page = await (deps.launchPage || defaultLaunch)(args.headless);
        await login(page, env.dealersCloudUrl, env.dealersCloudUsername, env.dealersCloudPassword);
        const storeLists = [];
        for (const store of DEALERSCLOUD_STORES) {
          try {
            const html = await fetchStoreDealsHtml(page, env.dealersCloudUrl, store, dateFrom, dateTo);
            const parsed = parseDealsFromHtml(html, store);
            storeLists.push({ storeCode: store, deals: parsed.deals });
            errors.push(...parsed.errors.map((error) => `${store}: ${error}`));
          } catch (err) {
            errors.push(`${store}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        parsedDeals = mergeStoreDealLists(storeLists).deals;
        try {
          const employeeHtml = await fetchEmployeesHtml(page, env.dealersCloudUrl);
          const parsedEmployees = parseEmployeesFromHtml(employeeHtml);
          employees = parsedEmployees.employees;
          errors.push(...parsedEmployees.errors);
        } catch (err) {
          warnings.push(`Employee page: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const merged = mergeStoreDealLists(
        DEALERSCLOUD_STORES.map((store) => ({
          storeCode: store,
          deals: parsedDeals.filter((deal) => deal.storeCode === store),
        })),
      );
      parsedDeals = merged.deals;
      if (merged.duplicateDealIds.length) {
        warnings.push(`Deduplicated DealID values: ${merged.duplicateDealIds.join(', ')}`);
      }

      let directory: StaffDirectoryPerson[] = [];
      if (deps.loadDirectory) {
        directory = await deps.loadDirectory();
      } else if (env.organizationId && (env.mongoUri || mongoose.connection.readyState === 1)) {
        await ensureMongo(env.mongoUri);
        const mongo = await import('../../services/dealersCloudClosedDeals/mongoStore');
        directory = await mongo.loadStaffDirectory(env.organizationId);
      }

      const resolved = resolveDealStaff(parsedDeals, env.staffMap, directory);
      const summary = summarizeResolvedDeals(resolved, envVars);
      if (summary.unmatchedSellerNames.length) {
        warnings.push(`Unmatched seller names: ${summary.unmatchedSellerNames.join(', ')}`);
      }

      let wroteSuprah = false;
      if (mode === 'apply-suprah') {
        const store = deps.applyStore || (await import('../../services/dealersCloudClosedDeals/mongoStore'));
        if (!deps.applyStore) await ensureMongo(env.mongoUri);
        const dealWrite = await store.upsertClosedDeals(env.organizationId, resolved);
        const employeeWrite = await store.upsertEmployees(env.organizationId, employees);
        errors.push(...dealWrite.errors, ...employeeWrite.errors);
        wroteSuprah = dealWrite.upserted + employeeWrite.upserted > 0;
      } else {
        notes.push('Dry-run parsed DealersCloud deals without writing Suprah.');
      }

      const counts = {
        parsedDeals: parsedDeals.length,
        closedRetail: summary.closedRetail.length,
        employees: employees.length,
        salesReps: employees.filter((row) => row.isSalesRep).length,
        unmatchedSellers: summary.unmatchedSellerNames.length,
        unmatchedSigners: summary.unmatchedSignerNames.length,
        missingSeller: summary.integrity.filter((issue) => issue.code === 'missing_seller').length,
        duplicateSecondSeller: summary.integrity.filter((issue) => issue.code === 'duplicate_second_seller').length,
        missingSigner: summary.integrity.filter((issue) => issue.code === 'missing_signer').length,
        duplicateVehicles: summary.duplicateVehicles.length,
        wholesaleOrInternal: parsedDeals.filter((deal) => /^(wholesale|internal)$/i.test(String(deal.dealTypeText || ''))).length,
        errors: errors.length,
        warnings: warnings.length,
      };

      const report = buildDealsSyncReport({
        mode,
        wroteSuprah,
        dateFrom,
        dateTo,
        counts,
        unmatchedSellerNames: summary.unmatchedSellerNames,
        unmatchedSignerNames: summary.unmatchedSignerNames,
        integrity: summary.integrity,
        duplicateVehicles: summary.duplicateVehicles,
        employees: employees.map((row) => ({
          businessId: row.businessId,
          name: row.name,
          designation: row.designation,
          roles: row.roles,
          isSalesRep: row.isSalesRep,
          isFinanceRep: row.isFinanceRep,
        })),
        probe: null,
        warnings,
        errors,
        notes,
      });

      const outDir = args.outDir || env.outDir;
      if (args.outDir) writeDealsSyncReport(outDir, report);
      if (deps.persistRun && env.organizationId && mongoose.connection.readyState === 1) {
        const mongo = await import('../../services/dealersCloudClosedDeals/mongoStore');
        await mongo.persistSyncRun({
          organizationId: env.organizationId,
          mode,
          status: errors.length ? 'failed' : 'completed',
          startedAt: new Date(),
          counts,
          warnings,
          errors,
          notes,
        });
      }
      logLine(deps, `[dc-deals-sync] ${mode} parsed=${counts.parsedDeals} closedRetail=${counts.closedRetail}`);
      void gates;
      return report;
    } finally {
      if (page) await page.close();
    }
  });
}

export { createMemoryOverlapLock };
