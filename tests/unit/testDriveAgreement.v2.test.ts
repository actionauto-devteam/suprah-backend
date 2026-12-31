const mockSignIn = { crmUser: null as any, orgId: '' };
const mockSendSms = jest.fn();

jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    req.crmUser = mockSignIn.crmUser;
    req.orgId = mockSignIn.orgId;
    next();
  },
}));
jest.mock('../../src/utils/safeNotification', () => ({
  safeCreateNotification: jest.fn(async () => null),
  notifyUsers: jest.fn(),
  notifyOrgAdmins: jest.fn(),
}));
jest.mock('../../src/services/testDriveAgreement/sms', () => {
  const actual = jest.requireActual('../../src/services/testDriveAgreement/sms');
  return {
    ...actual,
    sendTestDriveAgreementSms: (...args: any[]) => mockSendSms(...args),
  };
});
jest.mock('../../src/utils/aiAutoPause', () => ({
  recordHumanTakeover: jest.fn(async () => undefined),
}));
jest.mock('../../src/utils/leadNote', () => ({
  addLeadNoteAndNotify: jest.fn(async () => undefined),
}));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import CrmLocation from '../../src/models/CrmLocation.model';
import Lead from '../../src/models/lead.model';
import Organization from '../../src/models/Organization.model';
import TestDriveAgreement from '../../src/models/TestDriveAgreement.model';
import User from '../../src/models/User.model';
import Vehicle from '../../src/models/Vehicle.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import leadRoute from '../../src/routes/lead.route';
import testDriveAgreementPublicRoute from '../../src/routes/testDriveAgreementPublic.routes';
import { resetPiiKeyProviderForTests } from '../../src/services/dealDesk/pii';
import { TEST_DRIVE_DISCLOSURE_VERSION } from '../../src/services/testDriveAgreement/disclosure';
import { hashPublicToken } from '../../src/services/testDriveAgreement/token';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
const JPEG_1X1 = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/aAAgBAQABPxA=',
  'base64',
);

function app() {
  const server = express();
  server.use(express.json({ limit: '512kb' }));
  server.use('/api/leads', leadRoute);
  server.use('/api/public/test-drive-agreements', testDriveAgreementPublicRoute);
  server.use(errorHandler);
  return server;
}

function tokenFromUrl(url: string): string {
  return decodeURIComponent(String(url).split('/').pop() || '');
}

async function fakeLicenseJpeg() {
  const sharp = (await import('sharp')).default;
  return sharp({ create: { width: 32, height: 20, channels: 3, background: '#cccccc' } }).jpeg().toBuffer();
}

async function uploadLicensePhotos(token: string) {
  const photo = await fakeLicenseJpeg();
  return request(app())
    .post(`/api/public/test-drive-agreements/${token}/license-photos`)
    .attach('front', photo, { filename: 'front.jpg', contentType: 'image/jpeg' })
    .attach('back', photo, { filename: 'back.jpg', contentType: 'image/jpeg' });
}

function submitBody() {
  return {
    firstName: 'Jordan',
    lastName: 'Lee',
    street: '100 Main St',
    city: 'Lehi',
    state: 'UT',
    postalCode: '84043',
    dateOfBirth: '1990-04-12',
    licenseNumber: 'D1234567',
    licenseState: 'UT',
    licenseExpiration: '2029-04-12',
    insuranceCarrier: 'Example Mutual',
    disclosureAcknowledged: true,
    disclosureVersion: TEST_DRIVE_DISCLOSURE_VERSION,
    signatureDataUrl: PNG_DATA_URL,
    entryMethod: 'scan',
  };
}

