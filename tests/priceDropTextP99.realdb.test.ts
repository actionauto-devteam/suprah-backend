const mockSendPriceDropEmail = jest.fn();
const mockSendAutomatedSms = jest.fn();

jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn(),
  verifyWebhookSignature: jest.fn(() => true),
  playMissedAndHangup: jest.fn().mockResolvedValue(undefined),
  hangupCall: jest.fn().mockResolvedValue(undefined),
  speakIvr: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/services/email.service', () => {
  const actual = jest.requireActual('../src/services/email.service');
  return { ...actual, __esModule: true, default: { ...actual.default, sendPriceDropEmail: mockSendPriceDropEmail } };
});
jest.mock('../src/services/communication.service', () => ({
  ...jest.requireActual('../src/services/communication.service'),
  sendAutomatedSms: mockSendAutomatedSms,
}));
jest.mock('../src/utils/sendingWindow', () => ({
  ...jest.requireActual('../src/utils/sendingWindow'),
  isWithinSendingHours: () => true,
}));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import Lead from '../src/models/lead.model';
import Vehicle from '../src/models/Vehicle.model';
import CrmAutomation from '../src/models/CrmAutomation.model';
import SmsOptOut from '../src/models/SmsOptOut.model';
import PriceDropTextLog from '../src/models/PriceDropTextLog.model';
import PriceDropEmailLog from '../src/models/PriceDropEmailLog.model';
import { processVehicleForPriceDrop } from '../src/services/priceDropEmail.service';
import { getPriceDropSettings, updatePriceDropSettings } from '../src/controllers/priceDropEmail.controller';
import { PRICE_DROP_TEXT_SENDER, PRICE_DROP_TEXT_SKIP } from '../src/services/priceDropText.service';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ownerId = new mongoose.Types.ObjectId();
const admin = { _id: new mongoose.Types.ObjectId(), role: 'admin', fullName: 'Ada Admin' };
let serial = 0;
const nextPhone = () => `+1385202${String(1000 + (++serial)).slice(-4)}`;
const nextVin = () => `1HGCM82633A${String(100000 + (++serial)).slice(-6)}`;

function call(fn: any, req: any): Promise<{ status: number; body: any; error?: any }> {
  return new Promise((resolve) => {
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(body: any) { resolve({ status: this.statusCode, body }); return this; },
    };
    fn({ orgId: ORG, crmUser: admin, params: {}, query: {}, body: {}, ...req }, res, (error: any) => resolve({ status: error?.statusCode || 500, body: null, error }));
  });
}

async function priceDrop(vin: string, previousPrice = 18995, newPrice = 17495) {
  const _id = new mongoose.Types.ObjectId();
  const changedAt = new Date(Date.now() - 60_000);
  await Vehicle.collection.insertOne({
    _id, organizationId: ORG, year: 2022, make: 'Toyota', modelName: 'Camry', trim: 'SE', vin, stockNumber: `S${serial}`,
    price: newPrice, priceUpdatedAt: changedAt, priceHistory: [{ previousPrice, newPrice, changedAt }], isArchived: false, isDeleted: false, status: 'Ready for Sale',
  } as any);
  const vehicle: any = await Vehicle.findById(_id).lean();
  await processVehicleForPriceDrop(vehicle);
  return vehicle;
}

function interestedLead(vin: string, contact: { phone?: string; email?: string }, extra: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId, createdBy: ownerId, firstName: 'Maria', lastName: 'Lopez', source: 'Manual Entry', channel: 'sms', status: 'New',
    email: contact.email ?? `maria${++serial}@example.com`, phone: contact.phone,
    vehicle: { year: '2022', make: 'Toyota', model: 'Camry', vin },
    ...extra,
  });
}

const textsFor = (vehicleId: unknown) => PriceDropTextLog.find({ vehicleId }).lean();

