/**
 * Manual stage moves the desk can make: step back, and mark signed.
 * Pure helpers so the rules can be tested without Mongo.
 */
import { ApiError } from '../../utils/ApiError';
import { CLOSED_STAGES, DEAL_STAGES, DealStage, OPEN_STAGES, STAGE_LABELS } from './constants';
import { materialFingerprint } from './autoAdvanceHolds';

const STAGE_RANK: Record<string, number> = {
  draft: 0,
  submitted: 1,
  picked_up: 2,
  processing: 3,
  needs_info: 4,
  structured: 5,
  ready_for_fi: 6,
  offered: 7,
  working: 8,
  in_fi: 9,
  signed: 10,
  funded: 11,
  cancelled: 12,
  follow_up: -1,
};

const BACK_BLOCKED = new Set<DealStage>(['draft', 'processing', 'funded', 'cancelled']);

export function stageRank(stage: string): number {
  return STAGE_RANK[stage] ?? -1;
}

export function isEarlierStage(from: string, to: string): boolean {
  return stageRank(to) >= 0 && stageRank(from) >= 0 && stageRank(to) < stageRank(from);
}

/** Previous stage: last different stage in history, otherwise the next lower open rank. */
export function previousStageOf(deal: { stage?: string; stageHistory?: Array<{ stage?: string }> }): DealStage | null {
  const from = String(deal?.stage || '');
  const history = [...(deal?.stageHistory || [])].reverse();
  for (const entry of history) {
    const stage = String(entry?.stage || '');
    if (stage && stage !== from && isEarlierStage(from, stage) && !BACK_BLOCKED.has(stage as DealStage)) {
      return stage as DealStage;
    }
  }
  const earlier = DEAL_STAGES.filter((stage) => isEarlierStage(from, stage) && !BACK_BLOCKED.has(stage) && stage !== 'draft');
  return earlier.length ? earlier[earlier.length - 1] : null;
}

export function resolveMoveBackTarget(deal: { stage?: string; stageHistory?: Array<{ stage?: string }> }, requested?: string | null): DealStage {
  const from = String(deal?.stage || '') as DealStage;
  if (!from || BACK_BLOCKED.has(from) || from === 'draft') {
    throw new ApiError(409, `This deal can't move back from ${STAGE_LABELS[from] || from || 'this stage'}.`);
  }
  const target = (requested ? String(requested) : previousStageOf(deal)) as DealStage | null;
  if (!target) throw new ApiError(409, 'This deal has no earlier stage to move back to.');
  if (!(DEAL_STAGES as readonly string[]).includes(target)) throw new ApiError(400, 'Unknown stage.');
  if (!isEarlierStage(from, target)) throw new ApiError(400, 'Pick an earlier stage.');
  if (BACK_BLOCKED.has(target) || target === 'draft') throw new ApiError(400, `Can't move back to ${STAGE_LABELS[target] || target}.`);
  return target;
}

export function canMoveDealBack(roles: { isReviewer?: boolean; isManager?: boolean; isAdmin?: boolean }): boolean {
  return !!(roles?.isReviewer || roles?.isManager || roles?.isAdmin);
}

export const DC_DEAL_NUMBER_PATTERN = /^9\d{5}$/;
export const DC_DEAL_NUMBER_MESSAGE =
  'DealersCloud deal number must be exactly 6 digits starting with 9 (for example 919674).';

export function parseDcDealNumber(raw: unknown): number {
  if (raw == null || raw === '') throw new ApiError(400, 'A DealersCloud deal number is required to mark signed.');
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new ApiError(400, 'DealersCloud deal number must be numeric.');
  if (!DC_DEAL_NUMBER_PATTERN.test(text)) throw new ApiError(400, DC_DEAL_NUMBER_MESSAGE);
  return Number(text);
}

export function canMarkSignedFromStage(stage: string): boolean {
  if (stage === 'signed' || stage === 'follow_up') return false;
  if ((CLOSED_STAGES as string[]).includes(stage) && stage !== 'signed') return false;
  return (OPEN_STAGES as string[]).includes(stage) || stage === 'draft';
}

export function manualMoveBackRecord(input: {
  from: string;
  to: string;
  reason: string;
  actor: { id?: string; name?: string };
  deal: any;
  at?: Date;
}) {
  return {
    at: input.at || new Date(),
    from: input.from,
    to: input.to,
    reason: input.reason,
    by: { id: input.actor.id, name: input.actor.name },
    materialFingerprint: materialFingerprint(input.deal),
  };
}

export function shouldClearManualMoveBack(from: string, to: string, actorId?: string | null): boolean {
  if (!actorId || actorId === 'auto') return false;
  return stageRank(to) > stageRank(from);
}
