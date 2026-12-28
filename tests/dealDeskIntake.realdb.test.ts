/**
 * Start Deal and the F&I gate against Mongo. The older dealDeskP83 file also
 * covers decline/sold handlers that are not part of this change.
 */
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
import DealDeskDeal from '../src/models/DealDeskDeal.model';
import { DealDeskSettings } from '../src/models/DealDeskSupport.model';
import { invalidateSettings } from '../src/services/dealDesk/access';
import { transition } from '../src/services/dealDesk/queue';
import { toDealDetail } from '../src/services/dealDesk/serialize';
import * as c from '../src/controllers/dealDesk.controller';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const rep = { _id: new mongoose.Types.ObjectId(), fullName: 'Sam Sales', role: 'employee', email: 'sam@example.com' };
const other = { _id: new mongoose.Types.ObjectId(), fullName: 'Toni Sales', role: 'employee', email: 'toni@example.com' };
let current = rep;

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  req.crmUser = current;
  req.orgId = ORG;
  next();
});
app.post('/deals/from-lead/:leadId', c.startDealFromLead);
app.post('/deals/:id/submit', c.submitDeal);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message }));

const as = (who: 'rep' | 'other') => {
  current = who === 'rep' ? rep : other;
  return request(app);
};

beforeAll(async () => {
  await DealDeskSettings.create({ organizationId: orgId });
  invalidateSettings(ORG);
});

async function makeLead(extra: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId,
    createdBy: new mongoose.Types.ObjectId(),
    firstName: 'Dana',
    lastName: 'Cole',
    email: 'dana.cole@example.com',
    phone: '+18015550142',
    source: 'Cars.com',
    channel: 'web',
    status: 'New',
    ...extra,
  });
}

describe('Start Deal route', () => {
  test('a lead with a name and a phone is created and submitted, then reused', async () => {
    const lead = await makeLead({ vehicle: { year: '2021', make: 'Toyota', model: 'Camry' } });
    const created = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(created.status).toBe(201);
    expect(created.body.data.reused).toBe(false);
    expect(created.body.data.deal).toMatchObject({
      source: 'crm',
      stage: 'submitted',
      creditAppReceived: false,
      salesperson: { name: 'Sam Sales' },
    });
    expect(created.body.data.deal.missingItems.map((item: { code: string }) => item.code)).not.toEqual(
      expect.arrayContaining(['customer_name', 'customer_contact', 'salesperson']),
    );
    expect(created.body.data.deal.missingItems.map((item: { code: string }) => item.code)).toEqual(
      expect.arrayContaining(['gross_monthly_income', 'credit_authorization', 'credit_app', 'drivers_license']),
    );

    const again = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(again.status).toBe(200);
    // Intake was complete, so auto-advance has already moved it to In review.
    expect(again.body.data).toMatchObject({ reused: true, deal: { id: created.body.data.deal.id, stage: 'picked_up' } });
    expect(await DealDeskDeal.countDocuments({ 'customer.leadId': lead._id })).toBe(1);

    const blocked = await as('other').post(`/deals/from-lead/${lead._id}`).send({});
    expect(blocked.status).toBe(409);
  });

  test('a lead without a real name stays a draft and still is not a 404', async () => {
    const lead = await makeLead({ firstName: 'Unknown', lastName: 'Cole' });
    const res = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(res.status).toBe(201);
    expect(res.body.data.deal.stage).toBe('draft');
    expect(res.body.data.deal.customer.firstName).toBeUndefined();
    expect(res.body.data.deal.missingItems.map((item: { code: string }) => item.code)).toContain('customer_name');
  });

  test('another dealership and a bad id are 404 from the handler, not a missing route', async () => {
    const foreign = await makeLead({ organizationId: new mongoose.Types.ObjectId() });
    expect((await as('rep').post(`/deals/from-lead/${foreign._id}`).send({})).status).toBe(404);
    expect((await as('rep').post('/deals/from-lead/not-an-id').send({})).status).toBe(404);
  });

  test('DealersCloud credit-app leads are flagged for the badge', async () => {
    const lead = await makeLead({ source: 'Third-Party Lead', sourceProvider: 'DealersCloud' });
    const res = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(res.status).toBe(201);
    expect(res.body.data.deal.creditAppReceived).toBe(false);
    expect(res.body.data.deal.worksheet.sourceProvider).toBe('DealersCloud');
  });

  test('POST /deals/:id/submit accepts the minimum and refuses a deal with no way to reach the customer', async () => {
    const open = await as('rep').post('/deals/from-lead/placeholder').send({});
    expect(open.status).toBe(404);

    const lead = await makeLead({ firstName: 'Ned', lastName: 'NoCar', phone: '', email: '' });
    const draft = await as('rep').post(`/deals/from-lead/${lead._id}`).send({});
    expect(draft.status).toBe(201);
    expect(draft.body.data.deal.stage).toBe('draft');
    const blocked = await as('rep').post(`/deals/${draft.body.data.deal.id}/submit`).send({});
    expect(blocked.status).toBe(400);
    expect(blocked.body.message).toMatch(/Customer phone or email/);

    await DealDeskDeal.updateOne({ _id: draft.body.data.deal.id }, { $set: { 'customer.phone': '+18015550199' } });
    const submitted = await as('rep').post(`/deals/${draft.body.data.deal.id}/submit`).send({});
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.deal.stage).toBe('submitted');
    expect(submitted.body.data.deal.missingItems.map((item: { code: string }) => item.code)).toContain('vehicle');
    expect(submitted.body.data.deal.missingItems.every((item: { blocksSubmit: boolean }) => item.blocksSubmit === false)).toBe(true);
  });
});

