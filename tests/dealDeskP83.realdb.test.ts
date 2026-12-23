jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Lead from '../src/models/lead.model';
import Vehicle from '../src/models/Vehicle.model';
import Customer from '../src/models/Customer.model';
import DealDeskDeal from '../src/models/DealDeskDeal.model';
import { DealDeskEvent, DealDeskFmPresence, DealDeskMessage, DealDeskSettings } from '../src/models/DealDeskSupport.model';
import { invalidateSettings } from '../src/services/dealDesk/access';
import * as c from '../src/controllers/dealDesk.controller';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const person = (fullName: string) => ({ _id: new mongoose.Types.ObjectId(), fullName, role: 'employee', email: `${fullName.split(' ')[0].toLowerCase()}@example.com` });
const people = {
  manager: person('Mia Manager'),
  reviewer: person('Rae Reviewer'),
  fm: person('Finn Finance'),
  fm2: person('Fay Finance'),
  rep: person('Sam Sales'),
  rep2: person('Toni Sales'),
};
type Who = keyof typeof people;
let current: (typeof people)[Who] = people.rep;

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  req.crmUser = current;
  req.orgId = ORG;
  next();
});
app.post('/deals/from-lead/:leadId', c.startDealFromLead);
app.post('/deals/:id/decline', c.declineDeal);
app.post('/deals/:id/sold', c.markDealSold);
app.get('/deals/:id', c.getDeal);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || (error.name === 'ZodError' ? 400 : 500)).json({ message: error.message }));

const as = (who: Who) => {
  current = people[who];
  return request(app);
};

let dealNumber = 5000;
async function makeDeal(stage: string, extra: Record<string, unknown> = {}) {
  const at = new Date(Date.now() - 60_000);
  return DealDeskDeal.create({
    organizationId: orgId,
    dealNumber: ++dealNumber,
    source: 'supra',
    stage,
    stageEnteredAt: at,
    stageHistory: [{ stage, enteredAt: at, actorName: 'Test' }],
    salesperson: { id: people.rep._id, name: people.rep.fullName },
    createdBy: { id: people.rep._id, name: people.rep.fullName },
    customer: { firstName: 'Test', lastName: 'Buyer' },
    lastActivityAt: at,
    ...extra,
  });
}

async function setFmCount(who: 'fm' | 'fm2', activeDealCount: number) {
  await DealDeskFmPresence.updateOne(
    { organizationId: orgId, userId: people[who]._id },
    { $set: { activeDealCount, available: true, name: people[who].fullName } },
    { upsert: true },
  );
}

const fmCount = async (who: 'fm' | 'fm2') =>
  ((await DealDeskFmPresence.findOne({ organizationId: orgId, userId: people[who]._id }).lean()) as any)?.activeDealCount;

async function makeLead(extra: Record<string, unknown> = {}, org = orgId) {
  return Lead.create({
    organizationId: org,
    createdBy: new mongoose.Types.ObjectId(),
    firstName: 'Unknown',
    lastName: 'Cole',
    email: 'Dana.Cole@Example.com',
    phone: '+18015550142',
    source: 'Cars.com',
    channel: 'web',
    status: 'New',
    vehicle: { year: '2019', make: 'Honda', model: 'Civic' },
    ...extra,
  });
}

beforeAll(async () => {
  await DealDeskSettings.create({
    organizationId: orgId,
    managerIds: [people.manager._id],
    reviewerIds: [people.reviewer._id],
    financeManagerIds: [people.fm._id, people.fm2._id],
  });
  invalidateSettings(ORG);
});

