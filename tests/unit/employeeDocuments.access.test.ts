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
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import employeeDocumentsRoute from '../../src/routes/employeeDocuments.routes';
import { resetPiiKeyProviderForTests } from '../../src/services/dealDesk/pii';
import {
  canAccessAssignment,
  hasFullDealershipDocumentAccess,
  isHrStaff,
} from '../../src/services/employeeDocs/access';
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

async function seedPolicy(admin: any) {
  signIn(admin);
  const templates = await request(app()).get('/api/crm/hr/documents/templates');
  expect(templates.status).toBe(200);
  const policy = templates.body.data.templates.find((template: any) => template.slug === 'location-sharing-philippine-conduct-policy');
  expect(policy).toBeTruthy();
  return policy;
}

describe('employee documents dealership isolation and RBAC', () => {
  const orgA = new mongoose.Types.ObjectId();
  const orgB = new mongoose.Types.ObjectId();
  let ownerUserA: any;
  let ownerUserB: any;
  let adminA: any;
  let adminB: any;
  let managerA: any;
  let hrA: any;
  let payrollHrA: any;
  let employeeA: any;
  let otherEmployeeA: any;
  let reviewerA: any;
  let employeeB: any;

  beforeAll(async () => {
    process.env.DEAL_PII_KEY = '11'.repeat(32);
    process.env.NODE_ENV = 'test';
    resetPiiKeyProviderForTests();
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);

    ownerUserA = await User.create({
      name: 'Owner A',
      email: `owner.a.${Date.now()}@example.com`,
      role: 'employee',
      organizationId: orgA,
      organizationRole: 'owner',
      isActive: true,
    });
    ownerUserB = await User.create({
      name: 'Owner B',
      email: `owner.b.${Date.now()}@example.com`,
      role: 'employee',
      organizationId: orgB,
      organizationRole: 'owner',
      isActive: true,
    });
    await Organization.create({ _id: orgA, name: 'Dealership A', slug: `dealership-a-${Date.now()}`, ownerId: ownerUserA._id });
    await Organization.create({ _id: orgB, name: 'Dealership B', slug: `dealership-b-${Date.now()}`, ownerId: ownerUserB._id });

    adminA = await makeUser(orgA, 'admin', 'Admin A');
    adminB = await makeUser(orgB, 'admin', 'Admin B');
    managerA = await makeUser(orgA, 'manager', 'Manager A');
    hrA = await makeUser(orgA, 'employee', 'HR Person', { department: 'Human Resources' });
    payrollHrA = await makeUser(orgA, 'employee', 'Payroll HR', { payrollAccess: true });
    employeeA = await makeUser(orgA, 'employee', 'Employee A');
    otherEmployeeA = await makeUser(orgA, 'employee', 'Other A');
    reviewerA = await makeUser(orgA, 'employee', 'Assigned Reviewer');
    employeeB = await makeUser(orgB, 'employee', 'Employee B');
  });

  afterAll(async () => {
    await EmployeeDocumentAssignment.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await EmployeeDocumentTemplate.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await CrmUser.deleteMany({ organizationId: { $in: [orgA, orgB] } });
    await Organization.deleteMany({ _id: { $in: [orgA, orgB] } });
    await User.deleteMany({ _id: { $in: [ownerUserA._id, ownerUserB._id] } });
    resetEmployeeDocMemoryStoreForTests();
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('treats owners, admins, HR, payrollAccess, and managers as full dealership staff', async () => {
    expect(await hasFullDealershipDocumentAccess(adminA)).toBe(true);
    expect(await hasFullDealershipDocumentAccess(managerA)).toBe(true);
    expect(isHrStaff(hrA)).toBe(true);
    expect(await hasFullDealershipDocumentAccess(hrA)).toBe(true);
    expect(await hasFullDealershipDocumentAccess(payrollHrA)).toBe(true);
    expect(await hasFullDealershipDocumentAccess(employeeA)).toBe(false);
    expect(canAccessAssignment(managerA, {
      employeeId: employeeA._id,
      organizationId: orgA,
      assignedBy: adminA._id,
      authorizedReviewerIds: [],
    })).toBe(true);
    expect(canAccessAssignment(employeeA, {
      employeeId: otherEmployeeA._id,
      organizationId: orgA,
      assignedBy: adminA._id,
      authorizedReviewerIds: [],
    })).toBe(false);
  });

  it('isolates templates, assignments, responses, and signed PDFs by dealership', async () => {
    const policyA = await seedPolicy(adminA);
    expect(policyA.dealershipId).toBe(String(orgA));
    expect(policyA.ownerId).toBe(String(ownerUserA._id));
    expect(String(policyA.storageKey)).toContain(`employee-docs/${orgA}/templates/`);

    const assignedA = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({ templateId: policyA._id, employeeIds: [String(employeeA._id)] });
    expect(assignedA.status).toBe(201);
    const assignmentA = assignedA.body.data.assignments[0];
    expect(assignmentA.dealershipId).toBe(String(orgA));
    expect(assignmentA.ownerId).toBe(String(ownerUserA._id));
    expect(assignmentA.authorizedReviewerIds).toContain(String(adminA._id));

    signIn(employeeA);
    const submitted = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentA._id}/submit`)
      .send({
        canonicalValues: { fullName: 'Employee A' },
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'Employee A',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);

    const stored = await EmployeeDocumentAssignment.findById(assignmentA._id);
    expect(stored?.signedPdfStorageKey).toBe(`employee-docs/${orgA}/${employeeA._id}/${assignmentA._id}.pdf`);

    const policyB = await seedPolicy(adminB);
    expect(policyB.dealershipId).toBe(String(orgB));
    expect(String(policyB._id)).not.toBe(String(policyA._id));
    expect(String(policyB.storageKey)).toContain(`employee-docs/${orgB}/templates/`);

    signIn(adminA);
    const templatesA = await request(app()).get('/api/crm/hr/documents/templates');
    expect(templatesA.body.data.templates.every((template: any) => template.dealershipId === String(orgA))).toBe(true);
    expect(templatesA.body.data.templates.some((template: any) => String(template._id) === String(policyB._id))).toBe(false);

    const stolenTemplate = await request(app()).get(`/api/crm/hr/documents/templates/${policyB._id}/pdf`);
    expect(stolenTemplate.status).toBe(403);

    signIn(adminB);
    const assignedB = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({ templateId: policyB._id, employeeIds: [String(employeeB._id)] });
    const assignmentB = assignedB.body.data.assignments[0]._id;

    signIn(adminA);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentB}`)).status).toBe(403);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentB}/pdf`)).status).toBe(403);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentB}/countersign`).send({ signatureDataUrl: PNG_DATA_URL })).status).toBe(403);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentB}/void`).send({ reason: 'nope' })).status).toBe(403);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentB}/remind`)).status).toBe(403);

    const listA = await request(app()).get('/api/crm/hr/documents/assignments');
    expect(listA.status).toBe(200);
    expect(listA.body.data.assignments.some((item: any) => String(item._id) === String(assignmentB))).toBe(false);
    expect(listA.body.data.assignments.every((item: any) => item.dealershipId === String(orgA))).toBe(true);
  });

  it('lets managers and HR see every assignment in their dealership', async () => {
    signIn(adminA);
    const listed = await request(app()).get('/api/crm/hr/documents/assignments');
    const assignmentId = listed.body.data.assignments.find((item: any) => String(item.employeeId) === String(employeeA._id))?._id;
    expect(assignmentId).toBeTruthy();

    signIn(managerA);
    const managerList = await request(app()).get('/api/crm/hr/documents/assignments');
    expect(managerList.status).toBe(200);
    expect(managerList.body.data.assignments.some((item: any) => String(item._id) === String(assignmentId))).toBe(true);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`)).status).toBe(200);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/pdf?kind=signed`)).status).toBe(200);

    signIn(hrA);
    expect((await request(app()).get('/api/crm/hr/documents/templates')).status).toBe(200);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`)).status).toBe(200);

    signIn(payrollHrA);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/pdf?kind=signed`)).status).toBe(200);
  });

  it('lets an explicitly assigned reviewer view, download, and countersign only that assignment', async () => {
    const policy = await seedPolicy(adminA);
    const assigned = await request(app())
      .post('/api/crm/hr/documents/assignments')
      .send({
        templateId: policy._id,
        employeeIds: [String(otherEmployeeA._id)],
        authorizedReviewerIds: [String(reviewerA._id)],
      });
    expect(assigned.status).toBe(201);
    const assignmentId = assigned.body.data.assignments[0]._id;
    expect(assigned.body.data.assignments[0].authorizedReviewers.some((person: any) => person.id === String(reviewerA._id))).toBe(true);

    signIn(otherEmployeeA);
    const submitted = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/submit`)
      .send({
        canonicalValues: { fullName: 'Other A' },
        signatureDataUrl: PNG_DATA_URL,
        signerName: 'Other A',
        consentAccepted: true,
      });
    expect(submitted.status).toBe(200);

    signIn(reviewerA);
    const reviewerList = await request(app()).get('/api/crm/hr/documents/assignments');
    expect(reviewerList.status).toBe(200);
    expect(reviewerList.body.data.assignments).toHaveLength(1);
    expect(String(reviewerList.body.data.assignments[0]._id)).toBe(String(assignmentId));
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`)).status).toBe(200);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/pdf?kind=signed`)).status).toBe(200);

    const countersigned = await request(app())
      .post(`/api/crm/hr/documents/assignments/${assignmentId}/countersign`)
      .send({ signatureDataUrl: PNG_DATA_URL, signerName: 'Assigned Reviewer' });
    expect(countersigned.status).toBe(200);
    expect(countersigned.body.data.assignment.status).toBe('completed');

    signIn(employeeA);
    const unassignedList = await request(app()).get('/api/crm/hr/documents/assignments');
    expect(unassignedList.status).toBe(200);
    expect(unassignedList.body.data.assignments.some((item: any) => String(item._id) === String(assignmentId))).toBe(false);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`)).status).toBe(403);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}/pdf?kind=signed`)).status).toBe(403);
    expect((await request(app()).post(`/api/crm/hr/documents/assignments/${assignmentId}/countersign`).send({ signatureDataUrl: PNG_DATA_URL })).status).toBe(403);
  });

  it('lets an employee see only their own responses and signed PDF', async () => {
    signIn(adminA);
    const listed = await request(app()).get('/api/crm/hr/documents/assignments');
    const own = listed.body.data.assignments.find((item: any) => String(item.employeeId) === String(employeeA._id));
    const other = listed.body.data.assignments.find((item: any) => String(item.employeeId) === String(otherEmployeeA._id));
    expect(own && other).toBeTruthy();

    signIn(employeeA);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${own._id}`)).status).toBe(200);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${own._id}/pdf?kind=signed`)).status).toBe(200);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${other._id}`)).status).toBe(403);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${other._id}/pdf?kind=signed`)).status).toBe(403);

    const mine = await request(app()).get('/api/crm/hr/documents/my');
    expect(mine.body.data.assignments.every((item: any) => String(item.employeeId) === String(employeeA._id))).toBe(true);
  });

  it('lets only dealership owners and admins update authorizedReviewerIds', async () => {
    signIn(adminA);
    const listed = await request(app()).get('/api/crm/hr/documents/assignments');
    const assignmentId = listed.body.data.assignments.find((item: any) => String(item.employeeId) === String(employeeA._id))?._id;
    expect(assignmentId).toBeTruthy();

    signIn(managerA);
    expect((await request(app())
      .patch(`/api/crm/hr/documents/assignments/${assignmentId}/access`)
      .send({ authorizedReviewerIds: [String(reviewerA._id)] })).status).toBe(403);

    signIn(hrA);
    expect((await request(app())
      .patch(`/api/crm/hr/documents/assignments/${assignmentId}/access`)
      .send({ authorizedReviewerIds: [String(reviewerA._id)] })).status).toBe(403);

    signIn(adminA);
    const updated = await request(app())
      .patch(`/api/crm/hr/documents/assignments/${assignmentId}/access`)
      .send({ authorizedReviewerIds: [String(reviewerA._id)] });
    expect(updated.status).toBe(200);
    expect(updated.body.data.assignment.authorizedReviewerIds).toEqual([String(reviewerA._id)]);
    expect(updated.body.data.assignment.authorizedReviewers[0].email).toBe(reviewerA.email);
    expect(updated.body.data.assignment.dealershipId).toBe(String(orgA));

    signIn(reviewerA);
    expect((await request(app()).get(`/api/crm/hr/documents/assignments/${assignmentId}`)).status).toBe(200);

    signIn(adminB);
    expect((await request(app())
      .patch(`/api/crm/hr/documents/assignments/${assignmentId}/access`)
      .send({ authorizedReviewerIds: [String(adminB._id)] })).status).toBe(403);
  });
});
