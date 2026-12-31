jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/services/leadNoticeRouting.service', () => ({
  ...jest.requireActual('../src/services/leadNoticeRouting.service'),
  notifyLeadPeople: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/communication.service', () => ({
  ...jest.requireActual('../src/services/communication.service'),
  triggerAiReplyForNewInquiry: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/aiEmailReply.service', () => ({
  ...jest.requireActual('../src/services/aiEmailReply.service'),
  triggerAiEmailReplyForNewInquiry: jest.fn().mockResolvedValue(undefined),
}));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Lead from '../src/models/lead.model';
import { createInquiry } from '../src/controllers/lead.controller';
import { triggerAiReplyForNewInquiry } from '../src/services/communication.service';
import { notifyLeadPeople } from '../src/services/leadNoticeRouting.service';
import { forgetRepSlots } from '../src/utils/leadRepSlot';
import { createLeadForInquiry } from '../src/services/leadIntake.service';

const orgId = new mongoose.Types.ObjectId();
const salesUserId = new mongoose.Types.ObjectId();
const salesCrmId = new mongoose.Types.ObjectId();
const onlineUserId = new mongoose.Types.ObjectId();
const onlineCrmId = new mongoose.Types.ObjectId();
const managerUserId = new mongoose.Types.ObjectId();
const managerCrmId = new mongoose.Types.ObjectId();
const adminUserId = new mongoose.Types.ObjectId();
const adminCrmId = new mongoose.Types.ObjectId();
const otherRepUserId = new mongoose.Types.ObjectId();

const salesActor = {
  _id: salesCrmId,
  fullName: 'Sally Sales',
  email: `sales-${salesCrmId}@example.com`,
  role: 'employee',
};
const onlineActor = {
  _id: onlineCrmId,
  fullName: 'Owen Online',
  email: `online-${onlineCrmId}@example.com`,
  role: 'employee',
};
const managerActor = {
  _id: managerCrmId,
  fullName: 'Morgan Manager',
  email: `manager-${managerCrmId}@example.com`,
  role: 'manager',
};
const adminActor = {
  _id: adminCrmId,
  fullName: 'Ada Admin',
  email: `admin-${adminCrmId}@example.com`,
  role: 'admin',
};

let currentActor: Record<string, unknown> = salesActor;

const app = express();
app.use(express.json());
app.post('/api/leads', (req: any, _res, next) => {
  req.orgId = String(orgId);
  req.crmUser = currentActor;
  next();
}, createInquiry);

let serial = 0;
const body = (extra: Record<string, unknown> = {}) => {
  serial += 1;
  return {
    firstName: 'Casey',
    lastName: `Create${serial}`,
    phone: `801555${String(3000 + serial).slice(-4)}`,
    email: '',
    ...extra,
  };
};