describe('Start Deal from a CRM lead', () => {
  let leadId = '';
  let firstDealId = '';

  test('fills a draft from the lead, its inventory car and its customer record', async () => {
    const vehicle = await Vehicle.create({ organizationId: ORG, vin: '5TFCZ5AN0MX123456', year: 2021, make: 'Toyota', modelName: 'Tacoma', trim: 'TRD Sport', exteriorColor: 'Cement', stockNumber: 'M4521', price: 36995, mileage: 18000 });
    const customer = await Customer.create({ organizationId: ORG, createdBy: new mongoose.Types.ObjectId(), firstName: 'Dana', lastName: 'Cole', address: { street: '9 Elm St', city: 'Orem', state: 'UT', postalCode: '84057' }, dateOfBirth: new Date('1988-01-15T00:00:00Z') });
    const lead = await makeLead({ vehicleId: vehicle._id, customerId: customer._id, vehicle: { year: '2021', make: 'Toyota', model: 'Tacoma', stock: 'M4521' } });
    await Lead.collection.updateOne({ _id: lead._id }, { $set: { customerId: customer._id, 'customerLink.status': 'linked' } });
    leadId = String(lead._id);

    const res = await as('rep').post(`/deals/from-lead/${leadId}`).send({});
    expect(res.status).toBe(201);
    const { deal, reused } = res.body.data;
    firstDealId = deal.id;
    expect(reused).toBe(false);
    expect(deal).toMatchObject({ source: 'crm', stage: 'draft', stageLabel: 'Draft', salesperson: { name: 'Sam Sales' } });
    expect(deal.customer).toMatchObject({ lastName: 'Cole', email: 'dana.cole@example.com', phone: '+18015550142', leadId, address: { street: '9 Elm St', city: 'Orem', state: 'UT', zip: '84057' } });
    expect(deal.customer.firstName).toBeUndefined();
    expect(new Date(deal.customer.dob).toISOString()).toBe('1988-01-15T00:00:00.000Z');
    expect(deal.vehicle).toMatchObject({ vin: '5TFCZ5AN0MX123456', year: 2021, make: 'Toyota', model: 'Tacoma', trim: 'TRD Sport', color: 'Cement', stockNumber: 'M4521', mileage: 18000, price: 36995, condition: 'used' });
    expect(deal.fourSquare).toMatchObject({ salePrice: 36995, taxRate: 7.25, docFee: 399 });
    expect(deal.worksheet).toMatchObject({ leadSource: 'Cars.com' });
    const created = await DealDeskEvent.findOne({ dealId: deal.id, action: 'created' }).lean();
    expect((created as any)?.meta).toMatchObject({ source: 'crm', leadId });
  });

  test('a second click opens the same deal instead of making another', async () => {
    const res = await as('rep').post(`/deals/from-lead/${leadId}`).send({});
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ reused: true, deal: { id: firstDealId } });
    expect(await DealDeskDeal.countDocuments({ 'customer.leadId': new mongoose.Types.ObjectId(leadId) })).toBe(1);
  });

  test('another salesperson is told whose deal it is, a manager just opens it', async () => {
    const blocked = await as('rep2').post(`/deals/from-lead/${leadId}`).send({});
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toMatch(/^Deal #\d+ for this customer is already open with Sam Sales\.$/);
    const manager = await as('manager').post(`/deals/from-lead/${leadId}`).send({});
    expect(manager.status).toBe(200);
    expect(manager.body.data).toMatchObject({ reused: true, deal: { id: firstDealId } });
  });

  test('a guessed car link, a deleted car and an unconfirmed customer link are not copied', async () => {
    const guessedCar = await Vehicle.create({ organizationId: ORG, vin: '1FTFW1E50MFA12345', year: 2021, make: 'Ford', modelName: 'F-150', stockNumber: 'L7001', price: 41995, mileage: 9000 });
    const customer = await Customer.create({ organizationId: ORG, createdBy: new mongoose.Types.ObjectId(), firstName: 'Old', lastName: 'Record', address: { street: '1 Wrong Way', city: 'Provo', state: 'UT', postalCode: '84601' }, dateOfBirth: new Date('1970-01-01T00:00:00Z') });
    const guessed = await makeLead({ firstName: 'Gus', lastName: 'Guess', phone: '+18015550188', address: '77 Lead St, Lehi', vehicleId: guessedCar._id, customerId: customer._id, vehicle: { year: '2021', make: 'Ford', model: 'F-150' } });
    await Lead.collection.updateOne({ _id: guessed._id }, { $set: { customerId: customer._id, 'customerLink.status': 'conflict' } });
    const res = await as('rep').post(`/deals/from-lead/${guessed._id}`).send({});
    expect(res.status).toBe(201);
    const deal = res.body.data.deal;
    expect(deal.vehicle).toEqual({ year: 2021, make: 'Ford', model: 'F-150' });
    expect(deal.fourSquare.salePrice).toBeUndefined();
    expect(deal.customer.address).toEqual({ street: '77 Lead St, Lehi' });
    expect(deal.customer.dob).toBeUndefined();
    expect(deal.stage).toBe('submitted');
    expect(res.body.data.permissions).toMatchObject({ edit: true, submit: false });

    const deletedCar = await Vehicle.create({ organizationId: ORG, vin: '1FTFW1E50MFA54321', year: 2021, make: 'Ford', modelName: 'F-150', stockNumber: 'L7002', price: 40995, isDeleted: true });
    const gone = await makeLead({ firstName: 'Del', lastName: 'Eted', phone: '+18015550189', vehicleId: deletedCar._id, vehicle: { year: '2021', make: 'Ford', model: 'F-150', stock: 'L7002' } });
    const goneRes = await as('rep').post(`/deals/from-lead/${gone._id}`).send({});
    expect(goneRes.status).toBe(201);
    expect(goneRes.body.data.deal.vehicle).toEqual({ year: 2021, make: 'Ford', model: 'F-150', stockNumber: 'L7002' });
  });

  test('a Finance Manager who opens another rep’s deal reuses the one already on the desk', async () => {
    const lead = await makeLead({ firstName: 'Fin', lastName: 'Check', phone: '+18015550190' });
    const created = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(created.status).toBe(201);
    expect(created.body.data.deal.stage).toBe('submitted');
    const fm = await as('fm').post(`/deals/from-lead/${lead._id}`).send({});
    expect(fm.status).toBe(200);
    expect(fm.body.data).toMatchObject({ reused: true, deal: { id: created.body.data.deal.id, stage: 'submitted' }, permissions: { edit: true } });
  });

  test('a named lead is submitted once, gaps are listed, and a DealersCloud lead is badged', async () => {
    const lead = await makeLead({
      firstName: 'Dana',
      lastName: 'Ready',
      email: 'dana.ready@example.com',
      phone: '',
      source: 'Third-Party Lead',
      sourceProvider: 'DealersCloud',
      vehicle: {},
    });
    const res = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(res.status).toBe(201);
    expect(res.body.data.reused).toBe(false);
    const deal = res.body.data.deal;
    expect(deal.stage).toBe('submitted');
    expect(deal.creditAppReceived).toBe(false);
    expect(deal.worksheet).toMatchObject({ leadSource: 'Third-Party Lead', sourceProvider: 'DealersCloud' });
    const codes = deal.missingItems.map((item: { code: string }) => item.code);
    expect(codes).toEqual(expect.arrayContaining(['vehicle', 'stock_number', 'sale_price', 'gross_monthly_income', 'credit_authorization', 'credit_app', 'drivers_license']));
    expect(codes).not.toEqual(expect.arrayContaining(['customer_name', 'customer_contact', 'salesperson']));
    const stock = deal.missingItems.find((item: { code: string }) => item.code === 'stock_number');
    expect(stock).toMatchObject({ blocksSubmit: false, blocksFi: false });
    const income = deal.missingItems.find((item: { code: string }) => item.code === 'gross_monthly_income');
    expect(income).toMatchObject({ blocksSubmit: false, blocksFi: true });
    const again = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ reused: true, deal: { id: deal.id, stage: 'submitted' } });
    expect(await DealDeskDeal.countDocuments({ 'customer.leadId': lead._id })).toBe(1);
  });

  test('a lead from another dealership or a bad id is not found', async () => {
    const other = await makeLead({}, new mongoose.Types.ObjectId());
    expect((await as('rep').post(`/deals/from-lead/${other._id}`).send({})).status).toBe(404);
    expect((await as('rep').post('/deals/from-lead/not-an-id').send({})).status).toBe(404);
  });

  test('once the deal is closed as declined, Start Deal begins a new one', async () => {
    const declined = await as('rep').post(`/deals/${firstDealId}/decline`).send({ reason: 'credit' });
    expect(declined.status).toBe(200);
    expect(declined.body.data.deal).toMatchObject({ stage: 'cancelled', stageLabel: 'Declined', closedAs: 'declined', declineReason: 'credit', cancelReason: 'Credit didn’t verify' });
    expect(declined.body.data.deal.stageHistory.at(-1).label).toBe('Declined');
    const again = await as('rep').post(`/deals/from-lead/${leadId}`).send({});
    expect(again.status).toBe(201);
    expect(again.body.data.deal.id).not.toBe(firstDealId);
  });
});

