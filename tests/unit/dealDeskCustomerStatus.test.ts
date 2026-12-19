/**
 * Customer status link: hashed token, public payload, org scope, flags, and SMS.
 */
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import { DealDeskEvent, DealDeskMessage } from '../../src/models/DealDeskSupport.model';
import Organization from '../../src/models/Organization.model';
import DealershipPhoneNumber from '../../src/models/DealershipPhoneNumber.model';
import * as access from '../../src/services/dealDesk/access';
import {
  customerStatusAutoTextEnabled,
  customerStatusEnabled,
} from '../../src/services/dealDesk/flags';
import {
  CUSTOMER_NEXT_STEP,
  CUSTOMER_OPTED_OUT,
  CUSTOMER_STATUS_STAGES,
  NO_CUSTOMER_PHONE,
  closedOrDeadAt,
  createStatusToken,
  customerNeeds,
  customerStage,
  customerStatusTextBody,
  customerStatusUrl,
  decideCustomerStatusAutoText,
  effectiveStatusExpiry,
  hashStatusToken,
  isStatusToken,
  issueCustomerStatusLink,
  linkIsUsable,
  revokeCustomerStatusLink,
  scopedDealFilter,
  statusLinkExpiresAt,
  toPublicDealStatus,
  tokenMatches,
} from '../../src/services/dealDesk/customerStatus';
import { noteCustomerStatusChange } from '../../src/services/dealDesk/customerStatusNotify';
import { onCustomerStageChange } from '../../src/services/dealDesk/customerStatusAutoText';
import { sendCustomerStatusText } from '../../src/services/dealDesk/customerStatusText';
import {
  createCustomerStatusLink,
  loadCustomerStatusDeal,
  revokeCustomerStatusLinkHandler,
  textCustomerStatus,
} from '../../src/controllers/dealDeskCustomerStatus.controller';
import { getPublicDealStatus } from '../../src/controllers/dealStatusPublic.controller';
import dealStatusRouter from '../../src/routes/dealStatusPublic.routes';

const texting = {
  isOptedOut: jest.fn(),
  sendStaff: jest.fn(),
  sendAutomated: jest.fn(),
};

jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));
jest.mock('../../src/services/communication.service', () => ({
  __esModule: true,
  isSmsOptedOut: (...args: unknown[]) => texting.isOptedOut(...args),
  sendStaffAttributedSms: (...args: unknown[]) => texting.sendStaff(...args),
  sendAutomatedSms: (...args: unknown[]) => texting.sendAutomated(...args),
}));
jest.mock('../../src/services/smsConsent', () => ({
  hasActiveSmsConsent: jest.fn().mockResolvedValue(true),
  lookupSmsConsentBadge: jest.fn().mockResolvedValue({ status: 'granted', at: null, source: 'public_deal_desk' }),
}));

const FLAG = 'DEAL_DESK_CUSTOMER_STATUS';
const AUTO = 'DEAL_DESK_CUSTOMER_STATUS_AUTO_TEXT';
const ORG = '507f1f77bcf86cd799439011';
const OTHER_ORG = '507f1f77bcf86cd799439012';
const DEAL = '507f1f77bcf86cd7994390aa';
const ACTOR = '507f191e810c19729de860ea';
const NOW = new Date('2026-06-01T15:00:00.000Z');
const NOON = new Date('2026-01-15T19:00:00.000Z');
const NIGHT = new Date('2026-01-16T05:00:00.000Z');

const SSN = '111-22-9012';
const SSN_DIGITS = '111229012';
const DOB = '1984-07-19';
const DL = 'D9988771';
const INCOME = 8450.55;
const SCORE = 642;
const LENDER = 'Northwind Acceptance';
const RATE = 6.49;
const PAYMENT = 347.18;
const VIN = '1HGBH41JXMN109186';
const STOCK = 'A2201';
const NOTE = 'do-not-show-internal-note';
const BUREAU = 'TransUnionPacket7781';
const DEAL_NUMBER = 91042;
const CONSENT = 'UNIQUE_CONSENT_TEXT_DO_NOT_SHOW';
const CHAT = 'INTERNAL_CHAT_DO_NOT_SHOW';
const DEAD_REASON = 'CUSTOMER_GHOSTED_SECRET';
const EMPLOYER = 'Secret Employer LLC';
const CUSTOMER_PHONE = '+18015550142';
const DEALER_PHONE = '+18015550190';

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {
    [FLAG]: process.env[FLAG],
    [AUTO]: process.env[AUTO],
    FRONTEND_URL: process.env.FRONTEND_URL,
    SKIP_RATE_LIMIT: process.env.SKIP_RATE_LIMIT,
  };
  delete process.env[FLAG];
  delete process.env[AUTO];
  delete process.env.SKIP_RATE_LIMIT;
  process.env.FRONTEND_URL = 'https://desk.example';
  texting.isOptedOut.mockReset();
  texting.sendStaff.mockReset();
  texting.sendAutomated.mockReset();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  jest.restoreAllMocks();
});

