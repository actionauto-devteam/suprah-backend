import fs from 'fs';
import path from 'path';
import type { SyncAction } from '../../services/dealersCloudApptSync/types';
import type { ApptSyncReport, ControlMetadata } from './types';
import type { SyncRunMode } from '../../services/dealersCloudApptSync/types';

export function sanitizeActions(actions: SyncAction[]): ApptSyncReport['actions'] {
  return actions.map((action) => ({
    type: action.type,
    reason: action.reason,
    suprahId: action.suprahId ?? null,
    dcTaskId: action.dcTaskId ?? null,
    dcLeadId: action.dcLeadId ?? null,
    leadId: action.leadId ?? null,
    unmatchedLead: action.unmatchedLead,
    conflict: action.conflict,
    warning: action.warning,
  }));
}

export function buildApptSyncReport(input: {
  mode: SyncRunMode;
  wroteDealersCloud: boolean;
  wroteSuprah: boolean;
  counts: Record<string, number>;
  actions: SyncAction[];
  probe?: ControlMetadata[] | null;
  screenshots?: string[];
  warnings?: string[];
  errors?: string[];
  notes?: string[];
}): ApptSyncReport {
  return {
    mode: input.mode,
    dryRun: input.mode === 'dry-run' || input.mode === 'probe-selectors',
    wroteDealersCloud: input.wroteDealersCloud,
    wroteSuprah: input.wroteSuprah,
    generatedAt: new Date().toISOString(),
    counts: input.counts,
    actions: sanitizeActions(input.actions),
    probe: input.probe ?? null,
    screenshots: input.screenshots ?? [],
    warnings: input.warnings ?? [],
    errors: input.errors ?? [],
    notes: input.notes ?? [],
  };
}

export function writeApptSyncReport(outDir: string, report: ApptSyncReport): string {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'report.json');
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return file;
}

export function assertReportHasNoSecrets(report: ApptSyncReport, secrets: string[]): void {
  const packed = JSON.stringify(report);
  for (const secret of secrets) {
    if (secret && packed.includes(secret)) throw new Error('Report contained a secret value.');
  }
}
