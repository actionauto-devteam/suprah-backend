/**
 * Batch 2026-12-10: CRM message templates are quicker to use and safer.
 * Each person pins up to 5 templates above the lead message box, their own
 * most-used templates come first, team templates can only be changed by the
 * person who made them (or a manager or admin), missing names read "there",
 * and over-long templates get a clear message. Later the same batch
 * (2026-12-11): staff with Finance access can delete team templates others
 * made, and the list says who added each template and who last edited it.
 * The database is a stand-in.
 */
jest.mock('../../src/models/cannedReply.model', () => ({
  __esModule: true,
  default: { find: jest.fn(), findOne: jest.fn(), updateOne: jest.fn(), countDocuments: jest.fn(), deleteOne: jest.fn(), create: jest.fn() },
}));
jest.mock('../../src/models/cannedReplyPreference.model', () => ({
  __esModule: true,
  default: { find: jest.fn(), updateOne: jest.fn(), updateMany: jest.fn(), exists: jest.fn(), distinct: jest.fn(), deleteMany: jest.fn() },
}));
jest.mock('../../src/services/leadIntakeReview.service', () => ({
  canMergeLeads: jest.fn(() => Promise.resolve(false)),
  isActiveCrmMember: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('../../src/utils/crmStaff', () => ({ resolveCrmStaff: jest.fn(() => Promise.resolve({ userId: null })) }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { find: jest.fn(), findOne: jest.fn() } }));

import mongoose from 'mongoose';
import CannedReply from '../../src/models/cannedReply.model';
import CannedReplyPreference from '../../src/models/cannedReplyPreference.model';
import CrmUser from '../../src/models/CrmUser.model';
import User from '../../src/models/User.model';
import {
  MAX_PINNED_TEMPLATES,
  createCannedReply,
  deleteCannedReply,
  getCannedReplies,
  orderByPersonalUse,
  pinCannedReply,
  updateCannedReply,
  useCannedReply,
} from '../../src/controllers/cannedReply.controller';
import { fillTemplateText } from '../../src/utils/templateText';

const replies = CannedReply as unknown as Record<string, jest.Mock>;
const prefs = CannedReplyPreference as unknown as Record<string, jest.Mock>;
const crmUsers = CrmUser as unknown as Record<string, jest.Mock>;
const users = User as unknown as Record<string, jest.Mock>;

const ORG = String(new mongoose.Types.ObjectId());
const rep = { _id: new mongoose.Types.ObjectId(), role: 'employee', isActive: true };
const otherRep = { _id: new mongoose.Types.ObjectId(), role: 'employee', isActive: true };
const manager = { _id: new mongoose.Types.ObjectId(), role: 'manager', isActive: true };
const REP = String(rep._id);

/** A stand-in database query: chainable, and awaitable like a real one. */
function query(value: unknown) {
  const q: any = {
    sort: () => q,
    select: () => q,
    limit: () => q,
    lean: () => Promise.resolve(value),
    then: (resolve: any, reject: any) => Promise.resolve(value).then(resolve, reject),
  };
  return q;
}

async function call(handler: any, who: any, extra: Record<string, any> = {}) {
  const res: any = { code: 200 };
  res.status = (code: number) => { res.code = code; return res; };
  let failure: any = null;
  await new Promise<void>((resolve) => {
    res.json = (body: any) => { res.body = body; resolve(); return res; };
    handler({ orgId: ORG, crmUser: who, params: {}, query: {}, body: {}, ...extra }, res, (err?: any) => { failure = err || null; resolve(); });
  });
  if (failure) return { code: failure.statusCode || 500, message: failure.message, body: null as any };
  return { code: res.code, message: res.body?.message, body: res.body?.data };
}

const template = (title: string, extra: Record<string, unknown> = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  organizationId: ORG,
  title,
  body: `${title} text`,
  createdBy: rep._id,
  sharedWithTeam: false,
  usageCount: 0,
  sortOrder: 0,
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  prefs.find.mockReturnValue(query([]));
  prefs.updateOne.mockResolvedValue({ matchedCount: 1 });
  prefs.updateMany.mockResolvedValue({ matchedCount: 1 });
  prefs.exists.mockResolvedValue(null);
  prefs.distinct.mockResolvedValue([]);
  prefs.deleteMany.mockResolvedValue({ deletedCount: 0 });
  replies.countDocuments.mockResolvedValue(0);
  replies.updateOne.mockResolvedValue({ matchedCount: 1 });
  replies.deleteOne.mockResolvedValue({ deletedCount: 1 });
  crmUsers.find.mockReturnValue(query([]));
  users.find.mockReturnValue(query([]));
  users.findOne.mockReturnValue(query(null));
});

describe('template text: missing names read naturally', () => {
  it('uses "there" when the first name is missing or a placeholder, and drops a missing last name with its space', () => {
    const body = 'Hi {{firstName}} {{lastName}}, is the {{vehicle}} still on your list?';
    expect(fillTemplateText(body, { firstName: 'Unknown', lastName: 'Unknown', vehicle: '' }))
      .toBe('Hi there, is the vehicle still on your list?');
    expect(fillTemplateText(body, { firstName: '', lastName: '', vehicle: '2021 Toyota Tacoma' }))
      .toBe('Hi there, is the 2021 Toyota Tacoma still on your list?');
    expect(fillTemplateText('Hi {{firstName}},', { firstName: ' - ' })).toBe('Hi there,');
    expect(fillTemplateText('Hi {{firstName}},', { firstName: 'n/a' })).toBe('Hi there,');
  });

  it('keeps real names and text without placeholders exactly as written', () => {
    expect(fillTemplateText('Hi {{firstName}} {{lastName}}!', { firstName: 'Casey', lastName: 'Driver' })).toBe('Hi Casey Driver!');
    expect(fillTemplateText('We are open until 7 PM.', {})).toBe('We are open until 7 PM.');
    expect(fillTemplateText('Hi {{firstName}}, {{firstName}}!', { firstName: 'Ana' })).toBe('Hi Ana, Ana!');
  });
});

describe('template order: your own most-used first', () => {
  it('sorts by your own use, keeps set places first and keeps team order for ties', () => {
    const a = template('A');
    const b = template('B');
    const c = template('C');
    const placed = template('Placed', { sortOrder: -1 });
    const settings = new Map([[String(c._id), { pinned: false, pinnedAt: null, uses: 4 }], [String(b._id), { pinned: false, pinnedAt: null, uses: 1 }]]);
    expect(orderByPersonalUse([a, b, c, placed], settings).map((t) => t.title)).toEqual(['Placed', 'C', 'B', 'A']);
    expect(orderByPersonalUse([a, b], new Map()).map((t) => t.title)).toEqual(['A', 'B']);
  });

  it('lists templates with your pins and use counts, most used first', async () => {
    const hello = template('Hello');
    const hours = template('Store hours', { createdBy: manager._id, sharedWithTeam: true });
    replies.find.mockReturnValue(query([hello, hours]));
    const pinnedAt = new Date('2026-12-10T15:00:00Z');
    prefs.find.mockReturnValue(query([
      { replyId: hours._id, pinned: true, pinnedAt, useCount: 3 },
      { replyId: hello._id, pinned: false, pinnedAt: null, useCount: 1 },
    ]));
    const out = await call(getCannedReplies, rep);
    expect(out.code).toBe(200);
    expect(out.body.map((t: any) => t.title)).toEqual(['Store hours', 'Hello']);
    expect(out.body[0]).toMatchObject({ pinned: true, pinnedAt: pinnedAt.toISOString(), myUsageCount: 3, mine: false, canEdit: false });
    expect(out.body[1]).toMatchObject({ pinned: false, pinnedAt: null, myUsageCount: 1, mine: true, canEdit: true });
    expect(prefs.find).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG, userId: { $in: [REP] } }));
  });
});

