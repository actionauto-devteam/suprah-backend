process.env.LEADS_DB_NAME = 'leadsmove_leads_test';

import mongoose from 'mongoose';
import Lead from '../src/models/lead.model';
import LeadInquiry from '../src/models/LeadInquiry.model';
import LeadMention from '../src/models/LeadMention.model';
import Customer from '../src/models/Customer.model';
import Vehicle from '../src/models/Vehicle.model';
import { leadCountStage } from '../src/controllers/vehicle.controller';
import { listCustomerRecords } from '../src/services/customerRecords.service';
import { verifyCustomerIdentityIndexes } from '../src/services/customerIdentityIndexes.service';
import { CUSTOMER_IDENTITY_INDEXES } from '../src/constants/customerIdentityIndexes';
import { checkLeadsCollection, copyLeadsCollection, finishLeadsMove, finishLeadsMoveBack, leadCollectionsIn, leadsSettingProblem, moveRefusal, planLeadsDatabaseMove, readLeadsMarker, renameLeadCollections } from '../src/services/leadsDatabaseMove.service';
import { boundLeadsDatabase } from '../src/config/productionDbGuard';

const LEADS_DB = 'leadsmove_leads_test';
const COPY_FROM = 'leadsmove_copyfrom_test';
const COPY_TO = 'leadsmove_copyto_test';
const MARK_MAIN = 'leadsmove_markmain_test';
const MARK_LEADS = 'leadsmove_markleads_test';
const TYPES_FROM = 'leadsmove_typesfrom_test';
const TYPES_TO = 'leadsmove_typesto_test';
const CHECK_MAIN = 'leadsmove_checkmain_test';
const CHECK_LEADS = 'leadsmove_checkleads_test';
const orgId = new mongoose.Types.ObjectId();
const createdBy = new mongoose.Types.ObjectId();
const oid = () => new mongoose.Types.ObjectId();
const client = () => mongoose.connection.getClient();
const dropAll = async () => {
  for (const name of [LEADS_DB, COPY_FROM, COPY_TO, MARK_MAIN, MARK_LEADS, TYPES_FROM, TYPES_TO, CHECK_MAIN, CHECK_LEADS]) await client().db(name).dropDatabase();
  await mongoose.connection.db!.dropDatabase();
};

