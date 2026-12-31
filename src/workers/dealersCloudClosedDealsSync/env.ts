import { loadWorkerEnv, type EnvNeed, type WorkerEnv } from '../dealerscloudDryRun/env';
import { parseDealsStaffMap, type DealsStaffMapEntry } from '../../services/dealersCloudClosedDeals/staffMap';
import { monthToDateRange } from '../../services/dealersCloudClosedDeals/storeMap';
import { readDealsSyncGates } from '../../services/dealersCloudClosedDeals/gates';

export class DealsSyncEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DealsSyncEnvError';
  }
}

export interface DealsSyncEnv extends WorkerEnv {
  organizationId: string;
  mongoUri: string;
  outDir: string;
  dateFrom: string;
  dateTo: string;
  staffMap: Record<string, DealsStaffMapEntry>;
  gates: ReturnType<typeof readDealsSyncGates>;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = String(env[key] ?? '').trim();
  if (!value) throw new DealsSyncEnvError(`Missing required env var ${key}.`);
  return value;
}

export function loadDealsSyncEnv(
  env: NodeJS.ProcessEnv,
  need: EnvNeed & { org?: boolean; mongo?: boolean },
): DealsSyncEnv {
  const base = loadWorkerEnv(env, need);
  const defaults = monthToDateRange();
  return {
    ...base,
    organizationId: need.org
      ? required(env, 'DEALERSCLOUD_DEALS_SYNC_ORG_ID')
      : String(env.DEALERSCLOUD_DEALS_SYNC_ORG_ID || ''),
    mongoUri: need.mongo
      ? required(env, 'MONGODB_URI')
      : String(env.MONGODB_URI || env.MONGO_URI || ''),
    outDir: String(env.DEALERSCLOUD_DEALS_SYNC_OUT_DIR || './dc-deals-sync-out').trim(),
    dateFrom: String(env.DEALERSCLOUD_DEALS_SYNC_DATE_FROM || defaults.from).trim(),
    dateTo: String(env.DEALERSCLOUD_DEALS_SYNC_DATE_TO || defaults.to).trim(),
    staffMap: parseDealsStaffMap(env.DEALERSCLOUD_DEALS_SYNC_STAFF_MAP),
    gates: readDealsSyncGates(env),
  };
}

export function dealsSyncEnvPresence(env: NodeJS.ProcessEnv): Record<string, 'set' | 'missing'> {
  const keys = [
    'DEALERSCLOUD_BOT_URL',
    'DEALERSCLOUD_BOT_USERNAME',
    'DEALERSCLOUD_BOT_PASSWORD',
    'DEALERSCLOUD_DEALS_SYNC_ORG_ID',
    'DEALERSCLOUD_DEALS_SYNC_STAFF_MAP',
    'MONGODB_URI',
  ];
  const out: Record<string, 'set' | 'missing'> = {};
  for (const key of keys) out[key] = String(env[key] || '').trim() ? 'set' : 'missing';
  return out;
}