describe('team templates: only the maker, a manager or an admin can change them', () => {
  it('refuses another rep editing or deleting a team template, and lets a manager do it', async () => {
    const team = { ...template('Team'), createdBy: otherRep._id, sharedWithTeam: true, save: jest.fn() };
    replies.findOne.mockReturnValue(query(team));
    const edit = await call(updateCannedReply, rep, { params: { id: String(team._id) }, body: { body: 'changed' } });
    expect(edit.code).toBe(403);
    expect(edit.message).toBe('Only the person who made this template, a manager or an admin can change it');
    const remove = await call(deleteCannedReply, rep, { params: { id: String(team._id) } });
    expect(remove.code).toBe(403);
    expect(replies.deleteOne).not.toHaveBeenCalled();

    const byManager = await call(deleteCannedReply, manager, { params: { id: String(team._id) } });
    expect(byManager.code).toBe(200);
    expect(prefs.deleteMany).toHaveBeenCalledWith({ replyId: team._id });
  });

  it('says "Template not found" for a template someone else kept private', async () => {
    replies.findOne.mockReturnValue(query({ ...template('Private'), createdBy: otherRep._id }));
    const out = await call(updateCannedReply, rep, { params: { id: String(new mongoose.Types.ObjectId()) }, body: { title: 'x' } });
    expect(out).toMatchObject({ code: 404, message: 'Template not found' });
  });
});

