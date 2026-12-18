import webpush from 'web-push';
import config from '../config';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import logger from '../utils/logger';
import { normalizePushPayload } from '../utils/pushPayload';
import { sendApnsToDevices } from './apns.service';
import { selectNativeDevices } from './nativePushDevices';

const LOG_PREFIX = '[CrmPushService]';

// Only 404/410 establish that an endpoint has expired. Timeouts, rate limits,
// provider outages and VAPID errors must never delete a healthy subscription.

type CrmPushSendOptions = {
  deviceHints?: string[];
  ttlSeconds?: number;
  timeoutMs?: number;
  /** Used by durable meeting delivery to retry only devices that did not accept the push. */
  onDelivered?: (endpoint: string) => void;
  // Restricts delivery to subscriptions registered from these app origins
  // ('main' | 'supraspace' — see ICrmPushSubscription.appSource). Undefined/
  // empty matches everything, same leniency as deviceHints, so subscriptions
  // predating this field (no appSource at all) are never silently dropped.
  appSources?: string[];
  // Endpoints to skip outright regardless of the filters above — used to
  // avoid double-pushing the same message to a phone that has both the
  // main app's embedded SupraSpace view and the dedicated SupraSpace app
  // installed (see pushToConversationMembers's hasDedicatedMobileApp).
  excludeEndpoints?: string[];
};

type CrmPushSendResult = {
  users: number;
  subscriptions: number;
  sent: number;
  failed: number;
  pruned: number;
  skippedNoSubscriptions: number;
  skippedNoMatchingHint: number;
};

function safeEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'invalid-endpoint';
  }
}

function matchesDeviceHint(deviceHint: string | undefined, allowedHints?: string[]): boolean {
  if (!allowedHints?.length) return true;
  const normalizedHint = (deviceHint || '').toLowerCase();
  // Legacy CRM push subscriptions may not have a deviceHint because the field
  // was added after users had already installed the PWA. Do not drop those
  // subscriptions when SupraSpace sends to mobile/PWA devices while the socket
  // still appears online.
  if (!normalizedHint || normalizedHint === 'unknown') return true;
  return allowedHints.some((hint) => normalizedHint.includes(hint.toLowerCase()));
}

function matchesAppSource(appSource: string | undefined, allowedSources?: string[]): boolean {
  // Opposite leniency from matchesDeviceHint on purpose: a subscription with
  // no appSource predates this field, meaning it genuinely came from the
  // main-app flow (SupraSpace's own subdomain didn't exist yet) — treating
  // it as 'main' preserves the mute it was always subject to, rather than
  // accidentally exempting it.
  const normalized = appSource || 'main';
  if (!allowedSources?.length) {
    // No explicit filter = every OTHER CRM notification type (transportation,
    // leads, driver requests, general admin broadcasts, etc.) — none of them
    // pass appSources at all. The dedicated SupraSpace app is meant to be a
    // focused, chat-only surface (see pushToConversationMembers, the ONE
    // caller that explicitly opts back in with appSources including
    // 'supraspace'), so it's excluded by default here rather than included.
    return normalized !== 'supraspace';
  }
  return allowedSources.includes(normalized);
}

function rememberLatestOwner(
  owners: Map<string, { ownerKey: string; createdAt: number }>,
  endpoint: string,
  ownerKey: string,
  createdAt?: Date
): void {
  const timestamp = createdAt?.getTime?.() || 0;
  const current = owners.get(endpoint);
  if (!current || timestamp >= current.createdAt) {
    owners.set(endpoint, { ownerKey, createdAt: timestamp });
  }
}

// Scoped to CrmUser only — deliberately does NOT also consider User-model
// owners of the same endpoint. A single device legitimately holds a push
// subscription row on BOTH models at once for the same physical person (main
// site + CRM/SupraSpace are separate logins) — the subscribe endpoints
// (push.controller.ts, crmTimeproof.controller.ts's subscribeCrmPush) already
// correctly guarantee exclusivity where it actually matters (a shared device
// switching between different real people, compared by email). Comparing
// across models here on every SEND re-litigated that already-settled question
// using stale createdAt timestamps instead, and would silently `$pull` a
// perfectly valid CrmUser subscription the moment the sibling User-model
// subscription happened to be re-POSTed more recently (e.g. on every app
// mount — see useWebPush.ts) — the actual cause of "push works on one surface
// but silently stops on the other" for anyone with both accounts.
async function getLatestPushEndpointOwners(endpoints: string[]): Promise<Map<string, { ownerKey: string; createdAt: number }>> {
  const owners = new Map<string, { ownerKey: string; createdAt: number }>();
  if (!endpoints.length) return owners;

  const crmOwners = await CrmUser.find({ 'pushSubscriptions.endpoint': { $in: endpoints } })
    .select('_id pushSubscriptions')
    .lean();

  crmOwners.forEach((user) => {
    user.pushSubscriptions?.forEach((sub) => {
      if (endpoints.includes(sub.endpoint)) {
        rememberLatestOwner(owners, sub.endpoint, `crm:${user._id.toString()}`, sub.createdAt);
      }
    });
  });

  return owners;
}

