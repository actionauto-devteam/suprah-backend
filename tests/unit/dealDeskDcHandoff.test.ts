/**
 * Send to DealersCloud, phase A.
 * Snapshot, validation, URL allowlist, and status transitions. No network.
 */
import { ApiError } from '../../src/utils/ApiError';
import { dcHandoffEnabled } from '../../src/services/dealDesk/flags';
import { toDealDetail } from '../../src/services/dealDesk/serialize';
import {
  DC_ENTRY_ORDER_LINE,
  DC_HANDOFF_FIELD_ORDER,
  buildEntrySheet,
  buildSnapshot,
  canonicalDcUrl,
  handoffDenial,
  missingHandoffFields,
  planDcHandoffRequest,
  planDcHandoffStatus,
} from '../../src/services/dealDeskDcHandoff.service';

const FLAG = 'DEAL_DESK_DC_HANDOFF';
const CONTRACT = 'DEAL_DESK_PURCHASE_CONTRACT';
const ACTOR = { id: '507f1f77bcf86cd799439011', name: 'Riley Desk' };
const SSN = '111-22-9012';
const SSN_DIGITS = '111229012';
const SSN_LAST4 = '9012';
const DOB = '1984-07-19';
const DL = 'D9988771';
const INCOME = 8450.55;
const OTHER_INCOME = 275.25;
const CREDIT_SCORE = 642;
const CREDIT_REPORT = 'TRANSUNION-PACKET-7781';
const EMPLOYER = 'Secret Employer LLC';

afterEach(() => {
  delete process.env[FLAG];
  delete process.env[CONTRACT];
});

function expectApi(run: () => unknown, status: number, message?: RegExp) {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).statusCode).toBe(status);
    if (message) expect((err as ApiError).message).toMatch(message);
    return err as ApiError;
  }
  throw new Error(`expected ApiError ${status}`);
}

function keysOf(value: unknown, acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item) => keysOf(item, acc));
    return acc;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      acc.push(key);
      keysOf(child, acc);
    }
  }
  return acc;
}

function readyDeal(overrides: Record<string, unknown> = {}) {
  return {
    _id: '507f1f77bcf86cd799439099',
    organizationId: '507f191e810c19729de860ea',
    dealNumber: 1042,
    stage: 'ready_for_fi',
    salesperson: { id: 'sp', name: 'Sam Sales' },
    customer: {
      firstName: 'Dana',
      lastName: 'Cole',
      phone: '+18015550142',
      email: 'dana@example.com',
      dob: new Date(`${DOB}T00:00:00.000Z`),
      ssn: SSN,
      dlNumber: DL,
      licenseNumber: DL,
      address: { street: '10 S Main', city: 'Salt Lake City', state: 'UT', zip: '84101', ssn: SSN, notes: CREDIT_REPORT },
    },
    coBuyer: {
      present: true,
      firstName: 'Riley',
      lastName: 'Cole',
      phone: '+18015550199',
      email: 'riley@example.com',
      relationship: 'Spouse',
      grossMonthlyIncome: INCOME,
      ssn: SSN,
      dob: DOB,
      dlNumber: DL,
      address: { street: '10 S Main', city: 'Salt Lake City', state: 'UT', zip: '84101' },
    },
    worksheet: { leadSource: 'Website', salesRepName: 'Sam Sales' },
    vehicle: {
      stockNumber: 'A2201',
      vin: '1HGBH41JXMN109186',
      year: 2021,
      make: 'Honda',
      model: 'Accord',
      mileage: 34021,
      vtrNumber: DL,
    },
    trades: [
      {
        vin: '1FAHP3F22CL000001',
        year: 2012,
        make: 'Ford',
        model: 'Focus',
        trim: 'SE',
        mileage: 88012,
        allowance: 4200,
        payoff: 1800,
        lienholder: 'Credit Union One',
        ssn: SSN,
        dlNumber: DL,
      },
    ],
    fourSquare: {
      salePrice: 21450,
      docFee: 399,
      otherFees: 125,
      downPayment: 1500,
      rebates: [{ name: 'Military', amount: 500, ssn: SSN, income: INCOME }],
    },
    selectedLender: { name: 'Example Credit Union', rate: 6.49, term: 72, payment: 347.18 },
    analysis: {
      amountFinanced: 19640,
      estRate: 9.9,
      estTerm: 60,
      estPayment: 400,
      extraction: { ssn: SSN, ssnLast4: SSN_LAST4, dob: DOB, creditReport: CREDIT_REPORT, grossMonthlyIncome: INCOME },
    },
    creditApp: {
      ssnLast4: SSN_LAST4,
      ssnEncrypted: `v1:cipher:${SSN_DIGITS}`,
      ssn: SSN_DIGITS,
      dob: DOB,
      dlNumber: DL,
      grossMonthlyIncome: INCOME,
      otherMonthlyIncome: OTHER_INCOME,
      creditScore: CREDIT_SCORE,
      employer: EMPLOYER,
      creditReport: CREDIT_REPORT,
    },
    documents: [{ kind: 'drivers_license', extracted: { licenseNumber: DL, dob: DOB, ssn: SSN } }],
    backendProducts: [{ name: 'GAP', price: 895, cost: 310, ssn: SSN, dealerCost: 310 }],
    ...overrides,
  };
}

