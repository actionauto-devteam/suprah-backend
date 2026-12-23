import { loadWorkerEnv, type EnvNeed, type WorkerEnv } from '../dealerscloudDryRun/env';
import { parseLocationMap, parseStaffMap } from '../../services/dealersCloudApptSync/staffMap';
import { readSyncGates } from '../../services/dealersCloudApptSync/gates';
import type { StaffMapping } from '../../services/dealersCloudApptSync/types';

export class ApptSyncEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApptSyncEnvError';
  }
}

export interface ApptSyncEnv extends WorkerEnv {
  organizationId: string;
  actorUserId: string;
  mongoUri: string;
  outDir: string;
  probeLeadId: string;
  staffMap: Record<string, StaffMapping>;
  locationMap: Record<string, string>;
  gates: ReturnType<typeof readSyncGates>;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = String(env[key] ?? '').trim();
  if (!value) throw new ApptSyncEnvError(`Missing required env var ${key}.`);
  return value;
}

export function loadApptSyncEnv(
  env: NodeJS.ProcessEnv,
  need: EnvNeed & { org?: boolean; actor?: boolean; mongo?: boolean },
): ApptSyncEnv {
  const base = loadWorkerEnv(env, need);
  return {
    ...base,
    organizationId: need.org ? required(env, 'DEALERSCLOUD_APPT_SYNC_ORG_ID') : String(env.DEALERSCLOUD_APPT_SYNC_ORG_ID || ''),
    actorUserId: need.actor ? required(env, 'DEALERSCLOUD_APPT_SYNC_ACTOR_USER_ID') : String(env.DEALERSCLOUD_APPT_SYNC_ACTOR_USER_ID || ''),
    mongoUri: need.mongo
      ? required(env, 'MONGODB_URI')
      : String(env.MONGODB_URI || env.MONGO_URI || ''),
    outDir: String(env.DEALERSCLOUD_APPT_SYNC_OUT_DIR || './dc-appt-sync-out').trim(),
    probeLeadId: String(env.DEALERSCLOUD_APPT_SYNC_PROBE_LEAD_ID || '').trim(),
    staffMap: parseStaffMap(env.DEALERSCLOUD_APPT_SYNC_STAFF_MAP),
    locationMap: parseLocationMap(env.DEALERSCLOUD_APPT_SYNC_LOCATION_MAP),
    gates: readSyncGates(env),
  };
}

export function apptSyncEnvPresence(env: NodeJS.ProcessEnv): Record<string, 'set' | 'missing'> {
  const keys = [
    'DEALERSCLOUD_BOT_URL',
    'DEALERSCLOUD_BOT_USERNAME',
    'DEALERSCLOUD_BOT_PASSWORD',
    'DEALERSCLOUD_APPT_SYNC_ORG_ID',
    'DEALERSCLOUD_APPT_SYNC_ACTOR_USER_ID',
    'DEALERSCLOUD_APPT_SYNC_STAFF_MAP',
    'MONGODB_URI',
  ];
  const out: Record<string, 'set' | 'missing'> = {};
  for (const key of keys) out[key] = String(env[key] || '').trim() ? 'set' : 'missing';
  return out;
}