describe('F&I stage gate on transition', () => {
  test('structured is refused until the packet is complete, and the error does not mention stock', async () => {
    const at = new Date();
    const deal = await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 88001,
      source: 'supra',
      stage: 'picked_up',
      stageEnteredAt: at,
      stageHistory: [{ stage: 'picked_up', enteredAt: at, actorName: 'Test' }],
      salesperson: { id: rep._id, name: rep.fullName },
      createdBy: { id: rep._id, name: rep.fullName },
      customer: { firstName: 'Ivy', lastName: 'Lane', phone: '+18015550177' },
      vehicle: { year: 2018, make: 'Kia', model: 'Soul' },
      fourSquare: {},
      lastActivityAt: at,
    });

    await expect(transition(deal, 'structured', null)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/can't move to Structured/),
    });
    await expect(transition(deal, 'structured', null)).rejects.toMatchObject({
      message: expect.not.stringMatching(/Stock number/),
    });
    expect((await DealDeskDeal.findById(deal._id))?.stage).toBe('picked_up');

    deal.set({
      vehicle: { year: 2018, make: 'Kia', model: 'Soul', stockNumber: 'K18', price: 14000 },
      fourSquare: { salePrice: 14000 },
      creditApp: { grossMonthlyIncome: 3600, consent: { granted: true, at: new Date(), text: 'ok' } },
      documents: [
        { kind: 'credit_app', name: 'app.pdf', key: 'k1', mime: 'application/pdf', size: 10, uploadedAt: new Date() },
        { kind: 'drivers_license', name: 'id.jpg', key: 'k2', mime: 'image/jpeg', size: 10, uploadedAt: new Date() },
      ],
    });
    await deal.save();
    const moved = await transition(deal, 'structured', { id: String(rep._id), name: rep.fullName, role: 'employee', orgId: ORG });
    expect(moved?.stage).toBe('structured');
    expect(toDealDetail(moved).missingItems).toEqual([]);
  });

  test('in F&I is refused while the license is still missing', async () => {
    const at = new Date();
    const deal = await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 88002,
      source: 'supra',
      stage: 'working',
      stageEnteredAt: at,
      stageHistory: [{ stage: 'working', enteredAt: at, actorName: 'Test' }],
      salesperson: { id: rep._id, name: rep.fullName },
      customer: { firstName: 'Ivy', lastName: 'Lane', email: 'ivy@example.com' },
      vehicle: { vin: '1HGCM82633A004352', price: 15000 },
      fourSquare: { salePrice: 15000 },
      creditApp: { grossMonthlyIncome: 5000, consent: { granted: true } },
      documents: [{ kind: 'credit_app', name: 'app.pdf', key: 'k3', mime: 'application/pdf', size: 10, uploadedAt: new Date() }],
      lastActivityAt: at,
    });
    await expect(transition(deal, 'in_fi', null)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/Driver's license/),
    });
    deal.documents.push({ kind: 'drivers_license', name: 'id.jpg', key: 'k4', mime: 'image/jpeg', size: 8, uploadedAt: new Date() } as any);
    await deal.save();
    const moved = await transition(deal, 'in_fi', null);
    expect(moved?.stage).toBe('in_fi');
  });
});