describe('Leads in their own database (local MongoDB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connection.asPromise();
    const mainName = mongoose.connection.db?.databaseName || '';
    if (!/_test$/.test(mainName) || mongoose.connection.host !== '127.0.0.1') throw new Error(`Refusing to run against ${mongoose.connection.host}/${mainName}`);
    await dropAll();
    await Promise.all([Lead.init(), LeadInquiry.init()]);
    await Lead.createIndexes();
    for (const index of CUSTOMER_IDENTITY_INDEXES.filter((item) => item.collection !== 'leads')) {
      await mongoose.connection.db!.collection(index.collection).createIndex(index.key, {
        name: index.name,
        ...(index.unique ? { unique: true } : {}),
        ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}),
      });
    }
  });

  afterAll(async () => {
    await dropAll();
  });

  it('keeps Lead and LeadInquiry in the leads database and nowhere else', async () => {
    expect(Lead.db.name).toBe(LEADS_DB);
    expect(LeadInquiry.db.name).toBe(LEADS_DB);
    expect(mongoose.model('Lead')).toBe(Lead);
    expect(mongoose.connection.model('LeadInquiry')).toBe(LeadInquiry);
    expect(Lead.db.config).toBe(mongoose.connection.config);
    const lead = await Lead.collection.insertOne({ organizationId: orgId, firstName: 'Dana', status: 'New', createdAt: new Date() });
    expect(await client().db(LEADS_DB).collection('leads').countDocuments({ _id: lead.insertedId })).toBe(1);
    const mainCollections = (await mongoose.connection.db!.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name);
    expect(mainCollections).not.toContain('leads');
    expect(mainCollections).not.toContain('leadinquiries');
  });

  it('populates leads from main records and main records from leads', async () => {
    const customer = await Customer.collection.insertOne({ organizationId: String(orgId), firstName: 'Pop', lastName: 'Ulate', isActive: true, createdAt: new Date() });
    const lead = await Lead.collection.insertOne({ organizationId: orgId, firstName: 'Pop', status: 'New', customerId: customer.insertedId, createdAt: new Date() });
    const mention = await LeadMention.collection.insertOne({
      organizationId: orgId, leadId: lead.insertedId, noteId: oid(), userId: oid(), via: 'person', mentionedAt: new Date(), completedAt: null,
    });
    const withLead: any = await LeadMention.findById(mention.insertedId).populate('leadId', 'firstName').lean();
    expect(withLead.leadId.firstName).toBe('Pop');
    const withCustomer: any = await Lead.findById(lead.insertedId).populate('customerId', 'lastName').lean();
    expect(withCustomer.customerId.lastName).toBe('Ulate');
  });

  it('reads the identity indexes for leads from the leads database', async () => {
    const report = await verifyCustomerIdentityIndexes();
    const leadIndexes = report.required.filter((index) => index.collection === 'leads');
    expect(leadIndexes.length).toBeGreaterThan(0);
    expect(leadIndexes.every((index) => index.state === 'present')).toBe(true);
    expect(report.ready).toBe(true);
  });

  it('sorts customer records by the newest lead activity across the two databases', async () => {
    const org = new mongoose.Types.ObjectId();
    const day = (n: number) => new Date(Date.UTC(2026, 10, n));
    const [older, newer, none] = await Promise.all(['Older', 'Newer', 'None'].map((firstName, i) =>
      Customer.create({ organizationId: String(org), createdBy, firstName, lastName: 'Sort', source: 'manual', stats: { lastContactedAt: day(5 + i) } })));
    await Lead.collection.insertMany([
      { organizationId: org, customerId: older._id, customerLink: { status: 'linked' }, followUp: { lastCustomerActivityAt: day(20) }, status: 'New', createdAt: day(1) },
      { organizationId: org, customerId: newer._id, customerLink: { status: 'linked' }, followUp: { lastCustomerActivityAt: day(25) }, status: 'New', createdAt: day(1) },
      { organizationId: org, customerId: none._id, customerLink: { status: 'pending' }, followUp: { lastCustomerActivityAt: day(28) }, status: 'New', createdAt: day(1) },
    ]);
    const list = async (query: Record<string, unknown>) => (await listCustomerRecords(String(org), { sort: 'recent', ...query } as any)).customers.map((customer: any) => customer.firstName);
    expect(await list({})).toEqual(['Newer', 'Older', 'None']);
    expect(await list({ limit: 1, page: 2 })).toEqual(['Older']);
    expect(await list({ limit: 2, page: 3 })).toEqual([]);
  });

  it('counts leads per car from the leads database', async () => {
    const org = String(new mongoose.Types.ObjectId());
    await Vehicle.collection.insertMany([
      { organizationId: org, vin: 'VINMOVE0000000001', isDeleted: false },
      { organizationId: org, vin: 'VINMOVE0000000002', isDeleted: false },
      { organizationId: org, vin: 'VINMOVE0000000003', isDeleted: false },
    ]);
    await Lead.collection.insertMany([
      { organizationId: oid(), vehicle: { vin: 'VINMOVE0000000001' }, status: 'New', createdAt: new Date() },
      { organizationId: oid(), vehicle: { vin: 'VINMOVE0000000001' }, status: 'New', createdAt: new Date() },
      { organizationId: oid(), vehicle: { vin: 'VINMOVE0000000002' }, status: 'New', createdAt: new Date() },
      { organizationId: oid(), vehicle: { vin: 'vinmove0000000003' }, status: 'New', createdAt: new Date() },
    ]);
    const match = { organizationId: org, isDeleted: false };
    const rows = await Vehicle.aggregate([{ $match: match }, await leadCountStage([match]), { $project: { _id: 0, vin: 1, leadCount: 1 } }, { $sort: { vin: 1 } }]);
    expect(rows).toEqual([
      { vin: 'VINMOVE0000000001', leadCount: 2 },
      { vin: 'VINMOVE0000000002', leadCount: 1 },
      { vin: 'VINMOVE0000000003', leadCount: 0 },
    ]);
    const empty = await Vehicle.aggregate([{ $match: { organizationId: 'nobody' } }, await leadCountStage([{ organizationId: 'nobody' }])]);
    expect(empty).toEqual([]);
  });

  it('copies leads to a new database, checks every record, and can copy back', async () => {
    const from = client().db(COPY_FROM);
    const to = client().db(COPY_TO);
    await from.collection('leads').createIndex({ organizationId: 1, normalizedPhone: 1 }, { name: 'org_phone' });
    await from.collection('leads').createIndex({ 'sourceIds.key': 1 }, { name: 'source_key', unique: true, partialFilterExpression: { 'sourceIds.key': { $type: 'string' } } });
    const docs = Array.from({ length: 1203 }, (_, i) => ({ _id: oid(), organizationId: orgId, firstName: `L${i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)), sourceIds: { key: `k${i}` }, tags: [i, { deep: [i] }] }));
    await from.collection('leads').insertMany(docs);
    await from.collection('leadinquiries').insertMany([{ _id: oid(), organizationId: orgId, receivedAt: new Date() }]);

    const plan = await planLeadsDatabaseMove(from, to);
    expect(plan.map((item) => [item.name, item.sourceCount, item.targetCount])).toEqual([['leads', 1203, 0], ['leadinquiries', 1, 0]]);
    expect((await to.listCollections().toArray()).length).toBe(0);

    const copy = await copyLeadsCollection(from, to, 'leads');
    expect(copy.copied).toBe(1203);
    expect(copy.indexesCreated.sort()).toEqual(['org_phone', 'source_key']);
    await copyLeadsCollection(from, to, 'leadinquiries');
    const target = await to.collection('leads').listIndexes().toArray();
    expect(target.find((index) => index.name === 'source_key')).toMatchObject({ unique: true, partialFilterExpression: { 'sourceIds.key': { $type: 'string' } } });
    expect(await checkLeadsCollection(from, to, 'leads')).toMatchObject({ sourceCount: 1203, targetCount: 1203, missing: 0, different: 0, extra: 0, ok: true });
    expect((await checkLeadsCollection(from, to, 'leadinquiries')).ok).toBe(true);

    const again = await copyLeadsCollection(from, to, 'leads');
    expect(again).toMatchObject({ copied: 1203, indexesCreated: [] });
    expect(await to.collection('leads').countDocuments({})).toBe(1203);

    await to.collection('leads').updateOne({ _id: docs[5]._id }, { $set: { firstName: 'Changed after move' } });
    await to.collection('leads').insertOne({ _id: oid(), organizationId: orgId, firstName: 'New after move', sourceIds: { key: 'new' } });
    expect(await checkLeadsCollection(from, to, 'leads')).toMatchObject({ different: 1, extra: 1, ok: false });

    await copyLeadsCollection(to, from, 'leads');
    expect(await checkLeadsCollection(to, from, 'leads')).toMatchObject({ sourceCount: 1204, targetCount: 1204, missing: 0, different: 0, ok: true });
    expect((await from.collection('leads').findOne({ _id: docs[5]._id }))?.firstName).toBe('Changed after move');
  });
  it('records where the leads live, refuses unsafe copies, and keeps the old copies under a backup name', async () => {
    expect(leadsSettingProblem('', '')).toBeNull();
    expect(leadsSettingProblem('suprah_leads', 'suprah_leads')).toBeNull();
    expect(leadsSettingProblem('suprah_leads', '')).toMatch(/LEADS_DB_NAME is not set\. Add LEADS_DB_NAME=suprah_leads/);
    expect(leadsSettingProblem('', 'suprah_leads')).toMatch(/still live in the main database\. Remove LEADS_DB_NAME/);
    expect(leadsSettingProblem('suprah_leads', 'suprah-leads')).toMatch(/Set LEADS_DB_NAME=suprah_leads/);
    const base = { apply: true, back: false, switchValue: '', leadsDbName: MARK_LEADS, marked: '', leftInMain: 0 };
    expect(moveRefusal({ ...base, apply: false, switchValue: MARK_LEADS, marked: MARK_LEADS })).toBeNull();
    expect(moveRefusal(base)).toBeNull();
    expect(moveRefusal({ ...base, switchValue: MARK_LEADS })).toMatch(/LEADS_DB_NAME is set/);
    expect(moveRefusal({ ...base, marked: 'other_leads' })).toMatch(/already moved to "other_leads"/);
    expect(moveRefusal({ ...base, marked: MARK_LEADS })).toMatch(/already finished/);
    expect(moveRefusal({ ...base, marked: MARK_LEADS, leftInMain: 1 })).toBeNull();
    expect(moveRefusal({ ...base, marked: MARK_LEADS, leftInMain: 1, switchValue: MARK_LEADS })).toMatch(/LEADS_DB_NAME is set/);
    expect(moveRefusal({ ...base, back: true })).toMatch(/Copy back only/);
    expect(moveRefusal({ ...base, back: true, marked: MARK_LEADS })).toMatch(/Copy back only/);
    expect(moveRefusal({ ...base, back: true, switchValue: MARK_LEADS })).toMatch(/Copy back only/);
    expect(moveRefusal({ ...base, back: true, switchValue: MARK_LEADS, marked: MARK_LEADS })).toBeNull();

    const main = client().db(MARK_MAIN);
    const leads = client().db(MARK_LEADS);
    const ids = [oid(), oid(), oid()];
    await main.collection('leads').insertMany(ids.map((_id, i) => ({ _id, organizationId: orgId, firstName: `M${i}` })));
    await main.collection('leadinquiries').insertOne({ _id: oid(), organizationId: orgId });
    expect(await readLeadsMarker(main)).toBe('');
    for (const name of ['leads', 'leadinquiries']) await copyLeadsCollection(main, leads, name);
    expect((await checkLeadsCollection(main, leads, 'leads')).ok).toBe(true);
    expect(await finishLeadsMove(main, MARK_LEADS, '20261207')).toEqual([
      { name: 'leads', renamedTo: 'leads_before_move_20261207', count: 3 },
      { name: 'leadinquiries', renamedTo: 'leadinquiries_before_move_20261207', count: 1 },
    ]);
    expect(await readLeadsMarker(main)).toBe(MARK_LEADS);
    expect(await leadCollectionsIn(main)).toEqual([]);
    expect(await leadCollectionsIn(leads)).toEqual([{ name: 'leads', count: 3 }, { name: 'leadinquiries', count: 1 }]);
    expect(leadsSettingProblem(await readLeadsMarker(main), '')).toMatch(/LEADS_DB_NAME is not set/);

    await leads.collection('leads').insertOne({ _id: oid(), organizationId: orgId, firstName: 'After move' });
    await leads.collection('leads').updateOne({ _id: ids[0] }, { $set: { firstName: 'Edited after move' } });
    await leads.collection('leads').deleteOne({ _id: ids[2] });
    for (const name of ['leads', 'leadinquiries']) await copyLeadsCollection(leads, main, name);
    expect(await checkLeadsCollection(leads, main, 'leads')).toMatchObject({ sourceCount: 3, targetCount: 3, missing: 0, different: 0, extra: 0, ok: true });
    expect((await main.collection('leads').findOne({ _id: ids[0] }))?.firstName).toBe('Edited after move');
    expect(await main.collection('leads').countDocuments({ _id: ids[2] })).toBe(0);
    const movedBack = await finishLeadsMoveBack(main, leads, '20261207');
    expect(movedBack.map((item) => item.renamedTo)).toEqual(['leads_moved_back_20261207', 'leadinquiries_moved_back_20261207']);
    expect(await leadCollectionsIn(leads)).toEqual([]);
    expect(await readLeadsMarker(main)).toBe('');
    expect(leadsSettingProblem(await readLeadsMarker(main), '')).toBeNull();

    await leads.collection('leads').insertOne({ _id: oid(), organizationId: orgId, firstName: 'Leftover' });
    expect(await renameLeadCollections(leads, 'leftover_20261207')).toEqual([{ name: 'leads', renamedTo: 'leads_leftover_20261207', count: 1 }]);
    expect(await leadCollectionsIn(leads)).toEqual([]);

    expect(await finishLeadsMove(main, MARK_LEADS, '20261207', ['leadinquiries'])).toEqual([
      { name: 'leadinquiries', renamedTo: 'leadinquiries_before_move_20261207_2', count: 1 },
    ]);
    expect(await leadCollectionsIn(main)).toEqual([{ name: 'leads', count: 3 }]);
  });

  it('keeps number types when copying and notices changed types or index settings', async () => {
    const from = client().db(TYPES_FROM);
    const to = client().db(TYPES_TO);
    const { Double, Int32, Long } = mongoose.mongo.BSON;
    const _id = oid();
    await from.collection('leads').insertOne({ _id, price: new Double(15000), score: new Double(5), big: Long.fromNumber(42), count: new Int32(7), nested: { amount: new Double(2) } });
    await from.collection('leads').createIndex({ email: 1 }, { name: 'email_1', unique: true });
    await copyLeadsCollection(from, to, 'leads');
    for (const [field, type] of [['price', 'double'], ['score', 'double'], ['big', 'long'], ['count', 'int'], ['nested.amount', 'double']]) {
      expect(await to.collection('leads').countDocuments({ _id, [field]: { $type: type } })).toBe(1);
    }
    expect((await checkLeadsCollection(from, to, 'leads')).ok).toBe(true);

    await to.collection('leads').updateOne({ _id }, { $set: { score: new Int32(5) } });
    expect(await checkLeadsCollection(from, to, 'leads')).toMatchObject({ different: 1, ok: false });
    await to.collection('leads').updateOne({ _id }, { $set: { score: new Double(5) } });
    expect((await checkLeadsCollection(from, to, 'leads')).ok).toBe(true);

    await to.collection('leads').dropIndex('email_1');
    await to.collection('leads').createIndex({ email: 1 }, { name: 'email_1' });
    expect(await checkLeadsCollection(from, to, 'leads')).toMatchObject({ indexesMissing: ['email_1'], ok: false });
  });

  it('refuses to open a connection whose lead models point at a different database than the move record', async () => {
    const uri = `mongodb://${mongoose.connection.host}:${mongoose.connection.port}/${CHECK_MAIN}`;
    const marker = client().db(CHECK_MAIN).collection('leadsdatabase');
    const opened: mongoose.Connection[] = [];
    const connectionWith = (leadsDb?: string | null) => {
      const connection = mongoose.createConnection();
      opened.push(connection);
      if (leadsDb === null) return connection;
      const schema = new mongoose.Schema({ name: String }, { autoCreate: false, autoIndex: false });
      if (!leadsDb) {
        connection.model('Lead', schema);
        return connection;
      }
      (connection.models as Record<string, mongoose.Model<any>>).Lead = connection.useDb(leadsDb, { useCache: true }).model('Lead', schema);
      return connection;
    };
    const savedEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      expect(boundLeadsDatabase(mongoose.connection)).toBe(LEADS_DB);
      expect(boundLeadsDatabase(connectionWith())).toBe('');
      expect(boundLeadsDatabase(connectionWith(CHECK_LEADS))).toBe(CHECK_LEADS);
      expect(boundLeadsDatabase(connectionWith(null))).toBeNull();

      await expect(connectionWith(CHECK_LEADS).openUri(uri)).rejects.toThrow(/still live in the main database/);
      await marker.insertOne({ _id: 'leads' as any, name: CHECK_LEADS });
      const blocked = connectionWith();
      await expect(blocked.openUri(uri)).rejects.toThrow(/LEADS_DB_NAME is not set/);
      expect(blocked.readyState).toBe(0);
      await expect(connectionWith('leadsmove_other_test').openUri(uri)).rejects.toThrow(new RegExp(`Set LEADS_DB_NAME=${CHECK_LEADS}`));
      await expect(connectionWith(CHECK_LEADS).openUri(uri)).resolves.toBeTruthy();
      await expect(connectionWith(null).openUri(uri)).resolves.toBeTruthy();
      await marker.deleteOne({ _id: 'leads' as any });
      await expect(connectionWith().openUri(uri)).resolves.toBeTruthy();
      process.env.NODE_ENV = 'test';
      await expect(connectionWith(CHECK_LEADS).openUri(uri)).resolves.toBeTruthy();
    } finally {
      process.env.NODE_ENV = savedEnv;
      for (const connection of opened) await connection.close();
    }
  });
});
