/**
 * Multi-trade and purchase-contract Deal Desk behavior.
 * Both flags default on. `false`, `0`, `off`, and `no` turn one off and
 * restore the previous payload for that feature.
 */
import { _internal, parseDealInput } from '../../src/controllers/dealDesk.controller';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { creditAppReceived, fiGateMessage, missingItems } from '../../src/services/dealDesk/completeness';
import { emitDealChanged, setDealDeskNamespace } from '../../src/services/dealDesk/realtime';
import { toDealDetail, toDealSummary } from '../../src/services/dealDesk/serialize';
import { legacyTradeFromTrades, tradeCredit, tradeTotals } from '../../src/services/dealDesk/trades';

const { buildDealSet } = _internal;

const MULTI = 'DEAL_DESK_MULTI_TRADE';
const CONTRACT = 'DEAL_DESK_PURCHASE_CONTRACT';

afterEach(() => {
  delete process.env[MULTI];
  delete process.env[CONTRACT];
});

const named = {
  customer: { firstName: 'Dana', lastName: 'Cole', phone: '+18015550142' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
};

const summaryKeys = (deal: any) => Object.keys(toDealSummary(deal));

const baseSummary = () => ({
  _id: '507f1f77bcf86cd799439011',
  organizationId: 'org',
  dealNumber: 42,
  source: 'crm',
  stage: 'submitted',
  salesperson: named.salesperson,
  customer: named.customer,
  vehicle: { year: 2020, make: 'Honda', model: 'Civic', price: 18000 },
  tradeIn: { present: true, year: 2012, make: 'Ford', model: 'Focus', vin: '1FAHP3F22CL000001', mileage: 98000, allowance: 4000, payoff: 1500 },
  fourSquare: { salePrice: 18000, purchaseType: 'finance' },
  documents: [],
});

describe('flags off leave the API unchanged', () => {
  beforeEach(() => {
    process.env[MULTI] = 'false';
    process.env[CONTRACT] = 'off';
  });

  test('summary keys do not gain trade totals, a trades array, or a contract', () => {
    const keys = summaryKeys(baseSummary());
    expect(keys).not.toEqual(expect.arrayContaining(['trades', 'tradeCount', 'tradeValue', 'tradePayoff', 'netTradeEquity', 'contract']));
    expect(keys).toEqual([
      'id', 'dealNumber', 'source', 'creditAppReceived', 'missingItems', 'incomplete', 'missing', 'submitOverride', 'stage', 'stageLabel', 'fmClock', 'closedAs', 'dead',
      'duplicateOf', 'closedDuplicates',
      'stageEnteredAt', 'customerName', 'vehicleLabel', 'stockNumber', 'vin', 'purchaseType', 'outOfState', 'salesperson',
      'createdBy', 'reviewer', 'financeManager', 'offer', 'rotations', 'escalated', 'amountFinanced', 'ltv', 'dti',
      'pti', 'readiness', 'estPayment', 'bestLender', 'selectedLender', 'blockingFlags', 'warningFlags', 'docCount',
      'submittedAt', 'createdAt', 'updatedAt', 'lastActivityAt', 'smsConsent', 'autoAdvance', 'autoAdvanceHold', 'dcDealNumber', 'alternatives', 'outcomePending', 'vehicleSold',
    ]);
  });

  test('a stored trades array and contract fields are ignored', () => {
    const deal = {
      ...baseSummary(),
      trades: [
        { year: 2014, make: 'Ford', model: 'F-150', allowance: 9000, payoff: 1000 },
        { year: 2011, make: 'Toyota', model: 'Camry', acv: 3000, payoff: 500 },
      ],
      fourSquare: { purchaseType: 'purchase_contract', salePrice: 18000, rate: 14, term: 48, monthlyPayment: 420, downPayment: 1000 },
    };
    const summary = toDealSummary(deal);
    expect(summary.trades).toBeUndefined();
    expect(summary.contract).toBeUndefined();
    expect(summary.purchaseType).toBe('purchase_contract');
    expect(missingItems(deal).map((item) => item.code)).toEqual(expect.arrayContaining(['credit_app', 'credit_authorization', 'gross_monthly_income']));
    expect(missingItems(deal).map((item) => item.code)).not.toEqual(expect.arrayContaining(['rate', 'term', 'monthly_payment']));
    expect(creditAppReceived({ ...deal, source: 'dealerscloud' })).toBe(false);

    const analysis = analyzeDeal(deal, [], { now: new Date('2026-11-20') });
    const single = analyzeDeal(
      { ...deal, trades: undefined, fourSquare: { ...deal.fourSquare, purchaseType: 'finance', rate: undefined, term: undefined, monthlyPayment: undefined } },
      [],
      { now: new Date('2026-11-20') },
    );
    expect(analysis.netTrade).toBe(single.netTrade);
    expect(analysis.amountFinanced).toBe(single.amountFinanced);
    expect(analysis.netTrade).toBe(2500);
  });

  test('writes still accept a single trade and reject the new enum and the trades array', () => {
    const parsed = parseDealInput({ tradeIn: { present: true, allowance: 2500, payoff: 400 }, trades: [{ allowance: 9 }], fourSquare: { rate: 9, term: 36, monthlyPayment: 300 } });
    expect(parsed.trades).toBeUndefined();
    expect(parsed.fourSquare.rate).toBeUndefined();
    const { set } = buildDealSet(parsed, {} as any);
    expect(set['tradeIn.allowance']).toBe(2500);
    expect(set['tradeIn.payoff']).toBe(400);
    expect(set.trades).toBeUndefined();
    expect(() => parseDealInput({ fourSquare: { purchaseType: 'purchase_contract' } })).toThrow(/cash|finance/);
  });
});

describe('multiple trade-ins', () => {
  beforeEach(() => {
    process.env[MULTI] = 'true';
  });

  test('legacy tradeIn is read as one trade and the totals match that trade', () => {
    const totals = tradeTotals(baseSummary());
    expect(totals.count).toBe(1);
    expect(totals.trades[0]).toMatchObject({ vin: '1FAHP3F22CL000001', mileage: 98000, allowance: 4000, payoff: 1500 });
    expect(totals.allowance).toBe(4000);
    expect(totals.payoff).toBe(1500);
    expect(totals.net).toBe(2500);
    const summary = toDealSummary(baseSummary());
    expect(summary.tradeCount).toBe(1);
    expect(summary.tradeValue).toBe(4000);
    expect(summary.tradePayoff).toBe(1500);
    expect(summary.netTradeEquity).toBe(2500);
    expect(summary.trades).toHaveLength(1);
    expect(summary.trades[0].label).toBe('2012 Ford Focus');
  });

  test('an empty trades array does not hide a legacy trade that is still present', () => {
    const totals = tradeTotals({ ...baseSummary(), trades: [] });
    expect(totals.count).toBe(1);
    expect(totals.allowance).toBe(4000);
  });

  test('two trades sum into the worksheet and the legacy mirror keeps the first vehicle plus the totals', () => {
    const trades = [
      { year: 2014, make: 'Ford', model: 'F-150', vin: '1FTFW1ET5EFC12345', mileage: 120000, allowance: 8000, payoff: 6000 },
      { year: 2012, make: 'Honda', model: 'Civic', miles: 90000, acv: 4500, payoff: 1000 },
    ];
    const mirror = legacyTradeFromTrades(trades as any);
    expect(mirror).toMatchObject({
      present: true,
      year: 2014,
      make: 'Ford',
      model: 'F-150',
      vin: '1FTFW1ET5EFC12345',
      mileage: 120000,
      allowance: 12500,
      payoff: 7000,
    });
    expect(mirror.acv).toBeUndefined();

    const { set } = buildDealSet(parseDealInput({ trades }), {} as any);
    expect(set.trades).toHaveLength(2);
    expect(set.trades[1].mileage).toBe(90000);
    expect(set.trades[1].allowance).toBeUndefined();
    expect(set.tradeIn).toMatchObject({ present: true, allowance: 12500, payoff: 7000, make: 'Ford' });

    const deal = { ...baseSummary(), tradeIn: set.tradeIn, trades: set.trades, fourSquare: { salePrice: 30000, docFee: 400, taxRate: 7.25, downPayment: 2000, backendProducts: 1500 } };
    const analysis = analyzeDeal(deal, []);
    expect(analysis.netTrade).toBe(5500);
    // 30000 + 400 doc − 12500 trade credit = 17900 taxable; tax 7.25% = 1297.75.
    // 30000 + 400 + 1297.75 + 1500 backend − 2000 down − 5500 equity = 25697.75.
    expect(analysis.amountFinanced).toBe(25697.75);
    const summary = toDealSummary(deal);
    expect(summary.tradeValue).toBe(12500);
    expect(summary.tradePayoff).toBe(7000);
    expect(summary.netTradeEquity).toBe(5500);
    expect(toDealDetail(deal).trades).toHaveLength(2);
    expect(toDealDetail(deal).tradeIn.allowance).toBe(12500);
  });

  test('a worksheet string allowance and payoff still count, and a zero allowance wins', () => {
    expect(tradeCredit({ allowance: '$4,000', acv: 1000 } as any)).toBe(4000);
    expect(tradeCredit({ allowance: '0', acv: 5000 } as any)).toBe(0);
    const totals = tradeTotals({ trades: [{ allowance: '$8,000', payoff: '1,500' } as any] });
    expect(totals).toMatchObject({ allowance: 8000, payoff: 1500, net: 6500 });
  });

  test('allowance wins over ACV, including a zero allowance', () => {
    const totals = tradeTotals({
      trades: [
        { year: 2016, make: 'Kia', model: 'Soul', allowance: 0, acv: 5000, payoff: 0 },
        { year: 2015, make: 'Nissan', model: 'Altima', acv: 2000, payoff: 500 },
      ],
    });
    expect(totals.allowance).toBe(2000);
    expect(totals.payoff).toBe(500);
    expect(totals.net).toBe(1500);
  });

  test('a legacy save of one present trade dual-writes the array, and two stored trades keep their own numbers', () => {
    const single = buildDealSet(parseDealInput({ tradeIn: { present: true, year: 2013, make: 'Chevy', model: 'Malibu', allowance: 3000, payoff: 800 } }), {} as any);
    expect(single.set.trades).toHaveLength(1);
    expect(single.set.tradeIn).toMatchObject({ present: true, allowance: 3000, payoff: 800, make: 'Chevy' });

    const existing = {
      tradeIn: { present: true, year: 2014, make: 'Ford', model: 'F-150', allowance: 12500, payoff: 7000 },
      trades: [
        { year: 2014, make: 'Ford', model: 'F-150', allowance: 8000, payoff: 6000 },
        { year: 2012, make: 'Honda', model: 'Civic', acv: 4500, payoff: 1000 },
      ],
    };
    const patched = buildDealSet(parseDealInput({ tradeIn: { mileage: 130000, allowance: 999 } }), {} as any, existing);
    expect(patched.set.trades).toHaveLength(2);
    expect(patched.set.trades[0].mileage).toBe(130000);
    expect(patched.set.trades[0].allowance).toBe(8000);
    expect(patched.set.trades[1].acv).toBe(4500);
    expect(patched.set.tradeIn.allowance).toBe(12500);
    expect(patched.set.tradeIn.payoff).toBe(7000);

    const cleared = buildDealSet(parseDealInput({ tradeIn: { present: false } }), {} as any, existing);
    expect(cleared.set.trades).toEqual([]);
    expect(cleared.set.tradeIn).toEqual({ present: false });
  });

  test('deal:upsert carries the trades and the totals', () => {
    const events: { event: string; payload: any }[] = [];
    setDealDeskNamespace({
      to: () => ({
        emit: (event: string, payload: unknown) => {
          events.push({ event, payload });
        },
      }),
    });
    const deal = {
      ...baseSummary(),
      trades: [
        { year: 2014, make: 'Ford', model: 'F-150', allowance: 8000, payoff: 2000 },
        { year: 2010, make: 'Toyota', model: 'Corolla', allowance: 2500, payoff: 0 },
      ],
    };
    emitDealChanged(deal, 'edited');
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('deal:upsert');
    expect(events[0].payload.reason).toBe('edited');
    expect(events[0].payload.deal.trades).toHaveLength(2);
    expect(events[0].payload.deal.tradeValue).toBe(10500);
    expect(events[0].payload.deal.tradePayoff).toBe(2000);
    expect(events[0].payload.deal.netTradeEquity).toBe(8500);
    expect(events[0].payload.deal.tradeIn).toBeUndefined();
  });
});

describe('purchase contract', () => {
  const vehicle = { year: 2019, make: 'Honda', model: 'Civic', stockNumber: 'H19', price: 16000 };

  beforeEach(() => {
    process.env[CONTRACT] = 'true';
  });

  test('asks for income, rate, term, payment, and the license, and not a credit app', () => {
    const deal: any = {
      ...named,
      vehicle,
      fourSquare: { purchaseType: 'purchase_contract', salePrice: 16000 },
      creditApp: {},
      documents: [],
    };
    expect(missingItems(deal).map((item) => item.code)).toEqual([
      'down_payment',
      'gross_monthly_income',
      'rate',
      'term',
      'monthly_payment',
      'drivers_license',
    ]);
    expect(missingItems(deal).find((item) => item.code === 'down_payment')).toMatchObject({ blocksSubmit: true });
    expect(missingItems(deal).filter((item) => item.code !== 'down_payment').every((item) => item.blocksSubmit === false && item.blocksFi === true)).toBe(true);
    expect(missingItems(deal).map((item) => item.code)).not.toEqual(expect.arrayContaining(['credit_app', 'credit_authorization']));

    deal.creditApp = { grossMonthlyIncome: 4200 };
    deal.fourSquare = { ...deal.fourSquare, rate: 0, term: 48, monthlyPayment: 389.5, downPayment: 1000 };
    deal.documents = [{ kind: 'drivers_license' }];
    expect(missingItems(deal)).toEqual([]);

    deal.fourSquare.term = 0;
    deal.fourSquare.monthlyPayment = 0;
    expect(missingItems(deal).map((item) => item.code)).toEqual(['term', 'monthly_payment']);
  });

  test('the stage gate and the credit-app badge follow the contract, not a lender packet', () => {
    const deal = {
      ...named,
      source: 'dealerscloud',
      worksheet: { sourceProvider: 'DealersCloud', leadSource: 'Credit Application' },
      vehicle,
      fourSquare: { purchaseType: 'purchase_contract', salePrice: 16000, downPayment: 500 },
      creditApp: { grossMonthlyIncome: 5100 },
      documents: [{ kind: 'drivers_license' }],
    };
    expect(creditAppReceived(deal)).toBe(false);
    const blocked = fiGateMessage(deal, 'picked_up', 'structured');
    expect(blocked).toMatch(/Rate, Term, Monthly payment/);
    expect(blocked).not.toMatch(/Credit application|Credit authorization/);
    expect(fiGateMessage(deal, 'working', 'in_fi')).toMatch(/Rate, Term, Monthly payment/);
    expect(fiGateMessage(deal, 'picked_up', 'structured', {
      'fourSquare.rate': 12.9,
      'fourSquare.term': 42,
      'fourSquare.monthlyPayment': 410,
    })).toBeNull();
    expect(fiGateMessage(deal, 'ready_for_fi', 'structured')).toBeNull();
  });

  test('the recorded rate, term, and payment are the deal math, and the summary exposes them', () => {
    const parsed = parseDealInput({
      fourSquare: { purchaseType: 'purchase_contract', salePrice: 15000, downPayment: 1000, rate: 16.5, term: 36, monthlyPayment: 455.25 },
    });
    expect(parsed.fourSquare).toMatchObject({ purchaseType: 'purchase_contract', rate: 16.5, term: 36, monthlyPayment: 455.25 });

    const deal = {
      ...named,
      vehicle: { ...vehicle, price: 15000, bookValue: 14000 },
      fourSquare: parsed.fourSquare,
      creditApp: { grossMonthlyIncome: 4800, monthlyDebt: 200, housingPayment: 900 },
      documents: [{ kind: 'drivers_license' }],
      analysis: { amountFinanced: 14000 },
    };
    const analysis = analyzeDeal(deal, [{ _id: 'a', name: 'Credit Union A', active: true, minScore: 600 }]);
    expect(analysis.lenderMatches).toEqual([]);
    expect(analysis.estRate).toBe(16.5);
    expect(analysis.estTerm).toBe(36);
    expect(analysis.estPayment).toBe(455.25);
    expect(analysis.amountFinanced).toBeGreaterThan(0);
    expect(analysis.flags.map((flag) => flag.code)).not.toEqual(expect.arrayContaining(['no_consent', 'missing_credit_app', 'no_lender', 'no_score']));
    expect(analysis.flags.map((flag) => flag.code)).toContain('purchase_contract');
    expect(analysis.flags.some((flag) => flag.level === 'block')).toBe(false);

    const summary = toDealSummary({ ...deal, analysis, lenderMatches: analysis.lenderMatches });
    expect(summary.purchaseType).toBe('purchase_contract');
    expect(summary.contract).toEqual({
      rate: 16.5,
      term: 36,
      monthlyPayment: 455.25,
      downPayment: 1000,
      amountFinanced: analysis.amountFinanced,
    });
    expect(summary.estPayment).toBe(455.25);
    expect(summary.bestLender).toBeNull();

    process.env[CONTRACT] = 'false';
    const hidden = toDealDetail({ ...deal, analysis });
    expect(hidden.contract).toBeUndefined();
    expect(hidden.fourSquare.rate).toBeUndefined();
    expect(hidden.fourSquare.term).toBeUndefined();
    expect(hidden.fourSquare.monthlyPayment).toBeUndefined();
    expect(hidden.fourSquare.salePrice).toBe(15000);
    expect(hidden.fourSquare.downPayment).toBe(1000);
  });
});