describe('template length: a clear message instead of a silent failure', () => {
  it('refuses a title over 120 characters or text over 5,000 characters when creating', async () => {
    const longTitle = await call(createCannedReply, rep, { body: { title: 'x'.repeat(121), body: 'Hi' } });
    expect(longTitle).toMatchObject({ code: 400, message: 'Keep the title to 120 characters or fewer.' });
    const longBody = await call(createCannedReply, rep, { body: { title: 'Hi', body: 'x'.repeat(5001) } });
    expect(longBody).toMatchObject({ code: 400, message: 'Keep the template text to 5,000 characters or fewer.' });
    expect(replies.create).not.toHaveBeenCalled();
  });

  it('refuses the same when editing, and keeps the saved template', async () => {
    const mine = { ...template('Mine'), save: jest.fn() };
    replies.findOne.mockReturnValue(query(mine));
    const out = await call(updateCannedReply, rep, { params: { id: String(mine._id) }, body: { body: 'x'.repeat(5001) } });
    expect(out.code).toBe(400);
    expect(mine.save).not.toHaveBeenCalled();
  });
});

describe('pinning templates above the lead message box', () => {
  const id = String(new mongoose.Types.ObjectId());

  it('pins a template the person can see, and unpins it', async () => {
    replies.findOne.mockReturnValue(query({ _id: id }));
    const pin = await call(pinCannedReply, rep, { params: { id }, body: { pinned: true } });
    expect(pin).toMatchObject({ code: 200, body: { pinned: true } });
    expect(prefs.updateOne).toHaveBeenCalledWith(
      { userId: REP, replyId: id },
      expect.objectContaining({ $set: expect.objectContaining({ pinned: true }), $setOnInsert: { organizationId: ORG } }),
      { upsert: true },
    );
    const unpin = await call(pinCannedReply, rep, { params: { id }, body: { pinned: false } });
    expect(unpin).toMatchObject({ code: 200, body: { pinned: false } });
    expect(prefs.updateMany).toHaveBeenCalledWith(
      { organizationId: ORG, userId: { $in: [REP] }, replyId: id },
      { $set: { pinned: false, pinnedAt: null } },
    );
  });

  it(`stops at ${MAX_PINNED_TEMPLATES} pins, counting only templates the person can still see`, async () => {
    replies.findOne.mockReturnValue(query({ _id: id }));
    prefs.distinct.mockResolvedValue(['a', 'b', 'c', 'd', 'e', 'f']);
    replies.countDocuments.mockResolvedValue(MAX_PINNED_TEMPLATES);
    const out = await call(pinCannedReply, rep, { params: { id }, body: { pinned: true } });
    expect(out).toMatchObject({ code: 400, message: 'You can pin up to 5 templates. Unpin one first.' });
    expect(prefs.updateOne).not.toHaveBeenCalled();

    replies.countDocuments.mockResolvedValue(MAX_PINNED_TEMPLATES - 1);
    expect((await call(pinCannedReply, rep, { params: { id }, body: { pinned: true } })).code).toBe(200);
  });

  it('takes a pin back when two taps at once went over the limit', async () => {
    replies.findOne.mockReturnValue(query({ _id: id }));
    prefs.distinct.mockResolvedValue(['a']);
    replies.countDocuments.mockResolvedValueOnce(MAX_PINNED_TEMPLATES - 1).mockResolvedValueOnce(MAX_PINNED_TEMPLATES + 1);
    const out = await call(pinCannedReply, rep, { params: { id }, body: { pinned: true } });
    expect(out.code).toBe(400);
    expect(prefs.updateMany).toHaveBeenCalledWith(expect.objectContaining({ replyId: id }), { $set: { pinned: false, pinnedAt: null } });
  });

  it('does nothing new when the template is already pinned', async () => {
    replies.findOne.mockReturnValue(query({ _id: id }));
    prefs.exists.mockResolvedValue({ _id: 'x' });
    expect((await call(pinCannedReply, rep, { params: { id }, body: { pinned: true } })).code).toBe(200);
    expect(prefs.updateOne).not.toHaveBeenCalled();
  });

  it('refuses a missing choice, a bad id and a template the person cannot see', async () => {
    expect((await call(pinCannedReply, rep, { params: { id }, body: {} })).code).toBe(400);
    expect((await call(pinCannedReply, rep, { params: { id: 'bad' }, body: { pinned: true } })).code).toBe(404);
    replies.findOne.mockReturnValue(query(null));
    expect(await call(pinCannedReply, rep, { params: { id }, body: { pinned: true } })).toMatchObject({ code: 404, message: 'Template not found' });
  });

  it('recovers when two first-time saves collide', async () => {
    replies.findOne.mockReturnValue(query({ _id: id }));
    prefs.updateOne.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 })).mockResolvedValueOnce({ matchedCount: 1 });
    expect((await call(pinCannedReply, rep, { params: { id }, body: { pinned: true } })).code).toBe(200);
    expect(prefs.updateOne).toHaveBeenCalledTimes(2);
  });
});