webpush.setVapidDetails(
  config.push.vapidSubject,
  config.push.vapidPublicKey,
  config.push.vapidPrivateKey
);

export class CrmPushService {
  static async sendToUsers(userIds: string[], payload: object, options: CrmPushSendOptions = {}): Promise<CrmPushSendResult> {
    const stats: CrmPushSendResult = {
      users: 0,
      subscriptions: 0,
      sent: 0,
      failed: 0,
      pruned: 0,
      skippedNoSubscriptions: 0,
      skippedNoMatchingHint: 0,
    };
    if (!userIds.length) return stats;
    const users = await CrmUser.find({ _id: { $in: userIds }, isActive: true })
      .select('_id pushSubscriptions nativePushDevices email organizationId')
      .lean();
    stats.users = users.length;

    // Linked main-site User.pushSubscriptions are included when 'main' is an
    // eligible appSource. This mirrors UnifiedPushService.resolveTargets: a
    // person who enabled notifications on the main account still receives
    // SupraSpace (and other CRM) pushes when the app is closed, even if that
    // endpoint was never copied onto the CrmUser row.
    // User-model rows are NOT fed through getLatestPushEndpointOwners. That
    // helper stays CrmUser-only on purpose — a device may legitimately hold
    // the same endpoint on both models for one person, and cross-model
    // "latest owner" pruning was deleting healthy CrmUser subscriptions.
    const includeMainApp = !options.appSources?.length || options.appSources.includes('main');
    const linkedUsersByKey = new Map<string, { _id: any; pushSubscriptions: any[]; nativePushDevices: any[] }>();
    if (includeMainApp && typeof (User as any)?.find === 'function') {
      const linkCriteria = users
        .filter((u: any) => u.email && u.organizationId)
        .map((u: any) => ({ email: u.email, organizationId: u.organizationId }));
      if (linkCriteria.length > 0) {
        const linkedUsers = await User.find({ $or: linkCriteria })
          .select('_id email organizationId pushSubscriptions nativePushDevices')
          .lean();
        for (const lu of linkedUsers as any[]) {
          if (lu.email && lu.organizationId && (lu.pushSubscriptions?.length || lu.nativePushDevices?.length)) {
            linkedUsersByKey.set(`${String(lu.email).toLowerCase()}::${String(lu.organizationId)}`, {
              _id: lu._id,
              pushSubscriptions: lu.pushSubscriptions || [],
              nativePushDevices: lu.nativePushDevices || [],
            });
          }
        }
      }
    }

    const endpoints = [
      ...new Set(
        users.flatMap((user) =>
          (user.pushSubscriptions || []).map((sub) => sub.endpoint).filter(Boolean)
        )
      ),
    ];
    const latestOwnerByEndpoint = await getLatestPushEndpointOwners(endpoints);

    const { payload: normalized, topic } = normalizePushPayload(payload as any);
    const stringifiedPayload = JSON.stringify(normalized);

    await Promise.allSettled(
      users.map(async (user: any) => {
        const crmSubs = (user.pushSubscriptions || []).map((sub: any) => ({
          sub,
          sourceModel: 'CrmUser' as const,
        }));
        const crmEndpoints = new Set(crmSubs.map((entry: { sub: { endpoint: string } }) => entry.sub.endpoint));
        const linkKey = user.email && user.organizationId
          ? `${String(user.email).toLowerCase()}::${String(user.organizationId)}`
          : '';
        const linkedUser = linkKey ? linkedUsersByKey.get(linkKey) : undefined;
        const linkedSubs = (linkedUser?.pushSubscriptions || [])
          .filter((sub: any) => sub?.endpoint && !crmEndpoints.has(sub.endpoint))
          .map((sub: any) => ({
            sub: { ...sub, appSource: sub.appSource || 'main' },
            sourceModel: 'User' as const,
          }));
        const allUserSubs = [...crmSubs, ...linkedSubs];
        const nativeDevices = selectNativeDevices(
          [user.nativePushDevices, linkedUser?.nativePushDevices],
          { appSources: options.appSources },
        );

        if (!allUserSubs.length && !nativeDevices.length) {
          stats.skippedNoSubscriptions += 1;
          logger.debug(`${LOG_PREFIX} No CRM push subscriptions for user ${user._id}.`);
          return;
        }

        const crmEndpointsToPrune: string[] = [];
        const userEndpointsToPrune: string[] = [];

        const currentOwnerKey = `crm:${user._id.toString()}`;
        const targetSubscriptions = allUserSubs.filter(({ sub, sourceModel }) => {
          if (sourceModel === 'CrmUser') {
            const latestOwner = latestOwnerByEndpoint.get(sub.endpoint);
            if (latestOwner && latestOwner.ownerKey !== currentOwnerKey) {
              crmEndpointsToPrune.push(sub.endpoint);
              logger.warn(
                `${LOG_PREFIX} Skipping stale push endpoint for user ${user._id}; latest owner is ${latestOwner.ownerKey}.`
              );
              return false;
            }
          }
          if (options.excludeEndpoints?.includes(sub.endpoint)) return false;
          return matchesDeviceHint(sub.deviceHint, options.deviceHints) && matchesAppSource((sub as any).appSource, options.appSources);
        });
        stats.subscriptions += targetSubscriptions.length;
        if (!targetSubscriptions.length) {
          if (crmEndpointsToPrune.length > 0) {
            stats.pruned += crmEndpointsToPrune.length;
            await CrmUser.updateOne(
              { _id: user._id },
              { $pull: { pushSubscriptions: { endpoint: { $in: crmEndpointsToPrune } } } }
            );
          }
          if (!nativeDevices.length) {
            stats.skippedNoMatchingHint += 1;
            logger.debug(`${LOG_PREFIX} No matching CRM push subscriptions for user ${user._id}. Stored hints: ${
              allUserSubs.map(({ sub }) => sub.deviceHint || 'unknown').join(', ')
            }`);
            return;
          }
        } else {
          const crmEndpointsSucceeded: string[] = [];
          const crmEndpointsFailedSoft: string[] = [];

          await Promise.allSettled(
            targetSubscriptions.map(async ({ sub, sourceModel }) => {
              try {
                await webpush.sendNotification(
                  { endpoint: sub.endpoint, keys: sub.keys },
                  stringifiedPayload,
                  { TTL: options.ttlSeconds ?? 86400, urgency: 'high', timeout: options.timeoutMs ?? 15_000, ...(topic ? { topic } : {}) }
                );
                stats.sent += 1;
                if (sourceModel === 'CrmUser') crmEndpointsSucceeded.push(sub.endpoint);
                options.onDelivered?.(sub.endpoint);
              } catch (error: any) {
                if (error.statusCode === 410 || error.statusCode === 404) {
                  if (sourceModel === 'User') userEndpointsToPrune.push(sub.endpoint);
                  else crmEndpointsToPrune.push(sub.endpoint);
                } else {
                  stats.failed += 1;
                  logger.warn(
                    {
                      userId: user._id,
                      endpointHost: safeEndpointHost(sub.endpoint),
                      statusCode: error.statusCode,
                      body: (error.body || '').toString().slice(0, 500),
                      message: error.message,
                    },
                    `${LOG_PREFIX} Push failed for user ${user._id}`
                  );
                  if (sourceModel === 'CrmUser') crmEndpointsFailedSoft.push(sub.endpoint);
                }
              }
            })
          );

          if (crmEndpointsToPrune.length > 0) {
            stats.pruned += crmEndpointsToPrune.length;
            await CrmUser.updateOne(
              { _id: user._id },
              { $pull: { pushSubscriptions: { endpoint: { $in: crmEndpointsToPrune } } } }
            );
          }
          if (userEndpointsToPrune.length > 0 && linkedUser && typeof (User as any)?.updateOne === 'function') {
            stats.pruned += userEndpointsToPrune.length;
            await User.updateOne(
              { _id: linkedUser._id },
              { $pull: { pushSubscriptions: { endpoint: { $in: userEndpointsToPrune } } } }
            );
          }
          if (crmEndpointsSucceeded.length > 0) {
            await CrmUser.updateOne(
              { _id: user._id },
              { $set: { 'pushSubscriptions.$[elem].lastSuccessAt': new Date(), 'pushSubscriptions.$[elem].failureCount': 0 } },
              { arrayFilters: [{ 'elem.endpoint': { $in: crmEndpointsSucceeded } }] }
            );
          }
          if (crmEndpointsFailedSoft.length > 0) {
            await CrmUser.updateOne(
              { _id: user._id },
              { $inc: { 'pushSubscriptions.$[elem].failureCount': 1 } },
              { arrayFilters: [{ 'elem.endpoint': { $in: crmEndpointsFailedSoft } }] }
            );
          }
        }

        if (nativeDevices.length > 0) {
          stats.subscriptions += nativeDevices.length;
          try {
            const native = await sendApnsToDevices(nativeDevices, payload as Record<string, unknown>);
            stats.sent += native.sent;
            stats.failed += native.failed;
            stats.pruned += native.pruned;
          } catch (error) {
            logger.error(error, `${LOG_PREFIX} APNs delivery failed for user ${user._id}`);
          }
        }
      })
    );
    return stats;
  }

