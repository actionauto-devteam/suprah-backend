/**
 * Signing a Deal Desk deal marks its linked CRM lead Sold, through the shared
 * lead-status service, without writing to DealersCloud or messaging customers.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

const mockState: { deal: any; leads: any[] } = { deal: null, leads: [] };
const mockLeadUpdate = jest.fn();
const mockLeadFind = jest.fn();
const mockNotify = jest.fn();
const mockActivity = jest.fn();
const mockPurchase = jest.fn();
const mockCredit = jest.fn();
const mockClear = jest.fn();
const mockEmit = jest.fn();
const mockLogError = jest.fn();
const mockSend = jest.fn();

function mockId(v: any): string {
  if (v == null) return '';
  if (typeof v === 'object' && v._id) return String(v._id);
  return String(v);
}

function mockMatches(lead: any, filter: any): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([key, cond]: [string, any]) => {
    if (key === '$or') return (cond as any[]).some((f) => mockMatches(lead, f));
    const value = key.split('.').reduce((o: any, k) => (o == null ? undefined : o[k]), lead);
    if (cond && typeof cond === 'object' && !(cond as any)._bsontype && !Array.isArray(cond) && cond.constructor === Object) {
      if ('$in' in cond) return cond.$in.map(String).includes(String(value));
      if ('$exists' in cond) return (value !== undefined) === cond.$exists;
      if ('$ne' in cond) return String(value) !== String(cond.$ne);
      if ('$regex' in cond) return new RegExp(cond.$regex).test(String(value || ''));
      return true;
    }
    if (cond === null) return value == null;
    return mockId(value) === mockId(cond);
  });
}

function mockQuery(get: () => any) {
  const q: any = {
    select: () => q,
    limit: () => q,
    sort: () => q,
    lean: async () => get(),
    then: (resolve: any, reject: any) => Promise.resolve().then(get).then(resolve, reject),
  };
  return q;
}

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findById: async () => mockState.deal,
    findOneAndUpdate: async (filter: any, update: any) => {
      if (!mockState.deal || mockState.deal.stage !== filter.stage) return null;
      const next = { ...mockState.deal, ...update.$set };
      for (const key of Object.keys(update.$unset || {})) delete next[key];
      mockState.deal = next;
      return { ...next, customer: { ...(next.customer || {}) } };
    },
    updateOne: async (_filter: any, update: any) => {
      if (update.$set?.['customer.leadId']) mockState.deal.customer.leadId = update.$set['customer.leadId'];
      return { modifiedCount: 1 };
    },
  },
}));

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: {
    findOne: (filter: any) => mockQuery(() => {
      const lead = mockState.leads.find((l) => mockMatches(l, filter));
      return lead ? { ...lead, statusHistory: [...(lead.statusHistory || [])] } : null;
    }),
    find: (filter: any) => {
      mockLeadFind(filter);
      return mockQuery(() => mockState.leads.filter((l) => mockMatches(l, filter)));
    },
    findOneAndUpdate: async (filter: any, update: any) => {
      mockLeadUpdate(filter, update);
      const lead = mockState.leads.find((l) => mockMatches(l, filter));
      if (!lead) return null;
      Object.assign(lead, update.$set);
      if (update.$push?.statusHistory) lead.statusHistory = [...(lead.statusHistory || []), update.$push.statusHistory];
      return { ...lead };
    },
    updateOne: jest.fn(),
  },
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskEvent: { create: jest.fn().mockResolvedValue({}) },
  DealDeskMessage: {
    create: jest.fn().mockResolvedValue({ toObject: () => ({}) }),
    findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => null }) }) }),
  },
}));
jest.mock('../../src/services/dealDesk/realtime', () => ({ emitDealChanged: jest.fn(), emitDealMessage: jest.fn() }));
jest.mock('../../src/services/dealDesk/approvalAccuracy.service', () => ({ trackApprovalTransition: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/services/dealDesk/customerStatusNotify', () => ({ noteCustomerStatusChange: jest.fn() }));
jest.mock('../../src/services/dealDesk/access', () => ({
  getSettings: jest.fn().mockResolvedValue({}),
  rolesFor: jest.fn().mockReturnValue({ isFm: true, isManager: true }),
}));
jest.mock('../../src/services/dealDesk/vehicleSoldGuard', () => ({
  assertFiNotBlockedBySoldVehicle: jest.fn(),
  propagateSoldFromDeal: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/dealDesk/turnCars', () => ({ recordTurnCarOutcome: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/services/dealDesk/missingItemAutoText', () => ({ scheduleMissingItemReminders: jest.fn() }));
jest.mock('../../src/services/activity.service', () => ({
  __esModule: true,
  default: { createActivity: (...args: unknown[]) => mockActivity(...args) },
}));
jest.mock('../../src/utils/safeNotification', () => ({ safeCreateNotification: (...args: unknown[]) => mockNotify(...args) }));
jest.mock('../../src/services/customerPurchase.service', () => ({
  recordPurchaseFromSoldLeadSafely: (...args: unknown[]) => mockPurchase(...args),
}));
jest.mock('../../src/services/leadSoldCredit.service', () => ({
  entersSoldGroup: (from: unknown, to: unknown) => {
    const sold = ['Sold', 'In Finance', 'Online Financing'];
    return !sold.includes(String(from)) && sold.includes(String(to));
  },
  saveSoldCredit: (...args: unknown[]) => mockCredit(...args),
}));
jest.mock('../../src/utils/leadActivity', () => ({ clearLeadAwaitingReply: (...args: unknown[]) => mockClear(...args) }));
jest.mock('../../src/utils/socketEmitter', () => ({
  getSocketIO: () => ({ to: () => ({ emit: (...args: unknown[]) => mockEmit(...args) }) }),
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
}));
jest.mock('../../src/services/communication.service', () => ({
  sendAutomatedSms: (...args: unknown[]) => mockSend(...args),
}));
jest.mock('../../src/services/dealDeskDcHandoff.service', () => ({
  sendToDealersCloud: (...args: unknown[]) => mockSend(...args),
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: (...args: unknown[]) => mockLogError(...args), debug: jest.fn() },
}));

import Lead from '../../src/models/lead.model';
import { transition } from '../../src/services/dealDesk/queue';
import { markLinkedLeadSoldSafe } from '../../src/services/dealDesk/leadSoldOnSigned';
import { readFileSync } from 'fs';
import { join } from 'path';

const ORG = '64b000000000000000000099';
const OTHER_ORG = '64b000000000000000000098';
const DEAL = '64b000000000000000000010';
const LEAD = '64b000000000000000000020';
const LEAD2 = '64b000000000000000000021';
const actor = { id: '64b000000000000000000001', name: 'Riley FM', role: 'manager' as const, orgId: ORG };
const FLAG = 'DEAL_DESK_LEAD_SOLD_ON_SIGNED';
const originalFlag = process.env[FLAG];

function setup(stage = 'in_fi', leadStatus = 'Contacted', extra: Record<string, unknown> = {}) {
  const enteredAt = new Date('2026-12-01T00:00:00.000Z');
  mockState.deal = {
    _id: DEAL,
    organizationId: ORG,
    dealNumber: 217,
    stage,
    stageEnteredAt: enteredAt,
    stageHistory: [{ stage, enteredAt }],
    customer: { firstName: 'Dana', lastName: 'Cole', phone: '8015550142', leadId: LEAD },
    financeManager: { id: actor.id, name: actor.name },
    ...extra,
  };
  mockState.leads = [{
    _id: LEAD,
    organizationId: ORG,
    firstName: 'Dana',
    lastName: 'Cole',
    phone: '8015550142',
    status: leadStatus,
    statusHistory: [],
  }];
}

const move = (to: any, opts: any = {}) => transition({ ...mockState.deal } as any, to, actor as any, opts);
const lead = () => mockState.leads[0];

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env[FLAG];
  setup();
});

afterAll(() => {
  if (originalFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = originalFlag;
});

describe('Deal Desk marks the linked CRM lead Sold', () => {
  test('Signed marks the lead Sold and records history and activity', async () => {
    const updated: any = await move('signed');
    expect(updated.stage).toBe('signed');
    expect(lead().status).toBe('Sold');
    const note = 'Marked Sold by Deal Desk (deal #217 signed by Riley FM)';
    expect(lead().statusHistory).toEqual([
      expect.objectContaining({ from: 'Contacted', to: 'Sold', changedBy: actor.id, reason: note, dealDeskDealId: DEAL }),
    ]);
    expect(mockActivity).toHaveBeenCalledWith(expect.objectContaining({ description: note, title: 'Lead Status Updated' }));
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ userId: actor.id, type: 'lead_status_changed' }));
    expect(mockCredit).toHaveBeenCalledWith(ORG, LEAD);
    expect(mockClear).toHaveBeenCalled();
    expect(mockEmit).toHaveBeenCalledWith('lead:update', expect.objectContaining({ _id: LEAD, status: 'Sold' }));
    await new Promise((r) => setImmediate(r));
    expect(mockPurchase).toHaveBeenCalledWith(ORG, LEAD, { userId: actor.id, name: 'Riley FM' });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('moves a lead from In Finance to Sold and keeps its existing sold credit', async () => {
    setup('in_fi', 'In Finance');
    await move('signed');
    expect(lead().status).toBe('Sold');
    expect(mockCredit).not.toHaveBeenCalled();
  });

  test('is idempotent and leaves an already Sold lead untouched', async () => {
    await move('signed');
    await markLinkedLeadSoldSafe(mockState.deal, 'in_fi', 'signed', actor);
    await move('funded');
    expect(mockLeadUpdate).toHaveBeenCalledTimes(1);
    expect(lead().statusHistory).toHaveLength(1);
    expect(mockActivity).toHaveBeenCalledTimes(1);

    setup('in_fi', 'Sold');
    lead().statusHistory = [{ from: 'New', to: 'Sold', reason: 'Manual' }];
    mockLeadUpdate.mockClear();
    await move('signed');
    expect(lead().statusHistory).toEqual([{ from: 'New', to: 'Sold', reason: 'Manual' }]);
    expect(mockLeadUpdate).not.toHaveBeenCalled();
  });

  test('Funded marks the lead Sold when it skips Signed', async () => {
    await move('funded', { force: true });
    expect(lead().status).toBe('Sold');
    expect(lead().statusHistory[0].reason).toBe('Marked Sold by Deal Desk (deal #217 funded by Riley FM)');
  });

  test('does nothing for earlier stages or a rejected transition', async () => {
    setup('working');
    await move('follow_up');
    expect(mockState.deal.stage).toBe('follow_up');
    expect(lead().status).toBe('Contacted');
    setup('draft');
    await expect(move('signed', { match: {} , force: false })).rejects.toThrow();
    expect(lead().status).toBe('Contacted');
    expect(mockLeadUpdate).not.toHaveBeenCalled();
  });

  test('does not change the lead when the deal update loses a race', async () => {
    const stale = { ...mockState.deal, stage: 'submitted' };
    await expect(transition(stale as any, 'signed', actor as any, { force: true })).rejects.toThrow();
    expect(lead().status).toBe('Contacted');
  });

  test('moving back, cancelling, or later funding does not revert or override the lead', async () => {
    await move('signed');
    await move('in_fi');
    expect(lead().status).toBe('Sold');
    await move('cancelled');
    expect(lead().status).toBe('Sold');

    setup();
    await move('signed');
    lead().status = 'Follow Up'; // staff override
    await move('follow_up');
    await move('signed', { force: true });
    await move('funded');
    await move('signed', { force: true }); // undo Funded
    expect(lead().status).toBe('Follow Up');
  });

  test('the flag turns the behavior off only when set to false', async () => {
    process.env[FLAG] = 'false';
    const updated: any = await move('signed');
    expect(updated.stage).toBe('signed');
    expect(lead().status).toBe('Contacted');
    expect(mockLeadUpdate).not.toHaveBeenCalled();

    setup();
    process.env[FLAG] = 'true';
    await move('signed');
    expect(lead().status).toBe('Sold');
  });

  test('a lead update error is logged and the deal still becomes Signed', async () => {
    const spy = jest.spyOn(Lead, 'findOneAndUpdate').mockRejectedValueOnce(new Error('database unavailable') as never);
    const updated: any = await move('signed');
    expect(updated.stage).toBe('signed');
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'database unavailable', dealId: DEAL }),
      '[deal-desk] Could not mark the linked CRM lead Sold',
    );
    spy.mockRestore();
  });

  test('a secondary failure does not undo Sold or fail the transition', async () => {
    mockActivity.mockRejectedValueOnce(new Error('activity failed'));
    const updated: any = await move('signed');
    expect(updated.stage).toBe('signed');
    expect(lead().status).toBe('Sold');
    expect(mockEmit).toHaveBeenCalledWith('lead:update', expect.anything());
  });

  test('preserves Do Not Contact', async () => {
    setup('in_fi', 'Do Not Contact');
    await move('signed');
    expect(lead().status).toBe('Do Not Contact');
    expect(mockLeadUpdate).not.toHaveBeenCalled();
  });

  test('follows a combined lead to the surviving lead', async () => {
    lead().status = 'Closed';
    lead().combinedInto = { leadId: LEAD2 };
    mockState.leads.push({ _id: LEAD2, organizationId: ORG, firstName: 'Dana', status: 'Working', statusHistory: [] });
    await move('signed');
    expect(lead().status).toBe('Closed');
    expect(mockState.leads[1].status).toBe('Sold');
  });

  test('does not touch a lead in another organization', async () => {
    lead().organizationId = OTHER_ORG;
    await move('signed');
    expect(lead().status).toBe('Contacted');
  });

  test('links and marks a unique matching lead when the deal was not linked yet', async () => {
    setup('in_fi', 'Contacted', { customer: { firstName: 'Dana', phone: '8015550142' } });
    await move('signed');
    expect(lead().status).toBe('Sold');
    expect(String(mockState.deal.customer.leadId)).toBe(LEAD);
  });

  test('leaves ambiguous or missing leads alone', async () => {
    setup('in_fi', 'Contacted', { customer: { firstName: 'Dana', phone: '8015550142' } });
    mockState.leads.push({ ...lead(), _id: LEAD2, statusHistory: [] });
    await move('signed');
    expect(mockState.leads.map((l) => l.status)).toEqual(['Contacted', 'Contacted']);

    setup('in_fi', 'Contacted', { customer: { firstName: 'Dana' } });
    const updated: any = await move('signed');
    expect(updated.stage).toBe('signed');
    expect(lead().status).toBe('Contacted');
  });

  test('does not overwrite a concurrent manual status change', async () => {
    const spy = jest.spyOn(Lead, 'findOneAndUpdate').mockImplementationOnce((async () => {
      lead().status = 'Bought Elsewhere';
      return null;
    }) as any);
    await move('signed');
    expect(lead().status).toBe('Bought Elsewhere');
    expect(mockActivity).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('Deal Desk history entries do not start CRM automations', () => {
    const engine = readFileSync(join(__dirname, '../../src/services/crmAutomationEngine.service.ts'), 'utf8');
    expect(engine).toContain("!entry.automationId && !entry.dealDeskDealId");
  });
});
