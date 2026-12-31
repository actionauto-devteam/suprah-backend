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
import { PDFDocument } from 'pdf-lib';
import CrmUser from '../../src/models/CrmUser.model';
import EmployeeDocumentAssignment from '../../src/models/EmployeeDocumentAssignment.model';
import EmployeeDocumentTemplate from '../../src/models/EmployeeDocumentTemplate.model';
import EmployeeOnboardingChecklist from '../../src/models/EmployeeOnboardingChecklist.model';
import EmployeePersonnelRecord from '../../src/models/EmployeePersonnelRecord.model';
import OnboardingChecklistTemplate from '../../src/models/OnboardingChecklistTemplate.model';
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import employeeDocumentsRoute from '../../src/routes/employeeDocuments.routes';
import employeeDocumentsPublicRoute from '../../src/routes/employeeDocumentsPublic.routes';
import onboardingChecklistRoute from '../../src/routes/onboardingChecklist.routes';
import { resetPiiKeyProviderForTests } from '../../src/services/dealDesk/pii';
import { presentPacketFields } from '../../src/services/employeeDocs/packetFields';
import { applyTaxAnswers, mappedW4Amounts } from '../../src/services/employeeDocs/taxQuestionnaire';
import { resetEmployeeDocMemoryStoreForTests } from '../../src/services/employeeDocs/storage';
import { extractPdfFields } from '../../src/services/employeeDocs/pdfExtract';
import { labelExtractedFields } from '../../src/services/employeeDocs/labeling';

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
  server.use('/api/crm/hr/onboarding-checklists', onboardingChecklistRoute);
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

async function buildPacketPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const page1 = pdf.addPage([612, 792]);
  const page2 = pdf.addPage([612, 792]);
  const form = pdf.getForm();
  const add = (page: any, name: string, x: number, y: number) => {
    const field = form.createTextField(name);
    field.addToPage(page, { x, y, width: 180, height: 18 });
  };
  add(page1, 'emp_first_name', 40, 720);
  add(page1, 'Other Last Names Used', 40, 690);
  add(page1, 'emp_tshirt_size', 40, 660);
  add(page1, 'emp_department', 40, 630);
  add(page1, 'emp_start_date', 40, 600);
  add(page1, 'Approved days off', 40, 570);
  add(page1, 'topmostSubform[0].Page1[0].f1_06[0]', 40, 540);
  add(page1, 'topmostSubform[0].Page1[0].f1_07[0]', 40, 510);
  add(page1, 'topmostSubform[0].Page1[0].f1_08[0]', 40, 480);
  add(page1, 'sig_employee', 40, 430);
  add(page2, 'policy_ack_note', 40, 720);
  return Buffer.from(await pdf.save());
}

