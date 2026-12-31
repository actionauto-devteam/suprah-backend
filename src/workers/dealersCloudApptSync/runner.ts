import fs from 'fs';
import mongoose from 'mongoose';
import { applySuprahActions, type ApplySuprahStore } from '../../services/dealersCloudApptSync/applySuprah';
import { canWriteDealersCloud, readSyncGates } from '../../services/dealersCloudApptSync/gates';
import { parseDcSnapshotFile } from '../../services/dealersCloudApptSync/normalize';
import {
  createMemoryOverlapLock,
  processOverlapLock,
  withOverlapLock,
  type OverlapLock,
} from '../../services/dealersCloudApptSync/overlapLock';
import { reconcileAppointments } from '../../services/dealersCloudApptSync/reconcile';
import type {
  DcAppointmentSnapshot,
  LeadLink,
  SuprahAppointmentSnapshot,
  SyncRunMode,
} from '../../services/dealersCloudApptSync/types';
import {
  applyDcWrite,
  defaultLaunch,
  login,
  planDcWrite,
  probeAppointmentSelectors,
  scrapeDealersCloudAppointments,
} from './browser';
import { loadApptSyncEnv } from './env';
import { actionLogLine } from './redact';
import { buildApptSyncReport, writeApptSyncReport } from './report';
import { assertApplyWriteGate } from './safety';
import { snapshotFromRawDc } from '../../services/dealersCloudApptSync/normalize';
import type { ApptSyncCliArgs } from './cliArgs';
import type { ApptBrowserPage, ApptSyncReport } from './types';

export interface ApptSyncRunnerDeps {
  env?: NodeJS.ProcessEnv;
  launchPage?: (headless: boolean) => Promise<ApptBrowserPage>;
  log?: (line: string) => void;
  readFile?: (file: string) => string;
  loadSuprah?: () => Promise<{
    appointments: SuprahAppointmentSnapshot[];
    leadsByDcId: Record<string, LeadLink>;
  }>;
  applyStore?: ApplySuprahStore;
  lock?: OverlapLock;
  persistRun?: boolean;
}

function logLine(deps: ApptSyncRunnerDeps, line: string) {
  (deps.log || console.log)(line);
}

function modeFromArgs(args: ApptSyncCliArgs): SyncRunMode {
  if (args.probeSelectors) return 'probe-selectors';
  if (args.apply) return 'apply';
  if (args.applySuprah) return 'apply-suprah';
  return 'dry-run';
}

async function ensureMongo(uri: string): Promise<void> {
  if (mongoose.connection.readyState === 1) return;
  if (!uri) throw new Error('MONGODB_URI is required when snapshots are not provided.');
  await mongoose.connect(uri);
}

async function loadOfflineJson(file: string, deps: ApptSyncRunnerDeps): Promise<unknown> {
  const raw = (deps.readFile || ((path: string) => fs.readFileSync(path, 'utf8')))(file);
  return JSON.parse(raw);
}

