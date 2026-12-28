jest.mock('../../src/utils/leadRepSlot', () => ({ repSlotForUser: jest.fn() }));

import mongoose from 'mongoose';
import { repSlotForUser } from '../../src/utils/leadRepSlot';
import { LIFECYCLE_TERMINAL_STATUSES } from '../../src/constants/leadStatus';
import {
  LEAD_INBOX_SCOPE,
  TAKE_OVER_REFUSED_MESSAGE,
  TAKE_OVER_WAIT_MINUTES,
  customerWaitedForTakeOver,
  inboxScopeCondition,
  isPlainSalesRep,
  isSalesRepTakeOver,
  plainSalesRepLeadCondition,
  salesRepTakeOverFilter,
  takeOverCutoff,
} from '../../src/utils/leadRepAccess';

const slotOf = repSlotForUser as unknown as jest.Mock;
const newId = () => new mongoose.Types.ObjectId().toHexString();
const now = new Date('2026-12-19T18:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const orgId = newId();
const me = newId();
const teammate = newId();
const other = newId();
const rep = (more: Record<string, unknown> = {}) => ({ userId: me, canManage: false, ...more });
const waitingLead = (minutes: number | null, assignedTo: unknown = teammate) =>
  ({ assignedTo, followUp: minutes === null ? {} : { awaitingReplySince: minutesAgo(minutes) } });

beforeEach(() => {
  slotOf.mockReset();
  slotOf.mockResolvedValue('sales');
});

describe('leadRepAccess constants', () => {
  it('keeps one wait time, one scope name and the exact refusal text', () => {
    expect(TAKE_OVER_WAIT_MINUTES).toBe(60);
    expect(LEAD_INBOX_SCOPE).toBe('inbox');
    expect(TAKE_OVER_REFUSED_MESSAGE).toBe('This lead already has a sales rep. You can take it over once the customer has waited 1 hour with no reply.');
  });
});

describe('takeOverCutoff', () => {
  it('is exactly 60 minutes before now', () => {
    expect(takeOverCutoff(now).getTime()).toBe(now.getTime() - 60 * 60_000);
  });
});

describe('customerWaitedForTakeOver', () => {
  it('is true at 61 minutes and at exactly 60 minutes', () => {
    expect(customerWaitedForTakeOver(waitingLead(61), now)).toBe(true);
    expect(customerWaitedForTakeOver(waitingLead(60), now)).toBe(true);
  });

  it('is false under 60 minutes, with no wait, or with a bad date', () => {
    expect(customerWaitedForTakeOver(waitingLead(59), now)).toBe(false);
    expect(customerWaitedForTakeOver(waitingLead(null), now)).toBe(false);
    expect(customerWaitedForTakeOver({}, now)).toBe(false);
    expect(customerWaitedForTakeOver(null, now)).toBe(false);
    expect(customerWaitedForTakeOver({ followUp: { awaitingReplySince: 'not a date' } }, now)).toBe(false);
  });

  it('is false on closed leads, like the Needs reply chip', () => {
    for (const status of ['Sold', 'Bought Elsewhere', 'Closed', 'No Longer Interested', 'Do Not Contact']) {
      expect(customerWaitedForTakeOver({ ...waitingLead(120), status }, now)).toBe(false);
    }
    expect(customerWaitedForTakeOver({ ...waitingLead(120), status: 'Contacted' }, now)).toBe(true);
  });

  it('accepts a date saved as text', () => {
    expect(customerWaitedForTakeOver({ followUp: { awaitingReplySince: minutesAgo(90).toISOString() } }, now)).toBe(true);
  });
});

const clauseText = (condition: unknown) => JSON.stringify(condition);

describe('plainSalesRepLeadCondition', () => {
  it('shows free leads, my leads, my split and online leads, and leads waiting 1 hour', () => {
    const condition = plainSalesRepLeadCondition(me, now) as any;
    const text = clauseText(condition);
    expect(text).toContain('assignedTo');
    expect(text).toContain(me);
    expect(text).toContain('splitRep.userId');
    expect(text).toContain('onlineRep');
    expect(text).not.toContain('helperReps');
    const waited = condition.$or[condition.$or.length - 1];
    expect(waited['followUp.awaitingReplySince'].$lte.getTime()).toBe(takeOverCutoff(now).getTime());
    expect(waited.status).toEqual({ $nin: LIFECYCLE_TERMINAL_STATUSES });
  });

  it('keeps only free and waiting leads when the person id is missing or bad', () => {
    for (const id of [null, '', 'nope']) {
      const condition = plainSalesRepLeadCondition(id, now) as any;
      expect(clauseText(condition)).toContain('assignedTo');
      expect(clauseText(condition)).not.toContain('splitRep.userId');
      const waited = condition.$or[condition.$or.length - 1];
      expect(waited['followUp.awaitingReplySince'].$lte.getTime()).toBe(takeOverCutoff(now).getTime());
      expect(waited.status).toEqual({ $nin: LIFECYCLE_TERMINAL_STATUSES });
    }
  });

  it('still shows a rep their own leads when the staff User id is missing but the CRM user id is known', () => {
    const condition = plainSalesRepLeadCondition(null, now, me) as any;
    expect(clauseText(condition)).toContain(me);
    expect(clauseText(condition)).toContain('splitRep.userId');
    expect(clauseText(condition)).toContain('onlineRep');
  });

  it('matches both the staff User id and the CRM user id when they differ', () => {
    const condition = plainSalesRepLeadCondition(me, now, other) as any;
    expect(clauseText(condition)).toContain(me);
    expect(clauseText(condition)).toContain(other);
  });

  it('matches a lead stored with the sales rep name, including when an online rep is also set', () => {
    const condition = plainSalesRepLeadCondition(me, now, null, { ids: [me], names: ['Randall Gorham'] }) as any;
    const text = clauseText(condition);
    expect(text).toContain('randall gorham');
    expect(text).toContain('splitRep.name');
    expect(text).toContain(me);
  });

  it('matches a legacy assignedTo value saved as a hex string', () => {
    const condition = plainSalesRepLeadCondition(me, now) as any;
    expect(clauseText(condition)).toContain('$convert');
    expect(clauseText(condition)).toContain(me);
  });
});

describe('isPlainSalesRep', () => {
  it('is false for no viewer, managers, admins and the Online Team', async () => {
    expect(await isPlainSalesRep(orgId, null)).toBe(false);
    expect(await isPlainSalesRep(orgId, rep({ canManage: true }))).toBe(false);
    expect(await isPlainSalesRep(orgId, rep({ role: 'admin' }))).toBe(false);
    expect(await isPlainSalesRep(orgId, rep({ role: 'manager' }))).toBe(false);
    slotOf.mockResolvedValue('online');
    expect(await isPlainSalesRep(orgId, rep())).toBe(false);
  });

  it('is true for a sales rep and looks up their spot', async () => {
    expect(await isPlainSalesRep(orgId, rep({ role: 'employee' }))).toBe(true);
    expect(slotOf).toHaveBeenCalledWith(orgId, me);
  });

  it('does not look up the spot for a manager', async () => {
    await isPlainSalesRep(orgId, rep({ canManage: true }));
    expect(slotOf).not.toHaveBeenCalled();
  });
});

describe('inboxScopeCondition', () => {
  it('is null for no viewer, managers and online reps', async () => {
    expect(await inboxScopeCondition(orgId, null, now)).toBeNull();
    expect(await inboxScopeCondition(orgId, rep({ canManage: true }), now)).toBeNull();
    slotOf.mockResolvedValue('online');
    expect(await inboxScopeCondition(orgId, rep(), now)).toBeNull();
  });

  it('is the plain sales rep condition for a sales rep', async () => {
    expect(await inboxScopeCondition(orgId, rep(), now)).toEqual(plainSalesRepLeadCondition(me, now));
  });

  it('keeps the Dec 22 inbox rule and still shows own leads when staff mapping failed', async () => {
    const viewer = { userId: null, actorId: me, canManage: false, role: 'employee' };
    expect(await inboxScopeCondition(orgId, viewer, now)).toEqual(plainSalesRepLeadCondition(null, now, me, { ids: [me], names: [] }));
    const condition = (await inboxScopeCondition(orgId, viewer, now)) as any;
    expect(clauseText(condition)).toContain(me);
    expect(clauseText(condition)).toContain('assignedTo');
  });
});

describe('isSalesRepTakeOver', () => {
  it('is false for an empty spot, the same person, or my own lead', () => {
    expect(isSalesRepTakeOver({ assignedTo: null }, other, me)).toBe(false);
    expect(isSalesRepTakeOver({ assignedTo: teammate }, teammate, me)).toBe(false);
    expect(isSalesRepTakeOver({ assignedTo: new mongoose.Types.ObjectId(teammate) }, teammate, me)).toBe(false);
    expect(isSalesRepTakeOver({ assignedTo: me }, other, me)).toBe(false);
    expect(isSalesRepTakeOver({ assignedTo: me }, null, me)).toBe(false);
  });

  it('is true when someone else holds the lead and it goes to another person or is removed', () => {
    expect(isSalesRepTakeOver({ assignedTo: teammate }, me, me)).toBe(true);
    expect(isSalesRepTakeOver({ assignedTo: teammate }, other, me)).toBe(true);
    expect(isSalesRepTakeOver({ assignedTo: teammate }, null, me)).toBe(true);
    expect(isSalesRepTakeOver({ assignedTo: teammate }, '', null)).toBe(true);
  });
});

describe('salesRepTakeOverFilter', () => {
  const waitedFilter = {
    'followUp.awaitingReplySince': { $lte: takeOverCutoff(now) },
    status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
  };

  it('refuses a plain sales rep before the customer waited 1 hour', async () => {
    expect(await salesRepTakeOverFilter(orgId, waitingLead(59), me, rep(), now)).toBeNull();
    expect(await salesRepTakeOverFilter(orgId, waitingLead(null), me, rep(), now)).toBeNull();
    expect(await salesRepTakeOverFilter(orgId, waitingLead(10), null, rep(), now)).toBeNull();
  });

  it('refuses a plain sales rep on a closed lead even with an old wait', async () => {
    expect(await salesRepTakeOverFilter(orgId, { ...waitingLead(120), status: 'Bought Elsewhere' }, me, rep(), now)).toBeNull();
    expect(await salesRepTakeOverFilter(orgId, { ...waitingLead(120), status: 'Do Not Contact' }, null, rep(), now)).toBeNull();
  });

  it('allows a plain sales rep once the customer waited 1 hour and keeps that rule for the save', async () => {
    expect(await salesRepTakeOverFilter(orgId, waitingLead(60), me, rep(), now)).toEqual(waitedFilter);
    expect(await salesRepTakeOverFilter(orgId, { ...waitingLead(61), status: 'Contacted' }, null, rep(), now)).toEqual(waitedFilter);
  });

  it('allows managers, admins and the Online Team anytime with no extra save rule', async () => {
    expect(await salesRepTakeOverFilter(orgId, waitingLead(null), me, rep({ canManage: true }), now)).toEqual({});
    expect(await salesRepTakeOverFilter(orgId, waitingLead(null), me, rep({ role: 'admin' }), now)).toEqual({});
    slotOf.mockResolvedValue('online');
    expect(await salesRepTakeOverFilter(orgId, waitingLead(null), me, rep(), now)).toEqual({});
  });

  it('allows an empty spot, the same person, and handing off my own lead', async () => {
    expect(await salesRepTakeOverFilter(orgId, waitingLead(null, null), me, rep(), now)).toEqual({});
    expect(await salesRepTakeOverFilter(orgId, waitingLead(null), teammate, rep(), now)).toEqual({});
    expect(await salesRepTakeOverFilter(orgId, waitingLead(null, me), teammate, rep(), now)).toEqual({});
    expect(slotOf).not.toHaveBeenCalled();
  });
});