describe('Real-DB P99: price drop texts (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    await Promise.all([Lead.createIndexes(), PriceDropTextLog.init(), PriceDropEmailLog.init(), SmsOptOut.init()]);
    await Organization.collection.insertOne({
      _id: orgId, name: 'Action Auto Sales and Finance', slug: `p99-price-${orgId}`, status: 'active',
      metadata: { physicalMailingAddress: '123 Main St, Orem, UT', aiAgentName: 'Anna' },
    } as any);
  });

  beforeEach(() => {
    mockSendPriceDropEmail.mockReset();
    mockSendPriceDropEmail.mockResolvedValue(true);
    mockSendAutomatedSms.mockReset();
    mockSendAutomatedSms.mockResolvedValue(true);
  });

  it('sends only the email while the switch is off, which is the default', async () => {
    const vin = nextVin();
    await interestedLead(vin, { phone: nextPhone() });

    const vehicle = await priceDrop(vin);

    expect(mockSendPriceDropEmail).toHaveBeenCalledTimes(1);
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(await textsFor(vehicle._id)).toHaveLength(0);
    const settings = await call(getPriceDropSettings, {});
    expect(settings.body.data).toMatchObject({ textsEnabled: false, canEdit: true, automationOn: false });
  });

  it('lets an admin turn texts on without touching the other dealership settings', async () => {
    const saved = await call(updatePriceDropSettings, { body: { textsEnabled: true } });

    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ textsEnabled: true, updatedByName: 'Ada Admin' });
    const org: any = await Organization.findById(orgId).lean();
    expect(org.metadata).toMatchObject({
      physicalMailingAddress: '123 Main St, Orem, UT',
      aiAgentName: 'Anna',
      priceDropTexts: { enabled: true, updatedBy: { id: String(admin._id), name: 'Ada Admin' } },
    });
  });

  it('texts each phone number once, after the emails, and marks the lead', async () => {
    const vin = nextVin();
    const phone = nextPhone();
    const first = await interestedLead(vin, { phone });
    await interestedLead(vin, { phone: phone.replace('+1', '') });
    await interestedLead(vin, {});

    const vehicle = await priceDrop(vin);

    expect(mockSendPriceDropEmail).toHaveBeenCalledTimes(3);
    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(1);
    const sent = mockSendAutomatedSms.mock.calls[0][0];
    expect(sent).toMatchObject({ orgId: ORG, toPhone: phone, senderName: PRICE_DROP_TEXT_SENDER });
    expect(sent.body).toContain('Hi Maria, this is Action Auto Sales and Finance.');
    expect(sent.body).toContain('went from $18,995 to $17,495.');
    expect(sent.body.endsWith('Reply STOP to opt out.')).toBe(true);
    const rows = await textsFor(vehicle._id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'sent', leadPhone: phone, phoneKey: phone, message: sent.body });
    expect(String(rows[0].leadId)).toBe(String(first._id));
    const lead: any = await Lead.findById(first._id).lean();
    expect(lead.campaignSentAt?.priceDrop).toBeTruthy();
  });

  it('never texts twice for the same price drop, even if it is processed again', async () => {
    const vin = nextVin();
    await interestedLead(vin, { phone: nextPhone() });
    const vehicle = await priceDrop(vin);

    await processVehicleForPriceDrop(vehicle);

    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(1);
    expect(await textsFor(vehicle._id)).toHaveLength(1);
  });

  it('gives each phone number at most one price drop text every 7 days', async () => {
    const phone = nextPhone();
    const vinA = nextVin();
    const vinB = nextVin();
    const vinC = nextVin();
    await interestedLead(vinA, { phone });
    await interestedLead(vinB, { phone });
    await interestedLead(vinC, { phone });

    const a = await priceDrop(vinA);
    const b = await priceDrop(vinB);

    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(1);
    expect(await textsFor(b._id)).toEqual([expect.objectContaining({ status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.recentText })]);

    await PriceDropTextLog.collection.updateOne({ vehicleId: a._id }, { $set: { createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) } });
    const c = await priceDrop(vinC);

    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(2);
    expect(await textsFor(c._id)).toEqual([expect.objectContaining({ status: 'sent' })]);
  });

  it('pauses while an active price drop automation exists, and resumes when it is turned off', async () => {
    const automationId = new mongoose.Types.ObjectId();
    await CrmAutomation.collection.insertOne({
      _id: automationId, organizationId: ORG, name: 'Price drop follow-up', status: 'active', steps: [],
      trigger: { source: 'inventory', event: 'vehicle_price_dropped', filters: [] },
      createdBy: { userId: String(admin._id), name: 'Ada Admin' }, updatedBy: { userId: String(admin._id), name: 'Ada Admin' },
    } as any);
    const vin = nextVin();
    await interestedLead(vin, { phone: nextPhone() });

    const paused = await priceDrop(vin);

    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(await textsFor(paused._id)).toHaveLength(0);
    expect((await call(getPriceDropSettings, {})).body.data.automationOn).toBe(true);

    await CrmAutomation.collection.updateOne({ _id: automationId }, { $set: { status: 'inactive' } });
    const laterVin = nextVin();
    await interestedLead(laterVin, { phone: nextPhone() });
    await priceDrop(laterVin);

    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(1);
    expect((await call(getPriceDropSettings, {})).body.data.automationOn).toBe(false);
  });

  it('skips a number that replied STOP', async () => {
    const phone = nextPhone();
    await SmsOptOut.create({ organizationId: ORG, phone, optedOut: true, changedAt: new Date(), keyword: 'STOP' });
    const vin = nextVin();
    await interestedLead(vin, { phone });

    const vehicle = await priceDrop(vin);

    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(await textsFor(vehicle._id)).toEqual([expect.objectContaining({ status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.optedOut })]);
  });

  it('skips a customer marked Do Not Contact on another lead', async () => {
    const phone = nextPhone();
    await interestedLead(nextVin(), { phone }, { status: 'Do Not Contact' });
    const vin = nextVin();
    await interestedLead(vin, { phone });

    const vehicle = await priceDrop(vin);

    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    const rows = await textsFor(vehicle._id);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('skipped');
    expect(rows[0].skippedReason).toContain('Do Not Contact');
  });

  it('stops texting as soon as an admin turns the switch back off', async () => {
    const off = await call(updatePriceDropSettings, { body: { textsEnabled: false } });
    expect(off.body.data.textsEnabled).toBe(false);
    const vin = nextVin();
    await interestedLead(vin, { phone: nextPhone() });

    const vehicle = await priceDrop(vin);

    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(await textsFor(vehicle._id)).toHaveLength(0);
  });
});
