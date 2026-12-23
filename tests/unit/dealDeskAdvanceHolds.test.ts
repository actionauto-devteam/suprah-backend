/**
 * Auto-advance holds, move-back lock, and mark-signed DealersCloud validation.
 */
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import {
  evaluateAutoAdvanceHolds,
  hasOpenPriceRequest,
  HOLD_LABELS,
  materialFingerprint,
} from '../../src/services/dealDesk/autoAdvanceHolds';
import { autoAdvanceStatus } from '../../src/services/dealDesk/autoAdvanceDecision';
import { toDealSummary } from '../../src/services/dealDesk/serialize';
import { decideAdvance } from '../../src/services/dealDesk/autoAdvanceDecision';
import { runAutoAdvanceLoop } from '../../src/services/dealDesk/autoAdvanceRun';
import {
  canMarkSignedFromStage,
  canMoveDealBack,
  parseDcDealNumber,
  previousStageOf,
  resolveMoveBackTarget,
  shouldClearManualMoveBack,
} from '../../src/services/dealDesk/stageMoves';
import { ApiError } from '../../src/utils/ApiError';

const named = {
  customer: { firstName: 'Dana', lastName: 'Cole', phone: '8015550142', email: 'dana@example.com' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
};

const readyDeal = {
  ...named,
  _id: 'deal-1',
  stage: 'structured',
  vehicle: { year: 2020, make: 'Honda', model: 'Civic', stockNumber: 'H1', vin: '1HGCM82633A004352', price: 18000, bookValue: 17000 },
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
  selectedLender: { lenderId: 'len1', name: 'Credit Union A', fit: 'strong', score: 80, rate: 6.9, term: 72, payment: 290 },
};

function codes(deal: any, ctx?: any) {
  return evaluateAutoAdvanceHolds(deal, ctx).map((row) => row.code);
}

describe('auto-advance hold reasons', () => {
  test('a complete ready deal has no holds', () => {
    expect(evaluateAutoAdvanceHolds(readyDeal)).toEqual([]);
    expect(decideAdvance(readyDeal)).toMatchObject({ action: 'move', to: 'ready_for_fi' });
  });

  test('customer still shopping / comparing offers holds auto-advance', () => {
    const phrases = [
      'Customer is still shopping for a unit',
      'They are looking at other cars tonight',
      'Buyer is comparing offers',
      'Has another offer from across town',
      'Still shopping around',
      'Not sure which one they want',
      'Customer is thinking about it',
      'Waiting to decide',
    ];
    for (const body of phrases) {
      const deal = { ...readyDeal, threadMessages: [{ body, createdAt: new Date() }] };
      expect(codes(deal)).toContain('customer_undecided');
      expect(decideAdvance(deal).action).toBe('wait');
      expect(decideAdvance(deal).blockers.map((item) => item.code)).toContain('customer_undecided');
    }
    expect(HOLD_LABELS.customer_undecided).toMatch(/shopping|decided/i);
  });

  test('missing pay stubs and other required documents hold auto-advance', () => {
    const noStubs = { ...readyDeal, documents: readyDeal.documents.filter((doc) => doc.kind !== 'proof_income') };
    expect(codes(noStubs)).toContain('missing_documents');
    expect(evaluateAutoAdvanceHolds(noStubs).some((row) => /pay stubs|income/i.test(row.label))).toBe(true);
    expect(evaluateAutoAdvanceHolds(noStubs).some((row) => /auto-advance held/i.test(row.label))).toBe(true);

    for (const kind of ['proof_residence', 'drivers_license', 'insurance', 'credit_app']) {
      const deal = { ...readyDeal, documents: readyDeal.documents.filter((doc) => doc.kind !== kind) };
      expect(codes(deal)).toContain('missing_documents');
    }

    const needsRefs = { ...readyDeal, checklist: { requiredDocuments: ['references'] } };
    expect(codes(needsRefs)).toContain('missing_documents');
  });

  test('missing documents run the builder at picked_up but wait at structured', () => {
    for (const kind of ['proof_income', 'proof_residence', 'insurance']) {
      const picked = {
        ...readyDeal,
        stage: 'picked_up',
        documents: readyDeal.documents.filter((doc) => doc.kind !== kind),
      };
      expect(codes(picked)).toContain('missing_documents');
      expect(decideAdvance(picked)).toMatchObject({ action: 'run_builder' });

      const structured = { ...picked, stage: 'structured' };
      expect(decideAdvance(structured).action).toBe('wait');
      expect(decideAdvance(structured).blockers.map((item) => item.code)).toContain('missing_documents');
    }
  });

  test('other holds still block the builder at picked_up', () => {
    const base = { ...readyDeal, stage: 'picked_up' };
    const cases = [
      { ...base, threadMessages: [{ body: 'Customer is still shopping', createdAt: new Date() }] },
      { ...base, lenderStips: [{ label: 'Proof of income', status: 'outstanding' }] },
      { ...base, priceRequest: { status: 'open', amount: 2000 } },
      { ...base, needsInfoNote: 'Need updated address' },
      {
        ...base,
        autoAdvance: {
          manualMoveBack: {
            at: new Date(),
            from: 'structured',
            to: 'picked_up',
            materialFingerprint: materialFingerprint(base),
          },
        },
      },
      { ...base, threadMessages: [{ body: 'Pay stubs missing', createdAt: new Date() }] },
    ];
    for (const deal of cases) {
      expect(decideAdvance(deal).action).toBe('wait');
    }
    expect(decideAdvance(base, { holdContext: { vehicle: { status: 'Sold' } } }).action).toBe('wait');
    expect(
      decideAdvance(base, {
        holdContext: { otherDeals: [{ _id: 'deal-2', dealNumber: 88, stage: 'working', vehicle: { stockNumber: 'H1', vin: '1HGCM82633A004352' } }] },
      }).action,
    ).toBe('wait');
  });

  test('a thread message that docs or stubs are missing holds auto-advance', () => {
    const deal = { ...readyDeal, threadMessages: [{ body: 'Pay stubs missing', createdAt: new Date() }] };
    expect(codes(deal)).toContain('documents_pending');
    expect(decideAdvance(deal).action).toBe('wait');
  });

  test('outstanding lender stips hold auto-advance', () => {
    const deal = { ...readyDeal, lenderStips: [{ label: 'Proof of income', status: 'outstanding' }] };
    expect(codes(deal)).toContain('lender_stips');
  });

  test('an open price request holds auto-advance', () => {
    const field = { ...readyDeal, priceRequest: { status: 'open', amount: 2000, note: 'open $2k price request' } };
    expect(codes(field)).toContain('price_request_open');

    const thread = { ...readyDeal, threadMessages: [{ body: 'Open $2k price request still pending', createdAt: new Date() }] };
    expect(codes(thread)).toContain('price_request_open');

    const cleared = { ...readyDeal, priceRequest: { status: 'approved', amount: 2000 } };
    expect(codes(cleared)).not.toContain('price_request_open');
  });

  test('an empty or default price-request object is not an open request', () => {
    expect(codes({ ...readyDeal, priceRequest: {} })).not.toContain('price_request_open');
    expect(codes({ ...readyDeal, priceRequest: { status: '', amount: undefined, note: '' } })).not.toContain('price_request_open');
    expect(codes({ ...readyDeal, pricingApproval: {} })).not.toContain('price_request_open');
    expect(codes({ ...readyDeal, discountRequest: {} })).not.toContain('price_request_open');
    expect(codes({ ...readyDeal, priceRequests: [{}, { status: '' }] })).not.toContain('price_request_open');
    expect(hasOpenPriceRequest({ ...readyDeal, priceRequest: {} })).toBe(false);

    const answered = { ...readyDeal, priceRequest: { status: 'answered', amount: 2000 } };
    expect(codes(answered)).not.toContain('price_request_open');
    const closed = { ...readyDeal, priceRequest: { status: 'closed', amount: 1500 } };
    expect(codes(closed)).not.toContain('price_request_open');
  });

  test('a selling price equal to or above the listed price is not a price request', () => {
    const same = {
      ...readyDeal,
      vehicle: { ...readyDeal.vehicle, price: 18000 },
      fourSquare: { ...readyDeal.fourSquare, salePrice: 18000, docFee: 399, taxRate: 7.25 },
    };
    const above = {
      ...readyDeal,
      vehicle: { ...readyDeal.vehicle, price: 18000 },
      fourSquare: { ...readyDeal.fourSquare, salePrice: 18500 },
    };
    const missingListed = {
      ...readyDeal,
      vehicle: { ...readyDeal.vehicle, price: undefined },
      fourSquare: { ...readyDeal.fourSquare, salePrice: 18000 },
    };
    expect(codes(same)).not.toContain('price_request_open');
    expect(codes(above)).not.toContain('price_request_open');
    expect(codes(missingListed)).not.toContain('price_request_open');
    expect(hasOpenPriceRequest(same)).toBe(false);
  });

  test('a hydrated deal with no stored price request does not hold auto-advance', () => {
    const doc = new DealDeskDeal({
      organizationId: '507f1f77bcf86cd799439011',
      dealNumber: 344,
      stage: 'picked_up',
      customer: readyDeal.customer,
      salesperson: readyDeal.salesperson,
      vehicle: readyDeal.vehicle,
      fourSquare: { ...readyDeal.fourSquare, purchaseType: 'cash', downPaymentMethod: 'cash' },
      documents: [{ kind: 'drivers_license' }, { kind: 'proof_residence' }, { kind: 'insurance' }],
    });
    expect(doc.priceRequest).toEqual({});
    expect(codes(doc)).not.toContain('price_request_open');
    expect(autoAdvanceStatus(doc).label).not.toMatch(/price request/i);

    process.env.DEAL_DESK_AUTO_ADVANCE = 'on';
    const stale = {
      ...readyDeal,
      autoAdvanceHold: { reasons: [{ code: 'price_request_open', label: 'An open price request is pending' }], at: new Date() },
    };
    expect(toDealSummary(stale).autoAdvanceHold).toBeNull();
    delete process.env.DEAL_DESK_AUTO_ADVANCE;
  });

  test('stock or VIN on another active deal holds auto-advance', () => {
    const ctx = {
      otherDeals: [{ _id: 'deal-2', dealNumber: 88, stage: 'working', vehicle: { stockNumber: 'H1', vin: '1HGCM82633A004352' } }],
    };
    expect(codes(readyDeal, ctx)).toContain('stock_conflict');
    expect(decideAdvance(readyDeal, { holdContext: ctx }).action).toBe('wait');
  });

  test('sold or pending sold vehicle holds auto-advance', () => {
    expect(codes(readyDeal, { vehicle: { status: 'Sold' } })).toContain('vehicle_unavailable');
    expect(codes(readyDeal, { vehicle: { status: 'Pending Sold' } })).toContain('vehicle_unavailable');
    const pendingDeal = {
      otherDeals: [{ _id: 'deal-3', dealNumber: 91, stage: 'signed', vehicle: { stockNumber: 'H1' } }],
    };
    expect(codes(readyDeal, pendingDeal)).toEqual(expect.arrayContaining(['stock_conflict', 'vehicle_unavailable']));
  });

  test('an unresolved needs_info item holds auto-advance', () => {
    expect(codes({ ...readyDeal, needsInfoNote: 'Need updated address' })).toContain('needs_info');
    expect(codes({ ...readyDeal, needsInfoItems: [{ label: 'Call customer', resolved: false }] })).toContain('needs_info');
    expect(codes({ ...readyDeal, stage: 'needs_info' })).toContain('needs_info');
  });

  test('held deals do not notify or move in one auto-advance run', async () => {
    const moves: any[] = [];
    const calls = { notify: 0 };
    const held = { ...readyDeal, threadMessages: [{ body: 'Customer is still shopping', createdAt: new Date() }] };
    await runAutoAdvanceLoop(held, {
      enabled: () => true,
      minReadiness: () => 85,
      move: async (_deal, to) => {
        moves.push(to);
        return { ...held, stage: to };
      },
      selectLender: async (deal) => deal,
      runBuilder: async () => undefined,
      notifyReady: async () => {
        calls.notify += 1;
      },
      draftSigning: async () => undefined,
      saveStatus: async () => undefined,
    });
    expect(moves).toEqual([]);
    expect(calls.notify).toBe(0);
  });
});

describe('move back and mark signed', () => {
  test('reviewers, managers, and admins can move a deal back; others cannot', () => {
    expect(canMoveDealBack({ isReviewer: true })).toBe(true);
    expect(canMoveDealBack({ isManager: true })).toBe(true);
    expect(canMoveDealBack({ isAdmin: true })).toBe(true);
    expect(canMoveDealBack({})).toBe(false);
  });

  test('move-back requires an earlier stage and a previous stage can be inferred', () => {
    const deal = {
      stage: 'ready_for_fi',
      stageHistory: [{ stage: 'structured' }, { stage: 'ready_for_fi' }],
    };
    expect(previousStageOf(deal)).toBe('structured');
    expect(resolveMoveBackTarget(deal)).toBe('structured');
    expect(resolveMoveBackTarget(deal, 'picked_up')).toBe('picked_up');
    expect(() => resolveMoveBackTarget(deal, 'in_fi')).toThrow(ApiError);
    expect(() => resolveMoveBackTarget({ stage: 'draft' })).toThrow(ApiError);
  });

  test('a manual move-back holds auto-advance until a person moves the deal forward', async () => {
    const moved = {
      ...readyDeal,
      autoAdvance: {
        manualMoveBack: {
          at: new Date(),
          from: 'ready_for_fi',
          to: 'structured',
          reason: 'Customer still shopping',
          materialFingerprint: materialFingerprint(readyDeal),
        },
      },
    };
    expect(codes(moved)).toContain('manual_move_back');
    expect(decideAdvance(moved).action).toBe('wait');

    const moves: string[] = [];
    await runAutoAdvanceLoop(moved, {
      enabled: () => true,
      minReadiness: () => 85,
      move: async (_deal, to) => {
        moves.push(to);
        return { ...moved, stage: to };
      },
      selectLender: async (deal) => deal,
      runBuilder: async () => undefined,
      notifyReady: async () => undefined,
      draftSigning: async () => undefined,
      saveStatus: async () => undefined,
    });
    expect(moves).toEqual([]);

    const changed = {
      ...moved,
      documents: [...moved.documents, { kind: 'other', name: 'note.pdf' }],
    };
    expect(codes(changed)).toContain('manual_move_back');

    expect(shouldClearManualMoveBack('structured', 'ready_for_fi', 'user-1')).toBe(true);
    expect(shouldClearManualMoveBack('structured', 'ready_for_fi', 'auto')).toBe(false);
    expect(shouldClearManualMoveBack('ready_for_fi', 'structured', 'user-1')).toBe(false);
  });

  test('mark signed is allowed from any open stage and requires a numeric DealersCloud deal number', () => {
    for (const stage of ['submitted', 'picked_up', 'structured', 'ready_for_fi', 'working', 'in_fi']) {
      expect(canMarkSignedFromStage(stage)).toBe(true);
    }
    expect(canMarkSignedFromStage('signed')).toBe(false);
    expect(canMarkSignedFromStage('funded')).toBe(false);
    expect(canMarkSignedFromStage('cancelled')).toBe(false);

    expect(parseDcDealNumber(919674)).toBe(919674);
    expect(parseDcDealNumber('919674')).toBe(919674);
    expect(() => parseDcDealNumber(undefined)).toThrow(/DealersCloud deal number is required/);
    expect(() => parseDcDealNumber('')).toThrow(/required/);
    expect(() => parseDcDealNumber('DC-12')).toThrow(/numeric/);
    expect(() => parseDcDealNumber('12.5')).toThrow(/numeric/);
    expect(() => parseDcDealNumber(0)).toThrow(/6 digits starting with 9/);
    expect(() => parseDcDealNumber(12345)).toThrow(/6 digits starting with 9/);
    expect(() => parseDcDealNumber('90881')).toThrow(/6 digits starting with 9/);
    expect(() => parseDcDealNumber('471695')).toThrow(/6 digits starting with 9/);
  });
});
