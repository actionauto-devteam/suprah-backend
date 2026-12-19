/**
 * Load org-saved eligibility rules and finance-manager notes onto the
 * lenders about to be ranked. When the flag is off this returns the same
 * array and does not query or seed.
 */
import { DealDeskLender, DealDeskLenderNote, DealDeskLenderRule } from '../../models/DealDeskSupport.model';
import { fmRulesToInsert } from './fmLenderRules';
import { attachEligibilityRules, lenderEligibilityEnabled, type LenderEligibilityRule, type LenderFmNote } from './lenderEligibility';
import { seedGovernedRule, selectInForceRules } from './lenderRuleGovernance';

export function toFmNoteDTO(note: any): LenderFmNote {
  return {
    id: note?._id ? String(note._id) : undefined,
    author: { id: note?.authorId ? String(note.authorId) : undefined, name: note?.authorName || '' },
    authorName: note?.authorName || '',
    text: String(note?.text || ''),
    createdAt: note?.createdAt,
    tags: Array.isArray(note?.tags) ? note.tags.filter((tag: unknown) => typeof tag === 'string' && tag.trim()).map((tag: string) => tag.trim()) : [],
  };
}

/** Insert FM defaults for lenders that exist and do not already have a rule. Safe to call again. */
export async function seedFmLenderRules(organizationId: unknown): Promise<{ seeded: number }> {
  if (!organizationId) return { seeded: 0 };
  const lenders = await DealDeskLender.find({ organizationId }).select('name').lean();
  const existing = await DealDeskLenderRule.find({ organizationId }).select('lenderId').lean();
  const rows = fmRulesToInsert(lenders, existing.map((rule) => rule.lenderId));
  if (!rows.length) return { seeded: 0 };
  try {
    await DealDeskLenderRule.insertMany(
      rows.map((row) => {
        const { lenderId, ...body } = row;
        return { ...seedGovernedRule(body), lenderId, organizationId };
      }),
      { ordered: false },
    );
  } catch (err: any) {
    const writeErrors = Array.isArray(err?.writeErrors) ? err.writeErrors : [];
    const onlyDuplicates = writeErrors.length > 0 && writeErrors.every((item: any) => Number(item?.code) === 11000);
    if (Number(err?.code) !== 11000 && !onlyDuplicates) throw err;
  }
  return { seeded: rows.length };
}

export async function attachStoredEligibilityRules<T extends { _id?: unknown }>(organizationId: unknown, lenders: T[]): Promise<Array<T & { fmNotes?: LenderFmNote[] }>> {
  if (!lenderEligibilityEnabled() || !organizationId) return lenders;
  await seedFmLenderRules(organizationId);
  const [rules, notes] = await Promise.all([
    DealDeskLenderRule.find({ organizationId, active: { $ne: false } }).lean(),
    DealDeskLenderNote.find({ organizationId }).sort({ createdAt: -1 }).lean(),
  ]);
  const notesByLender = new Map<string, LenderFmNote[]>();
  for (const note of notes) {
    const key = String(note.lenderId);
    const list = notesByLender.get(key) || [];
    list.push(toFmNoteDTO(note));
    notesByLender.set(key, list);
  }
  const inForce = selectInForceRules(rules as Array<{ lenderId?: unknown } & LenderEligibilityRule>, new Date());
  const withRules = attachEligibilityRules(lenders, inForce as Array<{ lenderId?: unknown; active?: boolean } & LenderEligibilityRule>);
  return withRules.map((lender) => ({
    ...lender,
    fmNotes: notesByLender.get(String(lender._id)) || [],
  }));
}