describe('DEAL_DESK_DC_HANDOFF flag', () => {
  test('is on unless set to false, 0, off, or no', () => {
    delete process.env[FLAG];
    expect(dcHandoffEnabled()).toBe(true);
    process.env[FLAG] = '';
    expect(dcHandoffEnabled()).toBe(true);
    process.env[FLAG] = 'true';
    expect(dcHandoffEnabled()).toBe(true);
    for (const off of ['false', '0', 'off', 'no', 'FALSE', ' Off ']) {
      process.env[FLAG] = off;
      expect(dcHandoffEnabled()).toBe(false);
    }
  });
});

describe('snapshot', () => {
  test('copies the entry fields and drops SSN, last 4, DOB, DL, income, and credit data', () => {
    const deal = readyDeal();
    const snapshot = buildSnapshot(deal);
    const planned = planDcHandoffRequest(deal, ACTOR, new Date('2026-12-19T15:00:00.000Z'));
    const sheet = planned.entrySheet;

    expect(Object.keys(snapshot).sort()).toEqual([
      'amountFinanced', 'backendProducts', 'buyer', 'cashDeal', 'cashDown', 'coBuyer', 'fees', 'leadSource',
      'lender', 'payment', 'rate', 'rebates', 'salesperson', 'sellingPrice', 'term', 'trades', 'vehicle',
    ]);
    expect(Object.keys(snapshot.buyer).sort()).toEqual(['address', 'cell', 'email', 'name']);
    expect(Object.keys(snapshot.buyer.address || {}).sort()).toEqual(['city', 'state', 'street', 'zip']);
    expect(Object.keys(snapshot.coBuyer || {}).sort()).toEqual(['address', 'cell', 'email', 'name', 'relationship']);
    expect(Object.keys(snapshot.vehicle).sort()).toEqual(['make', 'mileage', 'model', 'stock', 'vin', 'year']);
    expect(Object.keys(snapshot.trades[0]).sort()).toEqual(['allowance', 'lienholder', 'mileage', 'payoff', 'vin', 'ymm']);
    expect(Object.keys(snapshot.fees).sort()).toEqual(['docFee', 'otherFees']);
    expect(Object.keys(snapshot.rebates[0]).sort()).toEqual(['amount', 'name']);
    expect(Object.keys(snapshot.backendProducts[0]).sort()).toEqual(['cost', 'name', 'price']);

    expect(snapshot.buyer).toMatchObject({
      name: 'Dana Cole',
      cell: '+18015550142',
      email: 'dana@example.com',
      address: { street: '10 S Main', city: 'Salt Lake City', state: 'UT', zip: '84101' },
    });
    expect(snapshot.coBuyer).toMatchObject({ name: 'Riley Cole', relationship: 'Spouse' });
    expect(snapshot.salesperson).toBe('Sam Sales');
    expect(snapshot.leadSource).toBe('Website');
    expect(snapshot.vehicle).toMatchObject({ stock: 'A2201', vin: '1HGBH41JXMN109186', year: 2021, make: 'Honda', model: 'Accord', mileage: 34021 });
    expect(snapshot.trades[0]).toEqual({
      vin: '1FAHP3F22CL000001',
      ymm: '2012 Ford Focus',
      mileage: 88012,
      allowance: 4200,
      payoff: 1800,
      lienholder: 'Credit Union One',
    });
    expect(snapshot.sellingPrice).toBe(21450);
    expect(snapshot.fees).toEqual({ docFee: 399, otherFees: 125 });
    expect(snapshot.cashDown).toBe(1500);
    expect(snapshot.rebates).toEqual([{ name: 'Military', amount: 500 }]);
    expect(snapshot.lender).toBe('Example Credit Union');
    expect(snapshot.rate).toBe(6.49);
    expect(snapshot.term).toBe(72);
    expect(snapshot.payment).toBe(347.18);
    expect(snapshot.amountFinanced).toBe(19640);
    expect(snapshot.cashDeal).toBe(false);
    expect(snapshot.backendProducts).toEqual([{ name: 'GAP', price: 895, cost: 310 }]);

    const packed = `${JSON.stringify(snapshot)}\n${sheet}\n${JSON.stringify(planned.dcHandoff)}`;
    for (const secret of [SSN, SSN_DIGITS, SSN_LAST4, DOB, DL, String(INCOME), String(OTHER_INCOME), String(CREDIT_SCORE), CREDIT_REPORT, EMPLOYER]) {
      expect(packed).not.toContain(secret);
    }
    expect(keysOf(snapshot).some((key) => /ssn|dob|birth|income|dl|license|credit|bureau|social/i.test(key))).toBe(false);
    expect(sheet).toContain(`Order: ${DC_ENTRY_ORDER_LINE}`);
    expect(planned.dcHandoff.fieldOrder).toEqual([...DC_HANDOFF_FIELD_ORDER]);
    expect(planned.dcHandoff.status).toBe('requested');
    expect(planned.dcHandoff.requestedBy).toEqual({ id: ACTOR.id, name: ACTOR.name });
    expect(planned.dcHandoff.history).toEqual([]);
  });

  test('entry sheet follows the documented section order', () => {
    const sheet = buildEntrySheet(buildSnapshot(readyDeal()), 1042);
    const headers = [
      'Customer search',
      '\nBuyer\n',
      '\nCo-buyer\n',
      'Salesperson / lead source',
      'Vehicle by stock',
      '\nTrades\n',
      'Price / fees',
      'Down / rebates',
      '\nFinance\n',
      'Backend products',
      'Save as prospect/working',
    ];
    const positions = headers.map((header) => sheet.indexOf(header));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    const searchAt = sheet.indexOf('Customer search');
    const phoneAt = sheet.indexOf('Phone:', searchAt);
    const emailAt = sheet.indexOf('Email:', phoneAt);
    const nameAt = sheet.indexOf('Name:', emailAt);
    expect(phoneAt).toBeLessThan(emailAt);
    expect(emailAt).toBeLessThan(nameAt);
    expect(nameAt).toBeLessThan(sheet.indexOf('\nBuyer\n'));
    expect(sheet).toContain('Phone: +18015550142');
    expect(sheet).toContain('Save the DealersCloud record as a prospect or working deal.');
  });

  test('uses a legacy trade and a worksheet product total when that is all that is stored', () => {
    const snapshot = buildSnapshot(readyDeal({
      trades: undefined,
      tradeIn: { present: true, vin: '1FAHP3F22CL000001', year: 2012, make: 'Ford', model: 'Focus', mileage: 88012, allowance: 4200, payoff: 1800, lienholder: 'Credit Union One' },
      backendProducts: undefined,
      fourSquare: { ...readyDeal().fourSquare, backendProducts: 1500, rebates: undefined, rebate: 250 },
    }));
    expect(snapshot.trades).toHaveLength(1);
    expect(snapshot.trades[0].ymm).toBe('2012 Ford Focus');
    expect(snapshot.backendProducts).toEqual([{ name: 'Backend products', price: 1500, cost: null }]);
    expect(snapshot.rebates).toEqual([{ name: null, amount: 250 }]);
  });

  test('omits a co-buyer that only has income', () => {
    const snapshot = buildSnapshot(readyDeal({ coBuyer: { present: false, grossMonthlyIncome: INCOME, ssn: SSN } }));
    expect(snapshot.coBuyer).toBeNull();
    expect(JSON.stringify(snapshot)).not.toContain(String(INCOME));
  });
});

