import AiAgentCoachingRule from '../models/AiAgentCoachingRule.model';
import AiAgentDraft from '../models/AiAgentDraft.model';
import { invalidateAiCoachingCache } from './aiAgentCoaching.service';
import { strictInstructionIssues } from './aiTrainingSafetyGate';

function clip(value: unknown, max: number): string {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function coachingInstructionFromCorrection(input: {
  customerMessage: string;
  draftText: string;
  correctedText: string;
}): string {
  const customer = clip(input.customerMessage, 80);
  const draft = clip(input.draftText, 80);
  const corrected = clip(input.correctedText, 120);
  return clip(
    `When a customer says "${customer}", reply more like "${corrected}" rather than "${draft}".`,
    320,
  );
}

export async function storeShadowDraftCorrection(input: {
  organizationId: string;
  draftId: string;
  customerMessage: string;
  draftText: string;
  correctedText: string;
  actorId?: unknown;
  actorName?: string;
}): Promise<{ stored: boolean; coachingRuleId?: string; duplicate?: boolean }> {
  const correctedText = clip(input.correctedText, 1000);
  const draftText = clip(input.draftText, 1000);
  if (!correctedText || correctedText === draftText) return { stored: false };

  await AiAgentDraft.updateOne(
    { _id: input.draftId, organizationId: input.organizationId },
    {
      $set: {
        correctedText,
        correctedAt: new Date(),
        correctedBy: input.actorId || undefined,
      },
    },
  );

  const instruction = coachingInstructionFromCorrection({
    customerMessage: input.customerMessage,
    draftText,
    correctedText,
  });
  if (strictInstructionIssues(instruction).length) return { stored: true };

  const existing = await AiAgentCoachingRule.findOne({
    organizationId: input.organizationId,
    status: 'active',
    instruction,
  }).select('_id').lean();
  if (existing) return { stored: true, coachingRuleId: String((existing as any)._id), duplicate: true };

  const rule = await AiAgentCoachingRule.create({
    organizationId: input.organizationId,
    scope: 'organization',
    channel: 'all',
    instruction,
    status: 'active',
    originalAiMessageSnapshot: draftText.slice(0, 1200),
    createdBy: input.actorId,
    createdByName: input.actorName || 'Team member',
  });
  invalidateAiCoachingCache(input.organizationId);
  return { stored: true, coachingRuleId: String(rule._id) };
}
