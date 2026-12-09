jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/utils/safeNotification', () => ({
  notifyOrgAdmins: jest.fn().mockResolvedValue(undefined),
  notifyUsers: jest.fn().mockResolvedValue(undefined),
  safeCreateNotification: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/leadConversation.service', () => ({
  ...jest.requireActual('../src/services/leadConversation.service'),
  loadLeadEmails: jest.fn(),
}));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import Lead from '../src/models/lead.model';
import CrmUser from '../src/models/CrmUser.model';
import User from '../src/models/User.model';
import CannedReply from '../src/models/cannedReply.model';
import LeadCombineRun from '../src/models/LeadCombineRun.model';
import LeadCombineRecord from '../src/models/LeadCombineRecord.model';
import LeadIntakeAudit from '../src/models/LeadIntakeAudit.model';
import { loadLeadEmails } from '../src/services/leadConversation.service';
import { addEmailContent, createExtensionLead } from '../src/services/crmExtension.service';
import { combineLeadHandler, editLeadHandler, lookupHandler, templatesHandler } from '../src/controllers/crmExtension.controller';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ids = {
  rep: new mongoose.Types.ObjectId(),
  otherRep: new mongoose.Types.ObjectId(),
  manager: new mongoose.Types.ObjectId(),
  admin: new mongoose.Types.ObjectId(),
};
const people: Record<string, any> = {};
const leads: Record<string, mongoose.Types.ObjectId> = {};
const mockedEmails = loadLeadEmails as jest.Mock;

async function call(handler: any, who: string, extra: Record<string, any> = {}) {
  const res: any = { code: 200 };
  res.status = (code: number) => { res.code = code; return res; };
  res.set = () => res;
  let failure: any = null;
  await new Promise<void>((resolve) => {
    res.json = (body: any) => { res.body = body; resolve(); return res; };
    handler({ orgId: ORG, crmUser: people[who], params: {}, query: {}, body: {}, headers: {}, ip: '127.0.0.1', ...extra }, res, (err?: any) => { failure = err || null; resolve(); });
  });
  if (failure) return { code: failure.statusCode || 500, body: null, message: failure.message, errors: failure.errors || [] };
  return { code: res.code, body: res.body?.data, message: res.body?.message, errors: [] };
}

async function cleanup() {
  await Promise.all([
    Organization.collection.deleteMany({ _id: orgId }),
    Lead.collection.deleteMany({ organizationId: orgId }),
    CrmUser.collection.deleteMany({ organizationId: orgId }),
    User.collection.deleteMany({ organizationId: orgId }),
    CannedReply.collection.deleteMany({ organizationId: orgId }),
    LeadCombineRun.collection.deleteMany({ organizationId: orgId }),
    LeadCombineRecord.collection.deleteMany({ organizationId: orgId }),
    LeadIntakeAudit.collection.deleteMany({ organizationId: orgId }),
  ]);
}