export async function runAppointmentSync(args: ApptSyncCliArgs, deps: ApptSyncRunnerDeps = {}): Promise<ApptSyncReport> {
  const envVars = deps.env || process.env;
  const gates = readSyncGates(envVars);
  const mode = modeFromArgs(args);
  const allowDcWrites = mode === 'apply' && canWriteDealersCloud(true, envVars);
  if (mode === 'apply') assertApplyWriteGate(true, gates.writeEnabled);

  const lock = deps.lock || processOverlapLock;
  const owner = `dc-appt-sync-${Date.now()}`;

  return withOverlapLock(lock, owner, async () => {
    const outDir = args.outDir;
    const warnings: string[] = [];
    const errors: string[] = [];
    const notes: string[] = [];

    if (mode === 'probe-selectors') {
      const env = loadApptSyncEnv(envVars, { dealersCloud: true, suprahApi: false });
      const page = await (deps.launchPage || defaultLaunch)(args.headless);
      try {
        await login(page, env.dealersCloudUrl, env.dealersCloudUsername, env.dealersCloudPassword);
        const probe = await probeAppointmentSelectors(page, env.dealersCloudUrl, env.probeLeadId);
        const report = buildApptSyncReport({
          mode,
          wroteDealersCloud: false,
          wroteSuprah: false,
          counts: { probe: probe.length },
          actions: [],
          probe,
          notes: [
            'Probe dumps tag/id/name/label/type only.',
            env.probeLeadId
              ? 'Opened the configured probe lead and the New Appointment modal without saving.'
              : 'Set DEALERSCLOUD_APPT_SYNC_PROBE_LEAD_ID to also dump the lead Appointments tab and New Appointment modal.',
          ],
        });
        if (outDir) writeApptSyncReport(outDir, report);
        logLine(deps, `[dc-appt-sync] probed ${probe.length} controls`);
        return report;
      } finally {
        await page.close();
      }
    }

    const env = loadApptSyncEnv(envVars, {
      dealersCloud: !args.snapshotFile,
      suprahApi: false,
      org: !args.suprahSnapshotFile,
      actor: mode === 'apply-suprah' || mode === 'apply',
      mongo: !args.suprahSnapshotFile,
    });

    let dealersCloud: DcAppointmentSnapshot[] = [];
    let page: ApptBrowserPage | null = null;

    try {
      if (args.snapshotFile) {
        dealersCloud = parseDcSnapshotFile(await loadOfflineJson(args.snapshotFile, deps), env.staffMap, env.locationMap);
      } else {
        page = await (deps.launchPage || defaultLaunch)(args.headless);
        await login(page, env.dealersCloudUrl, env.dealersCloudUsername, env.dealersCloudPassword);
      }

      let suprah: SuprahAppointmentSnapshot[] = [];
      let leadsByDcId: Record<string, LeadLink> = {};
      if (args.suprahSnapshotFile) {
        const loaded = await loadOfflineJson(args.suprahSnapshotFile, deps) as {
          appointments?: SuprahAppointmentSnapshot[];
          leadsByDcId?: Record<string, LeadLink>;
        };
        suprah = loaded.appointments || (Array.isArray(loaded) ? loaded as unknown as SuprahAppointmentSnapshot[] : []);
        leadsByDcId = loaded.leadsByDcId || {};
      } else if (deps.loadSuprah) {
        const loaded = await deps.loadSuprah();
        suprah = loaded.appointments;
        leadsByDcId = loaded.leadsByDcId;
      } else {
        await ensureMongo(env.mongoUri);
        const mongo = await import('../../services/dealersCloudApptSync/mongoStore');
        suprah = await mongo.loadSuprahSnapshots(env.organizationId);
        leadsByDcId = await mongo.loadLeadLinks(env.organizationId);
      }

      if (page) {
        const leadIds = [...new Set([
          ...Object.keys(leadsByDcId),
          ...suprah.map((row) => row.dcLeadId).filter((id): id is string => Boolean(id)),
        ])];
        const raw = await scrapeDealersCloudAppointments(page, env.dealersCloudUrl, leadIds);
        dealersCloud = raw.map((row) => snapshotFromRawDc(row, env.staffMap, env.locationMap));
      }

      const reconciled = reconcileAppointments({
        suprah,
        dealersCloud,
        leadsByDcId,
        staffByDcAttendeeId: env.staffMap,
      });

      for (const action of reconciled.actions) {
        logLine(deps, actionLogLine(action.type, action.suprahId || action.dcTaskId || 'none', action.reason));
        if (action.warning) warnings.push(action.warning);
        if (action.type === 'error') errors.push(action.reason);
      }

      let wroteSuprah = false;
      let wroteDealersCloud = false;
      const applySuprah = mode === 'apply-suprah' || mode === 'apply';

      if (applySuprah) {
        const store = deps.applyStore || (await import('../../services/dealersCloudApptSync/mongoStore')).createMongoApplyStore();
        const dcByTaskId: Record<string, { customerId: string | null; attendeeId: string | null; leadId: string | null }> = {};
        for (const row of dealersCloud) {
          dcByTaskId[row.taskId] = { customerId: row.customerId, attendeeId: row.attendeeId, leadId: row.leadId };
        }
        const applied = await applySuprahActions(reconciled.actions, store, {
          organizationId: env.organizationId || 'offline',
          actorUserId: env.actorUserId || '000000000000000000000000',
          leadsByDcId,
          staffByDcAttendeeId: env.staffMap,
          dcByTaskId,
        });
        wroteSuprah = applied.imported + applied.updated + applied.linked > 0;
        errors.push(...applied.errors);
      } else {
        notes.push('Dry-run planned Suprah changes without writing them.');
      }

      if (page) {
        for (const action of reconciled.actions) {
          const plan = planDcWrite(action, env.staffMap);
          if (!plan) continue;
          try {
            const result = await applyDcWrite(page, env.dealersCloudUrl, plan, allowDcWrites);
            if (result.submitted) wroteDealersCloud = true;
          } catch (err) {
            errors.push(`dc ${action.dcTaskId || action.dcLeadId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } else if (reconciled.actions.some((action) => ['create_dc', 'update_dc', 'cancel_dc'].includes(action.type))) {
        notes.push('DealersCloud writes were planned from offline snapshots; no browser session was opened.');
      }

      if (!allowDcWrites) notes.push('DealersCloud writes stayed disabled.');
      notes.push('Imported and DC-updated appointments keep customerMessagesOff: true.');

      const report = buildApptSyncReport({
        mode,
        wroteDealersCloud,
        wroteSuprah,
        counts: {
          ...reconciled.counts,
          dcSnapshots: dealersCloud.length,
          suprahAppointments: suprah.length,
        },
        actions: reconciled.actions,
        warnings,
        errors,
        notes,
      });
      if (outDir) writeApptSyncReport(outDir, report);

      if (deps.persistRun && env.organizationId) {
        try {
          const mongo = await import('../../services/dealersCloudApptSync/mongoStore');
          await mongo.recordSyncRun({
            organizationId: env.organizationId,
            mode,
            writeEnabled: allowDcWrites,
            status: errors.length ? 'failed' : 'completed',
            counts: report.counts,
            warnings,
            errors,
            notes,
          });
        } catch (err) {
          logLine(deps, `[dc-appt-sync] run log skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      return report;
    } finally {
      if (page) await page.close();
    }
  });
}

export function createTestLock(): OverlapLock {
  return createMemoryOverlapLock();
}
