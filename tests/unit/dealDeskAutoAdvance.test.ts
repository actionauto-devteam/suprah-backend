/**
 * Auto-advance and alternative structures. Pure decisions, with the Deal
 * Builder and notifications injected so nothing here touches Mongo or SMS.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

import express from 'express';
import request from 'supertest';
import { analyzeDeal, hasBlockingFlags } from '../../src/services/dealDesk/analysis';
import {
  alternativesChanged,
  alternativesNotice,
  buildAlternatives,
  downToReachAmount,
  fingerprintOptions,
} from '../../src/services/dealDesk/alternatives';
import {
  alternativeRecipients,
  autoAdvanceNote,
  autoAdvanceStatus,
  dealLink,
  decideAdvance,
  deliverSigningDraft,
  draftSigningText,
  isAutoForward,
  makeAutoHistory,
  pickAutoLender,
  lenderDoesntQualify,
  readyMessage,
  readyRecipients,
  shouldSkipBuilder,
  structureFingerprint,
  builderFailureLabel,
} from '../../src/services/dealDesk/autoAdvanceDecision';
import { runAutoAdvanceLoop } from '../../src/services/dealDesk/autoAdvanceRun';
import { missingItems } from '../../src/services/dealDesk/completeness';
import { AUTO_ADVANCE_SWEEP_MS } from '../../src/services/dealDesk/constants';
import { alternativesEnabled, autoAdvanceEnabled, autoAdvanceMinReadiness, autoSigningTextEnabled } from '../../src/services/dealDesk/flags';
import { toDealSummary } from '../../src/services/dealDesk/serialize';
import dealDeskRouter from '../../src/routes/dealDesk.routes';

const FLAGS = ['DEAL_DESK_AUTO_ADVANCE', 'DEAL_DESK_AUTO_ADVANCE_MIN_READINESS', 'DEAL_DESK_AUTO_SIGNING_TEXT', 'DEAL_DESK_ALTERNATIVES', 'DEAL_DESK_PURCHASE_CONTRACT'];

afterEach(() => {
  for (const name of FLAGS) delete process.env[name];
});

const named = {
  customer: { firstName: 'Dana', lastName: 'Cole', phone: '8015550142', dob: new Date('1990-04-02'), email: 'dana@example.com' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
};

const financePacket = {
  ...named,
  vehicle: { year: 2020, make: 'Honda', model: 'Civic', stockNumber: 'H1', price: 18000, bookValue: 17000 },
  fourSquare: { salePrice: 18000, purchaseType: 'finance', downPayment: 1000, desiredTerm: 72 },
  creditApp: { grossMonthlyIncome: 5000, consent: { granted: true }, creditScore: 720, creditScoreSource: 'bureau' },
  documents: [
    { kind: 'credit_app' },
    { kind: 'drivers_license' },
    { kind: 'proof_income' },
    { kind: 'proof_residence' },
    { kind: 'insurance' },
  ],
  analysis: { readiness: 92, amountFinanced: 17500, estRate: 6.9, estTerm: 72, estPayment: 290, ltv: 103 },
  lenderMatches: [{ lenderId: 'len1', name: 'Credit Union A', fit: 'strong', score: 80, rate: 6.9, term: 72, payment: 290 }],
};

describe('flags', () => {
  test('auto-advance and alternatives default on, and the signing text defaults off', () => {
    expect(autoAdvanceEnabled()).toBe(true);
    expect(alternativesEnabled()).toBe(true);
    expect(autoSigningTextEnabled()).toBe(false);
    expect(autoAdvanceMinReadiness()).toBe(85);
    process.env.DEAL_DESK_AUTO_ADVANCE = 'off';
    process.env.DEAL_DESK_ALTERNATIVES = '0';
    process.env.DEAL_DESK_AUTO_SIGNING_TEXT = 'yes';
    process.env.DEAL_DESK_AUTO_ADVANCE_MIN_READINESS = '90';
    expect(autoAdvanceEnabled()).toBe(false);
    expect(alternativesEnabled()).toBe(false);
    expect(autoSigningTextEnabled()).toBe(true);
    expect(autoAdvanceMinReadiness()).toBe(90);
  });

  test('a bad readiness value falls back to 85', () => {
    process.env.DEAL_DESK_AUTO_ADVANCE_MIN_READINESS = 'nope';
    expect(autoAdvanceMinReadiness()).toBe(85);
  });
});

describe('cash deals and purchase contracts', () => {
  test('cash deals do not block on credit authorization or gross monthly income', () => {
    const cash: any = {
      ...named,
      vehicle: { vin: '1HGCM82633A004352', stockNumber: 'C1', price: 9000, bookValue: 8500 },
      fourSquare: { purchaseType: 'cash', salePrice: 9000, downPayment: 9000, taxRate: 0, docFee: 0 },
      creditApp: { ssnLast4: '6789' },
      documents: [],
    };
    const codes = missingItems(cash).map((item) => item.code);
    expect(codes).not.toContain('credit_authorization');
    expect(codes).not.toContain('gross_monthly_income');
    expect(codes).not.toContain('credit_app');
    expect(codes).toEqual(expect.arrayContaining(['payment_method', 'drivers_license']));

    const analysis = analyzeDeal(cash, [
      { _id: 'a', name: 'Credit Union A', minScore: 600, maxLtv: 120, rateTiers: [{ minScore: 600, rate: 7 }] },
    ] as any);
    const flagCodes = analysis.flags.map((flag) => flag.code);
    for (const code of ['no_consent', 'no_income', 'no_score', 'missing_credit_app', 'no_lender', 'no_book']) {
      expect(flagCodes).not.toContain(code);
    }
    expect(analysis.lenderMatches).toEqual([]);
    expect(analysis.estPayment).toBeUndefined();
    expect(hasBlockingFlags(analysis.flags)).toBe(false);
  });

  test('a purchase contract still requires income and a license, and not a credit app', () => {
    const deal: any = {
      ...named,
      vehicle: { year: 2018, make: 'Kia', model: 'Soul', stockNumber: 'K1', price: 12000 },
      fourSquare: { purchaseType: 'purchase_contract', salePrice: 12000, rate: 12, term: 48, monthlyPayment: 280 },
      creditApp: {},
      documents: [],
    };
    const codes = missingItems(deal).map((item) => item.code);
    expect(codes).toEqual(expect.arrayContaining(['gross_monthly_income', 'drivers_license']));
    expect(codes).not.toContain('credit_authorization');
    expect(codes).not.toContain('credit_app');
    const analysis = analyzeDeal(deal, [], { now: new Date('2026-12-01') });
    expect(analysis.flags.map((flag) => flag.code)).toContain('no_income');
    expect(analysis.flags.map((flag) => flag.code)).not.toContain('no_consent');
    expect(analysis.flags.map((flag) => flag.code)).not.toContain('missing_credit_app');
  });
});

describe('stage decisions', () => {
  test('waiting pickup moves to in review only when intake is complete', () => {
    const thin = { stage: 'submitted', customer: { firstName: 'Dana' }, vehicle: {}, fourSquare: {}, documents: [] };
    expect(decideAdvance(thin).action).toBe('wait');
    expect(decideAdvance(thin).blockers.map((item) => item.code)).toEqual(expect.arrayContaining(['customer_name', 'customer_contact', 'salesperson']));

    const ready = { ...financePacket, stage: 'submitted', analysis: undefined, lenderMatches: [] };
    const decision = decideAdvance(ready);
    expect(decision).toMatchObject({ action: 'move', to: 'picked_up' });
    expect(isAutoForward('submitted', 'picked_up')).toBe(true);
  });

  test('in review runs the Deal Builder instead of skipping to structured', () => {
    const deal = { ...financePacket, stage: 'picked_up' };
    expect(decideAdvance(deal)).toMatchObject({ action: 'run_builder' });
    expect(isAutoForward('picked_up', 'structured')).toBe(false);
    expect(isAutoForward('picked_up', 'ready_for_fi')).toBe(false);
  });

  test('in review waits when the packet cannot pass the F&I gate and nothing was uploaded', () => {
    const deal = { ...named, stage: 'picked_up', vehicle: {}, fourSquare: { purchaseType: 'finance' }, creditApp: {}, documents: [] };
    const decision = decideAdvance(deal);
    expect(decision.action).toBe('wait');
    expect(decision.blockers.map((item) => item.label)).toEqual(expect.arrayContaining(['Vehicle', 'Sale price', 'Gross monthly income']));
    expect(decision.blockers.some((item) => /needs a change before it can structure/i.test(item.label))).toBe(false);
  });

  test('a priced finance deal that is still missing packet items names those items', () => {
    const deal = {
      ...named,
      stage: 'picked_up',
      vehicle: { year: 2020, make: 'Honda', model: 'Civic', stockNumber: 'L375', price: '$18,000' },
      fourSquare: { purchaseType: 'finance', salePrice: '$18,000', downPayment: '1,000' },
      creditApp: { grossMonthlyIncome: '5,000' },
      documents: [{ kind: 'drivers_license', name: 'dl.pdf' }],
      analysis: { computedAt: new Date(), readiness: 40, amountFinanced: 17500 },
      autoAdvance: { builderResult: 'failed', builderFingerprint: 'stale', builderError: 'This deal can\'t move to Structured until these are complete: Credit authorization.' },
    };
    const decision = decideAdvance(deal);
    expect(decision.action).toBe('wait');
    const labels = decision.blockers.map((item) => item.label);
    expect(labels).toEqual(expect.arrayContaining(['Credit authorization', 'Credit application']));
    expect(labels).not.toContain('Gross monthly income');
    expect(labels).not.toContain('Sale price');
    expect(labels.some((label) => /needs a change before it can structure/i.test(label))).toBe(false);
    expect(autoAdvanceStatus(deal).label).toMatch(/Credit authorization/);
  });

  test('a previous builder crash without a stored reason does not lock a complete deal', () => {
    const deal = {
      ...financePacket,
      stage: 'picked_up',
      autoAdvance: { builderResult: 'failed', builderFingerprint: 'whatever-was-saved' },
    };
    expect(decideAdvance(deal)).toMatchObject({ action: 'run_builder' });
  });

  test('a stored builder error is shown, and only while the worksheet is unchanged', () => {
    const deal = {
      ...financePacket,
      stage: 'picked_up',
      autoAdvance: {
        builderResult: 'failed',
        builderError: 'Cast to ObjectId failed for value "len1" at path "lenderId"',
      },
    };
    deal.autoAdvance.builderFingerprint = structureFingerprint(deal);
    const decision = decideAdvance(deal);
    expect(decision.action).toBe('wait');
    expect(decision.blockers[0].label).toBe(builderFailureLabel(deal));
    expect(decision.blockers[0].label).toMatch(/ObjectId/);
    expect(decision.blockers[0].label).not.toMatch(/needs a change before it can structure/);

    const changed = { ...deal, fourSquare: { ...deal.fourSquare, salePrice: 19000 }, autoAdvance: { ...deal.autoAdvance } };
    expect(decideAdvance(changed)).toMatchObject({ action: 'run_builder' });
  });

  test('structured selects the top eligible lender, then can move to ready for F&I', () => {
    const deal = { ...financePacket, stage: 'structured' };
    const first = decideAdvance(deal);
    expect(first.action).toBe('select_lender');
    expect(first.lender.name).toBe('Credit Union A');

    const chosen = { ...deal, selectedLender: { ...deal.lenderMatches[0], lenderId: 'len1' } };
    const second = decideAdvance(chosen);
    expect(second).toMatchObject({ action: 'move', to: 'ready_for_fi' });
    expect(second.blockers).toEqual([]);
  });

  test('a financed deal with documents still runs the builder when gross monthly income is missing', () => {
    const deal = {
      ...financePacket,
      stage: 'picked_up',
      creditApp: { ...financePacket.creditApp, grossMonthlyIncome: undefined },
      analysis: undefined,
      lenderMatches: [],
    };
    expect(decideAdvance(deal)).toMatchObject({ action: 'run_builder' });
  });

  test('after the builder prices a financed deal, missing income stays a needed item', () => {
    const deal = {
      ...financePacket,
      stage: 'picked_up',
      creditApp: { ...financePacket.creditApp, grossMonthlyIncome: undefined },
      analysis: { ...financePacket.analysis, computedAt: new Date() },
    };
    const decision = decideAdvance(deal);
    expect(decision.action).toBe('wait');
    expect(decision.blockers.map((item) => item.code)).toContain('gross_monthly_income');
    expect(decision.blockers.map((item) => item.label)).toContain('Gross monthly income');
    expect(autoAdvanceStatus(deal).label).toMatch(/Gross monthly income/);
    expect(autoAdvanceStatus(deal).label).not.toMatch(/needs a change/);
  });

  test('a stuck gate failure with unchanged data re-runs the builder instead of asking for a change', () => {
    const deal = {
      ...financePacket,
      stage: 'picked_up',
      creditApp: { ...financePacket.creditApp, grossMonthlyIncome: undefined },
      analysis: undefined,
      lenderMatches: [],
      autoAdvance: {
        builderResult: 'failed',
        builderFingerprint: undefined as string | undefined,
      },
    };
    deal.autoAdvance.builderFingerprint = structureFingerprint(deal);
    expect(shouldSkipBuilder(deal)).toBe(false);
    expect(decideAdvance(deal)).toMatchObject({ action: 'run_builder' });
    expect(autoAdvanceStatus(deal).label).not.toMatch(/needs a change/);
  });

  test('a real builder exception stays failed and names the error', () => {
    const deal = {
      ...financePacket,
      stage: 'picked_up',
      autoAdvance: {
        builderResult: 'failed',
        builderFingerprint: undefined as string | undefined,
        builderError: 'Lender matrix timed out',
      },
    };
    deal.autoAdvance.builderFingerprint = structureFingerprint(deal);
    expect(shouldSkipBuilder(deal)).toBe(true);
    const decision = decideAdvance(deal);
    expect(decision.action).toBe('wait');
    expect(decision.blockers[0].label).toBe('Deal Builder stopped: Lender matrix timed out');
    expect(autoAdvanceStatus(deal).waitingOn[0]).toBe('Deal Builder stopped: Lender matrix timed out');
  });

  test('missing income still blocks Ready for F&I after the deal is structured', () => {
    const deal = {
      ...financePacket,
      stage: 'structured',
      selectedLender: financePacket.lenderMatches[0],
      creditApp: { ...financePacket.creditApp, grossMonthlyIncome: undefined },
    };
    const decision = decideAdvance(deal);
    expect(decision.action).toBe('wait');
    expect(decision.blockers.map((item) => item.code)).toContain('gross_monthly_income');
  });

  test('a cash deal waiting on a payment method does not re-run the builder after totals are in', () => {
    const cash = {
      ...named,
      stage: 'picked_up',
      vehicle: { year: 2016, make: 'Toyota', model: 'Camry', stockNumber: 'C9', price: 9000 },
      fourSquare: { purchaseType: 'cash', salePrice: 9000 },
      creditApp: {},
      documents: [{ kind: 'drivers_license' }],
      analysis: { computedAt: new Date(), readiness: 94, amountFinanced: 0 },
      lenderMatches: [],
    };
    const decision = decideAdvance(cash);
    expect(decision.action).toBe('wait');
    expect(decision.blockers.map((item) => item.code)).toContain('payment_method');
    expect(decision.blockers.some((item) => /payment method/i.test(item.label))).toBe(true);
    expect(autoAdvanceStatus(cash).label).toMatch(/payment method/i);
  });

  test('a cash deal can reach ready for F&I without a lender, rate, term, or payment', () => {
    const cash = {
      ...named,
      stage: 'structured',
      vehicle: { year: 2016, make: 'Toyota', model: 'Camry', stockNumber: 'C9', price: 9000 },
      fourSquare: { purchaseType: 'cash', salePrice: 9000, downPaymentMethod: 'cashiers_check' },
      creditApp: {},
      documents: [{ kind: 'drivers_license' }, { kind: 'proof_residence' }, { kind: 'insurance' }],
      analysis: { readiness: 94, amountFinanced: 0 },
      lenderMatches: [],
    };
    expect(decideAdvance(cash)).toMatchObject({ action: 'move', to: 'ready_for_fi' });
  });

  test('readiness under the threshold, a missing lender, and a paused deal do not move', () => {
    const low = { ...financePacket, stage: 'structured', selectedLender: financePacket.lenderMatches[0], analysis: { ...financePacket.analysis, readiness: 70 } };
    expect(decideAdvance(low).action).toBe('wait');
    expect(decideAdvance(low).blockers.map((item) => item.code)).toContain('readiness');

    const noLender = { ...financePacket, stage: 'structured', lenderMatches: [{ name: 'Nope', fit: 'fail', score: 0, reasons: ['Score'] }] };
    expect(decideAdvance(noLender).action).toBe('wait');
    expect(decideAdvance(noLender).blockers.map((item) => item.code)).toContain('lender');

    const paused = { ...financePacket, stage: 'submitted', autoAdvance: { paused: true } };
    expect(decideAdvance(paused)).toMatchObject({ action: 'stop', status: 'paused' });
  });

  test('nothing moves backward or past ready for F&I', () => {
    expect(isAutoForward('ready_for_fi', 'structured')).toBe(false);
    expect(isAutoForward('picked_up', 'submitted')).toBe(false);
    expect(isAutoForward('structured', 'in_fi')).toBe(false);
    expect(isAutoForward('submitted', 'structured')).toBe(false);
    expect(isAutoForward('submitted', 'ready_for_fi')).toBe(false);
    expect(isAutoForward('structured', 'ready_for_fi')).toBe(true);

    expect(decideAdvance({ ...financePacket, stage: 'ready_for_fi', selectedLender: financePacket.lenderMatches[0] }).action).toBe('stop');
    expect(decideAdvance({ ...financePacket, stage: 'in_fi', selectedLender: financePacket.lenderMatches[0] }).action).toBe('stop');
    expect(decideAdvance({ ...financePacket, stage: 'signed' }).to).toBeUndefined();
    expect(decideAdvance({ ...financePacket, stage: 'processing' }).status).toBe('advancing');
  });

  test('a lender in doesntQualify is never selected or used to reach Ready for F&I', () => {
    const blocked = {
      lenderId: 'bad',
      name: 'Blocked CU',
      fit: 'strong',
      score: 90,
      rate: 5.9,
      term: 72,
      payment: 250,
      eligibility: { status: 'ineligible', reasons: ['Utah only'] },
    };
    const open = { lenderId: 'ok', name: 'Open Bank', fit: 'good', score: 40, rate: 8.9, term: 72, payment: 310 };
    expect(pickAutoLender([blocked, open], [blocked]).name).toBe('Open Bank');
    expect(pickAutoLender([blocked], [blocked])).toBeNull();

    const deal = {
      ...financePacket,
      stage: 'structured',
      lenderMatches: [open],
      doesntQualify: [blocked],
      selectedLender: blocked,
    };
    const decision = decideAdvance(deal);
    expect(decision.action).toBe('select_lender');
    expect(decision.lender.name).toBe('Open Bank');
    expect(decision.lender.name).not.toBe('Blocked CU');
  });

  test('the lender extension prefers the most backend room and otherwise keeps matrix order', () => {
    const matches = [
      { name: 'First', fit: 'strong', backendRoom: 0 },
      { name: 'Second', fit: 'good', backendRoom: 0 },
      { name: 'Fail', fit: 'fail', backendRoom: 9999 },
    ];
    expect(pickAutoLender(matches).name).toBe('First');
    expect(pickAutoLender([{ name: 'Tight', fit: 'strong', backendRoom: 100 }, { name: 'Room', fit: 'good', backendRoom: 800 }]).name).toBe('Room');
  });
});

describe('one run', () => {
  function harness(start: any) {
    const moves: any[] = [];
    const calls = { builder: 0, notify: 0, draft: 0, send: 0 };
    let current = start;
    const deps = {
      enabled: () => autoAdvanceEnabled(),
      minReadiness: () => autoAdvanceMinReadiness(),
      move: async (deal: any, to: string, entry: any, note: string) => {
        moves.push({ from: deal.stage, to, entry, note });
        current = { ...deal, stage: to, autoAdvance: { ...(deal.autoAdvance || {}), history: [...(deal.autoAdvance?.history || []), entry] } };
        return current;
      },
      selectLender: async (deal: any, lender: any) => {
        current = { ...deal, selectedLender: lender };
        return current;
      },
      runBuilder: async () => {
        calls.builder += 1;
      },
      notifyReady: async () => {
        calls.notify += 1;
      },
      draftSigning: async (deal: any) => {
        calls.draft += 1;
        await deliverSigningDraft(deal, {
          save: async () => undefined,
          send: async () => {
            calls.send += 1;
          },
        });
      },
      saveStatus: async () => undefined,
    };
    return { deps, moves, calls, current: () => current };
  }

  test('a submitted deal goes to in review and starts the Deal Builder, and does not skip ahead', async () => {
    const { deps, moves, calls } = harness({ ...financePacket, stage: 'submitted' });
    await runAutoAdvanceLoop({ ...financePacket, stage: 'submitted' }, deps);
    expect(moves.map((move) => move.to)).toEqual(['picked_up']);
    expect(moves[0].entry).toMatchObject({ from: 'submitted', to: 'picked_up', by: 'auto' });
    expect(Object.isFrozen(moves[0].entry)).toBe(true);
    expect(calls.builder).toBe(1);
    expect(calls.notify).toBe(0);
    expect(calls.send).toBe(0);
  });

  test('a structured deal selects a lender, moves to ready for F&I, writes the audit note, and does not text', async () => {
    const { deps, moves, calls } = harness({ ...financePacket, stage: 'structured' });
    await runAutoAdvanceLoop({ ...financePacket, stage: 'structured' }, deps);
    expect(moves.map((move) => [move.from, move.to])).toEqual([['structured', 'ready_for_fi']]);
    expect(moves[0].entry).toMatchObject({ from: 'structured', to: 'ready_for_fi', by: 'auto', readiness: 92, lenderId: 'len1' });
    expect(moves[0].entry.reasons.length).toBeGreaterThan(0);
    expect(moves[0].note).toBe('Auto-advanced to Ready for F&I: readiness 92, lender Credit Union A selected, all stips in.');
    expect(calls.notify).toBe(1);
    expect(calls.draft).toBe(1);
    expect(calls.send).toBe(0);
    expect(calls.builder).toBe(0);
  });

  test('a paused deal and a deal already in F&I are not moved', async () => {
    const paused = harness({ ...financePacket, stage: 'submitted', autoAdvance: { paused: true } });
    await runAutoAdvanceLoop({ ...financePacket, stage: 'submitted', autoAdvance: { paused: true } }, paused.deps);
    expect(paused.moves).toEqual([]);

    const later = harness({ ...financePacket, stage: 'in_fi', selectedLender: financePacket.lenderMatches[0] });
    await runAutoAdvanceLoop({ ...financePacket, stage: 'in_fi', selectedLender: financePacket.lenderMatches[0] }, later.deps);
    expect(later.moves).toEqual([]);
    expect(later.calls.notify).toBe(0);
  });

  test('missing funding documents still start the Deal Builder at picked_up', async () => {
    const missing = {
      ...financePacket,
      stage: 'picked_up',
      documents: financePacket.documents.filter((doc) => !['proof_income', 'proof_residence', 'insurance'].includes(doc.kind)),
    };
    const { deps, calls } = harness(missing);
    await runAutoAdvanceLoop(missing, deps);
    expect(calls.builder).toBe(1);
    expect(decideAdvance(missing)).toMatchObject({ action: 'run_builder' });
  });

  test('missing funding documents wait at structured and do not move to Ready for F&I', async () => {
    const missing = {
      ...financePacket,
      stage: 'structured',
      selectedLender: financePacket.lenderMatches[0],
      documents: financePacket.documents.filter((doc) => doc.kind !== 'proof_income'),
    };
    const { deps, moves, calls } = harness(missing);
    await runAutoAdvanceLoop(missing, deps);
    expect(moves).toEqual([]);
    expect(calls.notify).toBe(0);
    expect(decideAdvance(missing).action).toBe('wait');
    expect(decideAdvance(missing).blockers.map((item) => item.code)).toContain('missing_documents');
  });

  test('the flag off performs no moves', async () => {
    process.env.DEAL_DESK_AUTO_ADVANCE = 'false';
    const { deps, moves, calls } = harness({ ...financePacket, stage: 'submitted' });
    await runAutoAdvanceLoop({ ...financePacket, stage: 'submitted' }, deps);
    expect(moves).toEqual([]);
    expect(calls.builder).toBe(0);
  });
});

describe('audit, notification, and the signing draft', () => {
  test('the history entry is the auto shape and the note names the lender', () => {
    const entry = makeAutoHistory({ from: 'structured', to: 'ready_for_fi', at: new Date('2026-12-19T12:00:00Z'), reasons: ['Readiness 92'], readiness: 92, lenderId: 'len1' });
    expect(entry).toEqual({
      from: 'structured',
      to: 'ready_for_fi',
      at: new Date('2026-12-19T12:00:00Z'),
      by: 'auto',
      reasons: ['Readiness 92'],
      readiness: 92,
      lenderId: 'len1',
    });
    expect(autoAdvanceNote(entry, { selectedLender: { name: 'X' }, fourSquare: { purchaseType: 'finance' } })).toBe(
      'Auto-advanced to Ready for F&I: readiness 92, lender X selected, all stips in.',
    );
  });

  test('the finance-manager notice names the deal, the customer, and the lender, and links the deal', () => {
    expect(readyMessage({ dealNumber: 42, customerName: 'Dana Cole', lenderName: 'Credit Union A' })).toBe(
      'System: Deal #42 Dana Cole is approved with Credit Union A. Bring them in for signing.',
    );
    expect(dealLink('507f1f77bcf86cd799439011')).toBe('/crm/deal-desk/507f1f77bcf86cd799439011');
    expect(readyRecipients({ financeManager: { id: 'fm1' } }, { financeManagerIds: ['fm2'], managerIds: ['m1'] }, ['admin1'])).toEqual(['fm1']);
    expect(readyRecipients({}, { financeManagerIds: ['fm2'], managerIds: ['m1'] }, ['admin1']).sort()).toEqual(['admin1', 'fm2', 'm1']);
  });

  test('the signing draft stays pending and is never sent while the text flag is off', async () => {
    const send = jest.fn();
    const saved: any[] = [];
    const deal = {
      ...financePacket,
      customer: { ...named.customer, firstName: 'Dana', ssn: '123-45-6789' },
      creditApp: { ...financePacket.creditApp, ssnLast4: '6789' },
      selectedLender: { name: 'Credit Union A' },
    };
    const result = await deliverSigningDraft(deal, { save: async (draft) => void saved.push(draft), send });
    expect(result.sent).toBe(false);
    expect(result.status).toBe('pending');
    expect(send).not.toHaveBeenCalled();
    expect(saved[0].status).toBe('pending');
    expect(result.body).toBe('Hi Dana, your deal on the 2020 Honda Civic is approved with Credit Union A. Come in to sign when you are ready.');
    expect(result.body).not.toMatch(/6789|123-45-6789|1990|801555|dana@example/i);
    expect(draftSigningText(deal)).toBe(result.body);
  });

  test('sending runs only when the text flag is on', async () => {
    process.env.DEAL_DESK_AUTO_SIGNING_TEXT = 'on';
    const send = jest.fn(async () => undefined);
    const result = await deliverSigningDraft(
      { ...financePacket, customer: { firstName: 'Dana', phone: '8015550142' }, selectedLender: { name: 'Credit Union A' } },
      { save: async () => undefined, send },
      { enabled: true },
    );
    expect(result.sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).not.toMatch(/6789|1990/);
  });

  test('a sender that returns false leaves the signing draft pending', async () => {
    const saved: any[] = [];
    const result = await deliverSigningDraft(
      { ...financePacket, customer: { firstName: 'Dana', phone: '8015550142' } },
      { save: async (draft) => void saved.push(draft), send: async () => false },
      { enabled: true },
    );
    expect(result).toMatchObject({ status: 'pending', sent: false });
    expect(saved[0].status).toBe('pending');
  });

  test('the board payload shows what auto-advance is waiting on', () => {
    const summary = toDealSummary({
      _id: '507f1f77bcf86cd799439011',
      dealNumber: 7,
      stage: 'picked_up',
      ...named,
      vehicle: {},
      fourSquare: { purchaseType: 'finance' },
      documents: [],
    });
    expect(summary.autoAdvance.label).toMatch(/^Auto: (waiting on |held — )/);
    expect(summary.autoAdvance.waitingOn.length).toBeGreaterThan(0);
    expect(summary.autoAdvance.paused).toBe(false);
    expect(summary.alternatives.options).toEqual([]);
  });
});

describe('alternative structures', () => {
  const lenders = [
    { _id: 'cu', name: 'Credit Union', type: 'credit_union', minScore: 600, maxLtv: 110, maxTerm: 84, rateTiers: [{ minScore: 600, rate: 8.9 }] },
    { _id: 'prime', name: 'Prime Bank', type: 'bank', minScore: 760, maxLtv: 140, maxTerm: 72, rateTiers: [{ minScore: 760, rate: 5.9 }] },
  ];

  const deal = {
    ...named,
    vehicle: { year: 2019, make: 'Honda', model: 'CR-V', stockNumber: 'A100', price: 25000, bookValue: 15000, mileage: 40000, bodyStyle: 'SUV' },
    fourSquare: { salePrice: 25000, downPayment: 500, desiredTerm: 72, desiredPayment: 350, taxRate: 0, docFee: 0, purchaseType: 'finance' },
    creditApp: { grossMonthlyIncome: 5000, monthlyDebt: 200, housingPayment: 1000, creditScore: 640, creditScoreSource: 'bureau', consent: { granted: true }, ssnLast4: '6789' },
    documents: [
    { kind: 'credit_app' },
    { kind: 'drivers_license' },
    { kind: 'proof_income' },
    { kind: 'proof_residence' },
    { kind: 'insurance' },
  ],
    tradeIn: { present: false },
    customer: { ...named.customer, dob: new Date('1990-04-02') },
  };

  const inventory = [
    { stockNumber: 'H2209', year: 2018, make: 'Honda', model: 'CR-V', price: 14000, bodyStyle: 'SUV', bookValue: 13000, cost: 11000, mileage: 50000 },
    { stockNumber: 'T1', year: 2021, make: 'Ford', model: 'F-150', price: 12000, bodyStyle: 'Truck', bookValue: 11000 },
  ];

  test('a deal that misses gets 1 to 3 options, including the exact down payment and a similar unit', () => {
    const built = buildAlternatives({ deal, lenders: lenders as any, inventory, now: new Date('2026-12-01'), dealClass: 'suv' });
    expect(built).not.toBeNull();
    expect(built!.reasons).toEqual(expect.arrayContaining(['no_lender', 'ltv_high', 'payment_target']));
    expect(built!.options.length).toBeGreaterThanOrEqual(1);
    expect(built!.options.length).toBeLessThanOrEqual(3);
    expect(built!.inputs.salePrice).toBe(25000);
    expect(built!.options.every((option) => option.generatedAt && option.inputs)).toBe(true);

    const odds = built!.options.map((option) => option.approvalOdds);
    const gross = built!.options.map((option) => option.gross);
    const sorted = [...built!.options].sort((a, b) => b.approvalOdds - a.approvalOdds || b.gross - a.gross);
    expect(built!.options.map((option) => option.kind)).toEqual(sorted.map((option) => option.kind));
    expect(odds).toEqual(sorted.map((option) => option.approvalOdds));
    expect(gross).toEqual(sorted.map((option) => option.gross));

    const down = built!.options.find((option) => option.kind === 'down_payment');
    expect(down).toBeTruthy();
    expect(down!.down).toBe(downToReachAmount(500, 24500, 15000 * 1.1));
    expect(down!.lender).toBe('Credit Union');
    expect(down!.term).toEqual(expect.any(Number));
    expect(down!.rate).toEqual(expect.any(Number));
    expect(down!.payment).toEqual(expect.any(Number));
    expect(down!.ltv).toBeLessThanOrEqual(110);
    expect(down!.changed).toMatch(/Down payment/);

    const unit = built!.options.find((option) => option.kind === 'inventory');
    expect(unit?.vehicle).toMatchObject({ stockNumber: 'H2209', year: 2018, make: 'Honda', model: 'CR-V', price: 14000 });
    expect(built!.options.every((option) => option.lender !== 'Prime Bank')).toBe(true);
    expect(built!.options.some((option) => lenderDoesntQualify({ name: option.lender, lenderId: option.lenderId }))).toBe(false);
    expect(JSON.stringify(built)).not.toMatch(/6789|1990-04-02|8015550142/);

    const again = buildAlternatives({ deal, lenders: lenders as any, inventory, now: new Date('2026-12-01'), dealClass: 'suv' });
    expect(fingerprintOptions(again!.options)).toBe(built!.fingerprint);
    expect(alternativesChanged(built!.fingerprint, again!.fingerprint)).toBe(false);
    expect(alternativesChanged(undefined, built!.fingerprint)).toBe(true);
    expect(alternativesNotice(42, 'Dana Cole', built!.options)).toMatch(/^Deal #42 Dana Cole doesn't fit as built\. Options: /);
  });

  test('an alternative never names a lender that does not qualify', () => {
    const ruled = [
      {
        _id: 'cu',
        name: 'Credit Union',
        minScore: 500,
        maxLtv: 180,
        maxTerm: 84,
        rateTiers: [{ minScore: 500, rate: 8.9 }],
        eligibilityRule: { states: ['UT'], active: true },
      },
      {
        _id: 'open',
        name: 'Open Bank',
        minScore: 500,
        maxLtv: 180,
        maxTerm: 84,
        rateTiers: [{ minScore: 500, rate: 9.5 }],
      },
    ];
    const buyer = {
      ...deal,
      customer: { ...deal.customer, address: { state: 'NV' } },
      vehicle: { ...deal.vehicle, bookValue: 30000 },
      fourSquare: { ...deal.fourSquare, salePrice: 20000, downPayment: 2000, desiredPayment: 900 },
    };
    const built = buildAlternatives({ deal: buyer, lenders: ruled as any, now: new Date('2026-12-01') });
    const named = (built?.options || []).map((option) => option.lender).filter(Boolean);
    expect(named).not.toContain('Credit Union');
    expect((built?.options || []).every((option) => option.lenderId !== 'cu')).toBe(true);
  });

  test('a co-signer is flagged when income is why the lender said no', () => {
    const tight = {
      ...deal,
      creditApp: { ...deal.creditApp, grossMonthlyIncome: 1800 },
      fourSquare: { ...deal.fourSquare, desiredPayment: undefined },
      vehicle: { ...deal.vehicle, bookValue: 30000, price: 18000 },
    };
    tight.fourSquare = { ...tight.fourSquare, salePrice: 18000, downPayment: 1000 };
    const lendersTight = [
      { _id: 'cu', name: 'Credit Union', minScore: 600, maxLtv: 140, maxDti: 35, maxTerm: 72, rateTiers: [{ minScore: 600, rate: 9.9 }] },
    ];
    const built = buildAlternatives({ deal: tight, lenders: lendersTight as any, now: new Date('2026-12-01') });
    const co = built?.options.find((option) => option.kind === 'co_signer');
    expect(co?.needsCoSigner).toBe(true);
    expect(co?.changed).toMatch(/co-signer/i);
    expect(co?.approvalOdds).toBe(42);
  });

  test('a qualifying deal produces no alternatives, and the same set does not notify again', () => {
    const clean = {
      lenderMatches: [{ name: 'Credit Union A', fit: 'strong' as const, score: 80, rate: 6.9, term: 72, payment: 290, reasons: [] }],
      flags: [],
      ltv: 100,
      estPayment: 290,
      estRate: 6.9,
      estTerm: 72,
      amountFinanced: 17500,
      readiness: 92,
    };
    expect(buildAlternatives({ deal: { ...financePacket, fourSquare: { ...financePacket.fourSquare, desiredPayment: 400 } }, lenders: [], analysis: clean as any })).toBeNull();
    expect(alternativesChanged('same', 'same')).toBe(false);
    expect(alternativeRecipients({ salesperson: { id: 'sp' }, financeManager: { id: 'fm' } }, { financeManagerIds: ['other'] }, [])).toEqual(['sp', 'fm']);
  });

  test('the sweep interval is ten minutes', () => {
    expect(AUTO_ADVANCE_SWEEP_MS).toBe(10 * 60 * 1000);
  });
});

describe('auto-advance routes', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/crm/deal-desk', dealDeskRouter);

  test('status, pause, and resume are mounted', async () => {
    const id = '507f1f77bcf86cd799439011';
    for (const path of [`/deals/${id}/auto-advance`, `/deals/${id}/auto-advance/pause`, `/deals/${id}/auto-advance/resume`]) {
      const res = path.endsWith('/auto-advance')
        ? await request(app).get(`/api/crm/deal-desk${path}`)
        : await request(app).post(`/api/crm/deal-desk${path}`).send({});
      expect(res.status).toBe(401);
    }
  });
});

describe('paused status label', () => {
  test('a human hold shows Auto: paused', () => {
    const view = autoAdvanceStatus({ ...financePacket, stage: 'structured', autoAdvance: { paused: true } });
    expect(view).toMatchObject({ paused: true, status: 'paused', label: 'Auto: paused' });
  });
});