describe('Close as declined', () => {
  test('Other needs a short note, and the note is kept with the reason', async () => {
    const deal = await makeDeal('structured');
    expect((await as('reviewer').post(`/deals/${deal._id}/decline`).send({ reason: 'other' })).status).toBe(400);
    expect((await as('reviewer').post(`/deals/${deal._id}/decline`).send({ reason: 'nope' })).status).toBe(400);
    const res = await as('reviewer').post(`/deals/${deal._id}/decline`).send({ reason: 'other', note: '  Co-signer backed out  ' });
    expect(res.status).toBe(200);
    expect(res.body.data.deal).toMatchObject({ stage: 'cancelled', closedAs: 'declined', declineReason: 'other', cancelReason: 'Other: Co-signer backed out' });
    const event = (await DealDeskEvent.findOne({ dealId: deal._id, action: 'declined' }).lean()) as any;
    expect(event).toMatchObject({ from: 'structured', to: 'cancelled', actorName: 'Rae Reviewer', meta: { reason: 'other', note: 'Co-signer backed out' } });
    const message = (await DealDeskMessage.findOne({ dealId: deal._id }).sort({ createdAt: -1 }).lean()) as any;
    expect(message.body).toBe('🚫 Rae Reviewer closed the deal as declined: Other: Co-signer backed out');
  });

  test('declining a deal in F&I frees the Finance Manager', async () => {
    await setFmCount('fm', 2);
    const deal = await makeDeal('in_fi', { financeManager: { id: people.fm._id, name: people.fm.fullName } });
    const res = await as('fm').post(`/deals/${deal._id}/decline`).send({ reason: 'income' });
    expect(res.status).toBe(200);
    expect(res.body.data.deal.cancelReason).toBe('Income didn’t verify');
    expect(await fmCount('fm')).toBe(1);
  });

  test('someone not on the deal cannot decline it, and a signed deal cannot be declined', async () => {
    const deal = await makeDeal('structured');
    expect((await as('rep2').post(`/deals/${deal._id}/decline`).send({ reason: 'credit' })).status).toBe(404);
    const signed = await makeDeal('signed');
    expect((await as('manager').post(`/deals/${signed._id}/decline`).send({ reason: 'credit' })).status).toBe(403);
    expect((await DealDeskDeal.findById(deal._id).lean())?.stage).toBe('structured');
  });
});

