const mockSignIn = { crmUser: null as any, orgId: '' };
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

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import CrmUser from '../../src/models/CrmUser.model';
import EmployeeDocumentAssignment from '../../src/models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate from '../../src/models/EmployeeDocumentTemplate.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import employeeDocumentsRoute from '../../src/routes/employeeDocuments.routes';
import { resetPiiKeyProviderForTests } from '../../src/services/dealDesk/pii';
import { resetEmployeeDocMemoryStoreForTests } from '../../src/services/employeeDocs/storage';
import { decryptPii } from '../../src/services/dealDesk/pii';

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
  server.use(errorHandler);
  return server;
}

async function makeUser(orgId: mongoose.Types.ObjectId, role: 'admin' | 'manager' | 'employee', name: string) {
  return CrmUser.create({
    organizationId: orgId,
    fullName: name,
    username: `${name.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.com`,
    password: 'password12',
    role,
    isActive: true,
    hireDate: new Date('2026-01-15'),
  });
}

function signIn(user: any) {
  mockSignIn.crmUser = user;
  mockSignIn.orgId = String(user.organizationId);
}

describe('employee documents access control and lifecycle', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let employee: any;
  let other: any;

  beforeAll(async () => {
    process.env.DEAL_PII_KEY = '11'.repeat(32);
    process.env.NODE_ENV = 'test';
    resetPiiKeyProviderForTests();
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeUser(orgId, 'admin', 'Ada Admin');
    employee = await makeUser(orgId, 'employee', 'Pat Employee');
    other = await makeUser(orgId, 'employee', 'Other Employee');
  });

  afterAll(async () => {
    await EmployeeDocumentAssignment.deleteMany({ organizationId: orgId });
    await EmployeeDocumentTemplate.deleteMany({ organizationId: orgId });
    await CrmUser.deleteMany({ organizationId: orgId });
    resetEmployeeDocMemoryStoreForTests();
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('lets managers seed templates and blocks employees from creating templates or listing all assignments', async () => {
    signIn(employee);
    const denied = await request(app()).get('/api/crm/hr/documents/templates');
    expect(denied.status).toBe(403);

    signIn(admin);
    const seeded = await request(app()).get('/api/crm/hr/documents/templates');
    expect(seeded.status).toBe(200);
    expect(seeded.body.success).toBe(true);
    expect(seeded.body.data.templates).toHaveLength(4);
    expect(seeded.body.data.templates.every((template: any) => template.policySections?.length)).toBe(true);
    expect(seeded.body.data.templates[0].canonicalFields.length).toBeGreaterThan(0);

    const again = await request(app()).post('/api/crm/hr/documents/templates/seed-defaults');
    expect(again.status).toBe(200);
    expect(again.body.data.templates).toHaveLength(4);
  });

  it('runs seed → assign → draft autosave → employee submit → manager countersign → PDF download', async () => {
    signIn(admin);
    const templates = await request(app()).get('/api/crm/hr/documents/templates');
    const policy = templates.body.data.templates.find((template: any) => template.slug === 'location-sharing-philippine-conduct-policy');
    expect(policy).toBeTruthy();

    const assigned = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({ templateId: policy._id, employeeIds: [String(employee._id)], note: 'Please sign' });
    expect(assigned.status).toBe(201);
    expect(assigned.body.data.createdCount).toBe(1);
    const assignmentId = assigned.body.data.assignments[0]._id;

    signIn(other);
    const stolen = await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`);
    expect(stolen.status).toBe(403);

    signIn(employee);
    const mine = await request(app()).get('/api/crm/hr/documents/my');
    expect(mine.body.data.assignments).toHaveLength(1);

    const detail = await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.prefill.email).toBe(employee.email);
    expect(detail.body.data.template.policySections.length).toBe(2);

    const draft = await request(app())
      .patch(`/api/crm/hr/documents/assignments/${assignmentId}/draft`)
      .send({ canonicalValues: { fullName: 'Pat Employee' } });
    expect(draft.status).toBe(200);
    expect(draft.body.data.assignment.status).toBe('in_progress');
    const nameFields = detail.body.data.template.fields.filter((field: any) => field.canonicalKey === 'fullName');
    for (const field of nameFields) {
      expect(draft.body.data.assignment.fieldValues[field.name]).toBe('Pat Employee');
    }

    const submitted = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/submit`)
      .send({
        canonicalValues: { fullName: 'Pat Employee' },
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'Pat Employee',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.assignment.status).toBe('submitted');
    expect(submitted.body.data.assignment.employeeSignature.consentAccepted).toBe(true);

    signIn(employee);
    const countersignDenied = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/countersign`)
      .send({ signatureDataUrl: PNG_DATA_URL });
    expect(countersignDenied.status).toBe(403);

    signIn(admin);
    const countersigned = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/countersign`)
      .send({ signatureDataUrl: PNG_DATA_URL, signerName: 'Ada Admin', note: 'Looks good' });
    expect(countersigned.status).toBe(200);
    expect(countersigned.body.data.assignment.status).toBe('completed');

    const pdf = await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/pdf?kind=signed`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);
    expect(pdf.body.length || pdf.text.length).toBeGreaterThan(100);
  });

  it('encrypts sensitive draft values at rest and returns last-4 masks plus decrypted values to the employee', async () => {
    signIn(admin);
    const templates = await request(app()).get('/api/crm/hr/documents/templates');
    const english = templates.body.data.templates.find((template: any) => template.slug === 'new-hire-onboarding-packet-english');
    const assigned = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({ templateId: english._id, employeeIds: [String(employee._id)] });
    const assignmentId = assigned.body.data.assignments[0]._id;
    const ssnField = english.fields.find((field: any) => field.canonicalKey === 'ssn' && field.page === 1);

    signIn(employee);
    const draft = await request(app())
      .patch(`/api/crm/hr/documents/assignments/${assignmentId}/draft`)
      .send({ canonicalValues: { ssn: '123-45-6789', firstName: 'Pat', lastName: 'Employee' } });
    expect(draft.status).toBe(200);
    expect(draft.body.data.assignment.maskedSensitiveSummary[ssnField.name]).toBe('••••6789');
    expect(draft.body.data.assignment.values[ssnField.name]).toBe('123-45-6789');

    const stored = await EmployeeDocumentAssignment.findById(assignmentId);
    expect(stored?.fieldValues?.[ssnField.name]).toBeUndefined();
    expect(stored?.encryptedFieldValues?.[ssnField.name]).toMatch(/^v2:/);
    expect(decryptPii(stored?.encryptedFieldValues?.[ssnField.name])).toBe('123-45-6789');
    expect(JSON.stringify(stored?.encryptedFieldValues)).not.toContain('123-45-6789');
  });

  it('blocks employees from voiding or bulk-assigning documents', async () => {
    signIn(admin);
    const templates = await request(app()).get('/api/crm/hr/documents/templates');
    const templateId = templates.body.data.templates[0]._id;
    const assigned = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({ templateId, employeeIds: [String(employee._id)] });
    const assignmentId = assigned.body.data.assignments[0]._id;

    signIn(employee);
    expect((await request(app()).post('/api/crm/hr/documents/assignments').send({ templateId, employeeIds: [String(other._id)] })).status).toBe(403);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentId}/void`).send({ reason: 'nope' })).status).toBe(403);

    signIn(admin);
    const voided = await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentId}/void`).send({ reason: 'created in error' });
    expect(voided.status).toBe(200);
    expect(voided.body.data.assignment.status).toBe('voided');
  });
});
