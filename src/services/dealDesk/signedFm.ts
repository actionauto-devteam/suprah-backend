/**
 * Marking a deal Signed still needs a Finance Manager on `deal.financeManager`.
 * If none is set, the acting user is assigned when their role can be an FM.
 * Pickup and claim also fill an empty FM so reps are not stuck looking for
 * an assign control they cannot see.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import type { Actor, Roles } from './access';

export const SIGNED_REQUIRES_FM_MESSAGE = 'Assign a finance manager before marking this deal Signed.';
export const SIGNED_FM_ROLE_MESSAGE =
  'This deal has no finance manager, and your role cannot be assigned as one. Ask a finance manager or manager to take the deal, then mark it Signed.';

export function financeManagerAssigned(deal: { financeManager?: { id?: unknown; name?: unknown } | null } | null | undefined): boolean {
  const id = deal?.financeManager?.id;
  if (id == null || id === '') return false;
  return String(id).trim().length > 0;
}

export function financeManagerPerson(actor: { id: string; name: string }): { id: Types.ObjectId | string; name: string } {
  const id = /^[a-f0-9]{24}$/i.test(actor.id) ? new Types.ObjectId(actor.id) : actor.id;
  return { id, name: actor.name };
}

/** Finance Managers listed in Deal Desk settings, plus managers/admins who can already close deals. */
export function canBeFinanceManager(roles: Pick<Roles, 'isFm' | 'isManager'> | null | undefined): boolean {
  return !!(roles?.isFm || roles?.isManager);
}

export function pendingFinanceManagerAssigned(pendingSet?: Record<string, unknown> | null): boolean {
  const pending = pendingSet || {};
  if (financeManagerAssigned({ financeManager: pending.financeManager as { id?: unknown } })) return true;
  if (pending['financeManager.id']) return true;
  return false;
}

/**
 * An active Finance Manager who marks Signed on someone else's deal gets the
 * assignment and the signing credit. Managers who are not FMs do not.
 * This is a manual signing action. It does not rotate or auto-reassign deals.
 */
export function signingFinanceManagerOverride(
  deal: { financeManager?: { id?: unknown; name?: unknown } | null } | null | undefined,
  actor: { id: string; name: string } | null | undefined,
  roles: Pick<Roles, 'isFm'> | null | undefined,
): { id: Types.ObjectId | string; name: string } | null {
  if (!actor?.id || !roles?.isFm) return null;
  const current = String(deal?.financeManager?.id || '');
  if (!current || current === String(actor.id)) return null;
  return financeManagerPerson(actor);
}

/** Person to write when the deal has no FM. Never overwrites an existing assignment. */
export function financeManagerIfEmpty(
  deal: { financeManager?: { id?: unknown; name?: unknown } | null } | null | undefined,
  actor: { id: string; name: string } | null | undefined,
): { id: Types.ObjectId | string; name: string } | null {
  if (!actor?.id) return null;
  if (financeManagerAssigned(deal)) return null;
  return financeManagerPerson(actor);
}

export function assertFinanceManagerForSigned(
  deal: { financeManager?: { id?: unknown; name?: unknown } | null } | null | undefined,
  pendingSet?: Record<string, unknown> | null,
): void {
  if (financeManagerAssigned(deal)) return;
  if (pendingFinanceManagerAssigned(pendingSet)) return;
  throw new ApiError(400, SIGNED_REQUIRES_FM_MESSAGE);
}

/**
 * Signed path: keep an existing FM, otherwise assign the acting user when
 * their role can be an FM. Returns the person written into the pending set,
 * or null when the deal already has (or will have) an FM.
 */
export function ensureFinanceManagerForSigned(
  deal: { financeManager?: { id?: unknown; name?: unknown } | null } | null | undefined,
  actor: Actor | null | undefined,
  roles: Pick<Roles, 'isFm' | 'isManager'> | null | undefined,
  pendingSet?: Record<string, unknown> | null,
): { id: Types.ObjectId | string; name: string } | null {
  if (financeManagerAssigned(deal) || pendingFinanceManagerAssigned(pendingSet)) return null;
  if (actor && canBeFinanceManager(roles)) return financeManagerPerson(actor);
  if (actor && !canBeFinanceManager(roles)) throw new ApiError(400, SIGNED_FM_ROLE_MESSAGE);
  throw new ApiError(400, SIGNED_REQUIRES_FM_MESSAGE);
}