describe('Mark sold for cash deals', () => {
  test('a manager closes a cash deal as sold in one step', async () => {
    const deal = await makeDeal('structured', { fourSquare: { purchaseType: 'cash', salePrice: 18000 } });
    const res = await as('manager').post(`/deals/${deal._id}/sold`).send({});
    expect(res.status).toBe(200);
    const sold = res.body.data.deal;
    expect(sold).toMatchObject({ stage: 'funded', stageLabel: 'Sold', closedAs: 'sold' });
    expect(sold.timestamps.signedAt).toBeTruthy();
    expect(sold.timestamps.fundedAt).toBeTruthy();
    expect(sold.stageHistory.at(-1)).toMatchObject({ stage: 'funded', label: 'Sold', actorName: 'Mia Manager' });
    expect(sold.stageHistory.at(-2).exitedAt).toBeTruthy();
    const event = (await DealDeskEvent.findOne({ dealId: deal._id, action: 'sold' }).lean()) as any;
    expect(event).toMatchObject({ from: 'structured', to: 'funded', meta: { from: 'structured' } });
  });

  test('finance deals, the desk and a deal the AI is still working get no shortcut', async () => {
    const finance = await makeDeal('structured', { fourSquare: { purchaseType: 'finance' } });
    expect((await as('manager').post(`/deals/${finance._id}/sold`).send({})).status).toBe(403);
    const cash = await makeDeal('structured', { fourSquare: { purchaseType: 'cash' } });
    expect((await as('reviewer').post(`/deals/${cash._id}/sold`).send({})).status).toBe(403);
    const processing = await makeDeal('processing', { fourSquare: { purchaseType: 'cash' } });
    expect((await as('manager').post(`/deals/${processing._id}/sold`).send({})).status).toBe(403);
    expect((await DealDeskDeal.findById(cash._id).lean())?.stage).toBe('structured');
  });

  test('the Finance Manager marks a cash deal in F&I sold and is freed', async () => {
    await setFmCount('fm', 3);
    const signedAt = new Date('2026-11-01T18:00:00Z');
    const deal = await makeDeal('in_fi', { fourSquare: { purchaseType: 'cash' }, financeManager: { id: people.fm._id, name: people.fm.fullName } });
    const res = await as('fm').post(`/deals/${deal._id}/sold`).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.deal).toMatchObject({ stage: 'funded', closedAs: 'sold', financeManager: { name: 'Finn Finance' } });
    expect(await fmCount('fm')).toBe(2);
    const kept = await makeDeal('in_fi', { fourSquare: { purchaseType: 'cash' }, financeManager: { id: people.fm._id, name: people.fm.fullName }, timestamps: { signedAt } });
    const again = await as('manager').post(`/deals/${kept._id}/sold`).send({});
    expect(new Date(again.body.data.deal.timestamps.signedAt).toISOString()).toBe(signedAt.toISOString());
  });

  test('marking an offered deal sold withdraws the offer', async () => {
    await setFmCount('fm2', 0);
    const deal = await makeDeal('offered', {
      fourSquare: { purchaseType: 'cash' },
      offer: { fmId: people.fm2._id, fmName: people.fm2.fullName, offeredAt: new Date(), expiresAt: new Date(Date.now() + 300_000), round: 1 },
    });
    const res = await as('manager').post(`/deals/${deal._id}/sold`).send({});
    expect(res.status).toBe(200);
    const fresh = (await DealDeskDeal.findById(deal._id).lean()) as any;
    expect(fresh.stage).toBe('funded');
    expect(fresh.offer?.fmId).toBeUndefined();
    expect(await fmCount('fm2')).toBe(0);
  });

  test('the deal page only offers Mark sold to a manager on a cash deal', async () => {
    const deal = await makeDeal('structured', { fourSquare: { purchaseType: 'cash' } });
    const manager = await as('manager').get(`/deals/${deal._id}`);
    expect(manager.body.data.permissions).toMatchObject({ markSold: true, decline: true });
    const reviewer = await as('reviewer').get(`/deals/${deal._id}`);
    expect(reviewer.body.data.permissions).toMatchObject({ markSold: false, decline: true });
    const owner = await as('rep').get(`/deals/${deal._id}`);
    expect(owner.body.data.permissions).toMatchObject({ markSold: false, decline: true });
  });
});