describe('Real-DB: extension templates, edit, combine and email content (local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await cleanup();
    await Organization.collection.insertOne({ _id: orgId, name: 'Extension Motors', slug: `ext-${orgId}`, status: 'active' } as any);
    const crm = (id: mongoose.Types.ObjectId, role: string, name: string) => ({ _id: id, organizationId: orgId, fullName: name, username: `u-${id}`, email: `u-${id}@example.com`, password: 'x', role, isActive: true });
    await CrmUser.collection.insertMany([
      crm(ids.rep, 'employee', 'Rita Rep'),
      crm(ids.otherRep, 'employee', 'Otto Rep'),
      crm(ids.manager, 'manager', 'Mona Manager'),
      crm(ids.admin, 'admin', 'Ada Admin'),
    ] as any[]);
    for (const key of Object.keys(ids) as Array<keyof typeof ids>) people[key] = await CrmUser.findById(ids[key]).lean();
    const base = { organizationId: orgId, source: 'Manual Entry', channel: 'sms', isRead: true, createdBy: ids.admin, createdAt: new Date('2026-11-01T17:00:00Z'), updatedAt: new Date('2026-11-01T17:00:00Z') };
    const inserted = await Lead.collection.insertMany([
      { ...base, firstName: 'Casey', lastName: 'Driver', phone: '(801) 555-0190', normalizedPhone: '+18015550190', status: 'Contacted', vehicle: { year: '2021', make: 'Toyota', model: 'Tacoma' } },
      { ...base, firstName: 'Casey', lastName: 'Duplicate', phone: '(801) 555-0190', normalizedPhone: '+18015550190', status: 'New', createdAt: new Date('2026-11-02T17:00:00Z') },
      { ...base, firstName: 'Dana', lastName: 'Restricted', phone: '(801) 555-0191', normalizedPhone: '+18015550191', status: 'Do Not Contact' },
    ] as any[]);
    leads.main = inserted.insertedIds[0] as any;
    leads.duplicate = inserted.insertedIds[1] as any;
    leads.dnc = inserted.insertedIds[2] as any;
    const reply = (title: string, body: string, createdBy: mongoose.Types.ObjectId, sharedWithTeam: boolean) => ({ organizationId: orgId, title, body, createdBy, isShared: true, sharedWithTeam, usageCount: 0, sortOrder: 0, createdAt: new Date(), updatedAt: new Date() });
    await CannedReply.collection.insertMany([
      reply('My follow up', 'Hi {{firstName}} {{lastName}}, still thinking about the {{vehicle}}?', ids.rep, false),
      reply('Team hours', 'We are open until 7 PM, {{firstName}}.', ids.manager, true),
      reply('Otto private', 'Otto only', ids.otherRep, false),
    ] as any[]);
  });

  afterAll(cleanup);

  it('gives the rep their own and team templates with the customer details filled in', async () => {
    const out = await call(templatesHandler, 'rep', { params: { id: String(leads.main) } });
    expect(out.code).toBe(200);
    const byTitle = Object.fromEntries((out.body.templates as any[]).map((t) => [t.title, t]));
    expect(Object.keys(byTitle).sort()).toEqual(['My follow up', 'Team hours']);
    expect(byTitle['My follow up']).toMatchObject({ body: 'Hi Casey Driver, still thinking about the 2021 Toyota Tacoma?', team: false, mine: true });
    expect(byTitle['Team hours']).toMatchObject({ body: 'We are open until 7 PM, Casey.', team: true, mine: false });
  });

  it('answers not found for templates on a missing lead', async () => {
    expect((await call(templatesHandler, 'rep', { params: { id: String(new mongoose.Types.ObjectId()) } })).code).toBe(404);
    expect((await call(templatesHandler, 'rep', { params: { id: 'bad' } })).code).toBe(404);
  });

  it('lets a rep fix the name and vehicle and returns the updated lead', async () => {
    const out = await call(editLeadHandler, 'rep', { params: { id: String(leads.main) }, body: { firstName: 'Casey', lastName: 'Drivers', vehicle: { model: 'Tacoma TRD' }, status: 'Sold' } });
    expect(out.code).toBe(200);
    expect(out.body.lead).toMatchObject({ id: String(leads.main), name: 'Casey Drivers', vehicle: '2021 Toyota Tacoma TRD' });
    expect(out.body.lead.details).toMatchObject({ firstName: 'Casey', lastName: 'Drivers', model: 'Tacoma TRD', year: '2021' });
    const saved: any = await Lead.findById(leads.main).lean();
    expect(saved.status).toBe('Contacted');
    expect(saved.lastName).toBe('Drivers');
  });

  it('refuses empty, too long and unknown-lead edits', async () => {
    expect((await call(editLeadHandler, 'rep', { params: { id: String(leads.main) }, body: {} })).code).toBe(400);
    expect((await call(editLeadHandler, 'rep', { params: { id: String(leads.main) }, body: { firstName: 'x'.repeat(61) } })).code).toBe(400);
    expect((await call(editLeadHandler, 'rep', { params: { id: String(leads.main) }, body: { firstName: '' } })).code).toBe(400);
    expect((await call(editLeadHandler, 'rep', { params: { id: 'bad' }, body: { firstName: 'A' } })).code).toBe(404);
    expect((await call(editLeadHandler, 'rep', { params: { id: String(new mongoose.Types.ObjectId()) }, body: { firstName: 'A' } })).code).toBe(404);
  });

  it('keeps the Do Not Contact rule: only an admin, with a reason, can change the contact', async () => {
    const rep = await call(editLeadHandler, 'rep', { params: { id: String(leads.dnc) }, body: { phone: '(801) 555-0199' } });
    expect(rep.code).toBe(403);
    expect(rep.errors[0]?.code).toBe('CONTACT_RESTRICTION_ADMIN_ONLY');
    const noReason = await call(editLeadHandler, 'admin', { params: { id: String(leads.dnc) }, body: { phone: '(801) 555-0199' } });
    expect(noReason.code).toBe(400);
    expect(noReason.errors[0]?.code).toBe('CONTACT_RESTRICTION_REASON_REQUIRED');
    expect(((await Lead.findById(leads.dnc).lean()) as any).phone).toBe('(801) 555-0191');
    const nameOnly = await call(editLeadHandler, 'rep', { params: { id: String(leads.dnc) }, body: { lastName: 'Restricted-Smith' } });
    expect(nameOnly.code).toBe(200);
  });

  it('lets every user combine, but only a manager or an admin when one lead is sold', async () => {
    const repLookup = await call(lookupHandler, 'rep', { body: { phone: '(801) 555-0190' } });
    expect(repLookup.code).toBe(200);
    expect(repLookup.body.canCombine).toBe(true);
    expect(repLookup.body.total).toBe(2);
    const managerLookup = await call(lookupHandler, 'manager', { body: { phone: '(801) 555-0190' } });
    expect(managerLookup.body.canCombine).toBe(true);

    const base = { organizationId: orgId, source: 'Manual Entry', channel: 'sms', isRead: true, createdBy: ids.admin, createdAt: new Date('2026-11-03T17:00:00Z'), updatedAt: new Date('2026-11-03T17:00:00Z') };
    const soldPair = await Lead.collection.insertMany([
      { ...base, firstName: 'Sam', lastName: 'Sold', phone: '(801) 555-0195', normalizedPhone: '+18015550195', status: 'Sold', assignedTo: ids.otherRep },
      { ...base, firstName: 'Sam', lastName: 'Again', phone: '(801) 555-0195', normalizedPhone: '+18015550195', status: 'New', assignedTo: ids.rep },
    ] as any[]);
    const sold = String(soldPair.insertedIds[0]);
    const again = String(soldPair.insertedIds[1]);
    const blocked = await call(combineLeadHandler, 'rep', { params: { id: again }, body: { mergeLeadId: sold } });
    expect(blocked.code).toBe(403);
    expect(blocked.message).toBe('One of these leads is sold, so only a manager or an admin can combine it.');
    expect(((await Lead.findById(sold).lean()) as any).combinedInto).toBeUndefined();
    expect((await call(combineLeadHandler, 'manager', { params: { id: sold }, body: { mergeLeadId: again } })).code).toBe(200);

    const repPair = await Lead.collection.insertMany([
      { ...base, firstName: 'Rae', lastName: 'Keep', phone: '(801) 555-0196', normalizedPhone: '+18015550196', status: 'Contacted', assignedTo: ids.rep },
      { ...base, firstName: 'Rae', lastName: 'Copy', phone: '(801) 555-0196', normalizedPhone: '+18015550196', status: 'New', assignedTo: ids.otherRep },
    ] as any[]);
    const keep = String(repPair.insertedIds[0]);
    const copy = String(repPair.insertedIds[1]);
    const repOut = await call(combineLeadHandler, 'rep', { params: { id: keep }, body: { mergeLeadId: copy } });
    expect(repOut.code).toBe(200);
    expect(repOut.body).toMatchObject({ mainLeadId: keep, combinedLeadIds: [copy] });
    expect(String(((await Lead.findById(copy).lean()) as any).combinedInto?.leadId)).toBe(keep);
  });

  it('lets a manager combine the duplicate, which then drops out of the lookup', async () => {
    const out = await call(combineLeadHandler, 'manager', { params: { id: String(leads.main) }, body: { mergeLeadId: String(leads.duplicate) } });
    expect(out.code).toBe(200);
    expect(out.body).toMatchObject({ mainLeadId: String(leads.main), combinedLeadIds: [String(leads.duplicate)] });
    const merged: any = await Lead.findById(leads.duplicate).lean();
    expect(String(merged.combinedInto?.leadId)).toBe(String(leads.main));
    const lookup = await call(lookupHandler, 'manager', { body: { phone: '(801) 555-0190' } });
    expect(lookup.body.total).toBe(1);
    expect(lookup.body.matches[0].id).toBe(String(leads.main));
    const again = await call(combineLeadHandler, 'manager', { params: { id: String(leads.main) }, body: { mergeLeadId: String(leads.duplicate) } });
    expect(again.code).toBe(409);
  });

  it('finds the kept lead when the number or email was only on a combined lead', async () => {
    const otherOrgLead = new mongoose.Types.ObjectId();
    const base = { organizationId: orgId, source: 'Manual Entry', channel: 'sms', isRead: true, status: 'Closed', createdAt: new Date('2026-10-01T17:00:00Z'), updatedAt: new Date('2026-10-01T17:00:00Z') };
    try {
      await Lead.collection.insertMany([
        { ...base, firstName: 'Casey', lastName: 'Older', phone: '(801) 555-0192', normalizedPhone: '+18015550192', email: 'casey.old@example.com', normalizedEmail: 'casey.old@example.com', combinedInto: { leadId: leads.duplicate, at: new Date(), previousStatus: 'New' } },
        { ...base, firstName: 'Stray', lastName: 'Lead', phone: '(801) 555-0193', normalizedPhone: '+18015550193', combinedInto: { leadId: otherOrgLead, at: new Date(), previousStatus: 'New' } },
        { ...base, _id: otherOrgLead, organizationId: new mongoose.Types.ObjectId(), firstName: 'Other', lastName: 'Dealer', phone: '(801) 555-0193', normalizedPhone: '+18015550193', status: 'New' },
      ] as any[]);
      const byPhone = await call(lookupHandler, 'rep', { body: { phone: '(801) 555-0192' } });
      expect(byPhone.code).toBe(200);
      expect(byPhone.body.total).toBe(1);
      expect(byPhone.body.matches.map((m: any) => m.id)).toEqual([String(leads.main)]);
      const byEmail = await call(lookupHandler, 'rep', { body: { email: 'Casey.Old@example.com' } });
      expect(byEmail.body.total).toBe(1);
      expect(byEmail.body.matches[0].id).toBe(String(leads.main));
      const shared = await call(lookupHandler, 'rep', { body: { phone: '(801) 555-0190' } });
      expect(shared.body.matches.map((m: any) => m.id)).toEqual([String(leads.main)]);
      const stray = await call(lookupHandler, 'rep', { body: { phone: '(801) 555-0193' } });
      expect(stray.body.total).toBe(0);
      const before = await Lead.countDocuments({ organizationId: orgId });
      const add = await createExtensionLead(ORG, people.rep, { firstName: 'Casey', phone: '(801) 555-0192' } as any);
      expect(add).toMatchObject({ created: false, leadId: String(leads.main) });
      expect(await Lead.countDocuments({ organizationId: orgId })).toBe(before);
    } finally {
      await Lead.collection.deleteMany({ _id: otherOrgLead });
    }
  });
});

