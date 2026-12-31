/**
 * Follow Up is a parking stage: a deal can enter it from any other stage,
 * then return to the stage it came from or to any stage that stage could
 * already reach. Entering is never gated. Leaving still uses the normal gates.
 */
import { ApiError } from '../../utils/ApiError';
import { DEAL_STAGES, DealStage, STAGE_LABELS, STAGE_TRANSITIONS } from './constants';
import { canMarkSignedFromStage } from './stageMoves';

export const FOLLOW_UP_STAGE: DealStage = 'follow_up';

export function isFollowUpStage(stage: unknown): boolean {
  return String(stage || '') === FOLLOW_UP_STAGE;
}

export function isDealStage(value: unknown): value is DealStage {
  return typeof value === 'string' && (DEAL_STAGES as readonly string[]).includes(value);
}

/** Stage used for gates, edit rules, and assignment while a deal is parked. */
export function effectiveDealStage(deal: { stage?: string; followUpFromStatus?: string | null } | null | undefined): string {
  if (isFollowUpStage(deal?.stage) && deal?.followUpFromStatus) return String(deal.followUpFromStatus);
  return String(deal?.stage || '');
}

/**
 * Stages a parked deal may move to. Always includes the stage it came from,
 * plus every stage that stage could already reach (including Mark signed
 * from an open stage or draft).
 */
export function followUpExitTargets(fromStatus: string | null | undefined): DealStage[] {
  const from = String(fromStatus || '');
  if (!isDealStage(from) || from === FOLLOW_UP_STAGE) return [];
  const targets = new Set<DealStage>([from]);
  for (const next of STAGE_TRANSITIONS[from] || []) {
    if (next !== FOLLOW_UP_STAGE) targets.add(next);
  }
  if (canMarkSignedFromStage(from)) targets.add('signed');
  if (from === 'ready_for_fi') targets.add('structured');
  return [...targets];
}

export function canLeaveFollowUpTo(fromStatus: string | null | undefined, to: string): boolean {
  return followUpExitTargets(fromStatus).includes(to as DealStage);
}

export function assertCanEnterFollowUp(deal: { stage?: string; dead?: { at?: unknown } | null; duplicateOf?: { at?: unknown } | null }) {
  if (deal?.dead?.at) throw new ApiError(409, 'This deal is marked Dead. Restore it first.');
  if (deal?.duplicateOf?.at) throw new ApiError(409, 'This deal is closed as a duplicate. Reopen it first.');
  if (isFollowUpStage(deal?.stage)) throw new ApiError(409, 'This deal is already in Follow Up.');
  if (!isDealStage(deal?.stage)) throw new ApiError(409, 'This deal has no stage to park from.');
}

export function assertCanLeaveFollowUp(deal: { stage?: string; followUpFromStatus?: string | null }, to: string) {
  if (!isFollowUpStage(deal?.stage)) throw new ApiError(409, 'This deal is not in Follow Up.');
  if (!isDealStage(to) || to === FOLLOW_UP_STAGE) throw new ApiError(400, 'Pick a stage to leave Follow Up.');
  const fromStatus = deal.followUpFromStatus;
  if (!fromStatus) throw new ApiError(409, 'This Follow Up deal is missing the stage it came from.');
  if (!canLeaveFollowUpTo(fromStatus, to)) {
    throw new ApiError(
      409,
      `This deal can't move from Follow Up to "${STAGE_LABELS[to as DealStage] || to}". It can go back to "${STAGE_LABELS[fromStatus as DealStage] || fromStatus}" or to a stage that status could already reach.`,
    );
  }
}

export function followUpEnterFields(from: string, actor: { id?: string; name?: string } | null, at = new Date()) {
  return {
    followUpFromStatus: from,
    followUpAt: at,
    followUpBy: actor?.id || actor?.name ? { id: actor?.id, name: actor?.name || '' } : { name: 'System' },
  };
}

export const FOLLOW_UP_CLEAR_FIELDS = ['followUpFromStatus', 'followUpAt', 'followUpBy'] as const;