describe('counting your own template use', () => {
  const id = String(new mongoose.Types.ObjectId());

  it('counts a use for the team and for the person', async () => {
    await call(useCannedReply, rep, { params: { id } });
    expect(replies.updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: id }), { $inc: { usageCount: 1 } });
    expect(prefs.updateOne).toHaveBeenCalledWith(
      { userId: REP, replyId: id },
      expect.objectContaining({ $inc: { useCount: 1 } }),
      { upsert: true },
    );
  });

  it('counts nothing for a template the person cannot see', async () => {
    replies.updateOne.mockResolvedValue({ matchedCount: 0 });
    await call(useCannedReply, rep, { params: { id } });
    expect(prefs.updateOne).not.toHaveBeenCalled();
  });
});

describe('who added each template (2026-12-11)', () => {
  it("names the person who added each template, from their CRM or website account, in two reads", async () => {
    const byRep = template('Hello');
    const byManager = template('Store hours', { createdBy: manager._id, sharedWithTeam: true });
    const byWebsiteAdmin = template('Trade-ins', { createdBy: otherRep._id, sharedWithTeam: true });
    const byGone = template('Old one', { createdBy: new mongoose.Types.ObjectId(), sharedWithTeam: true });
    replies.find.mockReturnValue(query([byRep, byManager, byWebsiteAdmin, byGone]));
    crmUsers.find.mockReturnValue(query([{ _id: rep._id, fullName: ' Casey Rep ' }, { _id: manager._id, fullName: 'Morgan Lee' }]));
    users.find.mockReturnValue(query([{ _id: otherRep._id, name: 'Jordan Admin' }]));

    const out = await call(getCannedReplies, rep);
    const byTitle = Object.fromEntries(out.body.map((t: any) => [t.title, t.createdByName]));
    expect(byTitle).toEqual({ Hello: 'Casey Rep', 'Store hours': 'Morgan Lee', 'Trade-ins': 'Jordan Admin', 'Old one': null });
    expect(crmUsers.find).toHaveBeenCalledTimes(1);
    expect(crmUsers.find.mock.calls[0][0]).toMatchObject({ organizationId: ORG });
    expect(users.find).toHaveBeenCalledTimes(1);
    // Website accounts are only looked up for names the CRM didn't have.
    expect(users.find.mock.calls[0][0]._id.$in).not.toContain(REP);
  });
});

describe('staff with Finance access can delete team templates others made (2026-12-11)', () => {
  const finance = { _id: new mongoose.Types.ObjectId(), role: 'employee', isActive: true, email: 'fin@dealer.com', organizationId: ORG };
  const withFinanceAccess = () => users.findOne.mockReturnValue(query({ role: 'employee', financeOrganizationIds: [ORG] }));

  it('lets them delete a team template, but not change it', async () => {
    withFinanceAccess();
    const team = { ...template('Team'), createdBy: otherRep._id, sharedWithTeam: true, save: jest.fn() };
    replies.findOne.mockReturnValue(query(team));
    const edit = await call(updateCannedReply, finance, { params: { id: String(team._id) }, body: { body: 'changed' } });
    expect(edit).toMatchObject({ code: 403, message: 'Only the person who made this template, a manager or an admin can change it' });
    expect(team.save).not.toHaveBeenCalled();

    const remove = await call(deleteCannedReply, finance, { params: { id: String(team._id) } });
    expect(remove.code).toBe(200);
    expect(replies.deleteOne).toHaveBeenCalledWith({ _id: team._id, organizationId: ORG });
    expect(prefs.deleteMany).toHaveBeenCalledWith({ replyId: team._id });
    expect(users.findOne).toHaveBeenCalledWith({ email: 'fin@dealer.com', organizationId: ORG });
  });

  it("still can't see or delete a template someone kept private", async () => {
    withFinanceAccess();
    replies.findOne.mockReturnValue(query({ ...template('Private'), createdBy: otherRep._id }));
    const out = await call(deleteCannedReply, finance, { params: { id: String(new mongoose.Types.ObjectId()) } });
    expect(out).toMatchObject({ code: 404, message: 'Template not found' });
    expect(replies.deleteOne).not.toHaveBeenCalled();
  });

  it('staff without Finance access are told who can delete it', async () => {
    replies.findOne.mockReturnValue(query({ ...template('Team'), createdBy: otherRep._id, sharedWithTeam: true }));
    const out = await call(deleteCannedReply, rep, { params: { id: String(new mongoose.Types.ObjectId()) } });
    expect(out).toMatchObject({ code: 403, message: 'Only the person who made this template, a manager, an admin or staff with Finance access can delete it' });
    expect(replies.deleteOne).not.toHaveBeenCalled();
  });

  it('CRM admins can delete any template, even one someone kept private', async () => {
    const admin = { _id: new mongoose.Types.ObjectId(), role: 'admin', isActive: true };
    replies.findOne.mockReturnValue(query({ ...template('Private'), createdBy: otherRep._id }));
    expect((await call(deleteCannedReply, admin, { params: { id: String(new mongoose.Types.ObjectId()) } })).code).toBe(200);
  });

  it('the list shows the delete button only where they can use it', async () => {
    withFinanceAccess();
    const mine = template('Mine', { createdBy: finance._id });
    const team = template('Team', { createdBy: otherRep._id, sharedWithTeam: true });
    replies.find.mockReturnValue(query([mine, team]));
    const out = await call(getCannedReplies, finance);
    const rows = Object.fromEntries(out.body.map((t: any) => [t.title, { canEdit: t.canEdit, canDelete: t.canDelete }]));
    expect(rows).toEqual({ Mine: { canEdit: true, canDelete: true }, Team: { canEdit: false, canDelete: true } });

    users.findOne.mockReturnValue(query({ role: 'employee', financeOrganizationIds: [] }));
    const plain = await call(getCannedReplies, { ...finance, email: 'rep@dealer.com' });
    expect(plain.body.find((t: any) => t.title === 'Team')).toMatchObject({ canEdit: false, canDelete: false });
  });
});

