jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn(),
  verifyWebhookSignature: jest.fn(() => true),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import mongoose from 'mongoose';
import Lead from '../src/models/lead.model';
import Vehicle from '../src/models/Vehicle.model';
import CrmLocation from '../src/models/CrmLocation.model';
import UserActivity from '../src/models/UserActivity.model';
import { getAllLeads, getLeadStockCounts, updateLeadDetails } from '../src/controllers/lead.controller';
import { parseStockLetter, stockLetterCountsFrom, stockLetterFilterCondition } from '../src/utils/leadStockLetter';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const otherOrg = new mongoose.Types.ObjectId();
const staff = { _id: new mongoose.Types.ObjectId(), name: 'Staff', email: 'staff@example.com', role: 'admin' };
const rep = new mongoose.Types.ObjectId();
const cars = {
  lehi: new mongoose.Types.ObjectId(),
  orem: new mongoose.Types.ObjectId(),
  other: new mongoose.Types.ObjectId(),
};

function response() {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

async function listed(query: Record<string, string> = {}) {
  const res = response();
  await getAllLeads({ orgId: ORG, query: { limit: '100', ...query } } as any, res);
  return { status: res.statusCode, names: ((res.body?.data?.leads || []) as any[]).map((lead) => lead.firstName).sort() };
}

async function saveDetails(leadId: unknown, body: Record<string, unknown>) {
  const res = response();
  await updateLeadDetails({ orgId: ORG, params: { id: String(leadId) }, body, user: staff, ip: '127.0.0.1' } as any, res);
  return res;
}

function lead(firstName: string, fields: Record<string, unknown> = {}) {
  return {
    organizationId: orgId,
    createdBy: staff._id,
    firstName,
    lastName: 'P80',
    phone: '+18015550188',
    source: 'Third-Party Lead',
    channel: 'adf',
    status: 'New',
    comments: '',
    ...fields,
  };
}

function location(name: string, keys: string[], stockPrefixes: string[]) {
  const actor = { userId: String(staff._id), name: 'Staff', role: 'admin' };
  return { organizationId: ORG, code: keys[0].replace(/\s+/g, '-'), name, aliases: [], aliasKeys: keys, stockPrefixes, status: 'active', revision: 1, createdBy: actor, updatedBy: actor, createdAt: new Date(), updatedAt: new Date() };
}

function car(id: mongoose.Types.ObjectId, stockNumber: string) {
  return { _id: id, organizationId: ORG, year: 2024, make: 'Volvo', modelName: 'S60', vin: `P80VIN${stockNumber}`.padEnd(17, '0').slice(0, 17), stockNumber, status: 'Ready for Sale', isDeleted: false, isArchived: false, dealerCity: 'OREM', createdAt: new Date(), updatedAt: new Date() };
}

describe('Real-DB: Phase 80 stock number filter, Not assigned filter, and location from the stock number (local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await CrmLocation.collection.insertMany([
      location('Action Auto - Lehi', ['action auto lehi', 'lehi'], ['L']),
      location('Action Auto - Orem', ['action auto orem', 'orem'], ['M']),
    ] as any[]);
    await Vehicle.collection.insertMany([car(cars.lehi, 'L23808'), car(cars.orem, 'M11201'), car(cars.other, 'P7700')] as any[]);
    await Lead.create([
      lead('Lana', { vehicle: { year: '2024', make: 'Volvo', model: 'S60', stock: 'L23808' }, assignedTo: rep }),
      lead('Lily', { vehicle: { stock: '  l55120' } }),
      lead('Mona', { vehicle: { stock: 'M11201' } }),
      lead('Abe', { vehicle: { stock: 'A0001' } }),
      lead('Nora', { vehicle: { year: '2020', make: 'Ford', model: 'F-150' } }),
      lead('Otto', { vehicle: { stock: 'L99999' }, status: 'Not a Lead' }),
      lead('Cleo', { vehicle: { stock: 'L44444' }, combinedInto: { leadId: new mongoose.Types.ObjectId(), at: new Date(), previousStatus: 'New' } }),
      { ...lead('Zed', { vehicle: { stock: 'L12345' } }), organizationId: otherOrg },
    ] as any[]);
  });

  it('reads a stock letter safely', () => {
    expect(parseStockLetter('l')).toBe('L');
    expect(parseStockLetter(' M ')).toBe('M');
    expect(parseStockLetter('7')).toBe('7');
    expect(parseStockLetter('LM')).toBeNull();
    expect(parseStockLetter('.*')).toBeNull();
    expect(parseStockLetter(['L'])).toBeNull();
    expect(stockLetterFilterCondition('$')).toBeNull();
    expect(stockLetterCountsFrom([{ _id: 'L', count: 2 }, { _id: '', count: 4 }, { _id: '#', count: 1 }, { _id: 'm', count: 1 }])).toEqual({ L: 2, M: 1 });
  });

  it('shows only leads whose car stock number starts with the picked letter, ignoring case and spaces', async () => {
    expect((await listed({ stockLetter: 'L' })).names).toEqual(['Lana', 'Lily']);
    expect((await listed({ stockLetter: 'm' })).names).toEqual(['Mona']);
    expect((await listed({ stockLetter: 'A' })).names).toEqual(['Abe']);
  });

  it('ignores a stock letter it does not understand instead of failing', async () => {
    const all = (await listed()).names;
    expect(all).toEqual(['Abe', 'Lana', 'Lily', 'Mona', 'Nora']);
    expect((await listed({ stockLetter: 'LM' })).names).toEqual(all);
    expect((await listed({ stockLetter: '.*' })).names).toEqual(all);
  });

  it('counts leads per first letter, leaving out Others, merged cards, leads with no stock and other dealerships', async () => {
    const res = response();
    await getLeadStockCounts({ orgId: ORG } as any, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.counts).toEqual({ A: 1, L: 2, M: 1 });
  });

  it('Not assigned shows only leads nobody is assigned to, and a team member filter still works', async () => {
    expect((await listed({ assignedTo: 'unassigned' })).names).toEqual(['Abe', 'Lily', 'Mona', 'Nora']);
    expect((await listed({ assignedTo: String(rep) })).names).toEqual(['Lana']);
    expect((await listed({ assignedTo: 'unassigned', stockLetter: 'L' })).names).toEqual(['Lily']);
    const bad = await listed({ assignedTo: 'not-a-person' });
    expect(bad.status).toBe(400);
  });

  it('moves the lead to the location of the picked car stock number and records it', async () => {
    const card = await Lead.create(lead('Vera', { location: 'OREM', vehicle: { year: '2024', make: 'Volvo', model: 'S60' } }) as any);
    const res = await saveDetails(card._id, { vehicleId: String(cars.lehi) });
    expect(res.statusCode).toBe(200);
    const saved: any = await Lead.findById(card._id).lean();
    expect(saved.location).toBe('Action Auto - Lehi');
    expect(saved.vehicle.stock).toBe('L23808');
    const activity: any = await UserActivity.findOne({ 'metadata.leadId': String(card._id), 'metadata.activityKind': 'lead_details_update' }).lean();
    expect(activity.metadata.locationChange).toEqual({ from: 'OREM', to: 'Action Auto - Lehi', reason: 'stock_number' });
  });

  it('keeps the location when the stock number matches no location', async () => {
    const card = await Lead.create(lead('Pete', { location: 'Action Auto - Lehi' }) as any);
    const res = await saveDetails(card._id, { vehicleId: String(cars.other) });
    expect(res.statusCode).toBe(200);
    const saved: any = await Lead.findById(card._id).lean();
    expect(saved.location).toBe('Action Auto - Lehi');
    const activity: any = await UserActivity.findOne({ 'metadata.leadId': String(card._id), 'metadata.activityKind': 'lead_details_update' }).lean();
    expect(activity.metadata.locationChange).toBeUndefined();
  });

  it('does not rewrite a location that already belongs to the right store', async () => {
    const card = await Lead.create(lead('Opal', { location: 'Orem' }) as any);
    await saveDetails(card._id, { vehicleId: String(cars.orem) });
    const saved: any = await Lead.findById(card._id).lean();
    expect(saved.location).toBe('Orem');
  });

  it('keeps a location the person typed in the same save', async () => {
    const card = await Lead.create(lead('Tess', { location: 'OREM' }) as any);
    await saveDetails(card._id, { vehicleId: String(cars.lehi), location: 'Action Auto - Orem' });
    const saved: any = await Lead.findById(card._id).lean();
    expect(saved.location).toBe('Action Auto - Orem');
  });

  it('fills an empty location from the stock number', async () => {
    const card = await Lead.create(lead('Ivy') as any);
    await saveDetails(card._id, { vehicleId: String(cars.orem) });
    const saved: any = await Lead.findById(card._id).lean();
    expect(saved.location).toBe('Action Auto - Orem');
  });
});