describe('validation', () => {
  test('lists every missing required field', () => {
    const deal = readyDeal({
      stage: 'ready_for_fi',
      customer: { firstName: '  ', phone: '+18015550142' },
      vehicle: { vin: '1HGBH41JXMN109186' },
      selectedLender: null,
    });
    expect(missingHandoffFields(deal)).toEqual(['buyer name', 'stock number', 'lender']);
    const err = expectApi(() => planDcHandoffRequest(deal, ACTOR), 400, /buyer name, stock number and lender/);
    expect(err.errors).toEqual(['buyer name', 'stock number', 'lender']);
  });

  test('names only the lender when the buyer and stock are present', () => {
    const err = expectApi(() => planDcHandoffRequest(readyDeal({ selectedLender: { rate: 6.49 } }), ACTOR), 400, /Missing lender/);
    expect(err.errors).toEqual(['lender']);
  });

  test('a cash deal with no lender passes and the sheet shows cash with no rate, term, or payment', () => {
    const deal = readyDeal({
      selectedLender: null,
      fourSquare: {
        ...readyDeal().fourSquare,
        purchaseType: 'cash',
        rate: 9.9,
        term: 60,
        monthlyPayment: 400,
      },
      analysis: {
        ...readyDeal().analysis,
        amountFinanced: 19640,
        estRate: 9.9,
        estTerm: 60,
        estPayment: 400,
      },
    });
    expect(missingHandoffFields(deal)).toEqual([]);
    const planned = planDcHandoffRequest(deal, ACTOR);
    expect(planned.dcHandoff.status).toBe('requested');
    expect(planned.dcHandoff.snapshot.cashDeal).toBe(true);
    expect(planned.dcHandoff.snapshot.lender).toBe('Cash');
    expect(planned.dcHandoff.snapshot.rate).toBeNull();
    expect(planned.dcHandoff.snapshot.term).toBeNull();
    expect(planned.dcHandoff.snapshot.payment).toBeNull();
    expect(planned.dcHandoff.snapshot.amountFinanced).toBeNull();
    expect(planned.entrySheet).toContain('Finance: Cash deal, no lender');
    expect(planned.entrySheet).toContain('Lender: Cash');
    expect(planned.entrySheet).not.toMatch(/^Rate:/m);
    expect(planned.entrySheet).not.toMatch(/^Term:/m);
    expect(planned.entrySheet).not.toMatch(/^Payment:/m);
    expect(planned.entrySheet).not.toContain('9.9');
    expect(planned.entrySheet).not.toContain('400');
  });

  test('a finance deal with no lender is still blocked', () => {
    const deal = readyDeal({
      selectedLender: null,
      fourSquare: { ...readyDeal().fourSquare, purchaseType: 'finance' },
    });
    expect(missingHandoffFields(deal)).toEqual(['lender']);
    const err = expectApi(() => planDcHandoffRequest(deal, ACTOR), 400, /Missing lender/);
    expect(err.errors).toEqual(['lender']);
  });

  test('a purchase contract passes without a lender', () => {
    delete process.env[CONTRACT];
    const deal = readyDeal({
      selectedLender: null,
      fourSquare: {
        ...readyDeal().fourSquare,
        purchaseType: 'purchase_contract',
        rate: 15,
        term: 48,
        monthlyPayment: 360,
      },
    });
    expect(missingHandoffFields(deal)).toEqual([]);
    const planned = planDcHandoffRequest(deal, ACTOR);
    expect(planned.dcHandoff.status).toBe('requested');
    expect(planned.dcHandoff.snapshot.cashDeal).toBe(false);
    expect(planned.dcHandoff.snapshot.rate).toBe(15);
    expect(planned.dcHandoff.snapshot.term).toBe(48);
    expect(planned.dcHandoff.snapshot.payment).toBe(360);
  });

  test('a purchase contract still needs a lender when the flag is off', () => {
    process.env[CONTRACT] = 'off';
    const deal = readyDeal({
      selectedLender: null,
      fourSquare: { ...readyDeal().fourSquare, purchaseType: 'purchase_contract' },
    });
    expect(missingHandoffFields(deal)).toEqual(['lender']);
    expectApi(() => planDcHandoffRequest(deal, ACTOR), 400, /Missing lender/);
  });

  test('Ready for F&I is allowed, and a waiting offer is not', () => {
    expect(handoffDenial(readyDeal())).toBeNull();
    expect(planDcHandoffRequest(readyDeal(), ACTOR).dcHandoff.status).toBe('requested');

    const offered = readyDeal({ stage: 'offered', offerAttempts: [{ outcome: 'declined' }] });
    expectApi(() => planDcHandoffRequest(offered, ACTOR), 409, /Ready for F&I or a Finance Manager/);

    for (const stage of ['draft', 'submitted', 'structured', 'picked_up', 'needs_info']) {
      expectApi(() => planDcHandoffRequest(readyDeal({ stage }), ACTOR), 409);
    }
  });

  test('FM approval is the take, not the offer', () => {
    expect(handoffDenial(readyDeal({ stage: 'working', financeManager: { id: 'fm', name: 'Fran Manager' } }))).toBeNull();
    expect(handoffDenial(readyDeal({ stage: 'in_fi' }))).toBeNull();
    expect(handoffDenial(readyDeal({ stage: 'signed' }))).toBeNull();
    expect(handoffDenial(readyDeal({ stage: 'funded' }))).toBeNull();
    expect(handoffDenial(readyDeal({ stage: 'structured', timestamps: { acceptedAt: new Date('2026-12-01') } }))).toBeNull();
    expect(handoffDenial(readyDeal({ stage: 'structured', offerAttempts: [{ outcome: 'accepted' }] }))).toBeNull();
    expect(handoffDenial(readyDeal({ stage: 'offered', timestamps: { approvedAt: new Date('2026-12-01') } }))).not.toBeNull();
  });

  test('a dead deal stays frozen', () => {
    expectApi(() => planDcHandoffRequest(readyDeal({ dead: { at: new Date() } }), ACTOR), 409, /marked Dead/);
  });
});

