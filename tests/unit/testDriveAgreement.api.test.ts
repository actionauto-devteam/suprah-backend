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
const mockAddNote = jest.fn(async () => undefined);
jest.mock('../../src/utils/leadNote', () => ({
  addLeadNoteAndNotify: (...args: any[]) => mockAddNote(...args),
}));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import Lead from '../../src/models/lead.model';
import LeadIntakeControl from '../../src/models/LeadIntakeControl.model';
import Organization from '../../src/models/Organization.model';
import SmsOptOut from '../../src/models/SmsOptOut.model';
import TestDriveAgreement from '../../src/models/TestDriveAgreement.model';
import Vehicle from '../../src/models/Vehicle.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import leadRoute from '../../src/routes/lead.route';
import testDriveAgreementPublicRoute from '../../src/routes/testDriveAgreementPublic.routes';
import { resetPiiKeyProviderForTests } from '../../src/services/dealDesk/pii';
import { renderTestDriveDisclosure, TEST_DRIVE_DISCLOSURE_VERSION } from '../../src/services/testDriveAgreement/disclosure';
import { hashPublicToken } from '../../src/services/testDriveAgreement/token';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`;

function app() {
  const server = express();
  server.use(express.json({ limit: '512kb' }));
  server.use('/api/leads', leadRoute);
  server.use('/api/public/test-drive-agreements', testDriveAgreementPublicRoute);
  server.use(errorHandler);
  return server;
}

function signIn(user: any) {
  mockSignIn.crmUser = user;
  mockSignIn.orgId = String(user.organizationId);
}

function tokenFromUrl(signingUrl: string): string {
  return decodeURIComponent(String(signingUrl).split('/').pop() || '');
}

async function fakeLicenseJpeg() {
  const sharp = (await import('sharp')).default;
  return sharp({ create: { width: 32, height: 20, channels: 3, background: '#cccccc' } }).jpeg().toBuffer();
}

async function uploadLicensePhotos(token: string, extra: Record<string, string> = {}) {
  const photo = await fakeLicenseJpeg();
  const req = request(app())
    .post(`/api/public/test-drive-agreements/${token}/license-photos`)
    .attach('front', photo, { filename: 'front.jpg', contentType: 'image/jpeg' })
    .attach('back', photo, { filename: 'back.jpg', contentType: 'image/jpeg' });
  for (const [key, value] of Object.entries(extra)) req.field(key, value);
  return req;
}

function submitBody(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  };
}

describe('test drive agreement API', () => {
  const orgId = new mongoose.Types.ObjectId();
  const otherOrgId = new mongoose.Types.ObjectId();
  const staffId = new mongoose.Types.ObjectId();
  let lead: any;
  let vehicle: any;
  let staff: any;

  beforeAll(async () => {
    process.env.DEAL_PII_KEY = '11'.repeat(32);
    process.env.NODE_ENV = 'test';
    process.env.SKIP_RATE_LIMIT = 'true';
    process.env.FRONTEND_URL = 'http://localhost:3000';
    resetPiiKeyProviderForTests();
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);

    await Organization.create({ _id: orgId, name: 'Wasatch Motors', slug: `wasatch-${orgId}` });
    await Organization.create({ _id: otherOrgId, name: 'Other Dealer', slug: `other-${otherOrgId}` });
    staff = { _id: staffId, organizationId: orgId, fullName: 'Sam Seller', role: 'employee' };
    vehicle = await Vehicle.create({
      organizationId: String(orgId),
      vin: '1HGCM82633A004352',
      year: 2021,
      make: 'Honda',
      modelName: 'Accord',
      trim: 'Sport',
      stockNumber: 'W2101',
    });
    lead = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Jordan',
      lastName: 'Lee',
      phone: '8015550148',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      vehicleId: vehicle._id,
      vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: 'Sport', vin: '1HGCM82633A004352', stock: 'W2101' },
    });
  });

  afterAll(async () => {
    await TestDriveAgreement.deleteMany({ organizationId: { $in: [orgId, otherOrgId] } });
    await Lead.deleteMany({ organizationId: { $in: [orgId, otherOrgId] } });
    await Vehicle.deleteMany({ organizationId: { $in: [String(orgId), String(otherOrgId)] } });
    await SmsOptOut.deleteMany({ organizationId: { $in: [String(orgId), String(otherOrgId)] } });
    await LeadIntakeControl.deleteMany({ organizationId: { $in: [orgId, otherOrgId] } });
    await Organization.deleteMany({ _id: { $in: [orgId, otherOrgId] } });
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
    signIn(staff);
  });

  it('suggests the lead vehicle and does not add agreement data to the lead detail payload', async () => {
    const preview = await request(app()).get(`/api/leads/${lead._id}/test-drive-agreement`);
    expect(preview.status).toBe(200);
    expect(preview.body.data.dealershipName).toBe('Wasatch Motors');
    expect(preview.body.data.suggestedVehicle.vin).toBe('1HGCM82633A004352');
    expect(preview.body.data.suggestedVehicle.stock).toBe('W2101');
    expect(preview.body.data.disclosure.text).toBe(renderTestDriveDisclosure('Wasatch Motors'));
    expect(preview.body.data.disclosure.text).toContain('\n\n1. Driver Qualifications.');
    expect(preview.body.data.canSend).toBe(true);

    const detail = await request(app()).get(`/api/leads/${lead._id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.testDriveAgreement).toBeUndefined();
    expect(JSON.stringify(detail.body)).not.toContain('D1234567');
  });

  it('sends a public link, hides license data after signing, and stores an immutable signed record', async () => {
    const sent = await request(app()).post(`/api/leads/${lead._id}/test-drive-agreement/send`).send({});
    expect(sent.status).toBe(201);
    expect(mockSendSms).toHaveBeenCalledTimes(1);
    expect(mockAddNote).toHaveBeenCalledWith(expect.objectContaining({
      createdBy: String(staffId),
      authorName: 'Sam Seller',
    }));
    const smsBody = mockSendSms.mock.calls[0][0].body as string;
    expect(smsBody).toContain('Wasatch Motors');
    expect(smsBody).toContain('/test-drive-agreement/');
    expect(smsBody).not.toContain('D1234567');

    const token = tokenFromUrl(sent.body.data.signingUrl);
    const stored = await TestDriveAgreement.findOne({ publicTokenHash: hashPublicToken(token) }).select('+signerEncrypted +signatureDataUrl');
    expect(stored?.disclosureText).toBe(renderTestDriveDisclosure('Wasatch Motors'));
    expect(stored?.disclosureVersion).toBe(TEST_DRIVE_DISCLOSURE_VERSION);
    expect(stored?.vehicle.stock).toBe('W2101');

    const publicGet = await request(app()).get(`/api/public/test-drive-agreements/${token}`);
    expect(publicGet.status).toBe(200);
    expect(publicGet.body.data.customerFirstName).toBe('Jordan');
    expect(publicGet.body.data.vehicles).toHaveLength(1);
    expect(publicGet.body.data.lastName).toBeUndefined();
    expect(publicGet.body.data.disclosure.text).toBe(renderTestDriveDisclosure('Wasatch Motors'));
    expect(publicGet.body.data.disclosure.version).toBe(TEST_DRIVE_DISCLOSURE_VERSION);
    expect(JSON.stringify(publicGet.body)).not.toContain('8015550148');

    const missingPhotos = await request(app()).post(`/api/public/test-drive-agreements/${token}/submit`).send(submitBody());
    expect(missingPhotos.status).toBe(400);

    const uploaded = await uploadLicensePhotos(token, {
      aamvaText: 'ANSI 636026080102DL00410288ZA03290015DLDAQD1234567\nDCSLee\nDACJordan\nDAD\nDBB04121990\nDBA04122029\nDAG100 Main St\nDAILehi\nDAJUT\nDAK84043',
    });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.data.extracted.licenseNumber).toBe('D1234567');
    expect(JSON.stringify(uploaded.body)).not.toContain('frontKey');

    const signed = await request(app()).post(`/api/public/test-drive-agreements/${token}/submit`).send(submitBody());
    expect(signed.status).toBe(200);
    expect(signed.body.data.status).toBe('signed');
    expect(mockAddNote).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining('Test drive agreement signed'),
      authorName: '',
    }));
    const signedNote = mockAddNote.mock.calls.map((call) => call[0]).find((note) => String(note.text).includes('signed'));
    expect(signedNote.createdBy).toBeUndefined();
    expect(signedNote.authorName).not.toBe('Customer');
    expect(JSON.stringify(signed.body)).not.toContain('D1234567');
    expect(JSON.stringify(signed.body)).not.toContain('100 Main');

    const after = await request(app()).get(`/api/public/test-drive-agreements/${token}`);
    expect(after.status).toBe(200);
    expect(after.body.data.status).toBe('signed');
    expect(after.body.data.customerFirstName).toBeUndefined();
    expect(JSON.stringify(after.body)).not.toContain('D1234567');
    expect(JSON.stringify(after.body)).not.toContain('Example Mutual');

    const again = await request(app()).post(`/api/public/test-drive-agreements/${token}/submit`).send(submitBody());
    expect(again.status).toBe(409);

    const staffView = await request(app()).get(`/api/leads/${lead._id}/test-drive-agreement/${stored!._id}`);
    expect(staffView.status).toBe(200);
    expect(staffView.body.data.signer.licenseNumber).toBe('D1234567');
    expect(staffView.body.data.licenseFrontUrl).toContain('/license-images/front');
    expect(staffView.body.data.licenseBackUrl).toContain('/license-images/back');
    expect(staffView.body.data.signer.insuranceCarrier).toBe('Example Mutual');
    expect(staffView.body.data.signatureSha256).toHaveLength(64);
    expect(staffView.body.data.disclosureText).toBe(renderTestDriveDisclosure('Wasatch Motors'));
    expect(staffView.body.data.disclosureText).toContain('11. Electronic Signature.');

    const pdf = await request(app()).get(`/api/leads/${lead._id}/test-drive-agreement/${stored!._id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect(pdf.body.slice(0, 4).toString()).toBe('%PDF');

    const images = await request(app()).get(`/api/leads/${lead._id}/license-images`);
    expect(images.status).toBe(200);
    expect(images.body.data.hasFront).toBe(true);
    expect(images.body.data.frontPath).toContain('/license-images/front');
    expect(JSON.stringify(images.body)).not.toContain('test-license:');
    const front = await request(app()).get(`/api/leads/${lead._id}/license-images/front`);
    expect(front.status).toBe(200);
    expect(front.headers['content-type']).toContain('image/jpeg');

    const DealDeskDeal = (await import('../../src/models/DealDeskDeal.model')).default;
    const deal = await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 1001,
      customer: { leadId: lead._id, firstName: 'Jordan', lastName: 'Lee' },
    });
    const byDeal = await request(app()).get(`/api/leads/license-images/deal/${deal._id}`);
    expect(byDeal.status).toBe(200);
    expect(byDeal.body.data.leadId).toBe(String(lead._id));
    expect(byDeal.body.data.dealId).toBe(String(deal._id));
    expect(byDeal.body.data.licenseFrontUrl).toContain('/license-images/front');
    expect(byDeal.body.data.licenseBackUrl).toContain('/license-images/back');
    await DealDeskDeal.deleteMany({ organizationId: orgId });

    const encrypted = await TestDriveAgreement.findById(stored!._id).select('+signerEncrypted');
    expect(encrypted?.signerEncrypted).toBeTruthy();
    expect(encrypted?.signerEncrypted).not.toContain('D1234567');
  });

  it('accepts licenseFrontDataUrl and licenseBackDataUrl on submit', async () => {
    const photoLead = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Dana',
      phone: '8015550155',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      vehicleId: vehicle._id,
      vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: 'Sport', vin: '1HGCM82633A004352', stock: 'W2101' },
    });
    const sent = await request(app()).post(`/api/leads/${photoLead._id}/test-drive-agreement/send`).send({});
    expect(sent.status).toBe(201);
    const token = tokenFromUrl(sent.body.data.signingUrl);
    const photo = await fakeLicenseJpeg();
    const dataUrl = `data:image/jpeg;base64,${photo.toString('base64')}`;
    const signed = await request(app()).post(`/api/public/test-drive-agreements/${token}/submit`).send(submitBody({
      licenseFrontDataUrl: dataUrl,
      licenseBackDataUrl: dataUrl,
    }));
    expect(signed.status).toBe(200);
    const detail = await request(app()).get(`/api/leads/${photoLead._id}/test-drive-agreement/${sent.body.data.agreement.id}`);
    expect(detail.body.data.licenseFrontUrl).toBeTruthy();
    expect(detail.body.data.licenseBackUrl).toBeTruthy();
  });

  it('blocks send when the lead has no phone or the customer opted out', async () => {
    const noPhone = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'NoPhone',
      status: 'New',
      source: 'manual',
      channel: 'web',
      vehicle: { year: '2020', make: 'Toyota', model: 'Camry' },
    });
    const missing = await request(app()).post(`/api/leads/${noPhone._id}/test-drive-agreement/send`).send({});
    expect(missing.status).toBe(400);
    expect(mockSendSms).not.toHaveBeenCalled();

    const opted = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Opted',
      phone: '8015550199',
      status: 'New',
      source: 'manual',
      channel: 'sms',
      vehicle: { year: '2019', make: 'Toyota', model: 'Corolla' },
    });
    await SmsOptOut.create({ organizationId: String(orgId), phone: '+18015550199', optedOut: true });
    const blocked = await request(app()).post(`/api/leads/${opted._id}/test-drive-agreement/send`).send({});
    expect(blocked.status).toBe(403);
    expect(mockSendSms).not.toHaveBeenCalled();
  });

  it('requires a vehicle when the lead has none, and accepts a staff-picked vehicle', async () => {
    const bare = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Casey',
      phone: '8015550166',
      status: 'New',
      source: 'manual',
      channel: 'phone',
    });
    const missing = await request(app()).post(`/api/leads/${bare._id}/test-drive-agreement/send`).send({});
    expect(missing.status).toBe(400);

    const sent = await request(app())
      .post(`/api/leads/${bare._id}/test-drive-agreement/send`)
      .send({ vehicleId: String(vehicle._id) });
    expect(sent.status).toBe(201);
    expect(sent.body.data.agreement.vehicle.model).toBe('Accord');
  });

  it('prevents an accidental double send and lets staff resend an unsigned agreement', async () => {
    const second = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Riley',
      phone: '8015550177',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      vehicle: { year: '2018', make: 'Subaru', model: 'Outback' },
    });
    const first = await request(app()).post(`/api/leads/${second._id}/test-drive-agreement/send`).send({ clientRequestId: 'req-1' });
    expect(first.status).toBe(201);
    const dup = await request(app()).post(`/api/leads/${second._id}/test-drive-agreement/send`).send({ clientRequestId: 'req-1' });
    expect(dup.status).toBe(200);
    expect(dup.body.data.duplicate).toBe(true);
    expect(mockSendSms).toHaveBeenCalledTimes(1);

    const tooSoon = await request(app()).post(`/api/leads/${second._id}/test-drive-agreement/resend`).send({});
    expect(tooSoon.status).toBe(409);

    await TestDriveAgreement.updateOne({ leadId: second._id }, { $set: { lastSentAt: new Date(Date.now() - 60_000) } });
    const resent = await request(app()).post(`/api/leads/${second._id}/test-drive-agreement/resend`).send({});
    expect(resent.status).toBe(200);
    expect(mockSendSms).toHaveBeenCalledTimes(2);
  });

  it('issues a new link when the unsigned vehicle changes and keeps the link on a same-vehicle resend', async () => {
    const walker = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Morgan',
      phone: '8015550188',
      status: 'New',
      source: 'manual',
      channel: 'phone',
      vehicle: { year: '2018', make: 'Subaru', model: 'Outback' },
    });
    const first = await request(app()).post(`/api/leads/${walker._id}/test-drive-agreement/send`).send({});
    expect(first.status).toBe(201);
    const oldToken = tokenFromUrl(first.body.data.signingUrl);
    const oldPage = await request(app()).get(`/api/public/test-drive-agreements/${oldToken}`);
    expect(oldPage.body.data.vehicle.model).toBe('Outback');

    await TestDriveAgreement.updateOne({ leadId: walker._id }, { $set: { lastSentAt: new Date(Date.now() - 60_000) } });
    const changed = await request(app())
      .post(`/api/leads/${walker._id}/test-drive-agreement/send`)
      .send({ vehicle: { year: '2020', make: 'Toyota', model: 'Camry' } });
    expect(changed.status).toBe(201);
    const newToken = tokenFromUrl(changed.body.data.signingUrl);
    expect(newToken).not.toBe(oldToken);

    const stale = await request(app()).get(`/api/public/test-drive-agreements/${oldToken}`);
    expect(stale.status).toBe(404);
    expect(stale.body.code).toBe('INVALID');
    const staleSign = await request(app()).post(`/api/public/test-drive-agreements/${oldToken}/submit`).send(submitBody());
    expect(staleSign.status).toBe(404);
    expect(staleSign.body.code).toBe('INVALID');

    const fresh = await request(app()).get(`/api/public/test-drive-agreements/${newToken}`);
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.vehicle.model).toBe('Camry');

    await TestDriveAgreement.updateOne({ leadId: walker._id }, { $set: { lastSentAt: new Date(Date.now() - 60_000) } });
    const resent = await request(app()).post(`/api/leads/${walker._id}/test-drive-agreement/resend`).send({});
    expect(resent.status).toBe(200);
    expect(tokenFromUrl(resent.body.data.signingUrl)).toBe(newToken);
  });

  it('lets a rep text a sold or closed lead when a normal manual text would also be allowed', async () => {
    const sold = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Return',
      phone: '8015550133',
      status: 'Sold',
      source: 'manual',
      channel: 'phone',
      vehicle: { year: '2017', make: 'Ford', model: 'Escape' },
    });
    const allowed = await request(app()).post(`/api/leads/${sold._id}/test-drive-agreement/send`).send({});
    expect(allowed.status).toBe(201);

    await LeadIntakeControl.findOneAndUpdate(
      { organizationId: orgId },
      { $set: { mode: 'active' } },
      { upsert: true },
    );
    const { clearLeadIntakeModeCache } = await import('../../src/services/leadIntakeControl.service');
    clearLeadIntakeModeCache(String(orgId));
    const closed = await Lead.create({
      organizationId: orgId,
      createdBy: staffId,
      firstName: 'Closed',
      phone: '8015550144',
      status: 'Closed',
      source: 'manual',
      channel: 'phone',
      vehicle: { year: '2016', make: 'Ford', model: 'Focus' },
    });
    const blocked = await request(app()).post(`/api/leads/${closed._id}/test-drive-agreement/send`).send({});
    expect(blocked.status).toBe(409);
    await LeadIntakeControl.deleteMany({ organizationId: orgId });
    clearLeadIntakeModeCache(String(orgId));
  });

  it('does not let another organization open the lead agreement', async () => {
    signIn({ _id: new mongoose.Types.ObjectId(), organizationId: otherOrgId, fullName: 'Other Staff', role: 'admin' });
    const denied = await request(app()).get(`/api/leads/${lead._id}/test-drive-agreement`);
    expect(denied.status).toBe(404);
  });
});