function desk(orgId = ORG) {
  jest.spyOn(access, 'contextFromRequest').mockResolvedValue({
    actor: { id: ACTOR, name: 'Jordan Blake', role: 'manager', orgId },
    settings: {} as any,
    roles: { isAdmin: false, isManager: true, isReviewer: true, isFm: true, isStaff: true },
  } as any);
}

function leanOf(result: unknown) {
  return { select: () => ({ lean: async () => result }) };
}

function mockAudit() {
  jest.spyOn(DealDeskEvent, 'create').mockResolvedValue({} as any);
  jest.spyOn(DealDeskMessage, 'create').mockResolvedValue({ _id: 'm1', dealId: DEAL, body: 'note' } as any);
}

function mockDealer() {
  jest.spyOn(Organization, 'findById').mockReturnValue(leanOf({ name: 'Wasatch Motors' }) as any);
  jest.spyOn(DealershipPhoneNumber, 'findOne').mockReturnValue(leanOf({ number: DEALER_PHONE }) as any);
}

async function invoke(handler: any, req: any) {
  const res: any = { statusCode: 200, body: undefined };
  const next = jest.fn();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('handler did not finish')), 2000);
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body: unknown) => {
      res.body = body;
      finish();
      return res;
    };
    next.mockImplementation((error?: unknown) => {
      finish();
      return error;
    });
    try {
      const pending = handler(req, res, next);
      Promise.resolve(pending).catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
  return { res, next, error: next.mock.calls[0]?.[0] as { statusCode?: number; message?: string } | undefined };
}

function filthyDeal(overrides: Record<string, unknown> = {}) {
  return {
    _id: DEAL,
    organizationId: ORG,
    dealNumber: DEAL_NUMBER,
    stage: 'needs_info',
    stageEnteredAt: new Date('2026-05-20T18:00:00.000Z'),
    stageHistory: [
      { stage: 'submitted', enteredAt: new Date('2026-05-18T16:00:00.000Z'), actorName: 'Samson Sales' },
      { stage: 'picked_up', enteredAt: new Date('2026-05-19T16:00:00.000Z'), actorName: 'Pat Reviewer' },
      { stage: 'needs_info', enteredAt: new Date('2026-05-20T18:00:00.000Z'), actorName: 'Jordan Blake' },
    ],
    salesperson: { id: 'sp-1', name: 'Samson Sales' },
    reviewer: { id: 'rv-1', name: 'Pat Reviewer' },
    financeManager: { id: ACTOR, name: 'Jordan Blake' },
    createdBy: { id: 'sp-1', name: 'Samson Sales' },
    customer: {
      firstName: 'Dana',
      lastName: 'Cole',
      phone: CUSTOMER_PHONE,
      email: 'dana.cole@example.com',
      dob: new Date(`${DOB}T00:00:00.000Z`),
      ssn: SSN,
      address: { street: '10 S Main', city: 'Salt Lake City', state: 'UT', zip: '84101' },
    },
    coBuyer: { present: true, firstName: 'Riley', lastName: 'Cole', phone: '+18015550199', ssn: SSN, dob: DOB },
    vehicle: {
      vin: VIN,
      stockNumber: STOCK,
      year: 2018,
      make: 'Toyota',
      model: 'Camry',
      trim: 'XSE',
      mileage: 34021,
      price: 21450,
    },
    fourSquare: {
      purchaseType: 'finance',
      salePrice: 21450,
      downPayment: 1500,
      rate: RATE,
      term: 73,
      monthlyPayment: PAYMENT,
    },
    creditApp: {
      grossMonthlyIncome: INCOME,
      otherMonthlyIncome: 275.25,
      creditScore: SCORE,
      creditScoreSource: 'bureau',
      employer: EMPLOYER,
      ssn: SSN_DIGITS,
      ssnLast4: '9012',
      ssnEncrypted: `cipher-${SSN_DIGITS}`,
      dob: DOB,
      dlNumber: DL,
      consent: { granted: false, text: CONSENT, ip: '203.0.113.9' },
      references: [],
    },
    documents: [{ kind: 'other', extracted: { licenseNumber: DL, ssn: SSN, dob: DOB } }],
    selectedLender: { name: LENDER, rate: RATE, term: 73, payment: PAYMENT },
    lenderMatches: [{ name: LENDER, rate: RATE, term: 73, payment: PAYMENT, fit: 'good' }],
    analysis: {
      amountFinanced: 19640,
      estRate: RATE,
      estTerm: 73,
      estPayment: PAYMENT,
      aiSummary: NOTE,
      extraction: { ssn: SSN, creditReport: BUREAU, grossMonthlyIncome: INCOME },
    },
    needsInfoNote: NOTE,
    depositRequested: true,
    deposit: { amount: 1500, receivedAt: null, note: NOTE },
    messages: [{ body: CHAT, authorName: 'Samson Sales' }],
    ...overrides,
  };
}

function keysOf(value: unknown, pathName: string, acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item, index) => keysOf(item, `${pathName}.${index}`, acc));
    return acc;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      acc.push(pathName ? `${pathName}.${key}` : key);
      keysOf(child, pathName ? `${pathName}.${key}` : key, acc);
    }
  }
  return acc;
}

