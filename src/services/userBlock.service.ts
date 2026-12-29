import mongoose from 'mongoose';
import UserBlock from '../models/UserBlock.model';

function blocksReady(): boolean {
  return mongoose.connection.readyState === 1;
}
import {
  actorIdSet,
  resolveTargetPerson,
  type SafetyActor,
} from './appSafetyActor.service';
import { safetyError, APP_SAFETY_ERROR } from '../utils/appSafetyErrors';

export async function listBlocks(actor: SafetyActor) {
  const ids = actorIdSet(actor);
  const rows = await UserBlock.find({
    organizationId: actor.organizationId,
    $or: [
      { blockerActorId: { $in: ids } },
      { blockerUserId: { $in: ids } },
      { blockerCrmUserId: { $in: ids } },
    ],
  })
    .sort({ createdAt: -1 })
    .lean();

  return rows.map((row) => ({
    id: String(row._id),
    blockedActorId: row.blockedActorId,
    blockedUserId: row.blockedUserId || null,
    blockedCrmUserId: row.blockedCrmUserId || null,
    label: row.blockedLabel || null,
    createdAt: row.createdAt,
  }));
}

export async function blockUser(actor: SafetyActor, targetId: string) {
  const target = await resolveTargetPerson(actor.organizationId, targetId);
  const selfIds = new Set(actorIdSet(actor));
  if ([target.actorId, target.userId, target.crmUserId].some((id) => id && selfIds.has(id))) {
    throw safetyError(400, 'You cannot block yourself.', APP_SAFETY_ERROR.VALIDATION);
  }

  const row = await UserBlock.findOneAndUpdate(
    {
      organizationId: actor.organizationId,
      blockerActorId: actor.actorId,
      blockedActorId: target.actorId,
    },
    {
      $set: {
        blockerUserId: actor.userId || null,
        blockerCrmUserId: actor.crmUserId || null,
        blockedUserId: target.userId || null,
        blockedCrmUserId: target.crmUserId || null,
        blockedLabel: target.label || null,
      },
    },
    { upsert: true, new: true },
  );

  return {
    id: String(row!._id),
    blockedActorId: target.actorId,
    blockedUserId: target.userId || null,
    blockedCrmUserId: target.crmUserId || null,
    label: target.label || null,
  };
}

export async function unblockUser(actor: SafetyActor, targetId: string) {
  const target = await resolveTargetPerson(actor.organizationId, targetId);
  const ids = actorIdSet(actor);
  const targetIds = [target.actorId, target.userId, target.crmUserId].filter(Boolean);
  const result = await UserBlock.deleteOne({
    organizationId: actor.organizationId,
    $and: [
      {
        $or: [
          { blockerActorId: { $in: ids } },
          { blockerUserId: { $in: ids } },
          { blockerCrmUserId: { $in: ids } },
        ],
      },
      {
        $or: [
          { blockedActorId: { $in: targetIds } },
          { blockedUserId: { $in: targetIds } },
          { blockedCrmUserId: { $in: targetIds } },
        ],
      },
    ],
  });
  if (!result.deletedCount) {
    throw safetyError(404, 'That person is not blocked.', APP_SAFETY_ERROR.NOT_FOUND);
  }
  return { unblocked: true, blockedActorId: target.actorId };
}

export async function blockedIdSetForViewer(input: {
  organizationId: string;
  viewerIds: string[];
}): Promise<Set<string>> {
  const viewerIds = input.viewerIds.filter(Boolean);
  if (!viewerIds.length || !blocksReady()) return new Set();
  const rows = await UserBlock.find({
    organizationId: input.organizationId,
    $or: [
      { blockerActorId: { $in: viewerIds } },
      { blockerUserId: { $in: viewerIds } },
      { blockerCrmUserId: { $in: viewerIds } },
    ],
  }).lean();

  const blocked = new Set<string>();
  for (const row of rows) {
    for (const id of [row.blockedActorId, row.blockedUserId, row.blockedCrmUserId]) {
      if (id) blocked.add(String(id));
    }
  }
  return blocked;
}

export async function isBlockedBetween(input: {
  organizationId: string;
  aIds: string[];
  bIds: string[];
}): Promise<boolean> {
  const aIds = input.aIds.filter(Boolean);
  const bIds = input.bIds.filter(Boolean);
  if (!aIds.length || !bIds.length || !blocksReady()) return false;
  const row = await UserBlock.findOne({
    organizationId: input.organizationId,
    $or: [
      {
        $and: [
          { $or: [{ blockerActorId: { $in: aIds } }, { blockerUserId: { $in: aIds } }, { blockerCrmUserId: { $in: aIds } }] },
          { $or: [{ blockedActorId: { $in: bIds } }, { blockedUserId: { $in: bIds } }, { blockedCrmUserId: { $in: bIds } }] },
        ],
      },
      {
        $and: [
          { $or: [{ blockerActorId: { $in: bIds } }, { blockerUserId: { $in: bIds } }, { blockerCrmUserId: { $in: bIds } }] },
          { $or: [{ blockedActorId: { $in: aIds } }, { blockedUserId: { $in: aIds } }, { blockedCrmUserId: { $in: aIds } }] },
        ],
      },
    ],
  }).lean();
  return Boolean(row);
}

export async function assertDirectMessageAllowed(input: {
  organizationId: string;
  senderIds: string[];
  recipientIds: string[];
}): Promise<void> {
  if (await isBlockedBetween({
    organizationId: input.organizationId,
    aIds: input.senderIds,
    bIds: input.recipientIds,
  })) {
    throw safetyError(
      403,
      'This conversation is blocked, so the message was not delivered.',
      APP_SAFETY_ERROR.USER_BLOCKED,
    );
  }
}

export function senderIdFromMessage(message: any): string | null {
  const sender = message?.sender?._id || message?.sender || message?.senderId || message?.metadata?.customerUserId;
  return sender ? String(sender) : null;
}

export async function filterBlockedMessages<T>(input: {
  organizationId: string;
  viewerIds: string[];
  messages: T[];
  senderIdOf?: (message: T) => string | null;
}): Promise<T[]> {
  const blocked = await blockedIdSetForViewer({
    organizationId: input.organizationId,
    viewerIds: input.viewerIds,
  });
  if (!blocked.size) return input.messages;
  const senderIdOf = input.senderIdOf || ((message: T) => senderIdFromMessage(message));
  return input.messages.filter((message) => {
    const senderId = senderIdOf(message);
    return !senderId || !blocked.has(senderId);
  });
}

export async function viewerIdsForUser(userId: string, organizationId: string, email?: string): Promise<string[]> {
  const ids = [userId];
  if (email) {
    const CrmUser = (await import('../models/CrmUser.model')).default;
    const crm = await CrmUser.findOne({ email: email.toLowerCase(), organizationId }).select('_id').lean();
    if (crm?._id) ids.push(String(crm._id));
  }
  return ids;
}

export async function viewerIdsForCrm(crmUserId: string, organizationId: string, email?: string): Promise<string[]> {
  const ids = [crmUserId];
  if (email) {
    const User = (await import('../models/User.model')).default;
    const user = await User.findOne({ email: email.toLowerCase(), organizationId }).select('_id').lean();
    if (user?._id) ids.push(String(user._id));
  }
  return ids;
}
