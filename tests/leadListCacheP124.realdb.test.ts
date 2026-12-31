jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import mongoose from 'mongoose';
import Lead from '../src/models/lead.model';
import CrmLocation from '../src/models/CrmLocation.model';
import { getAllLeads, getLeadLocationCounts } from '../src/controllers/lead.controller';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const emptyOrg = new mongoose.Types.ObjectId();
const actor = { userId: 'p124-cache', name: 'P124 Cache', role: 'admin' };

function fakeRes() {
  const res: any = {};
  res.status = (code: number) => { res.code = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

async function counts(org: string) {
  const res = fakeRes();
  await getLeadLocationCounts({ orgId: org } as any, res);
  expect(res.code ?? 200).toBe(200);
  return res.body?.data?.counts as Record<string, number>;
}

async function listedFor(location: string) {
  const res = fakeRes();
  await getAllLeads({ orgId: ORG, query: { limit: '100', location } } as any, res);
  expect(res.code ?? 200).toBe(200);
  return ((res.body?.data?.leads || []) as any[]).map((lead) => lead.firstName).sort();
}

describe('Phase 124: the lead list reuses the store list for a minute', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/_test$/.test(dbName) || !/_test$/.test(Lead.db.name) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}/${Lead.db.name}`);
    }
    await CrmLocation.collection.insertOne({
      organizationId: ORG, code: 'orem', name: 'Orem', aliasKeys: ['orem', 'orem store'], stockPrefixes: [], status: 'active',
      revision: 1, createdBy: actor, updatedBy: actor, createdAt: new Date(), updatedAt: new Date(),
    } as any);
    await Lead.collection.insertMany([
      { organizationId: orgId, firstName: 'Olive', lastName: 'Cache', location: 'Orem Store', status: 'New', source: 'Manual Entry', createdAt: new Date(), updatedAt: new Date() },
      { organizationId: orgId, firstName: 'Opal', lastName: 'Cache', location: 'Orem', status: 'New', source: 'Manual Entry', createdAt: new Date(), updatedAt: new Date() },
      { organizationId: orgId, firstName: 'Lee', lastName: 'Cache', location: 'Lehi', status: 'New', source: 'Manual Entry', createdAt: new Date(), updatedAt: new Date() },
    ] as any[]);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await CrmLocation.collection.deleteMany({ organizationId: ORG });
    await Lead.collection.deleteMany({ organizationId: orgId });
  });

  it('1. the store list is read once, and the counts stay the same on the next load', async () => {
    const storeReads = jest.spyOn(CrmLocation, 'find');
    const first = await counts(ORG);
    const second = await counts(ORG);
    expect(first).toEqual({ Orem: 2, Lehi: 1 });
    expect(second).toEqual(first);
    expect(storeReads).toHaveBeenCalledTimes(1);
  });

  it('2. filtering by a store reads the saved store names once and still finds every spelling', async () => {
    const labelReads = jest.spyOn(Lead, 'distinct');
    const storeReads = jest.spyOn(CrmLocation, 'find');
    expect(await listedFor('Orem')).toEqual(['Olive', 'Opal']);
    expect(await listedFor('Orem')).toEqual(['Olive', 'Opal']);
    expect(labelReads.mock.calls.filter(([field]) => field === 'location')).toHaveLength(1);
    expect(storeReads).not.toHaveBeenCalled();
  });

  it('3. a dealership with no stores yet is checked again on every load, so a new store shows up right away', async () => {
    const storeReads = jest.spyOn(CrmLocation, 'find');
    await counts(String(emptyOrg));
    await counts(String(emptyOrg));
    expect(storeReads).toHaveBeenCalledTimes(2);
  });
});
