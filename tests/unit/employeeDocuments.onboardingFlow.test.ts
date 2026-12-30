const mockSignIn = { crmUser: null as any, orgId: '' };
const mockSendEmail = jest.fn();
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
jest.mock('../../src/services/employeeDocs/email', () => {
  const actual = jest.requireActual('../../src/services/employeeDocs/email');
  return {
    ...actual,
    sendOnboardingDocumentEmail: (...args: any[]) => mockSendEmail(...args),
    isOnboardingEmailConfigured: jest.fn(async () => true),
  };
});

import express from 'express';
import mongoSanitize from 'express-mongo-sanitize';
import mongoose from 'mongoose';
import request from 'supertest';
import { PDFDocument } from 'pdf-lib';
import CrmUser from '../../src/models/CrmUser.model';
import EmployeeDocumentAssignment from '../../src/models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate from '../../src/models/EmployeeDocumentTemplate.model';
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import employeeDocumentsRoute from '../../src/routes/employeeDocuments.routes';
import employeeDocumentsPublicRoute from '../../src/routes/employeeDocumentsPublic.routes';
import { resetPiiKeyProviderForTests } from '../../src/services/dealDesk/pii';
import { extractPdfFields } from '../../src/services/employeeDocs/pdfExtract';
import { labelExtractedFields } from '../../src/services/employeeDocs/labeling';
import { propagateCanonicalValues } from '../../src/services/employeeDocs/values';
import { resetEmployeeDocMemoryStoreForTests } from '../../src/services/employeeDocs/storage';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`;

function app() {
  const server = express();
  server.use(express.json({
    limit: '5mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  }));
  server.use(mongoSanitize());
  server.use('/api/crm/hr/documents', employeeDocumentsRoute);
  server.use('/api/public/employee-documents', employeeDocumentsPublicRoute);
  server.use(errorHandler);
  return server;
}

async function makeUser(
  orgId: mongoose.Types.ObjectId,
  role: 'admin' | 'manager' | 'employee',
  name: string,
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
  });
}

function signIn(user: any) {
  mockSignIn.crmUser = user;
  mockSignIn.orgId = String(user.organizationId);
}

function tokenFromUrl(signingUrl: string): string {
  return decodeURIComponent(String(signingUrl).split('/sign-document/')[1] || '');
}

async function buildCustomPacketPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const form = pdf.getForm();
  const addText = (name: string, x: number, y: number, w = 180, h = 18) => {
    const field = form.createTextField(name);
    field.addToPage(page, { x, y, width: w, height: h });
  };
  addText('emp_first_name', 40, 720);
  addText('emp_last_name', 240, 720);
  addText('emp_address', 40, 690);
  addText('emp_dl_state', 240, 690);
  addText('emerg_contact_name', 40, 660);
  addText('emerg_contact_phone', 240, 660);
  addText('bank_account', 40, 630);
  addText('sig_payroll_info', 40, 580, 260, 24);
  addText('sign_date', 320, 580, 120, 24);
  addText('hr_manager_name', 40, 540);
  addText('topmostSubform[0].Page1[0].Step1a[0].f1_01[0]', 40, 500, 220);
  addText('topmostSubform[0].Page1[0].Step1a[0].f1_04[0]', 40, 470, 220);
  addText('topmostSubform[0].Page1[0].f1_08[0]', 280, 470, 80);
  addText('topmostSubform[0].Page1[0].f1_12[0]', 40, 430, 260);
  addText('I-9 Employer First Day of Employment', 40, 400);
  addText('W-4 Employee Signature', 40, 350, 260, 24);
  addText('W-4 Employee Signed Date', 320, 350, 120, 24);
  return Buffer.from(await pdf.save());
}

describe('employee onboarding fill-and-sign backend support', () => {
  const orgA = new mongoose.Types.ObjectId();
  const orgB = new mongoose.Types.ObjectId();
  let adminA: any;
  let adminB: any;
  let employeeA: any;
  let templateId = '';

  beforeAll(async () => {
    process.env.DEAL_PII_KEY = '11'.repeat(32);
    process.env.NODE_ENV = 'test';
    process.env.SKIP_RATE_LIMIT = 'true';
    process.env.FRONTEND_URL = 'https://www.suprah-app.com';
    process.env.CORS_ORIGIN = 'https://www.suprah-app.com';
    resetPiiKeyProviderForTests();
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);

    const ownerA = await User.create({
      name: 'Owner A',
      email: `owner.flow.a.${Date.now()}@example.com`,
      role: 'employee',
      organizationId: orgA,
      organizationRole: 'owner',
      isActive: true,
    });
    const ownerB = await User.create({
      name: 'Owner B',
      email: `owner.flow.b.${Date.now()}@example.com`,
      role: 'employee',
      organizationId: orgB,
      organizationRole: 'owner',
      isActive: true,
    });
    await Organization.create({ _id: orgA, name: 'Wasatch Motors', slug: `wasatch-flow-${Date.now()}`, ownerId: ownerA._id });
    await Organization.create({ _id: orgB, name: 'Other Motors', slug: `other-flow-${Date.now()}`, ownerId: ownerB._id });
    adminA = await makeUser(orgA, 'admin', 'Admin Flow A');
    adminB = await makeUser(orgB, 'admin', 'Admin Flow B');
    employeeA = await makeUser(orgA, 'employee', 'Employee Flow A');
  });

  beforeEach(() => {
    mockSendEmail.mockReset();
    mockSendSms.mockReset();
    mockSendEmail.mockImplementation(async (params: any) => ({ sent: true, status: 'sent', toEmail: params.toEmail }));
    mockSendSms.mockResolvedValue({ sent: true, status: 'sent', toPhone: '+18015551234' });
  });

  afterAll(async () => {
    await EmployeeDocumentAssignment.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await EmployeeDocumentTemplate.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await CrmUser.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await Organization.deleteMany({ _id: { $in: [orgA, orgB] } });
    await User.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    resetEmployeeDocMemoryStoreForTests();
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('classifies custom upload signatures, employer fields, and canonical keys', async () => {
    const extracted = await extractPdfFields(await buildCustomPacketPdf());
    const fields = labelExtractedFields(extracted.fields, { builtIn: false });
    const byName = Object.fromEntries(fields.map((field) => [field.name, field]));

    expect(byName.emp_first_name.canonicalKey).toBe('firstName');
    expect(byName.emp_address.canonicalKey).toBe('streetAddress');
    expect(byName.emp_dl_state.canonicalKey).toBeUndefined();
    expect(byName.emerg_contact_name.canonicalKey).toBe('emergencyContactName');
    expect(byName.emerg_contact_phone.canonicalKey).toBe('emergencyContactPhone');
    expect(byName.bank_account.canonicalKey).toBe('accountNumber');
    expect(byName.sig_payroll_info.type).toBe('signature');
    expect(byName.sig_payroll_info.role).toBe('employee');
    expect(byName.hr_manager_name.role).toBe('manager');
    expect(byName['topmostSubform[0].Page1[0].Step1a[0].f1_01[0]'].canonicalKey).toBeUndefined();
    expect(byName['topmostSubform[0].Page1[0].Step1a[0].f1_04[0]'].canonicalKey).toBeUndefined();
    expect(byName['topmostSubform[0].Page1[0].f1_08[0]'].label).toMatch(/step 3/i);
    expect(byName['topmostSubform[0].Page1[0].f1_12[0]'].role).toBe('manager');
    expect(byName['I-9 Employer First Day of Employment'].role).toBe('manager');
    expect(byName['W-4 Employee Signature'].type).toBe('signature');
    expect(byName['W-4 Employee Signed Date'].canonicalKey).toBe('signedDate');

    const citizenPdf = await PDFDocument.create();
    const citizenPage = citizenPdf.addPage([612, 792]);
    const citizenBox = citizenPdf.getForm().createCheckBox('I-9 US Citizen');
    citizenBox.addToPage(citizenPage, { x: 180, y: 520, width: 10, height: 10 });
    const citizenFields = labelExtractedFields(
      (await extractPdfFields(Buffer.from(await citizenPdf.save()))).fields,
      { builtIn: false },
    );
    expect(citizenFields[0].name).toBe('I-9 US Citizen');
    expect(citizenFields[0].label).toBe('I-9: U.S. citizen');
    expect(citizenFields[0].type).toBe('checkbox');

    const merged = propagateCanonicalValues(
      fields,
      {},
      {
        firstName: 'Jordan',
        lastName: 'Rivera',
        middleInitial: 'M',
        streetAddress: '452 E Center St',
        city: 'Orem',
        state: 'UT',
        zip: '84057',
        dob: '1994-04-12',
      },
    );
    expect(merged.emp_first_name).toBe('Jordan');
    expect(merged.emp_address).toBe('452 E Center St');
    expect(merged['topmostSubform[0].Page1[0].Step1a[0].f1_01[0]']).toBe('Jordan M');
    expect(merged['topmostSubform[0].Page1[0].Step1a[0].f1_04[0]']).toBe('Orem, UT 84057');
    expect(merged.hr_manager_name).toBeUndefined();

    const w4Address = propagateCanonicalValues(
      [{
        name: 'W-4 Street Address',
        pdfName: 'W-4 Street Address',
        label: 'W-4 Street Address',
        type: 'text',
        page: 9,
        rect: { x: 0, y: 0, width: 200, height: 14 },
        required: false,
        sensitive: false,
        role: 'employee',
        canonicalKey: 'streetAddress',
      }],
      {},
      { streetAddress: '452 E Center St', apartment: '4B' },
    );
    expect(w4Address['W-4 Street Address']).toBe('452 E Center St, 4B');
  });

  it('keeps dotted PDF field names after mongo sanitize on draft save', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    const form = pdf.getForm();
    form.createCheckBox('I-9 U.S. Citizen').addToPage(page, { x: 180, y: 520, width: 10, height: 10 });
    form.createCheckBox('I-9 Noncitizen National').addToPage(page, { x: 180, y: 500, width: 10, height: 10 });
    form.createTextField('Employee First Name').addToPage(page, { x: 40, y: 700, width: 180, height: 18 });

    signIn(adminA);
    const uploaded = await request(app())
      .post('/api/crm/hr/documents/templates')
      .field('title', 'Dotted I-9 packet')
      .attach('file', Buffer.from(await pdf.save()), 'i9-dotted.pdf');
    expect(uploaded.status).toBe(201);

    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Jordan Hale',
        recipientPhone: '8015550166',
        recipientEmail: 'jordan.hale@example.test',
        templateId: uploaded.body.data.template._id,
        sendSms: false,
      });
    expect(created.status).toBe(201);
    const token = tokenFromUrl(created.body.data.signingUrl);

    const draft = await request(app())
      .patch(`/api/public/employee-documents/${token}/draft`)
      .send({
        fieldValues: {
          'Employee First Name': 'Jordan',
          'I-9 U.S. Citizen': true,
          'I-9 Noncitizen National': false,
        },
      });
    expect(draft.status).toBe(200);
    expect(draft.body.assignment.fieldValues['I-9 U.S. Citizen']).toBe(true);
    expect(draft.body.assignment.fieldValues['Employee First Name']).toBe('Jordan');

    const stored = await EmployeeDocumentAssignment.findById(created.body.data.assignment._id).lean();
    expect(stored?.fieldValues?.['I-9 U.S. Citizen']).toBe(true);
  });

  it('serves the unsigned template PDF on a public signing link before submit', async () => {
    signIn(adminA);
    const uploaded = await request(app())
      .post('/api/crm/hr/documents/templates')
      .field('title', 'Custom recon packet')
      .field('requiresCountersign', 'true')
      .attach('file', await buildCustomPacketPdf(), 'recon.pdf');
    expect(uploaded.status).toBe(201);
    templateId = uploaded.body.data.template._id;

    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Jordan Rivera',
        recipientPhone: '8015551234',
        recipientEmail: 'jordan.rivera@example.com',
        templateId,
        sendSms: false,
      });
    expect(created.status).toBe(201);
    const token = tokenFromUrl(created.body.data.signingUrl);

    const unsignedSignedRoute = await request(app()).get(`/api/public/employee-documents/${token}/pdf`);
    expect(unsignedSignedRoute.status).toBe(403);

    const templatePdf = await request(app())
      .get(`/api/public/employee-documents/${token}/pdf?kind=template`)
      .set('Origin', 'https://www.suprah-app.com');
    expect(templatePdf.status).toBe(200);
    expect(templatePdf.headers['content-type']).toMatch(/application\/pdf/);
    expect(templatePdf.headers['access-control-allow-origin']).toBe('https://www.suprah-app.com');
    expect(templatePdf.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(Buffer.from(templatePdf.body).slice(0, 4).toString()).toBe('%PDF');

    const aliasPdf = await request(app()).get(`/api/public/employee-documents/${token}/template-pdf`);
    expect(aliasPdf.status).toBe(200);
    expect(aliasPdf.headers['content-type']).toMatch(/application\/pdf/);

    const expired = await request(app()).get('/api/public/employee-documents/not-a-real-token/pdf?kind=template');
    expect(expired.status).toBe(404);
  });

  it('accepts frontend draft and submit payloads and keeps employer fields off the signer', async () => {
    signIn(adminA);
    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Jordan Rivera',
        recipientPhone: '8015559876',
        recipientEmail: 'jordan.rivera@example.com',
        templateId,
        sendSms: false,
      });
    const token = tokenFromUrl(created.body.data.signingUrl);
    const opened = await request(app()).get(`/api/public/employee-documents/${token}`);
    const fields = opened.body.template.fields;
    const required = fields.filter((field: any) => field.role === 'employee' && field.required && field.type !== 'signature');
    expect(required.every((field: any) => field.role === 'employee')).toBe(true);

    const draft = await request(app())
      .patch(`/api/public/employee-documents/${token}/draft`)
      .send({
        fieldValues: {
          emp_first_name: 'Jordan',
          'I-9 Employer First Day of Employment': '01/05/2027',
        },
        canonicalValues: {
          firstName: 'Jordan',
          lastName: 'Rivera',
          middleInitial: 'M',
          streetAddress: '452 E Center St',
          city: 'Orem',
          state: 'UT',
          zip: '84057',
          dob: '04/12/1994',
        },
      });
    expect(draft.status).toBe(200);
    expect(draft.body.assignment.fieldValues.emp_address).toBe('452 E Center St');
    expect(draft.body.assignment.fieldValues['I-9 Employer First Day of Employment']).toBeUndefined();

    const submitted = await request(app())
      .post(`/api/public/employee-documents/${token}/submit`)
      .send({
        fieldValues: {
          emp_first_name: 'Jordan',
          emp_last_name: 'Rivera',
          emp_address: '452 E Center St',
          'topmostSubform[0].Page1[0].Step1a[0].f1_01[0]': 'Jordan M',
          'topmostSubform[0].Page1[0].Step1a[0].f1_04[0]': 'Orem, UT 84057',
          sign_date: '12/30/2026',
          'W-4 Employee Signed Date': '12/30/2026',
          policiesAcknowledged: 'true',
        },
        canonicalValues: {
          firstName: 'Jordan',
          lastName: 'Rivera',
          middleInitial: 'M',
          streetAddress: '452 E Center St',
          city: 'Orem',
          state: 'UT',
          zip: '84057',
          dob: '04/12/1994',
        },
        signatureDataUrl: PNG_DATA_URL,
        typedSignatureName: 'Jordan Rivera',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);
    expect(submitted.body.assignment.status).toBe('awaiting_countersign');
    expect(submitted.body.assignment.fieldValues['topmostSubform[0].Page1[0].Step1a[0].f1_01[0]']).toBe('Jordan M');
    expect(submitted.body.assignment.fieldValues['topmostSubform[0].Page1[0].Step1a[0].f1_04[0]']).toBe('Orem, UT 84057');

    const signedPdf = await request(app()).get(`/api/public/employee-documents/${token}/pdf`);
    expect(signedPdf.status).toBe(200);

    const assignmentId = created.body.data.assignment._id;
    const employeeSignature = submitted.body.assignment.employeeSignature;
    signIn(adminA);
    const blocked = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/countersign`)
      .send({
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'Admin Flow A',
        values: { emp_first_name: 'Changed' },
      });
    expect(blocked.status).toBe(400);

    const countersigned = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/countersign`)
      .send({
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'Admin Flow A',
        values: {
          'I-9 Employer First Day of Employment': '01/05/2027',
          'topmostSubform[0].Page1[0].f1_12[0]': 'Action Auto Utah',
          hr_manager_name: 'Admin Flow A',
        },
      });
    expect(countersigned.status).toBe(200);
    expect(countersigned.body.data.assignment.status).toBe('completed');
    expect(countersigned.body.data.assignment.employeeSignature.signerName).toBe(employeeSignature.signerName);
    expect(countersigned.body.data.assignment.fieldValues.emp_first_name).toBe('Jordan');
    expect(countersigned.body.data.assignment.fieldValues['I-9 Employer First Day of Employment']).toBe('01/05/2027');
  });

  it('emails a signing link on assign and resend without sending SMS or rotating the token', async () => {
    signIn(adminA);
    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Casey Hire',
        recipientPhone: '8015550000',
        recipientEmail: 'casey.hire@example.com',
        templateId,
        sendSms: false,
        sendEmail: true,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.smsResult.status).toBe('not_sent');
    expect(created.body.data.emailResult).toMatchObject({ sent: true, status: 'sent', toEmail: 'casey.hire@example.com' });
    expect(mockSendSms).not.toHaveBeenCalled();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const firstUrl = created.body.data.signingUrl;

    const resent = await request(app())
      .post(`/api/crm/hr/documents/assignments/${created.body.data.assignment._id}/send-email`)
      .send({ email: 'casey.hire@example.com', customMessage: 'Please finish tonight' });
    expect(resent.status).toBe(429);

    await EmployeeDocumentAssignment.updateOne(
      { _id: created.body.data.assignment._id },
      { $set: { 'emailDelivery.lastSentAt': new Date(Date.now() - 61_000) } },
    );
    const resentLater = await request(app())
      .post(`/api/crm/hr/documents/assignments/${created.body.data.assignment._id}/send-email`)
      .send({ email: 'casey.hire@example.com', customMessage: 'Please finish tonight' });
    expect(resentLater.status).toBe(200);
    expect(resentLater.body.data.signingUrl).toBe(firstUrl);
    expect(resentLater.body.data.emailResult.sent).toBe(true);

    signIn(employeeA);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${created.body.data.assignment._id}/send-email`).send({ email: 'casey.hire@example.com' })).status).toBe(403);
    signIn(adminB);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${created.body.data.assignment._id}/send-email`).send({ email: 'casey.hire@example.com' })).status).toBe(403);
  });

  it('fails cleanly when email is not configured', async () => {
    const email = require('../../src/services/employeeDocs/email');
    email.isOnboardingEmailConfigured.mockResolvedValueOnce(false);
    mockSendEmail.mockImplementationOnce(async () => ({
      sent: false,
      status: 'failed',
      toEmail: 'casey.hire@example.com',
      error: 'Email is not configured for this dealership.',
    }));
    signIn(adminA);
    const listed = await request(app()).get('/api/crm/hr/documents/assignments?search=Casey');
    const assignment = listed.body.data.assignments.find((item: any) => item.recipientName === 'Casey Hire');
    await EmployeeDocumentAssignment.updateOne(
      { _id: assignment._id },
      { $set: { 'emailDelivery.lastSentAt': new Date(Date.now() - 61_000) } },
    );
    const failed = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignment._id}/send-email`)
      .send({ email: 'casey.hire@example.com' });
    expect(failed.status).toBe(503);
    expect(failed.body.message).toMatch(/not configured/i);
  });
});
