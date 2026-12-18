import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import { ApiError } from '../utils/ApiError';
import {
  NativePushAppSource,
  NativePushDevice,
  NativePushEnvironment,
  normalizeApnsToken,
  selectNativeDevices,
} from './nativePushDevices';

export type NativePushOwnerModel = 'User' | 'CrmUser';

type OwnerModel = {
  updateMany: Function;
  updateOne: Function;
  findById?: Function;
  findOne?: Function;
};

export interface NativePushRegistrationInput {
  token?: unknown;
  platform?: unknown;
  environment?: unknown;
  appSource?: unknown;
  bundleId?: unknown;
}

function ownerModel(model: NativePushOwnerModel): { owner: OwnerModel; other: OwnerModel } {
  if (model === 'User') return { owner: User as unknown as OwnerModel, other: CrmUser as unknown as OwnerModel };
  return { owner: CrmUser as unknown as OwnerModel, other: User as unknown as OwnerModel };
}

function optionalChoice<T extends string>(value: unknown, allowed: readonly T[], label: string): T | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new ApiError(400, `${label} must be '${allowed.join("' or '")}'.`);
}

async function readExistingDevice(owner: OwnerModel, userId: string, token: string): Promise<Partial<NativePushDevice> | undefined> {
  if (typeof owner.findById !== 'function') return undefined;
  const existing = await owner.findById(userId).select('nativePushDevices').lean();
  const devices = (existing?.nativePushDevices || []) as Partial<NativePushDevice>[];
  return devices.find((device) => device?.token === token);
}

/**
 * Save an iOS device token on the signed-in account and take it away from
 * every other account, except the same person's linked User/CrmUser record.
 * Send-time dedupe covers that linked pair so one phone is not alerted twice.
 */
export async function registerNativePushDevice(params: {
  model: NativePushOwnerModel;
  userId: string;
  email?: string | null;
  input: NativePushRegistrationInput;
}): Promise<void> {
  const token = normalizeApnsToken(params.input.token);
  if (!token) throw new ApiError(400, 'A non-empty hexadecimal APNs device token is required.');
  if (params.input.platform !== 'ios') throw new ApiError(400, "platform must be 'ios'.");

  const environment = optionalChoice<NativePushEnvironment>(
    params.input.environment,
    ['production', 'sandbox'],
    'environment',
  );
  const appSource = optionalChoice<NativePushAppSource>(
    params.input.appSource,
    ['main', 'supraspace'],
    'appSource',
  );
  const bundleId = typeof params.input.bundleId === 'string' && params.input.bundleId.trim()
    ? params.input.bundleId.trim()
    : undefined;

  const { owner, other } = ownerModel(params.model);
  const now = new Date();
  const previous = await readExistingDevice(owner, params.userId, token);

  await owner.updateMany(
    { _id: { $ne: params.userId }, 'nativePushDevices.token': token },
    { $pull: { nativePushDevices: { token } } },
  );

  const otherFilter: Record<string, unknown> = { 'nativePushDevices.token': token };
  if (params.email) otherFilter.email = { $ne: params.email };
  await other.updateMany(otherFilter, { $pull: { nativePushDevices: { token } } });

  await owner.updateOne(
    { _id: params.userId },
    { $pull: { nativePushDevices: { token } } },
  );

  const keptEnvironment = environment
    ?? (previous?.environment === 'production' || previous?.environment === 'sandbox' ? previous.environment : undefined);
  const keptAppSource = appSource
    ?? (previous?.appSource === 'main' || previous?.appSource === 'supraspace' ? previous.appSource : undefined);
  const keptBundleId = bundleId ?? (typeof previous?.bundleId === 'string' && previous.bundleId ? previous.bundleId : undefined);
  const createdAt = previous?.createdAt ? new Date(previous.createdAt) : now;

  const device: NativePushDevice = {
    token,
    platform: 'ios',
    createdAt: Number.isNaN(createdAt.getTime()) ? now : createdAt,
    updatedAt: now,
    ...(keptEnvironment ? { environment: keptEnvironment } : {}),
    ...(keptAppSource ? { appSource: keptAppSource } : {}),
    ...(keptBundleId ? { bundleId: keptBundleId } : {}),
  };

  await owner.updateOne(
    { _id: params.userId },
    { $push: { nativePushDevices: device } },
  );
}

export async function unregisterNativePushDevice(params: {
  model: NativePushOwnerModel;
  userId: string;
  token?: unknown;
}): Promise<void> {
  const token = normalizeApnsToken(params.token);
  if (!token) throw new ApiError(400, 'A device token is required.');
  const { owner } = ownerModel(params.model);
  await owner.updateOne(
    { _id: params.userId },
    { $pull: { nativePushDevices: { token } } },
  );
}

/** Devices for a user id that may be either a User or a CrmUser, including the linked account. */
export async function collectNativeDevicesForUser(
  userId: string,
  options: { includeSupraSpaceApp?: boolean; appSources?: string[] } = {},
): Promise<NativePushDevice[]> {
  const groups: Array<Partial<NativePushDevice>[] | undefined> = [];

  if (typeof (User as { findById?: unknown }).findById === 'function') {
    const user = await User.findById(userId).select('nativePushDevices email organizationId').lean();
    if (user) {
      groups.push(user.nativePushDevices || []);
      if (user.email && user.organizationId && typeof (CrmUser as { findOne?: unknown }).findOne === 'function') {
        const linked = await CrmUser.findOne({
          email: user.email,
          organizationId: user.organizationId,
          isActive: { $ne: false },
        }).select('nativePushDevices').lean();
        if (linked) groups.push(linked.nativePushDevices || []);
      }
      return selectNativeDevices(groups, options);
    }
  }

  if (typeof (CrmUser as { findById?: unknown }).findById !== 'function') return [];
  const crmUser = await CrmUser.findById(userId).select('nativePushDevices email organizationId').lean();
  if (!crmUser) return [];
  groups.push(crmUser.nativePushDevices || []);
  if (crmUser.email && crmUser.organizationId && typeof (User as { findOne?: unknown }).findOne === 'function') {
    const linked = await User.findOne({
      email: crmUser.email,
      organizationId: crmUser.organizationId,
    }).select('nativePushDevices').lean();
    if (linked) groups.push(linked.nativePushDevices || []);
  }
  return selectNativeDevices(groups, options);
}
