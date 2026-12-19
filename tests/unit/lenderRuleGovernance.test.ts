import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { FM_LENDER_SEEDS } from '../../src/services/dealDesk/fmLenderRules';
import {
  approveProposedRule,
  expireRule,
  FM_NOTES_SEEDED_AT,
  FM_NOTES_SEED_REASON,
  isLenderRuleApprover,
  isRuleInForce,
  isRuleStale,
  proposeRuleChange,
  rejectProposedRule,
  seedGovernedRule,
  selectInForceRules,
  verifyRule,
} from '../../src/services/dealDesk/lenderRuleGovernance';

const actor = { id: 'approver-1', name: 'Avery Admin' };
const fm = { id: 'fm-1', name: 'Dillon Turner' };
const seededAt = new Date('2026-12-19T00:00:00.000Z');

describe('lender rule governance', () => {
  const alpine = seedGovernedRule(FM_LENDER_SEEDS.find((seed) => seed.key === 'alpine')!.rule);

  test('seeded FM rules start active, owned by nobody, and record Dec 18, 2026', () => {
    expect(alpine.status).toBe('active');
    expect(alpine.owner).toBeNull();
    expect(alpine.source).toEqual({ kind: 'fm_note', reference: 'FM notes, Dec 18, 2026' });
    expect(alpine.lastVerifiedAt).toEqual(FM_NOTES_SEEDED_AT);
    expect(alpine.lastVerifiedBy).toBeNull();
    expect(alpine.effectiveFrom).toEqual(FM_NOTES_SEEDED_AT);
    expect(alpine.history).toHaveLength(1);
    expect(alpine.history![0].action).toBe('seeded');
    expect(alpine.history![0].actorId).toBeNull();
    expect(alpine.history![0].reason).toBe(FM_NOTES_SEED_REASON);
    expect(alpine.history![0].at).toEqual(FM_NOTES_SEEDED_AT);
    expect(alpine.history![0].before).toBeNull();
    expect(isRuleInForce(alpine, seededAt)).toBe(true);
    expect(isRuleStale(alpine, seededAt, 90)).toBe(false);
  });

  test('only an active rule inside its dates is used, and a stale verification is flagged', () => {
    const proposed = proposeRuleChange({
      current: alpine,
      patch: { minScore: 700 },
      actor: fm,
      reason: 'Rep raised the minimum',
      nextVersion: 2,
      now: seededAt,
    });
    expect(proposed.status).toBe('proposed');
    expect(isRuleInForce(proposed, seededAt)).toBe(false);
    expect(selectInForceRules([{ ...alpine, lenderId: 'al' }, { ...proposed, lenderId: 'al' }], seededAt)).toHaveLength(1);

    const future = new Date('2026-12-25T00:00:00.000Z');
    const approvedLater = approveProposedRule({ current: alpine, proposed: { ...proposed, effectiveFrom: future }, actor, now: seededAt });
    expect(approvedLater.current?.status).toBe('active');
    expect(approvedLater.current?.effectiveTo).toEqual(future);
    expect(isRuleInForce(approvedLater.proposed, seededAt)).toBe(false);
    expect(isRuleInForce(approvedLater.current || null, seededAt)).toBe(true);

    const approvedNow = approveProposedRule({ current: { ...alpine, history: [...alpine.history!] }, proposed, actor, now: seededAt });
    expect(approvedNow.current?.status).toBe('expired');
    expect(approvedNow.proposed.status).toBe('active');
    expect(isRuleInForce(approvedNow.proposed, seededAt)).toBe(true);
    expect(alpine.history).toHaveLength(1);
    expect(approvedNow.proposed.history?.map((entry) => entry.action)).toEqual(['proposed', 'approved']);

    const stale = { ...approvedNow.proposed, lastVerifiedAt: new Date('2026-01-01T00:00:00.000Z') };
    expect(isRuleStale(stale, seededAt, 90)).toBe(true);
    const shown = analyzeDeal(
      {
        vehicle: { year: 2022, mileage: 20000, price: 20000, bookValue: 22000 },
        fourSquare: { salePrice: 20000, desiredTerm: 60, isFirstTimeBuyer: false, isIndirect: true },
        creditApp: { creditScore: 720, grossMonthlyIncome: 5000, consent: { granted: true } },
        documents: [],
      },
      [{ _id: 'al', name: 'Alpine', minScore: 600, maxLtv: 140, rateTiers: [{ minScore: 600, rate: 5 }], eligibilityRule: { ...stale, _id: 'rule-1' } }],
      { now: seededAt, lenderRules: true, staleDays: 90 },
    );
    expect(shown.lenderMatches[0].appliedRules?.[0]).toMatchObject({ id: 'rule-1', stale: true, source: { kind: 'fm_note' }, lastVerifiedAt: stale.lastVerifiedAt!.toISOString() });
    expect(shown.lenderMatches[0].eligibility?.info?.join(' ')).toMatch(/last verified on 2026-01-01/);
  });

  test('approval expires the old version, rejection and verification do not rewrite the rule, and approvers default to admins', () => {
    const proposal = proposeRuleChange({ current: alpine, patch: { maxTerm: 60 }, actor: fm, reason: 'Shorter term', nextVersion: 2, now: seededAt });
    const rejected = rejectProposedRule({ proposed: proposal, actor, reason: 'Not what the rep said', now: seededAt });
    expect(rejected.status).toBe('rejected');
    expect(rejected.maxTerm).toBe(60);
    expect(proposal.status).toBe('proposed');

    const verified = verifyRule({ rule: alpine, actor, now: seededAt });
    expect(verified.lastVerifiedAt).toEqual(seededAt);
    expect(verified.lastVerifiedBy).toBe(actor.id);
    expect(verified.firstTimeBuyer).toEqual(alpine.firstTimeBuyer);
    expect(verified.history?.at(-1)?.action).toBe('verified');
    expect(verified.history?.at(-1)?.before).toMatchObject({ firstTimeBuyer: alpine.firstTimeBuyer });
    expect(verified.history?.at(-1)?.after).toMatchObject({ firstTimeBuyer: alpine.firstTimeBuyer, lastVerifiedAt: seededAt.toISOString() });
    expect(alpine.history).toHaveLength(1);

    const expired = expireRule({ rule: alpine, actor, reason: 'Program ended', now: seededAt });
    expect(expired.status).toBe('expired');
    expect(isRuleInForce(expired, seededAt)).toBe(false);

    expect(isLenderRuleApprover({ id: 'a', role: 'admin' }, {})).toBe(true);
    expect(isLenderRuleApprover({ id: 'm', role: 'manager' }, {})).toBe(false);
    expect(isLenderRuleApprover({ id: 'm', role: 'manager' }, { lenderRuleApproverRoles: ['manager'] })).toBe(true);
    expect(isLenderRuleApprover({ id: 'fm-9', role: 'employee' }, { lenderRuleApproverRoles: [], lenderRuleApproverIds: ['fm-9'] })).toBe(true);
  });
});
