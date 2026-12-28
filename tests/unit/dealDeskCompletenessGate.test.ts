/**
 * Intake completeness gate, owner fallback, submit override, auto-advance,
 * owner edit stages, and the one-time requeue selection.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

import {
  isDealIncomplete,
  missingNudgeText,
  submitMissing,
  missingItems,
  submitProblems,
} from '../../src/services/dealDesk/completeness';
import { decideAdvance } from '../../src/services/dealDesk/autoAdvanceDecision';
import { leadOwnerCandidateIds } from '../../src/services/dealDesk/ownerFallback';
import {
  dryRunLine,
  requeueDecision,
  staffTouchedRecently,
} from '../../src/services/dealDesk/requeueIncomplete';
import { _internal } from '../../src/controllers/dealDesk.controller';
import { DEAL_STAGES } from '../../src/services/dealDesk/constants';

const { permissionsFor } = _internal;

const named = {
  customer: { firstName: 'Dana', lastName: 'Cole', phone: '+18015550142' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
};

const financeReady = {
  ...named,
  vehicle: { stockNumber: 'H1', vin: '1HGCM82633A004352', price: 18000 },
  fourSquare: { purchaseType: 'finance', downPayment: 1000, salePrice: 18000 },
  creditApp: { creditScore: 720 },
  documents: [
    { kind: 'credit_app' },
    { kind: 'drivers_license' },
    { kind: 'proof_income' },
    { kind: 'proof_residence' },
    { kind: 'insurance' },
  ],
};

const cashReady = {
  ...named,
  vehicle: { vin: '1HGCM82633A004352', price: 9000 },
  fourSquare: { purchaseType: 'cash', salePrice: 9000 },
};

const rep = { id: '64b000000000000000000003', name: 'Sam Sales' };
const other = { id: '64b000000000000000000009', name: 'Other Rep' };
const roles = (over: Partial<{ isAdmin: boolean; isManager: boolean; isReviewer: boolean; isFm: boolean }> = {}) => {
  const r = { isAdmin: false, isManager: false, isReviewer: false, isFm: false, ...over };
  return { ...r, isStaff: r.isManager || r.isReviewer || r.isFm };
};
const dealAt = (stage: string, extra: Record<string, unknown> = {}) => ({
  stage,
  salesperson: { id: rep.id, name: rep.name },
  createdBy: { id: rep.id, name: rep.name },
  fourSquare: { purchaseType: 'finance' },
  ...extra,
});

describe('completeness gate', () => {
  test('a complete cash deal can enter Submitted', () => {
    expect(submitProblems(cashReady)).toEqual([]);
    expect(isDealIncomplete(cashReady)).toBe(false);
  });

  test('a cash deal still needs a cash amount and a stock number or VIN', () => {
    expect(submitProblems({ ...named, fourSquare: { purchaseType: 'cash' }, vehicle: {} })).toEqual(
      expect.arrayContaining(['Stock number or VIN', 'Cash amount']),
    );
  });

  test('a complete finance deal can enter Submitted', () => {
    expect(submitProblems(financeReady)).toEqual([]);
    expect(isDealIncomplete(financeReady)).toBe(false);
  });

  test('a finance deal needs down payment, credit app, and score or tier', () => {
    const thin = { ...named, vehicle: { stockNumber: 'H1' }, fourSquare: { purchaseType: 'finance' }, creditApp: {}, documents: [] };
    expect(submitMissing(thin).map((item) => item.code)).toEqual(
      expect.arrayContaining(['down_payment', 'credit_app', 'credit_score']),
    );
    expect(submitProblems({ ...thin, fourSquare: { purchaseType: 'finance', downPayment: 0 }, creditApp: { creditTier: 'Near prime' }, documents: [{ kind: 'credit_app' }] })).toEqual([]);
  });

  test('a DealersCloud credit app counts as a credit app on file', () => {
    const deal = {
      ...financeReady,
      source: 'dealerscloud',
      documents: [],
    };
    expect(submitMissing(deal).map((item) => item.code)).not.toContain('credit_app');
  });

  test('a DealersCloud source with blank credit fields does not tighten the submit gate', () => {
    const deal = {
      ...named,
      source: 'dealerscloud',
      vehicle: { stockNumber: 'H1' },
      fourSquare: { purchaseType: 'finance', downPayment: 0 },
      creditApp: { creditScore: 720 },
      documents: [],
    };
    expect(submitMissing(deal).map((item) => item.code)).not.toContain('credit_app');
    expect(submitProblems(deal)).toEqual([]);
  });

  test('a trade needs identity and payoff or no payoff', () => {
    const withTrade = { ...financeReady, tradeIn: { present: true, make: 'Ford' } };
    expect(submitMissing(withTrade).map((item) => item.code)).toEqual(
      expect.arrayContaining(['trade_vehicle', 'trade_payoff']),
    );
    expect(submitProblems({
      ...financeReady,
      tradeIn: { present: true, year: 2014, make: 'Ford', model: 'Focus', noPayoff: true },
    })).toEqual([]);
    expect(submitProblems({
      ...financeReady,
      tradeIn: { present: true, vin: '1HGCM82633A004352', payoff: 0 },
    })).toEqual([]);
  });

  test('missing items are machine-readable with human labels', () => {
    const missing = submitMissing({ ...named, vehicle: {}, fourSquare: {}, documents: [] });
    expect(missing[0]).toEqual(expect.objectContaining({ code: expect.any(String), label: expect.any(String) }));
    expect(missingNudgeText({ ...named, vehicle: {}, fourSquare: {} })).toMatch(/^Missing: /);
  });
});

describe('owner fallback field names', () => {
  test('uses assignedTo as the sales rep, then onlineRep; there is no salesRep lead field required', () => {
    expect(leadOwnerCandidateIds({ assignedTo: '64b000000000000000000001', onlineRep: '64b000000000000000000002' })).toEqual([
      '64b000000000000000000001',
      '64b000000000000000000002',
    ]);
    expect(leadOwnerCandidateIds({ onlineRep: '64b000000000000000000002' })).toEqual(['64b000000000000000000002']);
    expect(leadOwnerCandidateIds({})).toEqual([]);
  });
});

describe('auto-advance and later stages', () => {
  test('auto-advance does not move an incomplete Submitted deal to In review', () => {
    const thin = { ...named, stage: 'submitted', vehicle: { stockNumber: 'H1' }, fourSquare: { purchaseType: 'finance' }, documents: [] };
    const decision = decideAdvance(thin);
    expect(decision.action).toBe('wait');
    expect(decision.to).toBeUndefined();
    expect(decision.blockers.map((item) => item.code)).toEqual(expect.arrayContaining(['down_payment', 'credit_score']));
  });

  test('a complete Submitted deal can still auto-advance', () => {
    expect(decideAdvance({ ...financeReady, stage: 'submitted' })).toMatchObject({ action: 'move', to: 'picked_up' });
  });

  test('deals already past Submitted are not judged by the submit wait at In review', () => {
    const later = { ...financeReady, stage: 'picked_up', documents: [{ kind: 'credit_app' }, { kind: 'drivers_license' }], creditApp: { creditScore: 720, grossMonthlyIncome: 5000, consent: { granted: true } } };
    const decision = decideAdvance(later);
    expect(decision.action).not.toBe('move');
    expect(['run_builder', 'wait']).toContain(decision.action);
  });
});

describe('owner edit access by stage', () => {
  const ownerOpen = ['draft', 'needs_info', 'submitted', 'picked_up', 'processing', 'structured', 'ready_for_fi', 'offered', 'working'];
  const ownerClosed = ['in_fi', 'signed', 'funded', 'cancelled', 'follow_up'];

  test.each(ownerOpen)('the owner can edit at %s', (stage) => {
    expect(permissionsFor(dealAt(stage), rep, roles()).edit).toBe(true);
    expect(permissionsFor(dealAt(stage), rep, roles()).uploadDocs).toBe(true);
  });

  test.each(ownerClosed)('the owner cannot edit at %s', (stage) => {
    expect(permissionsFor(dealAt(stage), rep, roles()).edit).toBe(false);
  });

  test('another salesperson cannot edit someone else\'s deal after pickup', () => {
    expect(permissionsFor(dealAt('picked_up'), other, roles()).edit).toBe(false);
    expect(permissionsFor(dealAt('working'), other, roles()).edit).toBe(false);
  });

  test('desk staff can still edit after pickup, and In F&I stays staff or FM', () => {
    expect(permissionsFor(dealAt('picked_up'), other, roles({ isReviewer: true })).edit).toBe(true);
    expect(permissionsFor(dealAt('in_fi', { financeManager: { id: 'fm1' } }), rep, roles()).edit).toBe(false);
    expect(permissionsFor(dealAt('in_fi'), other, roles({ isStaff: true, isReviewer: true })).edit).toBe(true);
  });

  test('a dead deal stays frozen for the owner', () => {
    expect(permissionsFor(dealAt('picked_up', { dead: { at: new Date() } }), rep, roles()).edit).toBe(false);
  });

  test('every stage boundary is covered', () => {
    expect([...ownerOpen, ...ownerClosed].sort()).toEqual([...DEAL_STAGES].sort());
  });
});

describe('requeue selection', () => {
  const staffIds = new Set(['desk1', 'fm1']);
  const incomplete = {
    ...financeReady,
    dealNumber: 44,
    stage: 'submitted',
    fourSquare: { purchaseType: 'finance' },
    creditApp: {},
    documents: [],
    customer: { firstName: 'Dana', lastName: 'Cole', phone: '1' },
  };

  test('selects incomplete Submitted deals and skips later closed stages', () => {
    expect(requeueDecision(incomplete, { staffIds }).include).toBe(true);
    expect(requeueDecision({ ...incomplete, stage: 'picked_up' }, { staffIds }).include).toBe(true);
    expect(requeueDecision({ ...incomplete, stage: 'in_fi' }, { staffIds })).toMatchObject({ include: false, reason: 'excluded_stage' });
    expect(requeueDecision({ ...incomplete, stage: 'signed' }, { staffIds }).include).toBe(false);
    expect(requeueDecision({ ...incomplete, stage: 'follow_up' }, { staffIds })).toMatchObject({ include: false, reason: 'excluded_stage' });
    expect(requeueDecision({ ...incomplete, stage: 'funded' }, { staffIds }).include).toBe(false);
    expect(requeueDecision({ ...incomplete, stage: 'cancelled' }, { staffIds }).include).toBe(false);
    expect(requeueDecision({ ...incomplete, dead: { at: new Date() } }, { staffIds })).toMatchObject({ include: false, reason: 'dead' });
    expect(requeueDecision({ ...financeReady, stage: 'submitted' }, { staffIds })).toMatchObject({ include: false, reason: 'complete' });
  });

  test('skips a deal an FM or desk user touched in the last 24 hours', () => {
    const now = Date.now();
    expect(staffTouchedRecently(incomplete, staffIds, [{ actorId: 'fm1', createdAt: new Date(now - 60_000) }], now)).toBe(true);
    expect(requeueDecision(incomplete, { staffIds, events: [{ actorId: 'desk1', createdAt: new Date() }] }).reason).toBe('staff_touched_recently');
    expect(requeueDecision(incomplete, { staffIds, events: [{ actorId: 'sp', createdAt: new Date() }] }).include).toBe(true);
  });

  test('dry-run lines use the deal number, first name, stage, owner, and missing list', () => {
    const line = dryRunLine(incomplete, 'Sam Sales', [{ label: 'Down payment' }, { label: 'Credit score or tier' }]);
    expect(line).toContain('#44');
    expect(line).toContain('Dana');
    expect(line).not.toContain('Cole');
    expect(line).toContain('submitted');
    expect(line).toContain('Sam Sales');
    expect(line).toContain('Missing: Down payment, Credit score or tier');
  });
});

describe('submit gate by deal type', () => {
  const FLAG = 'DEAL_DESK_PURCHASE_CONTRACT';
  afterEach(() => {
    delete process.env[FLAG];
  });
  const bare = {
    ...named,
    vehicle: { stockNumber: 'H1', price: 16000 },
    creditApp: {},
    documents: [],
  };

  test('a cash deal submits without a credit app, score, lender, or down payment', () => {
    const deal = { ...bare, fourSquare: { purchaseType: 'cash', salePrice: 16000 } };
    expect(submitProblems(deal)).toEqual([]);
  });

  test.each(['true', 'false'])('a purchase contract submits without a credit app or score (flag %s)', (flag) => {
    process.env[FLAG] = flag;
    const deal = { ...bare, fourSquare: { purchaseType: 'purchase_contract', salePrice: 16000, downPayment: 500 } };
    const codes = submitMissing(deal).map((item) => item.code);
    expect(codes).not.toContain('credit_app');
    expect(codes).not.toContain('credit_score');
    expect(submitProblems(deal)).toEqual([]);
  });

  test('a purchase contract still needs its down payment, and rate, term, and payment do not block submit', () => {
    const deal = { ...bare, fourSquare: { purchaseType: 'purchase_contract', salePrice: 16000 } };
    expect(submitProblems(deal)).toEqual(['Down payment']);
  });

  test('with the flag off, a purchase contract keeps the finance F&I packet', () => {
    process.env[FLAG] = 'false';
    const deal = { ...bare, fourSquare: { purchaseType: 'purchase_contract', salePrice: 16000, downPayment: 500 } };
    const fi = missingItems(deal).filter((item) => item.blocksFi).map((item) => item.code);
    expect(fi).toEqual(expect.arrayContaining(['credit_app']));
  });

  test('a finance deal still needs down payment, credit app, and score or tier', () => {
    const deal = { ...bare, fourSquare: { purchaseType: 'finance', salePrice: 16000 } };
    expect(submitMissing(deal).map((item) => item.code)).toEqual(
      expect.arrayContaining(['down_payment', 'credit_app', 'credit_score']),
    );
  });
});