describe('DealersCloud URL allowlist', () => {
  test.each([
    'https://app.dealerscloud.com/deals/123',
    'https://dealerscloud.com/x',
    'https://DEALERSCLOUD.com/X',
    'https://a.b.dealerscloud.com/d?x=1',
    'https://dms.autodealerscloud.com/deals/9',
    'https://autodealerscloud.com/d',
  ])('allows %s', (input) => {
    const href = canonicalDcUrl(input);
    expect(href.startsWith('https://')).toBe(true);
    const host = new URL(href).hostname;
    expect(host === 'dealerscloud.com' || host.endsWith('.dealerscloud.com') || host === 'autodealerscloud.com' || host.endsWith('.autodealerscloud.com')).toBe(true);
  });

  test.each([
    'http://app.dealerscloud.com/d/1',
    'https://dealerscloud.com.evil.com/d/1',
    'https://evildealerscloud.com/d/1',
    'https://not-autodealerscloud.com/',
    'https://user:pass@app.dealerscloud.com/d/1',
    'https://user@app.dealerscloud.com/d/1',
    'ftp://app.dealerscloud.com/d/1',
    'https://127.0.0.1/',
    'https://localhost/app.dealerscloud.com',
    'javascript:alert(1)',
    'https://app.dealerscloud.co/d',
    'https://autodealerscloud.com.evil.com/x',
    'https://app.dealerscloud.com.attacker.com/d',
    '',
    'not a url',
    'https://dealerscloud.com%2e.evil.com/d',
  ])('rejects %s', (input) => {
    expectApi(() => canonicalDcUrl(input), 400, /https link on dealerscloud.com or autodealerscloud.com/);
  });
});