describe('DEAL_DESK_CUSTOMER_STATUS flags', () => {
  test('status link is on unless set to false, 0, off, or no', () => {
    delete process.env[FLAG];
    expect(customerStatusEnabled()).toBe(true);
    process.env[FLAG] = '';
    expect(customerStatusEnabled()).toBe(true);
    process.env[FLAG] = 'true';
    expect(customerStatusEnabled()).toBe(true);
    for (const off of ['false', '0', 'off', 'no', 'FALSE', ' Off ']) {
      process.env[FLAG] = off;
      expect(customerStatusEnabled()).toBe(false);
    }
  });

  test('auto-text is off unless the value is exactly true', () => {
    delete process.env[AUTO];
    expect(customerStatusAutoTextEnabled()).toBe(false);
    for (const off of ['', 'false', '0', '1', 'yes', 'TRUE', 'True']) {
      process.env[AUTO] = off;
      expect(customerStatusAutoTextEnabled()).toBe(false);
    }
    process.env[AUTO] = ' true ';
    expect(customerStatusAutoTextEnabled()).toBe(true);
    process.env[AUTO] = 'true';
    expect(customerStatusAutoTextEnabled()).toBe(true);
  });
});

describe('status token', () => {
  test('uses 256 bits and stores only a sha256 hash', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const issued = createStatusToken();
      expect(isStatusToken(issued.token)).toBe(true);
      expect(Buffer.from(issued.token, 'base64url')).toHaveLength(32);
      expect(issued.tokenHash).toHaveLength(64);
      expect(issued.tokenHash).toBe(hashStatusToken(issued.token));
      expect(issued.tokenHash).not.toContain(issued.token);
      expect(tokenMatches(issued.token, issued.tokenHash)).toBe(true);
      expect(tokenMatches(issued.token, hashStatusToken('different-token-value-not-the-same!!'))).toBe(false);
      seen.add(issued.token);
    }
    expect(seen.size).toBe(20);
    expect(isStatusToken('short')).toBe(false);
    expect(isStatusToken(`${'a'.repeat(42)}`)).toBe(false);
    expect(isStatusToken(`${'a'.repeat(43)}+`)).toBe(false);
  });

  test('open deals expire in 30 days and closed or dead deals expire 7 days after that date', () => {
    const open = { stage: 'picked_up', stageEnteredAt: NOW };
    expect(statusLinkExpiresAt(open, NOW).toISOString()).toBe('2026-07-01T15:00:00.000Z');

    const dead = { stage: 'working', dead: { at: new Date('2026-05-28T15:00:00.000Z') }, stageEnteredAt: NOW };
    expect(closedOrDeadAt(dead)?.toISOString()).toBe('2026-05-28T15:00:00.000Z');
    expect(statusLinkExpiresAt(dead, NOW).toISOString()).toBe('2026-06-04T15:00:00.000Z');

    const funded = {
      stage: 'funded',
      timestamps: { fundedAt: new Date('2026-05-30T15:00:00.000Z') },
      stageEnteredAt: new Date('2026-05-30T15:00:00.000Z'),
    };
    expect(statusLinkExpiresAt(funded, NOW).toISOString()).toBe('2026-06-06T15:00:00.000Z');

    const issuedWhileOpen = { tokenHash: 'a'.repeat(64), expiresAt: statusLinkExpiresAt(open, NOW), revokedAt: null };
    const laterDead = { ...open, dead: { at: new Date('2026-06-02T15:00:00.000Z') } };
    expect(effectiveStatusExpiry(laterDead, issuedWhileOpen)?.toISOString()).toBe('2026-06-09T15:00:00.000Z');
    expect(linkIsUsable(laterDead, issuedWhileOpen, new Date('2026-06-08T15:00:00.000Z'))).toBe(true);
    expect(linkIsUsable(laterDead, issuedWhileOpen, new Date('2026-06-09T15:00:00.000Z'))).toBe(false);
    expect(linkIsUsable(open, { ...issuedWhileOpen, revokedAt: NOW }, NOW)).toBe(false);
    expect(linkIsUsable(open, { ...issuedWhileOpen, expiresAt: NOW }, NOW)).toBe(false);
    expect(linkIsUsable(open, issuedWhileOpen, NOW)).toBe(true);
  });
});

