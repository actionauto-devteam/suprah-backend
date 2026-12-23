import fs from 'fs';
import path from 'path';
import type { ControlMetadata, DryRunReport, FieldResult, FieldRunStatus, FillPlan } from './types';

const EMPTY_COUNTS: Record<FieldRunStatus, number> = {
  filled: 0,
  matched: 0,
  missing_selector: 0,
  skipped_empty: 0,
  not_implemented: 0,
  planned: 0,
  blocked_save: 0,
};

export function countStatuses(fields: FieldResult[]): Record<FieldRunStatus, number> {
  const counts = { ...EMPTY_COUNTS };
  for (const field of fields) counts[field.status] += 1;
  return counts;
}

export function planToFieldResults(plan: FillPlan): FieldResult[] {
  return plan.fields.map((field) => ({
    section: field.section,
    field: field.field,
    status: field.planStatus === 'planned' ? 'planned' : field.planStatus,
    selectorKey: field.selectorKey,
    modal: field.modal,
  }));
}

export function buildReport(input: {
  mode: DryRunReport['mode'];
  dealNumber?: number | null;
  dealId?: string | null;
  cashDeal?: boolean | null;
  fields: FieldResult[];
  customerSearch?: DryRunReport['customerSearch'];
  screenshots?: string[];
  probe?: ControlMetadata[] | null;
  notes?: string[];
}): DryRunReport {
  return {
    mode: input.mode,
    saved: false,
    patchedHandoff: false,
    liveSaveEnabled: false,
    generatedAt: new Date().toISOString(),
    dealNumber: input.dealNumber ?? null,
    dealId: input.dealId ?? null,
    cashDeal: input.cashDeal ?? null,
    fieldCounts: countStatuses(input.fields),
    fields: input.fields,
    customerSearch: input.customerSearch ?? null,
    screenshots: input.screenshots ?? [],
    probe: input.probe ?? null,
    notes: input.notes ?? [],
  };
}

export function writeReport(outDir: string, report: DryRunReport): string {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'report.json');
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return file;
}

export function assertReportHasNoRawSecrets(report: DryRunReport, secrets: string[]): void {
  const packed = JSON.stringify(report);
  for (const secret of secrets) {
    if (secret && packed.includes(secret)) {
      throw new Error('Report contained a secret or PII value.');
    }
  }
}