describe('test drive agreement v2', () => {
  const orgId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  const agentId = new mongoose.Types.ObjectId();
  let orem: any;
  let lehi: any;
  let accord: any;
  let civic: any;
  let lead: any;
  const fetchMock = jest.fn();

  beforeAll(async () => {
    process.env.DEAL_PII_KEY = '11'.repeat(32);
    process.env.NODE_ENV = 'test';
    process.env.SKIP_RATE_LIMIT = 'true';
    process.env.FRONTEND_URL = 'http://localhost:3000';
    resetPiiKeyProviderForTests();
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    (global as any).fetch = fetchMock;

    await Organization.create({
      _id: orgId,
      name: 'Wasatch Motors',
      slug: `wasatch-v2-${orgId}`,
      metadata: { physicalMailingAddress: '1 Fallback Rd, Orem, UT 84057' },
    });
    const actor = { userId: String(staffId), name: 'Sam Seller', role: 'admin' };
    orem = await CrmLocation.create({
      organizationId: String(orgId),
      code: 'orem',
      name: 'Orem',
      aliases: ['Orem'],
      aliasKeys: ['orem'],
      stockPrefixes: ['W'],
      streetAddress: '500 University Pkwy',
      city: 'Orem',
      state: 'UT',
      zip: '84058',
      phone: '8015550100',
      createdBy: actor,
      updatedBy: actor,
    });
    lehi = await CrmLocation.create({
      organizationId: String(orgId),
      code: 'lehi',
      name: 'Lehi',
      aliases: ['Lehi'],
      aliasKeys: ['lehi'],
      stockPrefixes: ['L'],
      streetAddress: '200 Center St',
      city: 'Lehi',
      state: 'UT',
      zip: '84043',
      createdBy: actor,
      updatedBy: actor,
    });
    await User.create({
      _id: agentId,
      name: 'Alex Agent',
      email: `alex-${agentId}@example.com`,
      organizationId: orgId,
      role: 'employee',
      personalInfo: { location: 'Lehi' },
      assignedLocationId: orem._id,
    });
    accord = await Vehicle.create({
      organizationId: String(orgId),
      vin: '1HGCM82633A004352',
      year: 2021,
      make: 'Honda',
      modelName: 'Accord',
      trim: 'Sport',
      stockNumber: 'W2101',
      vdpUrl: 'https://www.example-dealer.test/inventory/accord',
      images: ['https://cdn.example-dealer.test/accord.jpg'],
      dealerAddress: '100 State St',
      dealerCity: 'Orem',
      dealerState: 'UT',
      dealerZip: '84057',
    });
    civic = await Vehicle.create({
      organizationId: String(orgId),
      vin: '2HGFC2F59KH000001',
      year: 2019,
      make: 'Honda',
      modelName: 'Civic',
      trim: 'LX',
      stockNumber: 'L1902',
      vdpUrl: 'https://www.example-dealer.test/inventory/civic',
      images: ['https://cdn.example-dealer.test/civic.jpg'],
      dealerAddress: '200 Center St',
      dealerCity: 'Lehi',
      dealerState: 'UT',
      dealerZip: '84043',
    });
    lead = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      assignedTo: agentId,
      firstName: 'Jordan',
      lastName: 'Lee',
      phone: '8015550148',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      location: 'Orem',
      vehicleId: accord._id,
      vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: 'Sport', vin: '1HGCM82633A004352', stock: 'W2101' },
    });
  });

  afterAll(async () => {
    await TestDriveAgreement.deleteMany({ organizationId: orgId });
    await Lead.deleteMany({ organizationId: orgId });
    await Vehicle.deleteMany({ organizationId: String(orgId) });
    await CrmLocation.deleteMany({ organizationId: String(orgId) });
    await User.deleteMany({ organizationId: orgId });
    await Organization.deleteMany({ _id: orgId });
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  beforeEach(() => {
    mockSendSms.mockReset();
    mockSendSms.mockResolvedValue({
      duplicate: false,
      message: { _id: new mongoose.Types.ObjectId() },
      conversation: { _id: new mongoose.Types.ObjectId() },
      assignedLead: null,
    });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      headers: { get: (name: string) => (name === 'content-type' ? 'image/jpeg' : name === 'content-length' ? String(JPEG_1X1.length) : null) },
      arrayBuffer: async () => JPEG_1X1,
    });
    mockSignIn.crmUser = { _id: staffId, organizationId: orgId, fullName: 'Sam Seller', role: 'employee', email: 'sam@example.com' };
    mockSignIn.orgId = String(orgId);
  });

  it('lists selectable stores with inventory addresses and defaults to the lead store', async () => {
    const locations = await request(app()).get(`/api/leads/${lead._id}/test-drive-agreement/locations`);
    expect(locations.status).toBe(200);
    expect(locations.body.data.locations).toHaveLength(2);
    const oremRow = locations.body.data.locations.find((row: any) => row.name === 'Orem');
    expect(oremRow.fullAddress).toContain('500 University Pkwy');
    expect(oremRow.addressSource).toBe('location');
    expect(locations.body.data.defaultLocation.name).toBe('Orem');
    expect(locations.body.data.defaultLocation.source).toBe('assigned_store');
    expect(locations.body.data.salesAgent.name).toBe('Alex Agent');
    expect(locations.body.data.salesAgent.locationStatus).toBe('resolved');
  });

  it('lets staff pick another store, lists every vehicle, and invalidates the old link when the list changes', async () => {
    const sent = await request(app())
      .post(`/api/leads/${lead._id}/test-drive-agreement/send`)
      .send({ vehicleIds: [String(accord._id)], locationId: String(lehi._id) });
    expect(sent.status).toBe(201);
    expect(sent.body.data.agreement.location.name).toBe('Lehi');
    expect(sent.body.data.agreement.vehicles).toHaveLength(1);
    const oldToken = tokenFromUrl(sent.body.data.signingUrl);

    const added = await request(app())
      .post(`/api/leads/${lead._id}/test-drive-agreement/vehicles`)
      .send({ vehicleId: String(civic._id) });
    expect(added.status).toBe(200);
    expect(added.body.data.linkInvalidated).toBe(true);
    expect(added.body.data.agreement.vehicles).toHaveLength(2);

    const stale = await request(app()).get(`/api/public/test-drive-agreements/${oldToken}`);
    expect(stale.status).toBe(404);

    await TestDriveAgreement.updateOne({ leadId: lead._id }, { $set: { lastSentAt: new Date(Date.now() - 60_000) } });
    const resent = await request(app()).post(`/api/leads/${lead._id}/test-drive-agreement/resend`).send({});
    expect(resent.status).toBe(200);
    const token = tokenFromUrl(resent.body.data.signingUrl);
    const page = await request(app()).get(`/api/public/test-drive-agreements/${token}`);
    expect(page.body.data.vehicles).toHaveLength(2);
    expect(page.body.data.location.name).toBe('Lehi');
    expect(page.body.data.vehicle.model).toBe('Accord');

    const removed = await request(app())
      .post(`/api/leads/${lead._id}/test-drive-agreement/vehicles/remove`)
      .send({ vehicleId: String(civic._id) });
    expect(removed.status).toBe(200);
    expect(removed.body.data.agreement.vehicles).toHaveLength(1);
  });

  it('texts a signed copy, listing links, store address, and vehicle photo after signing, and does not fail signing if SMS fails', async () => {
    const other = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      assignedTo: agentId,
      firstName: 'Riley',
      phone: '8015550177',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      location: 'Orem',
      vehicleId: accord._id,
      vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: 'Sport', vin: '1HGCM82633A004352', stock: 'W2101' },
    });
    const sent = await request(app()).post(`/api/leads/${other._id}/test-drive-agreement/send`).send({});
    expect(sent.status).toBe(201);
    const token = tokenFromUrl(sent.body.data.signingUrl);
    mockSendSms.mockClear();
    expect((await uploadLicensePhotos(token)).status).toBe(200);
    const signed = await request(app()).post(`/api/public/test-drive-agreements/${token}/submit`).send(submitBody());
    expect(signed.status).toBe(200);
    expect(signed.body.data.status).toBe('signed');
    expect(JSON.stringify(signed.body)).not.toContain('D1234567');

    const bodies = mockSendSms.mock.calls.map((call) => call[0].body as string);
    expect(bodies.some((body) => body.includes('/test-drive-agreement-copy/'))).toBe(true);
    expect(bodies.some((body) => body.includes('Alex Agent'))).toBe(true);
    expect(bodies.some((body) => body.includes('500 University Pkwy'))).toBe(true);
    expect(bodies.some((body) => body.includes('https://www.example-dealer.test/inventory/accord'))).toBe(true);
    expect(mockSendSms.mock.calls.some((call) => Array.isArray(call[0].files) && call[0].files.length === 1)).toBe(true);

    const copyUrl = bodies.find((body) => body.includes('/test-drive-agreement-copy/')) || '';
    const copyToken = decodeURIComponent((copyUrl.match(/\/test-drive-agreement-copy\/(\S+)/) || [])[1] || '');
    const pdf = await request(app()).get(`/api/public/test-drive-agreements/copies/${copyToken}`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.body.slice(0, 4).toString()).toBe('%PDF');

    const again = await request(app()).get(`/api/public/test-drive-agreements/${token}`);
    expect(again.status).toBe(200);
    const copySends = mockSendSms.mock.calls.filter((call) => String(call[0].body).includes('/test-drive-agreement-copy/'));
    expect(copySends).toHaveLength(1);

    const failLead = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Casey',
      phone: '8015550166',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      vehicleId: accord._id,
      vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: 'Sport', vin: '1HGCM82633A004352', stock: 'W2101' },
    });
    const failSent = await request(app()).post(`/api/leads/${failLead._id}/test-drive-agreement/send`).send({});
    expect(failSent.status).toBe(201);
    mockSendSms.mockImplementation(async (input: any) => {
      if (String(input.body).includes('test drive agreement to review')) {
        return {
          duplicate: false,
          message: { _id: new mongoose.Types.ObjectId() },
          conversation: { _id: new mongoose.Types.ObjectId() },
          assignedLead: null,
        };
      }
      throw new Error('Telnyx unavailable');
    });
    const failToken = tokenFromUrl(failSent.body.data.signingUrl);
    expect((await uploadLicensePhotos(failToken)).status).toBe(200);
    const stillSigned = await request(app()).post(`/api/public/test-drive-agreements/${failToken}/submit`).send(submitBody());
    expect(stillSigned.status).toBe(200);
    const stored = await TestDriveAgreement.findOne({ leadId: failLead._id });
    expect(stored?.status).toBe('signed');
    expect(stored?.lastPostSignSmsError).toMatch(/Telnyx unavailable/);
  });

  it('sends an addendum after signing and texts the addendum copy once it is signed', async () => {
    const walker = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      assignedTo: agentId,
      firstName: 'Morgan',
      phone: '8015550188',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      location: 'Orem',
      vehicleId: accord._id,
      vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: 'Sport', vin: '1HGCM82633A004352', stock: 'W2101' },
    });
    const sent = await request(app()).post(`/api/leads/${walker._id}/test-drive-agreement/send`).send({});
    expect(sent.status).toBe(201);
    const token = tokenFromUrl(sent.body.data.signingUrl);
    expect((await uploadLicensePhotos(token)).status).toBe(200);
    await request(app()).post(`/api/public/test-drive-agreements/${token}/submit`).send(submitBody());

    mockSendSms.mockClear();
    const addendum = await request(app())
      .post(`/api/leads/${walker._id}/test-drive-agreement/addendum`)
      .send({ vehicleId: String(civic._id) });
    expect(addendum.status).toBe(201);
    expect(mockSendSms.mock.calls[0][0].body).toContain('/test-drive-agreement-addendum/');
    const addendumToken = tokenFromUrl(addendum.body.data.signingUrl);
    const page = await request(app()).get(`/api/public/test-drive-agreements/addendums/${addendumToken}`);
    expect(page.status).toBe(200);
    expect(page.body.data.vehicle.model).toBe('Civic');
    expect(page.body.data.insuranceCarrier).toBe('Example Mutual');
    expect(JSON.stringify(page.body)).not.toContain('D1234567');

    mockSendSms.mockClear();
    const signed = await request(app())
      .post(`/api/public/test-drive-agreements/addendums/${addendumToken}/submit`)
      .send({
        sameTermsAcknowledged: true,
        sameInfoAcknowledged: true,
        insuranceAcknowledged: true,
        signatureDataUrl: PNG_DATA_URL,
      });
    expect(signed.status).toBe(200);
    const bodies = mockSendSms.mock.calls.map((call) => call[0].body as string);
    expect(bodies.some((body) => body.includes('/test-drive-agreement-addendum-copy/'))).toBe(true);
    expect(bodies.some((body) => body.includes('https://www.example-dealer.test/inventory/civic'))).toBe(true);

    const stored = await TestDriveAgreement.findOne({ leadId: walker._id });
    expect(stored?.vehicles).toHaveLength(2);
    const pdf = await request(app()).get(`/api/leads/${walker._id}/test-drive-agreement/${stored!._id}/pdf`);
    expect(pdf.status).toBe(200);
    const addendumPdf = await request(app()).get(
      `/api/leads/${walker._id}/test-drive-agreement/${stored!._id}/addendums/${stored!.addendums[0]._id}/pdf`,
    );
    expect(addendumPdf.status).toBe(200);
    expect(addendumPdf.body.slice(0, 4).toString()).toBe('%PDF');
  });

  it('keeps a legacy single-vehicle agreement readable', async () => {
    const legacyLead = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Legacy',
      phone: '8015550111',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      vehicle: { year: '2018', make: 'Subaru', model: 'Outback' },
    });
    await TestDriveAgreement.create({
      organizationId: orgId,
      leadId: legacyLead._id,
      status: 'sent',
      dealershipName: 'Wasatch Motors',
      customerFirstName: 'Legacy',
      vehicle: { year: '2018', make: 'Subaru', model: 'Outback', trim: '', vin: '', stock: '' },
      disclosureText: 'Legacy disclosure',
      disclosureVersion: '2026.12.1',
      publicTokenHash: hashPublicToken('legacy-token-value-for-test-drive-agreement'),
      publicTokenExpiresAt: new Date(Date.now() + 60_000),
      sendCount: 1,
    });
    const page = await request(app()).get('/api/public/test-drive-agreements/legacy-token-value-for-test-drive-agreement');
    expect(page.status).toBe(200);
    expect(page.body.data.vehicle.model).toBe('Outback');
    expect(page.body.data.vehicles).toHaveLength(1);
  });
});