describe('who last edited each template (2026-12-11)', () => {
  it('saving a change records who made it and when', async () => {
    const team = { ...template('Team', { createdBy: rep._id, sharedWithTeam: true }), save: jest.fn() };
    replies.findOne.mockReturnValue(query(team));
    const out = await call(updateCannedReply, manager, { params: { id: String(team._id) }, body: { body: 'New text' } });
    expect(out.code).toBe(200);
    expect(String((team as any).lastEditedBy)).toBe(String(manager._id));
    expect((team as any).lastEditedAt).toBeInstanceOf(Date);
    expect(team.save).toHaveBeenCalledTimes(1);
  });

  it('moving a template in the list, or saving with nothing changed, is not an edit', async () => {
    const mine = { ...template('Hello'), save: jest.fn() };
    replies.findOne.mockReturnValue(query(mine));
    await call(updateCannedReply, rep, { params: { id: String(mine._id) }, body: { sortOrder: 3 } });
    await call(updateCannedReply, rep, { params: { id: String(mine._id) }, body: { title: ' Hello ', body: 'Hello text', sharedWithTeam: false } });
    expect(mine.save).toHaveBeenCalledTimes(2);
    expect((mine as any).lastEditedBy).toBeUndefined();
    expect((mine as any).lastEditedAt).toBeUndefined();
  });

  it('the list shows the last editor and when, says when it was you, and is empty for templates nobody has edited', async () => {
    const at = new Date('2026-12-11T15:00:00Z');
    const byManager = template('Team', { sharedWithTeam: true, lastEditedBy: manager._id, lastEditedAt: at });
    const byMe = template('Mine', { lastEditedBy: rep._id, lastEditedAt: at });
    const byGone = template('Old editor', { sharedWithTeam: true, lastEditedBy: new mongoose.Types.ObjectId(), lastEditedAt: at });
    const never = template('Never edited');
    replies.find.mockReturnValue(query([byManager, byMe, byGone, never]));
    crmUsers.find.mockReturnValue(query([{ _id: rep._id, fullName: 'Casey Rep' }, { _id: manager._id, fullName: 'Morgan Lee' }]));

    const out = await call(getCannedReplies, rep);
    const rows = Object.fromEntries(out.body.map((t: any) => [t.title, [t.lastEditedByName, t.lastEditedByYou, t.lastEditedAt]]));
    expect(rows).toEqual({
      Team: ['Morgan Lee', false, '2026-12-11T15:00:00.000Z'],
      Mine: ['Casey Rep', true, '2026-12-11T15:00:00.000Z'],
      'Old editor': [null, false, '2026-12-11T15:00:00.000Z'],
      'Never edited': [null, false, null],
    });
    // Makers and editors are looked up together.
    expect(crmUsers.find).toHaveBeenCalledTimes(1);
  });
});
