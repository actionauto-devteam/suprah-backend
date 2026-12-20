import Organization from '../models/Organization.model';
import { cleanAiAgentName, identityFromMetadata, isValidAiAgentName } from '../utils/aiAgentIdentity';
import logger from '../utils/logger';

export const SALES_REP_MODES = ['draft', 'live'] as const;
export type SalesRepMode = (typeof SALES_REP_MODES)[number];

export interface SalesRepSettings {
  enabled: boolean;
  mode: SalesRepMode;
  displayName: string;
}

export interface ResolvedSalesRepSettings extends SalesRepSettings {
  envOn: boolean;
  active: boolean;
}

const SETTINGS_TTL_MS = parseInt(process.env.AI_SALES_REP_SETTINGS_TTL_MS || '5000', 10);
const settingsCache = new Map<string, { expiresAt: number; value: ResolvedSalesRepSettings }>();

export function isSalesRepEnvOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AI_SALES_REP_ENABLED === 'true';
}

export function isSalesRepMode(value: unknown): value is SalesRepMode {
  return value === 'draft' || value === 'live';
}

export function defaultSalesRepDisplayName(metadata: any): string {
  const configured = identityFromMetadata(metadata);
  if (configured.configured && configured.name) return configured.name;
  return 'Alex';
}

export function salesRepFromMetadata(metadata: any): SalesRepSettings {
  const raw = metadata?.salesRep && typeof metadata.salesRep === 'object' ? metadata.salesRep : {};
  const requested = cleanAiAgentName(raw.displayName);
  return {
    enabled: raw.enabled === true,
    mode: raw.mode === 'live' ? 'live' : 'draft',
    displayName: isValidAiAgentName(requested) ? requested : defaultSalesRepDisplayName(metadata),
  };
}

export function resolvedSalesRepFromMetadata(
  metadata: any,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSalesRepSettings {
  const settings = salesRepFromMetadata(metadata);
  const envOn = isSalesRepEnvOn(env);
  return { ...settings, envOn, active: envOn && settings.enabled };
}

export function invalidateSalesRepSettingsCache(organizationId?: string): void {
  if (!organizationId) {
    settingsCache.clear();
    return;
  }
  settingsCache.delete(String(organizationId));
}

export async function resolveSalesRepSettings(organizationId: unknown): Promise<ResolvedSalesRepSettings> {
  const orgId = String(organizationId || '');
  const cached = settingsCache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const fallback = resolvedSalesRepFromMetadata({});
  if (!orgId) return fallback;

  try {
    const org: any = await Organization.findById(orgId).select('metadata').lean();
    const value = resolvedSalesRepFromMetadata(org?.metadata || {});
    settingsCache.set(orgId, { expiresAt: Date.now() + SETTINGS_TTL_MS, value });
    return value;
  } catch (err) {
    logger.warn({ err, organizationId: orgId }, '[AiSalesRep] Could not read sales-rep settings');
    return fallback;
  }
}

export function salesRepMappedMode(settings: ResolvedSalesRepSettings): 'training' | 'live' | null {
  if (!settings.active) return null;
  return settings.mode === 'live' ? 'live' : 'training';
}

export function salesRepFastModel(): string | null {
  const model = String(process.env.AI_SALES_REP_FAST_MODEL || '').trim();
  return model || null;
}