describe('public payload', () => {
  test('maps the desk checklist to customer wording and drops internal gaps', () => {
    const finance = filthyDeal();
    expect(customerNeeds(finance)).toEqual([
      'Driver license photo',
      'Proof of income',
      'Proof of residence',
      'Credit application',
      'Credit authorization',
      'References',
      'Down payment',
    ]);
    expect(customerStage(finance)).toBe('needs_info');

    const purchase = filthyDeal({
      stage: 'structured',
      fourSquare: { purchaseType: 'purchase_contract', salePrice: 18000, rate: undefined, term: undefined, monthlyPayment: undefined },
      creditApp: { grossMonthlyIncome: 0, consent: { granted: true }, references: [{ name: 'Ann' }, { name: 'Bo' }] },
      documents: [],
      depositRequested: false,
    });
    const needs = customerNeeds(purchase);
    expect(needs).toContain('Proof of income');
    expect(needs).not.toEqual(expect.arrayContaining(['Rate', 'Term', 'Monthly payment', 'Salesperson', 'Stock number', 'Sale price']));
    expect(needs.join(' ')).not.toMatch(/rate|term|payment|salesperson|stock/i);

    const cash = filthyDeal({
      stage: 'submitted',
      fourSquare: { purchaseType: 'cash', salePrice: 9000, downPaymentMethod: 'cash' },
      documents: [{ kind: 'drivers_license' }, { kind: 'proof_income' }, { kind: 'proof_residence' }],
      creditApp: { references: [{ name: 'Ann' }, { name: 'Bo' }] },
      depositRequested: false,
      customer: { firstName: 'Dana', lastName: 'Cole', phone: CUSTOMER_PHONE },
      salesperson: { id: 'sp', name: 'Samson Sales' },
      vehicle: { year: 2018, make: 'Toyota', model: 'Camry', stockNumber: STOCK },
    });
    expect(customerNeeds(cash)).toEqual([]);
    expect(customerStage(cash)).toBe('received');
  });

  test('never includes lender, credit, payment, or other internal fields', () => {
    const payload = toPublicDealStatus(filthyDeal(), { name: 'Wasatch Motors', phone: DEALER_PHONE });
    expect(Object.keys(payload).sort()).toEqual([
      'customerFirstName',
      'dealership',
      'financeManagerFirstName',
      'needs',
      'nextStep',
      'stage',
      'timeline',
      'vehicle',
    ]);
    expect(Object.keys(payload.dealership).sort()).toEqual(['name', 'phone']);
    expect(Object.keys(payload.vehicle).sort()).toEqual(['make', 'model', 'year']);
    expect(payload.timeline.map((row) => Object.keys(row).sort())).toEqual(
      payload.timeline.map(() => ['at', 'current', 'label', 'stage']),
    );
    expect(payload).toMatchObject({
      dealership: { name: 'Wasatch Motors', phone: '(801) 555-0190' },
      customerFirstName: 'Dana',
      vehicle: { year: 2018, make: 'Toyota', model: 'Camry' },
      stage: 'needs_info',
      financeManagerFirstName: 'Jordan',
      nextStep: CUSTOMER_NEXT_STEP.needs_info,
    });
    expect(payload.timeline.find((row) => row.stage === 'needs_info')).toMatchObject({
      current: true,
      at: '2026-05-20T18:00:00.000Z',
    });
    expect(payload.timeline.find((row) => row.stage === 'received')?.at).toBe('2026-05-18T16:00:00.000Z');
    expect(CUSTOMER_STATUS_STAGES).toEqual([
      'received', 'reviewing', 'needs_info', 'approved', 'ready_to_sign', 'complete', 'on_hold',
    ]);

    const packed = JSON.stringify(payload);
    for (const secret of [
      SSN, SSN_DIGITS, DOB, DL, String(INCOME), String(SCORE), LENDER, String(RATE), String(PAYMENT),
      VIN, STOCK, NOTE, BUREAU, String(DEAL_NUMBER), CONSENT, CHAT, EMPLOYER, CUSTOMER_PHONE,
      'Cole', 'Blake', 'Samson', 'Riley', 'Pat Reviewer', 'XSE', '34021', '21450', '84101',
      '9012', DEAL, ORG, ACTOR, 'ssn', 'vin', 'stock',
    ]) {
      expect(packed).not.toContain(secret);
    }
    const paths = keysOf(payload, '');
    expect(paths.some((key) => key === 'dealership.phone' || key.endsWith('.phone') && !key.startsWith('dealership'))).toBe(true);
    for (const key of paths) {
      expect(key).not.toMatch(/ssn|vin|stock|lender|rate|term|payment|income|score|dob|note|email|lastName|organization|dealNumber|token|url|chat|address|employer|coBuyer|salesperson/i);
    }

    const held = toPublicDealStatus(filthyDeal({
      stage: 'in_fi',
      dead: { at: NOW, reason: DEAD_REASON, fromStage: 'in_fi' },
    }), { name: 'Wasatch Motors', phone: DEALER_PHONE });
    expect(held.stage).toBe('on_hold');
    expect(held.needs).toEqual([]);
    expect(held.nextStep).toBe(CUSTOMER_NEXT_STEP.on_hold);
    expect(held.nextStep).not.toMatch(/dead|cancel|declin/i);
    expect(JSON.stringify(held)).not.toContain(DEAD_REASON);
    expect(held.timeline.every((row) => row.current === false)).toBe(true);
  });
});

