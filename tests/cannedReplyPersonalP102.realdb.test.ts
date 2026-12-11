import mongoose from 'mongoose';
import CannedReply from '../src/models/cannedReply.model';
import CannedReplyPreference from '../src/models/cannedReplyPreference.model';
import CrmUser from '../src/models/CrmUser.model';
import User from '../src/models/User.model';
import {
  createCannedReply,
  deleteCannedReply,
  getCannedReplies,
  getCannedReplyAccess,
  updateCannedReply,
  useCannedReply,
} from '../src/controllers/cannedReply.controller';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const repA = new mongoose.Types.ObjectId();
const repB = new mongoose.Types.ObjectId();
const manager = new mongoose.Types.ObjectId();
const admin = new mongoose.Types.ObjectId();
const syntheticManager = new mongoose.Types.ObjectId();
const linkedCrm = new mongoose.Types.ObjectId();
const linkedMain = new mongoose.Types.ObjectId();

const people: Record<string, any> = {
  repA: { _id: repA, organizationId: orgId, role: 'employee', isActive: true },
  repB: { _id: repB, organizationId: orgId, role: 'employee', isActive: true },
  manager: { _id: manager, organizationId: orgId, role: 'manager', isActive: true },
  admin: { _id: admin, organizationId: orgId, role: 'admin', isActive: true },
  synthetic: { _id: syntheticManager, organizationId: orgId, role: 'manager', isActive: true },
  linked: { _id: linkedCrm, organizationId: orgId, role: 'employee', isActive: true, email: `linked-${linkedCrm}@example.com` },
};