describe('recon onboarding packet backend changes', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let hrManager: any;
  let salesManager: any;
  let employee: any;
  let templateId = '';

  beforeAll(async () => {
    process.env.DEAL_PII_KEY = '11'.repeat(32);
    process.env.NODE_ENV = 'test';
    process.env.SKIP_RATE_LIMIT = 'true';
    process.env.FRONTEND_URL = 'https://www.suprah-app.com';
    resetPiiKeyProviderForTests();
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    const owner = await User.create({
      name: 'Owner',
      email: `owner.recon.${Date.now()}@example.com`,
      role: 'employee',
      organizationId: orgId,
      organizationRole: 'owner',
      isActive: true,
      phone: '8015550100',
    });
    await Organization.create({ _id: orgId, name: 'Action Auto Utah', slug: `recon-${Date.now()}`, ownerId: owner._id });
    admin = await makeUser(orgId, 'admin', 'Ada Admin');
    hrManager = await makeUser(orgId, 'manager', 'Aloiza HR', { department: 'HR' });
    salesManager = await makeUser(orgId, 'manager', 'Sam Sales', { department: 'Sales' });
    employee = await makeUser(orgId, 'employee', 'New Hire');
    await User.create({
      name: 'Sam Sales',
      email: salesManager.email,
      role: 'employee',
      organizationId: orgId,
      isActive: true,
      phone: '8015550199',
    });
  });

  beforeEach(() => {
    mockSendSms.mockReset();
    mockSendSms.mockResolvedValue({ sent: true, status: 'sent', toPhone: '+18015550199', providerMessageId: 'sms_test' });
  });

  afterAll(async () => {
    await EmployeeDocumentAssignment.deleteMany({ organizationId: orgId });
    await EmployeeDocumentTemplate.deleteMany({ organizationId: orgId });
    await EmployeeOnboardingChecklist.deleteMany({ organizationId: orgId });
    await EmployeePersonnelRecord.deleteMany({ organizationId: orgId });
    await OnboardingChecklistTemplate.deleteMany({ organizationId: orgId });
    await CrmUser.deleteMany({ organizationId: orgId });
    await Organization.deleteMany({ _id: orgId });
    await User.deleteMany({ organizationId: orgId });
    resetEmployeeDocMemoryStoreForTests();
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('maps plain-language W-4 answers onto official amounts and hides recon-only fields', async () => {
    const extracted = await extractPdfFields(await buildPacketPdf());
    const labeled = labelExtractedFields(extracted.fields, { builtIn: false });
    const presented = presentPacketFields(labeled);
    expect(presented.some((field) => /t-?shirt/i.test(field.name))).toBe(false);
    expect(presented.find((field) => /other last names/i.test(field.name))?.label).toBe('Other Last Names Used (If Any)');
    expect(presented.find((field) => field.name === 'emp_department')?.role).toBe('manager');
    expect(presented.find((field) => field.name === 'emp_start_date')?.role).toBe('manager');
    expect(presented.find((field) => field.name === 'Approved days off')?.role).toBe('manager');
    expect(presented.find((field) => /f1_06/.test(field.name))?.hidden).toBe(true);

    const mapped = applyTaxAnswers(presented, {
      filingStatus: 'married',
      claimDependents: true,
      qualifyingChildrenCount: 2,
      otherDependentsCount: 1,
    });
    expect(mapped['topmostSubform[0].Page1[0].f1_06[0]']).toBe('4400');
    expect(mapped['topmostSubform[0].Page1[0].f1_07[0]']).toBe('500');
    expect(mapped['topmostSubform[0].Page1[0].f1_08[0]']).toBe('4900');
    expect(mappedW4Amounts({ claimDependents: true, qualifyingChildrenCount: 2, otherDependentsCount: 1 }).totalCredits).toBe(4900);
  });

  it('lets only HR managers or admins assign the approving manager and honors the send-time approval flag', async () => {
    signIn(admin);
    const uploaded = await request(app())
      .post('/api/crm/hr/documents/templates')
      .field('title', 'Recon packet')
      .field('requiresCountersign', 'true')
      .attach('file', await buildPacketPdf(), 'recon.pdf');
    expect(uploaded.status).toBe(201);
    templateId = uploaded.body.data.template._id;
    expect(uploaded.body.data.template.fields.some((field: any) => /t-?shirt/i.test(field.name))).toBe(false);
    expect(uploaded.body.data.template.readAndAcknowledge.policiesOnly).toBe(true);

    signIn(salesManager);
    const denied = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Jordan Rivera',
        recipientPhone: '8015551234',
        templateId,
        sendSms: false,
        approvingManagerId: String(salesManager._id),
        requiresCountersign: false,
      });
    expect(denied.status).toBe(403);

    signIn(hrManager);
    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Jordan Rivera',
        recipientPhone: '8015551234',
        templateId,
        sendSms: false,
        approvingManagerId: String(salesManager._id),
        requiresCountersign: false,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.assignment.requiresCountersign).toBe(false);
    expect(created.body.data.assignment.approvingManagerId).toBe(String(salesManager._id));

    const token = tokenFromUrl(created.body.data.signingUrl);
    const opened = await request(app()).get(`/api/public/employee-documents/${token}`);
    expect(opened.status).toBe(200);
    expect(opened.body.template.taxQuestionnaire.notice).toMatch(/tax purposes/i);
    expect(opened.body.template.packetLayout.pageCount).toBe(2);

    const license = await request(app())
      .post(`/api/public/employee-documents/${token}/license`)
      .send({
        entryMethod: 'scan',
        license: {
          firstName: 'Jordan',
          lastName: 'Rivera',
          street: '100 Test Ave',
          city: 'Orem',
          state: 'UT',
          postalCode: '84057',
          dateOfBirth: '1994-04-12',
          licenseNumber: 'D0000000',
          licenseState: 'UT',
          licenseExpiration: '2030-01-01',
        },
      });
    expect(license.status).toBe(200);
    expect(license.body.autofill.firstName).toBe('Jordan');
    expect(JSON.stringify(license.body)).not.toMatch(/D0000000/);

    const submitted = await request(app())
      .post(`/api/public/employee-documents/${token}/submit`)
      .send({
        fieldValues: { emp_first_name: 'Jordan', sig_employee: '' },
        canonicalValues: { firstName: 'Jordan', lastName: 'Rivera' },
        taxAnswers: { filingStatus: 'single', claimDependents: false },
        signatureDataUrl: PNG_DATA_URL,
        typedSignatureName: 'Jordan Rivera',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);
    expect(submitted.body.assignment.status).toBe('completed');
    expect(mockSendSms).not.toHaveBeenCalled();

    const assignmentId = created.body.data.assignment._id;
    signIn(employee);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/license`)).status).toBe(403);
    signIn(salesManager);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/license`)).status).toBe(403);
    signIn(hrManager);
    const licenseFile = await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/license`);
    expect(licenseFile.status).toBe(200);
    expect(licenseFile.body.data.license.licenseNumber).toBe('D0000000');

    const checklists = await request(app()).get('/api/crm/hr/onboarding-checklists');
    expect(checklists.status).toBe(200);
    expect(checklists.body.data.checklists.length).toBeGreaterThan(0);
    expect(checklists.body.data.checklists[0].items.some((item: any) => item.id === 'general-01')).toBe(true);
    expect(checklists.body.data.checklists[0].items.some((item: any) => item.needsReview)).toBe(true);
    expect(checklists.body.data.checklists[0].items[0].title).toBeTruthy();
    expect(checklists.body.data.checklists[0].sections).toContain('general');
    const itemId = checklists.body.data.checklists[0].items[0].id;
    const checked = await request(app())
      .patch(`/api/crm/hr/onboarding-checklists/${checklists.body.data.checklists[0].id}/items/${itemId}`)
      .send({ done: true });
    expect(checked.status).toBe(200);
    expect(checked.body.data.checklist.items[0].done).toBe(true);
    expect(checked.body.data.checklist.items[0].doneByName).toBe('Aloiza HR');
  });

  it('stores a signed-in employee license and returns the employee file to HR only', async () => {
    signIn(admin);
    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        templateId,
        employeeIds: [String(employee._id)],
        sendSms: false,
        requiresCountersign: false,
      });
    expect(created.status).toBe(201);
    const assignmentId = created.body.data.assignments[0]._id;

    signIn(salesManager);
    const denied = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/license`)
      .send({
        entryMethod: 'manual',
        license: { firstName: 'New', lastName: 'Hire', licenseNumber: 'D1111111', licenseState: 'UT' },
      });
    expect(denied.status).toBe(403);

    signIn(employee);
    const saved = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/license`)
      .send({
        entryMethod: 'scan',
        license: {
          firstName: 'New',
          lastName: 'Hire',
          street: '100 Test Ave',
          city: 'Orem',
          state: 'UT',
          postalCode: '84057',
          dateOfBirth: '1994-04-12',
          licenseNumber: 'D1111111',
          licenseState: 'UT',
          licenseExpiration: '2030-01-01',
        },
      });
    expect(saved.status).toBe(200);
    expect(saved.body.data.autofill.firstName).toBe('New');
    expect(saved.body.data.assignment.license.licenseNumberLast4).toBe('1111');
    expect(JSON.stringify(saved.body)).not.toMatch(/D1111111/);

    const submitted = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/submit`)
      .send({
        fieldValues: { emp_first_name: 'New' },
        canonicalValues: { firstName: 'New', lastName: 'Hire' },
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'New Hire',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.assignment.status).toBe('completed');

    signIn(employee);
    expect((await request(app()).get(`/api/crm/hr/documents/employee-files/${employee._id}`)).status).toBe(403);
    expect((await request(app()).get(`/api/crm/hr/onboarding-checklists?employeeId=${employee._id}`)).status).toBe(403);

    signIn(hrManager);
    expect((await request(app()).get('/api/crm/hr/onboarding-checklists?employeeId=not-an-id')).status).toBe(400);
    const filtered = await request(app()).get(`/api/crm/hr/onboarding-checklists?employeeId=${employee._id}`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.checklists.length).toBeGreaterThan(0);
    expect(filtered.body.data.checklists.every((item: any) => item.employeeId === String(employee._id))).toBe(true);

    const other = await request(app()).get(`/api/crm/hr/onboarding-checklists?employeeId=${salesManager._id}`);
    expect(other.status).toBe(200);
    expect(other.body.data.checklists).toHaveLength(0);

    const file = await request(app()).get(`/api/crm/hr/documents/employee-files/${employee._id}`);
    expect(file.status).toBe(200);
    expect(file.body.data.employeeId).toBe(String(employee._id));
    expect(file.body.data.packets.some((packet: any) => packet.assignmentId === assignmentId)).toBe(true);
    expect(file.body.data.license.licenseNumberLast4).toBe('1111');
    expect(file.body.data.license.hasImage).toBe(false);
    expect(file.body.data.checklists.length).toBeGreaterThan(0);
    expect(JSON.stringify(file.body)).not.toMatch(/D1111111/);
  });

  it('texts the assigned manager after the employee submits when approval is required', async () => {
    signIn(admin);
    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Casey Hire',
        recipientPhone: '8015550000',
        templateId,
        sendSms: false,
        approvingManagerId: String(salesManager._id),
        approvingManagerPhone: '8015550199',
        requiresCountersign: true,
      });
    expect(created.status).toBe(201);
    const token = tokenFromUrl(created.body.data.signingUrl);
    const submitted = await request(app())
      .post(`/api/public/employee-documents/${token}/submit`)
      .send({
        fieldValues: { emp_first_name: 'Casey' },
        canonicalValues: { firstName: 'Casey', lastName: 'Hire' },
        signatureDataUrl: PNG_DATA_URL,
        typedSignatureName: 'Casey Hire',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);
    expect(submitted.body.assignment.status).toBe('awaiting_countersign');
    expect(mockSendSms).toHaveBeenCalled();
    const smsBody = String(mockSendSms.mock.calls[0][0].body || '');
    expect(smsBody).toMatch(/Manager Approval/);
    expect(smsBody).not.toMatch(/countersign/i);

    const stored = await EmployeeDocumentAssignment.findById(created.body.data.assignment._id);
    const approvalToken = stored?.managerApprovalTokenEncrypted
      ? await (await import('../../src/services/employeeDocs/publicToken')).decryptPublicToken(stored.managerApprovalTokenEncrypted)
      : '';
    expect(approvalToken).toBeTruthy();
    const packet = await request(app()).get(`/api/public/employee-documents/manager-approval/${approvalToken}`);
    expect(packet.status).toBe(200);
    expect(packet.body.data.approvalLabel).toBe('Manager Approval');

    const approved = await request(app())
      .post(`/api/public/employee-documents/manager-approval/${approvalToken}/approve`)
      .send({
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'Sam Sales',
        department: 'Recon',
        startDate: '01/15/2027',
        approvedDaysOff: 'None',
      });
    expect(approved.status).toBe(200);
    expect(approved.body.data.assignment.status).toBe('completed');
  });

  it('stores employer settings and requires a work location once locations exist', async () => {
    signIn(salesManager);
    expect((await request(app()).put('/api/crm/hr/documents/employer-settings').send({ ein: '000000000' })).status).toBe(403);

    signIn(hrManager);
    const saved = await request(app())
      .put('/api/crm/hr/documents/employer-settings')
      .send({
        ein: '000000000',
        legalBusinessName: 'Example Motors',
        locations: [
          { name: 'Orem', streetAddress: '100 Test Street', city: 'Orem', state: 'UT', zip: '84057' },
          { name: 'Lehi', streetAddress: '200 Test Street', city: 'Lehi', state: 'UT', zip: '84043' },
        ],
      });
    expect(saved.status).toBe(200);
    expect(saved.body.data.locations).toHaveLength(2);
    const orem = saved.body.data.locations.find((location: any) => location.name === 'Orem');

    const created = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        recipientType: 'external_new_hire',
        recipientName: 'Location Hire',
        recipientPhone: '8015552222',
        templateId,
        sendSms: false,
        requiresCountersign: true,
      });
    const token = tokenFromUrl(created.body.data.signingUrl);
    await request(app())
      .post(`/api/public/employee-documents/${token}/submit`)
      .send({
        fieldValues: { emp_first_name: 'Location' },
        canonicalValues: { firstName: 'Location', lastName: 'Hire' },
        signatureDataUrl: PNG_DATA_URL,
        typedSignatureName: 'Location Hire',
        consentAccepted: true,
      });

    signIn(admin);
    const missingLocation = await request(app())
      .post(`/api/crm/hr/documents/assignments/${created.body.data.assignment._id}/approve`)
      .send({ signatureDataUrl: PNG_DATA_URL, signerName: 'Ada Admin', startDate: '01/15/2027' });
    expect(missingLocation.status).toBe(400);

    const approved = await request(app())
      .post(`/api/crm/hr/documents/assignments/${created.body.data.assignment._id}/approve`)
      .send({
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'Ada Admin',
        startDate: '01/15/2027',
        workLocationId: orem.id,
      });
    expect(approved.status).toBe(200);
    expect(approved.body.data.assignment.workLocationName).toBe('Orem');
  });
});