describe('authenticated link routes', () => {
  test('flag off is a 404 and does not load the deal', async () => {
    process.env[FLAG] = 'off';
    const find = jest.spyOn(DealDeskDeal, 'findOne');
    const created = await invoke(createCustomerStatusLink, { params: { id: DEAL } });
    const removed = await invoke(revokeCustomerStatusLinkHandler, { params: { id: DEAL } });
    const texted = await invoke(textCustomerStatus, { params: { id: DEAL } });
    for (const result of [created, removed, texted]) {
      expect(result.error?.statusCode).toBe(404);
      expect(result.error?.message).toBe('Not found');
    }
    expect(find).not.toHaveBeenCalled();
    expect(texting.sendStaff).not.toHaveBeenCalled();
  });

  test('create and rotate stay inside the caller org and store a hash', async () => {
    desk(OTHER_ORG);
    const find = jest.spyOn(DealDeskDeal, 'findOne').mockResolvedValue(null as any);
    const missing = await invoke(createCustomerStatusLink, { params: { id: DEAL } });
    expect(missing.error?.statusCode).toBe(404);
    expect(String((find.mock.calls[0][0] as any).organizationId)).toBe(OTHER_ORG);
    expect(scopedDealFilter(OTHER_ORG, DEAL).organizationId).toBeInstanceOf(Types.ObjectId);
    expect(String(scopedDealFilter(ORG, DEAL).organizationId)).not.toBe(OTHER_ORG);

    desk(ORG);
    const deal = filthyDeal({ stage: 'picked_up', customerStatusLink: undefined });
    jest.spyOn(DealDeskDeal, 'findOne').mockResolvedValue(deal as any);
    const update = jest.spyOn(DealDeskDeal, 'findOneAndUpdate').mockImplementation(async () => deal as any);
    mockAudit();
    const created = await invoke(createCustomerStatusLink, { params: { id: DEAL } });
    expect(created.error).toBeUndefined();
    expect(String((jest.spyOn(DealDeskDeal, 'findOne').mock.calls.at(-1)?.[0] as any).organizationId)).toBe(ORG);
    const stored = (update.mock.calls[0][1] as any).$set.customerStatusLink;
    const token = decodeURIComponent(String(created.res.body.data.url).split('/status/')[1]);
    expect(created.res.body.data.url).toBe(customerStatusUrl(token));
    expect(created.res.body.data.expiresAt).toBeInstanceOf(Date);
    expect(stored.tokenHash).toBe(hashStatusToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
    const audit = (DealDeskEvent.create as jest.Mock).mock.calls.map((call) => JSON.stringify(call[0])).join('\n');
    expect(audit).toContain('customer_status_link_created');
    expect(audit).not.toContain(token);

    const active = filthyDeal({
      stage: 'picked_up',
      customerStatusLink: { expiresAt: new Date('2026-07-01T00:00:00.000Z'), revokedAt: null },
    });
    jest.spyOn(DealDeskDeal, 'findOne').mockResolvedValue(active as any);
    (DealDeskEvent.create as jest.Mock).mockClear();
    const rotated = await invoke(createCustomerStatusLink, { params: { id: DEAL } });
    expect(rotated.error).toBeUndefined();
    const rotatedAudit = (DealDeskEvent.create as jest.Mock).mock.calls.map((call) => call[0].action);
    expect(rotatedAudit).toContain('customer_status_link_rotated');
    const rotatedToken = decodeURIComponent(String(rotated.res.body.data.url).split('/status/')[1]);
    expect(rotatedToken).not.toBe(token);
  });

  test('revoke clears the hash', async () => {
    desk();
    const deal = filthyDeal({
      customerStatusLink: { tokenHash: 'a'.repeat(64), expiresAt: new Date('2026-07-01T00:00:00.000Z'), revokedAt: null },
    });
    jest.spyOn(DealDeskDeal, 'findOne').mockResolvedValue(deal as any);
    const update = jest.spyOn(DealDeskDeal, 'findOneAndUpdate').mockResolvedValue(deal as any);
    mockAudit();
    const result = await invoke(revokeCustomerStatusLinkHandler, { params: { id: DEAL } });
    expect(result.res.body.data).toEqual({ revoked: true });
    expect(String((update.mock.calls[0][0] as any).organizationId)).toBe(ORG);
    expect((update.mock.calls[0][1] as any).$unset).toEqual({ 'customerStatusLink.tokenHash': '' });
    expect((update.mock.calls[0][1] as any).$set['customerStatusLink.revokedAt']).toBeInstanceOf(Date);
    const actions = (DealDeskEvent.create as jest.Mock).mock.calls.map((call) => call[0].action);
    expect(actions).toContain('customer_status_link_revoked');

    jest.spyOn(DealDeskDeal, 'findOne').mockResolvedValue(filthyDeal({ customerStatusLink: undefined }) as any);
    const none = await invoke(revokeCustomerStatusLinkHandler, { params: { id: DEAL } });
    expect(none.error?.statusCode).toBe(404);
    expect(none.error?.message).toMatch(/no customer status link/i);
  });
});

describe('public status route', () => {
  test('bad, expired, and revoked tokens are the same 404', async () => {
    const find = jest.spyOn(DealDeskDeal, 'findOne');
    const bad = await invoke(getPublicDealStatus, { params: { token: 'nope' }, url: '/nope', originalUrl: '/api/public/deal-status/nope' });
    expect(bad.error?.statusCode).toBe(404);
    expect(bad.error?.message).toBe('Not found');
    expect(find).not.toHaveBeenCalled();

    const issued = createStatusToken();
    const select = jest.fn().mockResolvedValue(filthyDeal({
      customerStatusLink: { tokenHash: issued.tokenHash, expiresAt: new Date('2027-06-01T00:00:00.000Z'), revokedAt: NOW },
    }));
    find.mockReturnValue({ select } as any);
    const revoked = await invoke(getPublicDealStatus, {
      params: { token: issued.token },
      url: `/api/public/deal-status/${issued.token}`,
      originalUrl: `/api/public/deal-status/${issued.token}`,
    });
    expect(revoked.error?.statusCode).toBe(404);
    expect(revoked.error?.message).toBe('Not found');
    expect(revoked.error?.message).not.toMatch(/revok|expir|deal/i);
    expect(JSON.stringify(revoked.req ? {} : revoked.error)).not.toContain(issued.token);

    select.mockResolvedValue(filthyDeal({
      customerStatusLink: { tokenHash: issued.tokenHash, expiresAt: new Date('2020-01-01T00:00:00.000Z'), revokedAt: null },
    }));
    const expired = await invoke(getPublicDealStatus, {
      params: { token: issued.token },
      url: '/api/public/deal-status/redacted',
      originalUrl: '/api/public/deal-status/redacted',
    });
    expect(expired.error?.statusCode).toBe(404);
    expect(expired.error?.message).toBe('Not found');

    process.env[FLAG] = 'false';
    find.mockClear();
    const hidden = await invoke(getPublicDealStatus, { params: { token: issued.token }, url: '/x', originalUrl: '/x' });
    expect(hidden.error?.statusCode).toBe(404);
    expect(hidden.error?.message).toBe('Not found');
    expect(find).not.toHaveBeenCalled();
  });

  test('a live token returns only the customer payload for that hash', async () => {
    const issued = createStatusToken();
    const deal = filthyDeal({
      customerStatusLink: { tokenHash: issued.tokenHash, expiresAt: new Date('2027-06-01T00:00:00.000Z'), revokedAt: null },
    });
    const select = jest.fn().mockResolvedValue(deal);
    const find = jest.spyOn(DealDeskDeal, 'findOne').mockReturnValue({ select } as any);
    mockDealer();
    const result = await invoke(getPublicDealStatus, {
      params: { token: issued.token },
      url: `/api/public/deal-status/${issued.token}`,
      originalUrl: `/api/public/deal-status/${issued.token}`,
    });
    expect(result.error).toBeUndefined();
    expect(result.res.body.data).toEqual(toPublicDealStatus(deal, { name: 'Wasatch Motors', phone: '(801) 555-0190' }));
    expect(JSON.stringify(result.res.body)).not.toContain(issued.token);
    expect(JSON.stringify(result.res.body)).not.toContain(LENDER);
    expect(JSON.stringify(result.res.body)).not.toContain(SSN_DIGITS);
    const filter = find.mock.calls[0][0] as Record<string, unknown>;
    expect(filter).toEqual({ 'customerStatusLink.tokenHash': issued.tokenHash });
    expect(filter).not.toHaveProperty('organizationId');
    const selected = String(select.mock.calls[0][0]);
    expect(selected).toContain('+customerStatusLink.tokenHash');
    expect(selected).not.toMatch(/vin|ssn|creditScore|lender/i);
  });
});

describe('status text', () => {
  const actor = { id: ACTOR, name: 'Jordan Blake', orgId: ORG };

  function readyTextDeal() {
    return filthyDeal({
      stage: 'picked_up',
      fourSquare: { purchaseType: 'cash', salePrice: 9000, downPaymentMethod: 'cash' },
      documents: [{ kind: 'drivers_license' }],
      creditApp: { consent: { granted: true }, references: [{ name: 'Ann' }, { name: 'Bo' }] },
      depositRequested: false,
      customerStatusLink: undefined,
    });
  }

  test('refuses a missing phone or an opted-out number and does not send', async () => {
    const noPhone = readyTextDeal();
    noPhone.customer = { ...noPhone.customer, phone: '   ' };
    await expect(sendCustomerStatusText(noPhone, actor)).rejects.toMatchObject({ statusCode: 400, message: NO_CUSTOMER_PHONE });
    expect(texting.isOptedOut).not.toHaveBeenCalled();
    expect(texting.sendStaff).not.toHaveBeenCalled();

    texting.isOptedOut.mockResolvedValue(true);
    await expect(sendCustomerStatusText(readyTextDeal(), actor)).rejects.toMatchObject({
      statusCode: 400,
      message: CUSTOMER_OPTED_OUT,
    });
    expect(texting.sendStaff).not.toHaveBeenCalled();
    expect(texting.sendAutomated).not.toHaveBeenCalled();
  });

  test('texts through the CRM sender, logs the thread, and still sends after quiet hours', async () => {
    texting.isOptedOut.mockResolvedValue(false);
    texting.sendStaff.mockResolvedValue({ message: { _id: 'sms-1' } });
    jest.spyOn(DealDeskDeal, 'findOneAndUpdate').mockImplementation(async () => readyTextDeal() as any);
    mockAudit();
    mockDealer();
    const result = await sendCustomerStatusText(readyTextDeal(), actor, undefined, NIGHT);
    expect(result.sent).toBe(true);
    expect(texting.sendStaff).toHaveBeenCalledTimes(1);
    const sent = texting.sendStaff.mock.calls[0][0];
    expect(sent.orgId).toBe(ORG);
    expect(sent.toPhone).toBe(CUSTOMER_PHONE);
    expect(sent.actor).toEqual({ userId: ACTOR, name: 'Jordan Blake' });
    expect(sent.body).toBe(customerStatusTextBody('Dana', 'Wasatch Motors', result.url));
    expect(sent.body).toContain('Reply STOP to opt out.');
    expect(sent.body).not.toContain('Cole');
    expect(sent.body).not.toContain(LENDER);
    const actions = (DealDeskEvent.create as jest.Mock).mock.calls.map((call) => call[0].action);
    expect(actions).toEqual(expect.arrayContaining(['customer_status_link_created', 'customer_status_texted']));
    const notes = (DealDeskMessage.create as jest.Mock).mock.calls.map((call) => call[0].body).join(' ');
    expect(notes).toMatch(/texted the customer a status link/i);
    expect(notes).not.toContain(result.url.split('/status/')[1]);
  });

  test('the text route uses that sender', async () => {
    desk();
    texting.isOptedOut.mockResolvedValue(false);
    texting.sendStaff.mockResolvedValue({ message: { _id: 'sms-2' } });
    jest.spyOn(DealDeskDeal, 'findOne').mockResolvedValue(readyTextDeal() as any);
    jest.spyOn(DealDeskDeal, 'findOneAndUpdate').mockResolvedValue(readyTextDeal() as any);
    mockAudit();
    mockDealer();
    const result = await invoke(textCustomerStatus, { params: { id: DEAL } });
    expect(result.error).toBeUndefined();
    expect(result.res.body.data.sent).toBe(true);
    expect(texting.sendStaff).toHaveBeenCalledTimes(1);
    expect(String((jest.mocked(DealDeskDeal.findOne).mock.calls[0][0] as any).organizationId)).toBe(ORG);
  });
});

describe('auto-text', () => {
  test('stays off by default and does not write a deal', async () => {
    expect(customerStatusAutoTextEnabled()).toBe(false);
    const update = jest.spyOn(DealDeskDeal, 'updateOne');
    noteCustomerStatusChange(filthyDeal({ stage: 'picked_up' }), { stage: 'submitted', dead: null });
    await new Promise((resolve) => setImmediate(resolve));
    expect(update).not.toHaveBeenCalled();
    expect(texting.sendAutomated).not.toHaveBeenCalled();

    const deal = filthyDeal({ stage: 'picked_up' });
    const decision = decideCustomerStatusAutoText({
      statusEnabled: true,
      autoEnabled: false,
      previous: { ...deal, stage: 'submitted' },
      current: deal,
      phone: CUSTOMER_PHONE,
      optedOut: false,
      withinHours: true,
    });
    expect(decision).toEqual({ action: 'skip', reason: 'disabled' });
    expect(decideCustomerStatusAutoText({
      statusEnabled: true,
      autoEnabled: true,
      previous: deal,
      current: deal,
      phone: CUSTOMER_PHONE,
      optedOut: true,
      withinHours: true,
    })).toEqual({ action: 'skip', reason: 'unchanged' });
  });

  test('when enabled, texts a real stage change inside sending hours and waits outside them', async () => {
    process.env[AUTO] = 'true';
    texting.isOptedOut.mockResolvedValue(false);
    texting.sendAutomated.mockResolvedValue(true);
    jest.spyOn(DealDeskDeal, 'findOneAndUpdate').mockImplementation(async () => ({ _id: DEAL, organizationId: ORG }) as any);
    jest.spyOn(DealDeskDeal, 'updateOne').mockResolvedValue({} as any);
    mockAudit();
    mockDealer();
    const current = filthyDeal({
      stage: 'picked_up',
      fourSquare: { purchaseType: 'cash', salePrice: 9000, downPaymentMethod: 'cash' },
      documents: [{ kind: 'drivers_license' }],
      creditApp: { consent: { granted: true }, grossMonthlyIncome: 4000, references: [{ name: 'Ann' }, { name: 'Bo' }] },
      depositRequested: false,
      customerStatusLink: undefined,
    });
    const sent = await onCustomerStageChange(current, { stage: 'submitted', dead: null }, undefined, NOON);
    expect(sent).toEqual({ action: 'send' });
    expect(texting.sendAutomated).toHaveBeenCalledTimes(1);
    expect(texting.sendStaff).not.toHaveBeenCalled();
    const body = texting.sendAutomated.mock.calls[0][0].body as string;
    expect(body).toContain('Reply STOP to opt out.');
    expect(body).toContain('https://desk.example/status/');
    expect(customerStage({ ...current, stage: 'submitted' })).toBe('received');
    expect(customerStage(current)).toBe('reviewing');

    texting.sendAutomated.mockClear();
    const waited = await onCustomerStageChange(current, { stage: 'submitted', dead: null }, undefined, NIGHT);
    expect(waited).toEqual({ action: 'defer' });
    expect(texting.sendAutomated).not.toHaveBeenCalled();
    expect(DealDeskDeal.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: DEAL }),
      { $set: { 'customerStatusLink.pendingAutoText': true } },
    );

    texting.isOptedOut.mockResolvedValue(true);
    const blocked = await onCustomerStageChange(current, { stage: 'submitted', dead: null }, undefined, NOON);
    expect(blocked).toEqual({ action: 'skip', reason: 'opted_out' });
    expect(texting.sendAutomated).not.toHaveBeenCalled();

    texting.isOptedOut.mockResolvedValue(false);
    const { hasActiveSmsConsent } = jest.requireMock('../../src/services/smsConsent') as { hasActiveSmsConsent: jest.Mock };
    hasActiveSmsConsent.mockResolvedValue(false);
    const noConsent = await onCustomerStageChange(current, { stage: 'submitted', dead: null }, undefined, NOON);
    expect(noConsent).toEqual({ action: 'skip', reason: 'no_consent' });
    expect(texting.sendAutomated).not.toHaveBeenCalled();
    hasActiveSmsConsent.mockResolvedValue(true);
  });
});