describe('Real-DB: salesman Add Lead auto-assign and In Process status (local MongoDB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) {
      throw new Error('Local test DB only');
    }
    const db = mongoose.connection;
    await Lead.createIndexes();
    await db.collection('users').insertMany([
      { _id: salesUserId, email: salesActor.email, name: salesActor.fullName, organizationId: orgId, role: 'employee', isActive: true },
      { _id: onlineUserId, email: onlineActor.email, name: onlineActor.fullName, organizationId: orgId, role: 'employee', isActive: true },
      { _id: managerUserId, email: managerActor.email, name: managerActor.fullName, organizationId: orgId, role: 'employee', organizationRole: 'manager', isActive: true },
      { _id: adminUserId, email: adminActor.email, name: adminActor.fullName, organizationId: orgId, role: 'admin', organizationRole: 'admin', isActive: true },
      { _id: otherRepUserId, email: `other-${otherRepUserId}@example.com`, name: 'Riley Rep', organizationId: orgId, role: 'employee', isActive: true },
    ] as any[]);
    await db.collection('crmusers').insertMany([
      { _id: salesCrmId, organizationId: orgId, fullName: salesActor.fullName, username: `sales-${salesCrmId}`, email: salesActor.email, role: 'employee', isActive: true, password: 'x', department: 'Sales' },
      { _id: onlineCrmId, organizationId: orgId, fullName: onlineActor.fullName, username: `online-${onlineCrmId}`, email: onlineActor.email, role: 'employee', isActive: true, password: 'x', department: 'OnlineTeam' },
      { _id: managerCrmId, organizationId: orgId, fullName: managerActor.fullName, username: `manager-${managerCrmId}`, email: managerActor.email, role: 'manager', isActive: true, password: 'x' },
      { _id: adminCrmId, organizationId: orgId, fullName: adminActor.fullName, username: `admin-${adminCrmId}`, email: adminActor.email, role: 'admin', isActive: true, password: 'x' },
    ] as any[]);
    forgetRepSlots(String(orgId));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    currentActor = salesActor;
  });

  afterAll(async () => {
    const db = mongoose.connection;
    await Lead.deleteMany({ organizationId: orgId });
    await db.collection('users').deleteMany({ organizationId: orgId });
    await db.collection('crmusers').deleteMany({ organizationId: orgId });
    await db.collection('leadinquiries').deleteMany({ organizationId: orgId });
  });

  it('assigns the salesman and sets In Process when they add a lead by hand', async () => {
    const res = await request(app).post('/api/leads').send(body());
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.status).toBe('In Process');
    expect(String(lead.assignedTo)).toBe(String(salesUserId));
    expect(lead.assignedAt).toBeTruthy();
    expect(lead.assignmentUnseenBy).toBeNull();
    expect(lead.assignmentHistory).toHaveLength(1);
    expect(String(lead.assignmentHistory[0].to)).toBe(String(salesUserId));
    expect(lead.onlineRep ?? null).toBeNull();
    expect(String(lead.createdBy)).toBe(String(salesCrmId));

    const smsLead = (triggerAiReplyForNewInquiry as jest.Mock).mock.calls[0][1];
    expect(String(smsLead.assignedTo)).toBe(String(salesUserId));
    expect(smsLead.status).toBe('In Process');
    const notice = (notifyLeadPeople as jest.Mock).mock.calls[0][0];
    expect(String(notice.excludeUserId)).toBe(String(salesUserId));
  });

  it('puts an Online Team employee on the online-rep slot instead of the sales-rep slot', async () => {
    currentActor = onlineActor;
    const res = await request(app).post('/api/leads').send(body());
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.status).toBe('In Process');
    expect(lead.assignedTo ?? null).toBeNull();
    expect(String(lead.onlineRep)).toBe(String(onlineUserId));
    expect(lead.onlineRepHistory).toHaveLength(1);
    expect(lead.onlineRepHistory[0].via).toBe('manual');
  });

  it('leaves a manager-created lead New and unassigned', async () => {
    currentActor = managerActor;
    const res = await request(app).post('/api/leads').send(body());
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.status).toBe('New');
    expect(lead.assignedTo ?? null).toBeNull();
    expect(lead.onlineRep ?? null).toBeNull();
  });

  it('leaves an admin-created lead New and unassigned', async () => {
    currentActor = adminActor;
    const res = await request(app).post('/api/leads').send(body());
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.status).toBe('New');
    expect(lead.assignedTo ?? null).toBeNull();
  });

  it('honors an explicit rep chosen by a manager and does not assign the manager', async () => {
    currentActor = managerActor;
    const res = await request(app).post('/api/leads').send(body({ assignedTo: String(otherRepUserId) }));
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.status).toBe('New');
    expect(String(lead.assignedTo)).toBe(String(otherRepUserId));
    expect(String(lead.assignedTo)).not.toBe(String(managerUserId));
  });

  it('does not override an explicit assignee when a salesman sends one', async () => {
    const res = await request(app).post('/api/leads').send(body({ assignedTo: String(otherRepUserId) }));
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.status).toBe('In Process');
    expect(String(lead.assignedTo)).toBe(String(otherRepUserId));
  });

  it('rejects an assignee who is not on this team', async () => {
    currentActor = managerActor;
    const res = await request(app).post('/api/leads').send(body({ assignedTo: String(new mongoose.Types.ObjectId()) }));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('That team member is inactive or not on this team');
  });

  it('keeps inbound intake leads New and unassigned', async () => {
    const inquiryId = new mongoose.Types.ObjectId();
    await mongoose.connection.collection('leadinquiries').insertOne({
      _id: inquiryId,
      organizationId: orgId,
      kind: 'website_inquiry',
      receivedAt: new Date(),
      channel: 'web',
      source: 'Website Inquiry',
      contact: { firstName: 'Inbound', lastName: 'Buyer', email: `inbound-${inquiryId}@example.com`, phone: '+18015553999' },
      comments: 'Is the Tacoma still there?',
      leadDraft: { createdBy: adminUserId },
    } as any);
    const inquiry: any = await mongoose.connection.collection('leadinquiries').findOne({ _id: inquiryId });
    const lead: any = await createLeadForInquiry(String(orgId), inquiry, {});
    expect(lead.status).toBe('New');
    expect(lead.assignedTo ?? null).toBeNull();
    expect(lead.source).toBe('Website Inquiry');
  });
});
