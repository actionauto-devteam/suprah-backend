import AiAgentCoachingRule from '../models/AiAgentCoachingRule.model';
import { moneyFigures, sameMoneyFigures } from '../utils/aiMoneyAmounts';

const MAX_COACHING_CANDIDATES = 50;
const MAX_RULE_LENGTH = 320;
const MAX_TOTAL_LENGTH = 6000;
const COACHING_TTL_MS = parseInt(process.env.AI_SALES_REP_COACHING_TTL_MS || '5000', 10);
const coachingCache = new Map<string, { expiresAt: number; value: { notes: string[]; ids: string[]; rules: AiCoachingCandidate[] } }>();

export function invalidateAiCoachingCache(organizationId?: string): void {
  if (!organizationId) {
    coachingCache.clear();
    return;
  }
  for (const key of coachingCache.keys()) {
    if (key.startsWith(`${organizationId}:`)) coachingCache.delete(key);
  }
}

export interface AiCoachingCandidate {
  id: string;
  instruction: string;
  approvedAmounts?: string[];
  createdAt?: Date;
  updatedAt?: Date;
}

const cleanInstruction = (value: unknown) =>
  String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_RULE_LENGTH);

export async function getRelevantAiCoaching(input: {
  organizationId: string;
  channel: 'sms' | 'webchat';
}): Promise<{ notes: string[]; ids: string[]; rules: AiCoachingCandidate[] }> {
  const cacheKey = `${input.organizationId}:${input.channel}`;
  const cached = coachingCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const rules = await AiAgentCoachingRule.find({
    organizationId: input.organizationId,
    status: 'active',
    channel: { $in: ['all', input.channel] },
  })
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(MAX_COACHING_CANDIDATES)
    .select('_id instruction amountApproval createdAt updatedAt')
    .lean();

  const notes: string[] = [];
  const ids: string[] = [];
  const candidates: AiCoachingCandidate[] = [];
  let total = 0;

  for (const rule of rules) {
    const note = cleanInstruction(rule.instruction);
    if (!note) continue;
    if (total + note.length > MAX_TOTAL_LENGTH) break;
    const amounts = moneyFigures(String(rule.instruction || ''));
    notes.push(note);
    ids.push(String(rule._id));
    candidates.push({
      id: String(rule._id),
      instruction: note,
      ...(sameMoneyFigures(rule.amountApproval?.amounts, amounts) ? { approvedAmounts: amounts } : {}),
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
    });
    total += note.length;
  }

  const value = { notes, ids, rules: candidates };
  coachingCache.set(cacheKey, { expiresAt: Date.now() + COACHING_TTL_MS, value });
  return value;
}

export async function markAiCoachingUsed(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await AiAgentCoachingRule.updateMany(
    { _id: { $in: ids } },
    { $inc: { usageCount: 1 }, $set: { lastUsedAt: new Date() } },
  ).catch(() => undefined);
}