describe('route mount', () => {
  test('authed routes sit on the deal desk router and the public route is rate limited', () => {
    const deskRoutes = fs.readFileSync(path.join(__dirname, '../../src/routes/dealDesk.routes.ts'), 'utf8');
    const index = fs.readFileSync(path.join(__dirname, '../../src/routes/index.ts'), 'utf8');
    expect(deskRoutes).toContain('router.use(crmAuth())');
    expect(deskRoutes).toContain("router.post('/deals/:id/customer-status-link'");
    expect(deskRoutes).toContain("router.delete('/deals/:id/customer-status-link'");
    expect(deskRoutes).toContain("router.post('/deals/:id/customer-status-text'");
    expect(index).toContain('path: "/public/deal-status"');
  });

  test('the public route answers 404 until the rate limit trips', async () => {
    const app = express();
    app.use('/api/public/deal-status', dealStatusRouter);
    app.use((error: any, _req: any, res: any, _next: any) => {
      res.status(error.statusCode || 500).json({ message: error.message });
    });
    let last = 0;
    for (let i = 0; i < 31; i += 1) {
      const res = await request(app).get('/api/public/deal-status/not-a-real-token');
      last = res.status;
      if (i < 30) expect(res.status).toBe(404);
    }
    expect(last).toBe(429);
  });
});

