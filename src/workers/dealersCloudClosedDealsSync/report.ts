import fs from 'fs';
import path from 'path';
import { assertNoCustomerPii } from '../../services/dealersCloudClosedDeals/pii';
import type { DealersCloudDealsSyncMode } from '../../services/dealersCloudClosedDeals/types';
import type { DealsSyncReport } from './types';

export function buildDealsSyncReport(input: Omit<DealsSyncReport, 'generatedAt' | 'dryRun' | 'wroteDealersCloud'>): DealsSyncReport {
  const report: DealsSyncReport = {
    ...input,
    dryRun: input.mode === 'dry-run' || input.mode === 'probe-selectors',
    wroteDealersCloud: false,
    generatedAt: new Date().toISOString(),
  };
  assertNoCustomerPii(report);
  return report;
}

export function writeDealsSyncReport(outDir: string, report: DealsSyncReport): string {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'report.json');
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return file;
}

export function assertReportHasNoSecrets(report: DealsSyncReport, secrets: string[]): void {
  const packed = JSON.stringify(report);
  for (const secret of secrets) {
    if (secret && packed.includes(secret)) throw new Error('Report contained a secret value.');
  }
}

export type { DealersCloudDealsSyncMode };