describe('Extension history shows email content from the Gmail thread', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 20, 17, minute)).toISOString();
  const handling = (id: string, minute: number) => ({ id: `handling-email:${id}`, channel: 'email', direction: 'outbound', title: 'Email reply sent', subject: null, body: '', status: null, actor: 'Rita Rep', occurredAt: at(minute) });
  const text = (id: string, minute: number) => ({ id: `sms:${id}`, channel: 'sms', direction: 'outbound', title: 'Text sent', subject: null, body: 'Hi', status: 'delivered', actor: 'Rita Rep', occurredAt: at(minute) });
  const gmail = (gmailId: string, direction: 'inbound' | 'outbound', minute: number, body: string, subject = 'Re: 2021 Tacoma') => ({ gmailId, direction, from: direction === 'inbound' ? 'casey@example.com' : 'sales@dealer.com', fromName: direction === 'inbound' ? 'Casey Driver' : 'Rita Rep <sales@dealer.com>', subject, body, occurredAt: at(minute), attachments: [] });
  const leadId = String(new mongoose.Types.ObjectId());

  beforeEach(() => mockedEmails.mockReset());

  it('fills the body of "Email reply sent" and adds the customer email', async () => {
    mockedEmails.mockResolvedValue({ emails: [gmail('g-out', 'outbound', 31, 'Yes, the Tacoma is here. Come by at 3?'), gmail('g-in', 'inbound', 40, 'Great, see you at 3.'), gmail('g-orig', 'inbound', 1, 'Original lead email')], originalMessageId: 'g-orig', failed: false });
    const out = await addEmailContent(ORG, leadId, [text('a', 45), handling('h1', 30), text('b', 10)], { hasMore: false });
    expect(out.failed).toBe(false);
    expect(out.items.map((item) => item.id)).toEqual(['sms:a', 'gmail:g-in', 'handling-email:h1', 'sms:b']);
    const sent = out.items.find((item) => item.id === 'handling-email:h1')!;
    expect(sent).toMatchObject({ body: 'Yes, the Tacoma is here. Come by at 3?', subject: 'Re: 2021 Tacoma', title: 'Email reply sent' });
    expect(out.items.find((item) => item.id === 'gmail:g-in')).toMatchObject({ title: 'Email received', direction: 'inbound', body: 'Great, see you at 3.', actor: 'Casey Driver' });
  });

  it('only adds emails that belong to this page of history', async () => {
    mockedEmails.mockResolvedValue({ emails: [gmail('g-new', 'inbound', 50, 'Newer page'), gmail('g-mid', 'inbound', 25, 'This page'), gmail('g-old', 'inbound', 5, 'Older page')], originalMessageId: '', failed: false });
    const before = Buffer.from(JSON.stringify({ occurredAt: at(45), id: 'sms:x' })).toString('base64url');
    const out = await addEmailContent(ORG, leadId, [text('c', 40), text('d', 20)], { before, hasMore: true });
    expect(out.items.map((item) => item.id)).toEqual(['sms:c', 'gmail:g-mid', 'sms:d']);
  });

  it('does not repeat an email the history already shows and does not match far-away emails', async () => {
    mockedEmails.mockResolvedValue({ emails: [gmail('g-dup', 'outbound', 12, 'Already shown'), gmail('g-far', 'outbound', 59, 'An hour later')], originalMessageId: '', failed: false });
    const shown = { id: 'email:m1', channel: 'email', direction: 'outbound', title: 'Email sent', subject: null, body: 'Already shown', status: 'sent', actor: 'Rita Rep', occurredAt: at(11) };
    const out = await addEmailContent(ORG, leadId, [shown, handling('h2', 0)], { hasMore: false });
    expect(out.items.find((item) => item.id === 'handling-email:h2')!.body).toBe('');
    expect(out.items.some((item) => item.id === 'gmail:g-dup')).toBe(false);
    expect(out.items.some((item) => item.id === 'gmail:g-far')).toBe(true);
  });

  it('keeps the history and marks it partial when Gmail cannot be read', async () => {
    mockedEmails.mockRejectedValue(new Error('gmail down'));
    const items = [handling('h3', 30)];
    const out = await addEmailContent(ORG, leadId, items, { hasMore: false });
    expect(out).toEqual({ items, failed: true });
    mockedEmails.mockResolvedValue({ emails: [], originalMessageId: '', failed: true });
    expect((await addEmailContent(ORG, leadId, items, { hasMore: false })).failed).toBe(true);
  });
});
