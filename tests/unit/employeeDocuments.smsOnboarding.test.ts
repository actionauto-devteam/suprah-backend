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
jest.mock('../../src/services/employeeDocs/sms', () => {
  const actual = jest.requireActual('../../src/services/employeeDocs/sms');
  return {
    ...actual,
    sendOnboardingDocumentSms: (...args: any[]) => mockSendSms(...args),
  };
});

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import CrmUser from '../../src/models/CrmUser.model';
import EmployeeDocumentAssignment from '../../src/models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate from '../../src/models/EmployeeDocumentTemplate.model';
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import employeeDocumentsRoute from '../../src/routes/employeeDocuments.routes';
import employeeDocumentsPublicRoute from '../../src/routes/employeeDocumentsPublic.routes';
import { resetPiiKeyProviderForTests } from '../../src/services/dealDesk/pii';
import { hashPublicToken } from '../../src/services/employeeDocs/publicToken';
import { resetEmployeeDocMemoryStoreForTests } from '../../src/services/employeeDocs/storage';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`;

function app() {
  const server = express();
  server.use(express.json({ limit: '5mb' }));
  server.use('/api/crm/hr/documents', employeeDocumentsRoute);
  server.use('/api/public/employee-documents', employeeDocumentsPublicRoute);
  server.use(errorHandler);
  return server;
}

async function makeUser(
  orgId: mongoose.Types.ObjectId,
  role: 'admin' | 'manager' | 'employee',
  name: string,
  extras: Record<string, unknown> = {},
) {
  return CrmUser.create({
    organizationId: orgId,
    fullName: name,
    username: `${name.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.com`,
    password: 'password12',
    role,
    isActive: true,
    hireDate: new Date('2026-01-15'),
    ...extras,
  });
}

function signIn(user: any) {
  mockSignIn.crmUser = user;
  mockSignIn.orgId = String(user.organizationId);
}

function tokenFromUrl(signingUrl: string): string {
  return decodeURIComponent(String(signingUrl).split('/sign-document/')[1] || '');
}

function requiredEmployeeValues(template: any, extras: Record<string, string | boolean> = {}) {
  const values: Record<string, string | boolean> = { ...extras };
  for (const field of template.fields || []) {
    if (field.role !== 'employee' || field.type === 'signature' || !field.required) continue;
    if (values[field.name] != null) continue;
    values[field.name] = field.type === 'checkbox' ? true : (field.canonicalKey === 'fullName' ? 'Jamie Newhire' : 'Test');
  }
  return values;
}

describe('SMS onboarding documents and public fill-and-sign', () => {
  const orgA = new mongoose.Types.ObjectId();
  const orgB = new mongoose.Types.ObjectId();
  let ownerA: any;
  let ownerB: any;
  let adminA: any;
  let adminB: any;
  let managerA: any;
  let employeeA: any;
  let hrA: any;

  beforeAll(async () => {
    process.env.DEAL_PII_KEY = '11'.repeat(32);
    process.env.NODE_ENV = 'test';
    process.env.SKIP_RATE_LIMIT = 'true';
    process.env.FRONTEND_URL = 'https://www.suprah-app.com';
    resetPiiKeyProviderForTests();
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);

    ownerA = await User.create({
      name: 'Owner A',
      email: `owner.sms.a.${Date.now()}@example.com`,
      role: 'employee',
      organizationId: orgA,
      organizationRole: 'owner',
      isActive: true,
    });
    ownerB = await User.create({
      name: 'Owner B',
      email: `owner.sms.b.${Date.now()}@example.com`,
      role: 'employee',
      organizationId: orgB,
      organizationRole: 'owner',
      isActive: true,
    });
    await Organization.create({ _id: orgA, name: 'Wasatch Motors', slug: `wasatch-${Date.now()}`, ownerId: ownerA._id });
    await Organization.create({ _id: orgB, name: 'Other Motors', slug: `other-${Date.now()}`, ownerId: ownerB._id });

    adminA = await makeUser(orgA, 'admin', 'Admin A');
    adminB = await makeUser(orgB, 'admin', 'Admin B');
    managerA = await makeUser(orgA, 'manager', 'Manager A');
    employeeA = await makeUser(orgA, 'employee', 'Employee A');
    hrA = await makeUser(orgA, 'employee', 'HR A', { department: 'Human Resources' });
  });

  beforeEach(() => {
    mockSendSms.mockReset();
    mockSendSms.mockResolvedValue({
      sent: true,
      status: 'sent',
      toPhone: '+18015551234',
      providerMessageId: 'msg-onboarding-1',
    });
  });

  afterAll(async () => {
    await EmployeeDocumentAssignment.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await EmployeeDocumentTemplate.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await CrmUser.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await Organization.deleteMany({ _id: { $in: [orgA, orgB] } });
    await User.deleteMany({ _id: { $in: [ownerA._id, ownerB._id] } });
    resetEmployeeDocMemoryStoreForTests();
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  async function seedTemplates(admin: any) {
    signIn(admin);
    const templates = await request(app()).get('/api/crm/hr/documents/templates');
    expect(templates.status).toBe(200);
    return templates.body.data.templates;
  }

  it('keeps existing employee assignment requests working', async () => {
    const templates = await seedTemplates(adminA);
    const policy = templates.find((template: any) => template.slug === 'location-sharing-philippine-conduct-policy');
    const assigned = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({ templateId: policy._id, employeeIds: [String(employeeA._id)], note: 'Please sign' });
    expect(assigned.status).toBe(201);
    expect(assigned.body.data.createdCount).toBe(1);
    expect(assigned.body.data.assignments[0].employeeId).toBe(String(employeeA._id));
    expect(assigned.body.data.assignments[0].recipientType).toBe('employee');
    expect(assigned.body.data.smsResult.status).toBe('not_sent');
    expect(assigned.body.data.assignments[0].publicTokenHash).toBeUndefined();
    expect(assigned.body.data.assignments[0].publicTokenEncrypted).toBeUndefined();
  });

  it('texts a new hire a packet, keeps the assignment if SMS fails, and never returns token secrets', async () => {
    const templates = await seedTemplates(adminA);
    const policy = templates.find((template: any) => template.slug === 'location-sharing-philippine-conduct-policy');
    const english = templates.find((template: any) => template.slug === 'new-hire-onboarding-packet-english');

    mockSendSms.mockResolvedValueOnce({
      sent: false,
      status: 'failed',
      toPhone: '+18015551234',
      error: 'TELNYX_PHONE_NUMBER is not configured',
    });

    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Jamie Newhire',
        recipientPhone: '(801) 555-1234',
        recipientEmail: 'jamie.newhire@example.com',
        templateIds: [policy._id, english._id],
      });

    expect(created.status).toBe(201);
    expect(created.body.data.createdCount).toBe(2);
    expect(created.body.data.assignment.recipientType).toBe('external_new_hire');
    expect(created.body.data.assignment.recipientName).toBe('Jamie Newhire');
    expect(created.body.data.assignment.recipientPhone).toBe('+18015551234');
    expect(created.body.data.assignment.employeeId).toBeUndefined();
    expect(created.body.data.assignment.packetGroupId).toBeTruthy();
    expect(created.body.data.assignments[0].packetGroupId).toBe(created.body.data.assignments[1].packetGroupId);
    expect(created.body.data.signingUrl).toMatch(/^https:\/\/www\.suprah-app\.com\/sign-document\//);
    expect(created.body.data.smsResult).toMatchObject({ sent: false, status: 'failed' });
    expect(created.body.data.assignment.smsDelivery.status).toBe('failed');
    expect(created.body.data.assignment.smsDelivery.lastError).toMatch(/TELNYX/);
    expect(created.body.data.assignment.hasPublicLink).toBe(true);
    expect(JSON.stringify(created.body)).not.toContain('publicTokenHash');
    expect(JSON.stringify(created.body)).not.toContain('publicTokenEncrypted');
    expect(mockSendSms).toHaveBeenCalledTimes(1);
    expect(mockSendSms.mock.calls[0][0].body).toContain('Jamie');
    expect(mockSendSms.mock.calls[0][0].body).toContain('Wasatch Motors');
    expect(mockSendSms.mock.calls[0][0].body).toContain(created.body.data.signingUrl);

    const stored = await EmployeeDocumentAssignment.findById(created.body.data.assignment._id);
    expect(stored?.publicTokenHash).toBe(hashPublicToken(tokenFromUrl(created.body.data.signingUrl)));
    expect(stored?.publicTokenEncrypted).toMatch(/^v2:/);
    expect(stored?.dealershipId?.toString()).toBe(String(orgA));
  });

  it('lets HR copy or resend the same signing link and refresh SMS delivery', async () => {
    signIn(adminA);
    const listed = await request(app()).get('/api/crm/hr/documents/assignments?search=Jamie');
    const assignment = listed.body.data.assignments.find((item: any) => item.recipientName === 'Jamie Newhire');
    expect(assignment).toBeTruthy();
    expect(listed.body.data.summary.totalAssigned).toBeGreaterThan(0);

    const link = await request(app()).get(`/api/crm/hr/documents/assignments/${assignment._id}/signing-link`);
    expect(link.status).toBe(200);
    expect(link.body.data.signingUrl).toMatch(/\/sign-document\//);
    expect(link.body.data.expiresAt).toBeTruthy();

    const resent = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignment._id}/send-sms`)
      .send({ phone: '8015551234', customMessage: 'Please finish your hiring packet' });
    expect(resent.status).toBe(200);
    expect(resent.body.data.smsResult.status).toBe('sent');
    expect(resent.body.data.assignment.smsDelivery.status).toBe('sent');
    expect(resent.body.data.assignment.smsDelivery.sendCount).toBeGreaterThanOrEqual(1);
    expect(resent.body.data.signingUrl).toBe(link.body.data.signingUrl);
    expect(mockSendSms.mock.calls.at(-1)[0].body).toContain('Please finish your hiring packet');
  });

  it('lets a new hire open, resume, sign, download, and step through sibling packet documents', async () => {
    signIn(hrA);
    const listed = await request(app()).get('/api/crm/hr/documents/assignments?search=jamie.newhire');
    const packet = listed.body.data.assignments.filter((item: any) => item.recipientName === 'Jamie Newhire');
    expect(packet.length).toBe(2);
    const first = packet[0];
    const link = await request(app()).get(`/api/crm/hr/documents/assignments/${first._id}/signing-link`);
    const token = tokenFromUrl(link.body.data.signingUrl);

    const opened = await request(app()).get(`/api/public/employee-documents/${token}`);
    expect(opened.status).toBe(200);
    expect(opened.body.dealershipName).toBe('Wasatch Motors');
    expect(opened.body.assignment.openedAt).toBeTruthy();
    expect(opened.body.siblingAssignments).toHaveLength(1);
    expect(opened.body.siblingAssignments[0].token).toBeTruthy();
    expect(opened.body.assignment.publicTokenHash).toBeUndefined();
    expect(opened.body.template.fields.length).toBeGreaterThan(0);

    const ssnField = opened.body.template.fields.find((field: any) => field.canonicalKey === 'ssn');
    const draftBody: Record<string, any> = {
      fieldValues: requiredEmployeeValues(opened.body.template, ssnField ? { [ssnField.name]: '123-45-6789' } : {}),
    };
    const drafted = await request(app()).patch(`/api/public/employee-documents/${token}/draft`).send(draftBody);
    expect(drafted.status).toBe(200);
    expect(drafted.body.assignment.status).toBe('in_progress');
    if (ssnField) expect(drafted.body.assignment.values[ssnField.name]).toBe('123-45-6789');

    const resumed = await request(app()).get(`/api/public/employee-documents/${token}`);
    expect(resumed.body.assignment.status).toBe('in_progress');
    if (ssnField) expect(resumed.body.assignment.values[ssnField.name]).toBe('123-45-6789');

    const submitted = await request(app())
      .post(`/api/public/employee-documents/${token}/submit`)
      .set('User-Agent', 'OnboardingMobile/1.0')
      .send({
        fieldValues: draftBody.fieldValues,
        signatureDataUrl: PNG_DATA_URL,
        typedSignatureName: 'Jamie Newhire',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);
    expect(submitted.body.completed).toBe(true);
    expect(['awaiting_countersign', 'completed']).toContain(submitted.body.assignment.status);
    expect(submitted.body.siblingAssignments).toHaveLength(1);

    const locked = await request(app()).get(`/api/public/employee-documents/${token}`);
    expect(locked.status).toBe(200);
    if (ssnField) {
      expect(locked.body.assignment.values).toBeUndefined();
      expect(String(locked.body.assignment.fieldValues[ssnField.name] || '')).not.toContain('123-45-6789');
    }

    const pdf = await request(app()).get(`/api/public/employee-documents/${token}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);

    const siblingToken = opened.body.siblingAssignments[0].token;
    const sibling = await request(app()).get(`/api/public/employee-documents/${siblingToken}`);
    expect(sibling.status).toBe(200);
    expect(sibling.body.assignment.status).toBe('assigned');

    signIn(managerA);
    if (submitted.body.assignment.status === 'awaiting_countersign') {
      const countersigned = await request(app())
        .post(`/api/crm/hr/documents/assignments/${first._id}/countersign`)
        .send({ signatureDataUrl: PNG_DATA_URL, signerName: 'Manager A' });
      expect(countersigned.status).toBe(200);
      expect(['completed', 'awaiting_i9_section2']).toContain(countersigned.body.data.assignment.status);
    }

    const summary = await request(app()).get('/api/crm/hr/documents/assignments');
    expect(
      summary.body.data.summary.completed
      + summary.body.data.summary.awaitingCountersign
      + (summary.body.data.summary.awaitingI9Section2 || 0)
      + (summary.body.data.stats.awaiting_i9_section2 || 0),
    ).toBeGreaterThan(0);
  });

  it('rejects invalid, expired, and voided public tokens and blocks unsigned PDF download', async () => {
    const missing = await request(app()).get('/api/public/employee-documents/not-a-real-token');
    expect(missing.status).toBe(404);

    signIn(adminA);
    const templates = await request(app()).get('/api/crm/hr/documents/templates');
    const policy = templates.body.data.templates.find((template: any) => template.slug === 'location-sharing-philippine-conduct-policy');
    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Expired Hire',
        recipientPhone: '8015559999',
        templateId: policy._id,
        sendSms: false,
      });
    expect(created.status).toBe(201);
    const token = tokenFromUrl(created.body.data.signingUrl);
    const assignmentId = created.body.data.assignment._id;

    const unsignedPdf = await request(app()).get(`/api/public/employee-documents/${token}/pdf`);
    expect(unsignedPdf.status).toBe(403);

    await EmployeeDocumentAssignment.updateOne(
      { _id: assignmentId },
      { $set: { publicTokenExpiresAt: new Date(Date.now() - 1000) } },
    );
    const expired = await request(app()).get(`/api/public/employee-documents/${token}`);
    expect(expired.status).toBe(410);
    expect(expired.body.code).toBe('EXPIRED');
    expect(expired.body.error).toMatch(/expired/i);

    const fresh = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Voided Hire',
        recipientPhone: '8015558888',
        templateId: policy._id,
        sendSms: false,
      });
    const voidToken = tokenFromUrl(fresh.body.data.signingUrl);
    await request(app()).post(`/api/crm/hr/documents/assignments/${fresh.body.data.assignment._id}/void`).send({ reason: 'duplicate' });
    const voided = await request(app()).get(`/api/public/employee-documents/${voidToken}`);
    expect(voided.status).toBe(410);
    expect(voided.body.code).toBe('VOIDED');
  });

  it('isolates SMS onboarding assignments and signing links by dealership and role', async () => {
    signIn(adminA);
    const listed = await request(app()).get('/api/crm/hr/documents/assignments?search=Jamie Newhire');
    const assignmentId = listed.body.data.assignments.find((item: any) => item.recipientName === 'Jamie Newhire')?._id;
    expect(assignmentId).toBeTruthy();

    signIn(employeeA);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/signing-link`)).status).toBe(403);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentId}/send-sms`).send({})).status).toBe(403);
    const employeeList = await request(app()).get('/api/crm/hr/documents/assignments?search=Jamie');
    expect(employeeList.body.data.assignments.some((item: any) => item.recipientName === 'Jamie Newhire')).toBe(false);

    signIn(adminB);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`)).status).toBe(403);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/signing-link`)).status).toBe(403);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentId}/send-sms`).send({ phone: '8015551234' })).status).toBe(403);
    const otherList = await request(app()).get('/api/crm/hr/documents/assignments?search=Jamie');
    expect(otherList.body.data.assignments.some((item: any) => String(item._id) === String(assignmentId))).toBe(false);

    signIn(managerA);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/signing-link`)).status).toBe(200);
  });
});