async function call(handler: any, who: string, extra: Record<string, any> = {}) {
  const res: any = { code: 200 };
  res.status = (code: number) => { res.code = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  let failure: any = null;
  await new Promise<void>((resolve) => {
    const next = (err?: any) => { failure = err || null; resolve(); };
    const json = res.json;
    res.json = (body: any) => { json(body); resolve(); return res; };
    handler({ orgId: ORG, crmUser: people[who], params: {}, query: {}, body: {}, ...extra }, res, next);
  });
  if (failure) return { code: failure.statusCode || 500, body: null, message: failure.message };
  return { code: res.code, body: res.body?.data, message: res.body?.message };
}

const titles = async (who: string, query: Record<string, string> = {}) => {
  const out = await call(getCannedReplies, who, { query });
  expect(out.code).toBe(200);
  return (out.body as any[]).map((reply) => reply.title).sort();
};

let oldReplyId = '';

async function cleanup() {
  await Promise.all([
    CannedReply.collection.deleteMany({ organizationId: orgId }),
    CannedReplyPreference.collection.deleteMany({ organizationId: orgId }),
    CrmUser.collection.deleteMany({ organizationId: orgId }),
    User.collection.deleteMany({ _id: linkedMain }),
  ]);
}

describe('Real-DB: quick replies are personal unless shared with the team (local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await cleanup();
    const base = { organizationId: orgId, password: 'x', isActive: true };
    await CrmUser.collection.insertMany([
      { ...base, _id: repA, fullName: 'Rep A', username: `repa-${repA}`, email: `repa-${repA}@example.com`, role: 'employee' },
      { ...base, _id: repB, fullName: 'Rep B', username: `repb-${repB}`, email: `repb-${repB}@example.com`, role: 'employee' },
      { ...base, _id: manager, fullName: 'Max Manager', username: `mgr-${manager}`, email: `mgr-${manager}@example.com`, role: 'manager' },
      { ...base, _id: admin, fullName: 'Ada Admin', username: `adm-${admin}`, email: `adm-${admin}@example.com`, role: 'admin' },
    ] as any[]);
    const inserted = await CannedReply.collection.insertOne({
      organizationId: orgId,
      title: 'Old A reply',
      body: 'Hi {{firstName}}, thanks for reaching out',
      createdBy: repA,
      isShared: true,
      usageCount: 0,
      sortOrder: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);
    oldReplyId = String(inserted.insertedId);
  });

  afterAll(cleanup);

  it('keeps an old template private to the person who made it', async () => {
    expect(await titles('repA')).toEqual(['Old A reply']);
    expect(await titles('repB')).toEqual([]);
    const mine = (await call(getCannedReplies, 'repA')).body as any[];
    expect(mine[0]).toMatchObject({ mine: true, canEdit: true, sharedWithTeam: false });
  });

  it('tells everyone they can share with the team, and only managers or admins that they can see all replies', async () => {
    expect((await call(getCannedReplyAccess, 'repA')).body).toEqual({ canShareWithTeam: true, canSeeAllReplies: false });
    expect((await call(getCannedReplyAccess, 'manager')).body).toEqual({ canShareWithTeam: true, canSeeAllReplies: true });
    expect((await call(getCannedReplyAccess, 'admin')).body).toEqual({ canShareWithTeam: true, canSeeAllReplies: true });
    expect((await call(getCannedReplyAccess, 'synthetic')).body).toEqual({ canShareWithTeam: true, canSeeAllReplies: true });
  });

  // 2026-12-10: a team template can be used by everyone, but only the person who made it,
  // a manager or an admin can change or delete it (one stray tap no longer removes it for the team).
  it('lets a rep make a personal reply and a team one; another rep cannot remove the team one, the maker can', async () => {
    const made = await call(createCannedReply, 'repB', { body: { title: 'B personal', body: 'Hello there' } });
    expect(made.code).toBe(201);
    expect(made.body.sharedWithTeam).toBe(false);
    const team = await call(createCannedReply, 'repB', { body: { title: 'B team', body: 'Hello', sharedWithTeam: true } });
    expect(team.code).toBe(201);
    expect(team.body.sharedWithTeam).toBe(true);
    expect(await titles('repA')).toEqual(['B team', 'Old A reply']);
    const forA = ((await call(getCannedReplies, 'repA')).body as any[]).find((reply) => reply.title === 'B team');
    expect(forA).toMatchObject({ mine: false, canEdit: false, sharedWithTeam: true });
    const byOther = await call(deleteCannedReply, 'repA', { params: { id: String(team.body._id) } });
    expect(byOther.code).toBe(403);
    expect(byOther.message).toBe('Only the person who made this template, a manager or an admin can change it');
    expect(await titles('repA')).toEqual(['B team', 'Old A reply']);
    expect((await call(deleteCannedReply, 'repB', { params: { id: String(team.body._id) } })).code).toBe(200);
    expect(await titles('repB')).toEqual(['B personal']);
    expect(await titles('repA')).toEqual(['Old A reply']);
  });

  it('shows a manager team reply to everyone, and other reps can use it but not edit it', async () => {
    const made = await call(createCannedReply, 'manager', { body: { title: 'test', body: 'Team greeting', sharedWithTeam: true } });
    expect(made.code).toBe(201);
    expect(await titles('repA')).toEqual(['Old A reply', 'test']);
    expect(await titles('repB')).toEqual(['B personal', 'test']);
    const forA = ((await call(getCannedReplies, 'repA')).body as any[]).find((reply) => reply.title === 'test');
    expect(forA).toMatchObject({ mine: false, canEdit: false, sharedWithTeam: true });

    const teamId = String(made.body._id);
    const edited = await call(updateCannedReply, 'repA', { params: { id: teamId }, body: { body: 'Team greeting, updated' } });
    expect(edited.code).toBe(403);
    expect(edited.message).toBe('Only the person who made this template, a manager or an admin can change it');
    expect(await CannedReply.countDocuments({ _id: teamId, title: 'test', body: 'Team greeting' })).toBe(1);
    const unshare = await call(updateCannedReply, 'repA', { params: { id: teamId }, body: { sharedWithTeam: false } });
    expect(unshare.code).toBe(403);
    expect(await CannedReply.countDocuments({ _id: teamId, sharedWithTeam: true })).toBe(1);
  });

  it('hides one rep reply from another rep for edit, delete and use', async () => {
    const bReply: any = await CannedReply.findOne({ organizationId: orgId, title: 'B personal' }).lean();
    const id = String(bReply._id);
    expect((await call(updateCannedReply, 'repA', { params: { id }, body: { title: 'x' } })).code).toBe(404);
    expect((await call(deleteCannedReply, 'repA', { params: { id } })).code).toBe(404);
    await call(useCannedReply, 'repA', { params: { id } });
    expect((await CannedReply.findById(id).lean() as any).usageCount).toBe(0);
    await call(useCannedReply, 'repB', { params: { id } });
    expect((await CannedReply.findById(id).lean() as any).usageCount).toBe(1);
  });

  it('lets the owner edit and share their own reply', async () => {
    const edited = await call(updateCannedReply, 'repA', { params: { id: oldReplyId }, body: { title: 'Old A reply', body: 'Updated text' } });
    expect(edited.code).toBe(200);
    expect(edited.body.body).toBe('Updated text');
    expect((await call(updateCannedReply, 'repA', { params: { id: oldReplyId }, body: { sharedWithTeam: true } })).code).toBe(200);
    expect(await titles('repB')).toEqual(['B personal', 'Old A reply', 'test']);
    expect((await call(updateCannedReply, 'repA', { params: { id: oldReplyId }, body: { sharedWithTeam: false } })).code).toBe(200);
  });

  it('lets a manager see everyone with scope=all and share an old reply', async () => {
    expect(await titles('manager')).toEqual(['test']);
    expect(await titles('manager', { scope: 'all' })).toEqual(['B personal', 'Old A reply', 'test']);
    expect(await titles('repA', { scope: 'all' })).toEqual(['Old A reply', 'test']);

    const shared = await call(updateCannedReply, 'manager', { params: { id: oldReplyId }, body: { sharedWithTeam: true } });
    expect(shared.code).toBe(200);
    expect(await titles('repB')).toEqual(['B personal', 'Old A reply', 'test']);
    const forA = ((await call(getCannedReplies, 'repA')).body as any[]).find((reply) => reply.title === 'Old A reply');
    expect(forA).toMatchObject({ mine: true, canEdit: true, sharedWithTeam: true });
  });

  it('lets an admin remove a team reply for everyone', async () => {
    const team: any = await CannedReply.findOne({ organizationId: orgId, title: 'test' }).lean();
    expect((await call(deleteCannedReply, 'admin', { params: { id: String(team._id) } })).code).toBe(200);
    expect(await titles('repA')).toEqual(['Old A reply']);
  });

  it('counts replies saved under the main account as mine when signed in with the CRM account', async () => {
    await User.collection.insertOne({ _id: linkedMain, organizationId: orgId, email: `linked-${linkedCrm}@example.com`, name: 'Lina Linked', role: 'employee', isActive: true } as any);
    const inserted = await CannedReply.collection.insertOne({ organizationId: orgId, title: 'Linked old reply', body: 'Hi', createdBy: linkedMain, isShared: true, usageCount: 0, sortOrder: 0, createdAt: new Date(), updatedAt: new Date() } as any);
    const mine = ((await call(getCannedReplies, 'linked')).body as any[]).find((reply) => reply.title === 'Linked old reply');
    expect(mine).toMatchObject({ mine: true, canEdit: true });
    expect((await call(updateCannedReply, 'linked', { params: { id: String(inserted.insertedId) }, body: { title: 'Linked old reply', body: 'Edited' } })).code).toBe(200);
    expect(await titles('repB')).not.toContain('Linked old reply');
    await CannedReply.collection.deleteOne({ _id: inserted.insertedId });
  });

  it('answers a bad id with not found', async () => {
    expect((await call(updateCannedReply, 'repA', { params: { id: 'nope' }, body: { title: 'x' } })).code).toBe(404);
    expect((await call(useCannedReply, 'repA', { params: { id: 'nope' } })).code).toBe(404);
  });
});