describe('status transitions', () => {
  const now = new Date('2026-12-19T15:00:00.000Z');
  const later = new Date('2026-12-19T16:00:00.000Z');

  test('entered stores the deal link and leaves the credit-app id alone', () => {
    const requested = planDcHandoffRequest(readyDeal(), ACTOR, now);
    const deal = {
      ...readyDeal(),
      dcHandoff: requested.dcHandoff,
      externalRefs: { dealersCloud: { id: '6366807', source: 'DealersCloud' } },
    };
    const planned = planDcHandoffStatus(deal, {
      status: 'entered',
      dcDealId: '919674',
      dcUrl: 'https://app.dealerscloud.com/deals/919674',
      note: 'typed in',
    }, { id: '507f1f77bcf86cd799439012', name: 'Casey Clerk' }, later);

    expect(planned.dcHandoff.status).toBe('entered');
    expect(planned.dcHandoff.dcDealId).toBe('919674');
    expect(planned.dcHandoff.dcUrl).toBe('https://app.dealerscloud.com/deals/919674');
    expect(planned.dcHandoff.snapshot).toEqual(requested.dcHandoff.snapshot);
    expect(planned.dcHandoff.history).toEqual([]);
    expect(planned.update.$set['externalRefs.dealersCloud.dealId']).toBe('919674');
    expect(planned.update.$set['externalRefs.dealersCloud.dealUrl']).toBe('https://app.dealerscloud.com/deals/919674');
    expect(planned.update.$set['externalRefs.dealersCloud.id']).toBeUndefined();
    expect(Object.keys(planned.update.$set)).not.toContain('externalRefs.dealersCloud.id');
  });

  test('failed requires a note', () => {
    const deal = { ...readyDeal(), dcHandoff: planDcHandoffRequest(readyDeal(), ACTOR, now).dcHandoff };
    expectApi(() => planDcHandoffStatus(deal, { status: 'failed' }, ACTOR, later), 400, /note is required/);
    expectApi(() => planDcHandoffStatus(deal, { status: 'failed', note: 'stock was sold', dcUrl: 'http://app.dealerscloud.com/nope' }, ACTOR, later), 400);
  });

  test('a bad URL is rejected for a failure note too, and a clean failure stores the note', () => {
    const deal = { ...readyDeal(), dcHandoff: planDcHandoffRequest(readyDeal(), ACTOR, now).dcHandoff };
    expectApi(() => planDcHandoffStatus(deal, { status: 'failed', note: 'nope', dcUrl: 'https://evil.example/d' }, ACTOR), 400);
    const planned = planDcHandoffStatus(deal, { status: 'failed', note: 'customer left' }, ACTOR, later);
    expect(planned.dcHandoff.status).toBe('failed');
    expect(planned.dcHandoff.note).toBe('customer left');
    expect(Object.keys(planned.update.$set).filter((key) => key.startsWith('externalRefs'))).toEqual([]);
  });

  test('entered and failed can be corrected later, and requested is not a patch', () => {
    const base = { ...readyDeal(), dcHandoff: planDcHandoffRequest(readyDeal(), ACTOR, now).dcHandoff };
    expectApi(() => planDcHandoffStatus(base, { status: 'requested' }, ACTOR), 400, /entered or failed/);
    expectApi(() => planDcHandoffStatus(readyDeal(), { status: 'entered', dcDealId: '1', dcUrl: 'https://dealerscloud.com/d/1' }, ACTOR), 409, /Request a DealersCloud entry/);
    expectApi(() => planDcHandoffStatus(base, { status: 'entered', dcUrl: 'https://app.dealerscloud.com/d/1' }, ACTOR), 400, /dcDealId/);
    expectApi(() => planDcHandoffStatus(base, { status: 'entered', dcDealId: '919674' }, ACTOR), 400, /dcUrl/);
    expectApi(() => planDcHandoffStatus(base, { status: 'entered', dcDealId: '471695', dcUrl: 'https://app.dealerscloud.com/deals/471695' }, ACTOR), 400, /6 digits starting with 9/);

    const failed = planDcHandoffStatus(base, { status: 'failed', note: 'retry' }, ACTOR, later);
    const recovered = planDcHandoffStatus(
      { ...base, dcHandoff: failed.dcHandoff },
      { status: 'entered', dcDealId: 919674, dcUrl: 'https://dms.autodealerscloud.com/deals/919674' },
      ACTOR,
      later,
    );
    expect(recovered.dcHandoff.status).toBe('entered');
    expect(recovered.dcHandoff.dcDealId).toBe('919674');
    expect(recovered.dcHandoff.snapshot).toEqual(base.dcHandoff.snapshot);
    expect(recovered.update.$set['externalRefs.dealersCloud.id']).toBeUndefined();
  });

  test('requesting again replaces the snapshot and keeps the previous one', () => {
    const first = planDcHandoffRequest(readyDeal(), ACTOR, now);
    const entered = planDcHandoffStatus(
      { ...readyDeal(), dcHandoff: first.dcHandoff },
      { status: 'entered', dcDealId: '919674', dcUrl: 'https://app.dealerscloud.com/deals/919674' },
      ACTOR,
      later,
    );
    const changed = readyDeal({
      dcHandoff: entered.dcHandoff,
      customer: { ...readyDeal().customer, phone: '+18015550177' },
    });
    const second = planDcHandoffRequest(changed, { id: ACTOR.id, name: 'Alex Desk' }, new Date('2026-12-19T17:00:00.000Z'));

    expect(second.dcHandoff.status).toBe('requested');
    expect(second.dcHandoff.snapshot.buyer.cell).toBe('+18015550177');
    expect(second.dcHandoff.dcDealId).toBeUndefined();
    expect(second.dcHandoff.history).toHaveLength(1);
    expect(second.dcHandoff.history[0].status).toBe('entered');
    expect(second.dcHandoff.history[0].dcDealId).toBe('919674');
    expect(second.dcHandoff.history[0].snapshot).toEqual(first.dcHandoff.snapshot);
    expect(second.dcHandoff.history[0].history).toBeUndefined();
    expect(Object.keys(second.update.$set)).toEqual(['dcHandoff', 'lastActivityAt']);
    expect(JSON.stringify(second.dcHandoff)).not.toContain(SSN);
  });
});

