export type NativePushEnvironment = 'production' | 'sandbox';
export type NativePushAppSource = 'main' | 'supraspace';

export interface NativePushDevice {
  token: string;
  platform: 'ios';
  environment?: NativePushEnvironment;
  appSource?: NativePushAppSource;
  bundleId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface NativeDeviceFilter {
  /** When true, devices registered by the dedicated SupraSpace app are included. */
  includeSupraSpaceApp?: boolean;
  /** Explicit app origins. Empty/omitted keeps the default (everything except SupraSpace). */
  appSources?: string[];
}

const APNS_DEVICE_TOKEN = /^[0-9a-f]{64,200}$/;

/** Hex APNs device token, or '' when the value is missing or not a token. */
export function normalizeApnsToken(token: unknown): string {
  if (typeof token !== 'string') return '';
  const compact = token.trim().replace(/[<>\s]/g, '').toLowerCase();
  return APNS_DEVICE_TOKEN.test(compact) ? compact : '';
}

function appSourceAllowed(appSource: NativePushAppSource | undefined, options: NativeDeviceFilter): boolean {
  const normalized = appSource || 'main';
  if (options.appSources && options.appSources.length > 0) {
    return options.appSources.includes(normalized);
  }
  if (options.includeSupraSpaceApp) return true;
  return normalized !== 'supraspace';
}

/**
 * Flatten device lists, drop anything that is not a usable iOS token, and
 * keep a single copy of each token so a linked User + CrmUser pair cannot
 * deliver the same alert twice.
 */
export function selectNativeDevices(
  groups: Array<ReadonlyArray<Partial<NativePushDevice> | null | undefined> | null | undefined>,
  options: NativeDeviceFilter = {},
): NativePushDevice[] {
  const seen = new Set<string>();
  const selected: NativePushDevice[] = [];

  for (const group of groups) {
    if (!group) continue;
    for (const device of group) {
      if (!device || (device.platform && device.platform !== 'ios')) continue;
      const token = normalizeApnsToken(device.token);
      if (!token || seen.has(token)) continue;
      const appSource = device.appSource === 'main' || device.appSource === 'supraspace'
        ? device.appSource
        : undefined;
      if (!appSourceAllowed(appSource, options)) continue;
      const environment = device.environment === 'production' || device.environment === 'sandbox'
        ? device.environment
        : undefined;
      const bundleId = typeof device.bundleId === 'string' && device.bundleId.trim()
        ? device.bundleId.trim()
        : undefined;
      seen.add(token);
      selected.push({
        token,
        platform: 'ios',
        ...(environment ? { environment } : {}),
        ...(appSource ? { appSource } : {}),
        ...(bundleId ? { bundleId } : {}),
      });
    }
  }

  return selected;
}