describe('deal load scope', () => {
  test('a draft the caller cannot open is hidden', async () => {
    desk();
    jest.spyOn(access, 'contextFromRequest').mockResolvedValue({
      actor: { id: ACTOR, name: 'Jordan Blake', role: 'employee', orgId: ORG },
      settings: {} as any,
      roles: { isAdmin: false, isManager: false, isReviewer: false, isFm: false, isStaff: false },
    } as any);
    jest.spyOn(DealDeskDeal, 'findOne').mockResolvedValue(filthyDeal({
      stage: 'draft',
      salesperson: { id: 'someone-else', name: 'Samson Sales' },
      createdBy: { id: 'someone-else', name: 'Samson Sales' },
      reviewer: { id: 'someone-else', name: 'Pat Reviewer' },
      financeManager: { id: 'someone-else', name: 'Jordan Blake' },
    }) as any);
    await expect(loadCustomerStatusDeal({ params: { id: DEAL } } as any)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('issue and revoke helpers', () => {
  test('issue writes the hash for the org on the deal', async () => {
    const deal = filthyDeal({ stage: 'submitted', customerStatusLink: undefined });
    const update = jest.spyOn(DealDeskDeal, 'findOneAndUpdate').mockResolvedValue(deal as any);
    mockAudit();
    const issued = await issueCustomerStatusLink(deal, { id: ACTOR, name: 'Jordan Blake', orgId: ORG }, NOW);
    expect(String((update.mock.calls[0][0] as any).organizationId)).toBe(ORG);
    expect((update.mock.calls[0][1] as any).$set.customerStatusLink.tokenHash).toBe(
      hashStatusToken(decodeURIComponent(issued.url.split('/status/')[1])),
    );
    const revoked = await revokeCustomerStatusLink({
      ...deal,
      customerStatusLink: { expiresAt: new Date('2026-07-01T00:00:00.000Z'), revokedAt: null },
    }, { id: ACTOR, name: 'Jordan Blake' }, NOW);
    expect(revoked).toEqual({ revoked: true });
  });
});