describe('deal detail payload', () => {
  test('includes the handoff and the DealersCloud deal link while the flag is on', () => {
    const deal = readyDeal({
      dcHandoff: planDcHandoffRequest(readyDeal(), ACTOR).dcHandoff,
      externalRefs: { dealersCloud: { id: '6366807', source: 'DealersCloud', dealId: '884422', dealUrl: 'https://app.dealerscloud.com/deals/884422' } },
    });
    const detail = toDealDetail(deal) as any;
    expect(detail.dcHandoff.status).toBe('requested');
    expect(detail.dcHandoff.snapshot.buyer.name).toBe('Dana Cole');
    expect(detail.externalRefs.dealersCloud).toEqual({
      dealId: '884422',
      dealUrl: 'https://app.dealerscloud.com/deals/884422',
      id: '6366807',
      source: 'DealersCloud',
    });
    expect(JSON.stringify(detail.dcHandoff)).not.toContain(SSN);
    expect(JSON.stringify(detail.dcHandoff)).not.toContain(DOB);

    process.env[FLAG] = 'off';
    const hidden = toDealDetail(deal) as any;
    expect(hidden.dcHandoff).toBeUndefined();
    expect(hidden.externalRefs).toBeUndefined();
    expect(hidden.customer.phone).toBe('+18015550142');
  });

  test('returns nulls when the deal has not been sent', () => {
    const detail = toDealDetail(readyDeal()) as any;
    expect(detail.dcHandoff).toBeNull();
    expect(detail.externalRefs.dealersCloud).toEqual({ dealId: null, dealUrl: null });
  });
});