  // Org-scoped — always prefer this over a global admin fan-out to avoid
  // leaking one organization's employee events to every other org's admins.
  static async sendToOrgAdmins(orgId: string | object, payload: object): Promise<void> {
    const admins = await CrmUser.find({ organizationId: orgId, role: { $in: ['admin', 'manager'] }, isActive: true })
      .select('_id fullName pushSubscriptions nativePushDevices')
      .lean();

    const { payload: normalized, topic } = normalizePushPayload(payload as any);
    const stringifiedPayload = JSON.stringify(normalized);

    await Promise.allSettled(
      admins.map(async (admin) => {
        const nativeDevices = selectNativeDevices([admin.nativePushDevices]);
        if (!admin.pushSubscriptions?.length && !nativeDevices.length) return;

        // General admin broadcasts (this function) are never SupraSpace chat
        // messages — the dedicated SupraSpace app must not receive them, same
        // default as matchesAppSource above.
        const targetSubscriptions = (admin.pushSubscriptions || []).filter((sub: any) => sub.appSource !== 'supraspace');
        if (!targetSubscriptions.length && !nativeDevices.length) return;
        if (targetSubscriptions.length) {
          const endpointsToPrune: string[] = [];
          const endpointsSucceeded: string[] = [];
          const endpointsFailedSoft: string[] = [];

          await Promise.allSettled(
            targetSubscriptions.map(async (sub) => {
              try {
                await webpush.sendNotification(
                  { endpoint: sub.endpoint, keys: sub.keys },
                  stringifiedPayload,
                  { TTL: 86400, urgency: 'high', ...(topic ? { topic } : {}) }
                );
                endpointsSucceeded.push(sub.endpoint);
              } catch (error: any) {
                if (error.statusCode === 410 || error.statusCode === 404) {
                  endpointsToPrune.push(sub.endpoint);
                } else {
                  logger.warn(
                    {
                      adminId: admin._id,
                      endpointHost: safeEndpointHost(sub.endpoint),
                      statusCode: error.statusCode,
                      body: (error.body || '').toString().slice(0, 500),
                      message: error.message,
                    },
                    `${LOG_PREFIX} Push failed for admin ${admin.fullName}`
                  );
                  endpointsFailedSoft.push(sub.endpoint);
                }
              }
            })
          );

          if (endpointsToPrune.length > 0) {
            await CrmUser.updateOne(
              { _id: admin._id },
              { $pull: { pushSubscriptions: { endpoint: { $in: endpointsToPrune } } } }
            );
          }
          if (endpointsSucceeded.length > 0) {
            await CrmUser.updateOne(
              { _id: admin._id },
              { $set: { 'pushSubscriptions.$[elem].lastSuccessAt': new Date(), 'pushSubscriptions.$[elem].failureCount': 0 } },
              { arrayFilters: [{ 'elem.endpoint': { $in: endpointsSucceeded } }] }
            );
          }
          if (endpointsFailedSoft.length > 0) {
            await CrmUser.updateOne(
              { _id: admin._id },
              { $inc: { 'pushSubscriptions.$[elem].failureCount': 1 } },
              { arrayFilters: [{ 'elem.endpoint': { $in: endpointsFailedSoft } }] }
            );
          }
        }

        if (nativeDevices.length > 0) {
          try {
            await sendApnsToDevices(nativeDevices, payload as Record<string, unknown>);
          } catch (error) {
            logger.error(error, `${LOG_PREFIX} APNs delivery failed for admin ${admin.fullName}`);
          }
        }
      })
    );
  }
}

export default CrmPushService;
