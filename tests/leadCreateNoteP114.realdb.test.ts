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
import { triggerAiEmailReplyForNewInquiry } from '../src/services/aiEmailReply.service';
import { notifyLeadPeople } from '../src/services/leadNoticeRouting.service';

const orgId = new mongoose.Types.ObjectId();
const repId = new mongoose.Types.ObjectId();

const app = express();
app.use(express.json());
app.post('/api/leads', (req: any, _res, next) => {
  req.orgId = String(orgId);
  req.crmUser = { _id: repId, fullName: 'Rita Rep' };
  next();
}, createInquiry);

let serial = 0;
const body = (extra: Record<string, unknown> = {}) => {
  serial += 1;
  return { firstName: 'Nora', lastName: `Note${serial}`, phone: `801555${String(2000 + serial)}`, email: '', ...extra };
};

describe('Real-DB: new-lead note is a team note (Phase 114, local MongoDB only)', () => {
  beforeAll(async () => {
    await Lead.createIndexes();
  });

  beforeEach(() => jest.clearAllMocks());

  afterAll(async () => {
    await Lead.deleteMany({ organizationId: orgId });
  });

  it('saves the note as an internal team note, not as the customer message', async () => {
    const res = await request(app).post('/api/leads').send(body({ note: '  Customer wants to come in Saturday at 10. Ask for Rita.  ' }));
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.comments || '').toBe('');
    expect(lead.notes).toHaveLength(1);
    expect(lead.notes[0].text).toBe('Customer wants to come in Saturday at 10. Ask for Rita.');
    expect(lead.notes[0].authorType).toBe('user');
    expect(lead.notes[0].authorName).toBe('Rita Rep');
    expect(String(lead.notes[0].createdBy)).toBe(String(repId));
  });

  it('never hands the team note to the AI or the new-lead notice as the customer text', async () => {
    await request(app).post('/api/leads').send(body({ note: 'Internal only: wife is the co-signer' })).expect(201);
    const smsCall = (triggerAiReplyForNewInquiry as jest.Mock).mock.calls[0];
    const emailCall = (triggerAiEmailReplyForNewInquiry as jest.Mock).mock.calls[0];
    expect(smsCall[3] || '').toBe('');
    expect(emailCall[2] || '').toBe('');
    const notice = (notifyLeadPeople as jest.Mock).mock.calls[0][0];
    expect(notice.topicText || '').toBe('');
  });

  it('adds no note when the box is empty', async () => {
    const res = await request(app).post('/api/leads').send(body({ note: '   ' }));
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.notes || []).toHaveLength(0);
  });

  it('refuses a note over 5000 characters and creates nothing', async () => {
    const before = await Lead.countDocuments({ organizationId: orgId });
    const res = await request(app).post('/api/leads').send(body({ note: 'x'.repeat(5001) }));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Note cannot exceed 5000 characters');
    expect(await Lead.countDocuments({ organizationId: orgId })).toBe(before);
  });

  it('keeps the customer message field for other callers that send comments', async () => {
    const res = await request(app).post('/api/leads').send(body({ comments: 'Is the Camry still available?' }));
    expect(res.status).toBe(201);
    const lead: any = await Lead.findById(res.body.data._id).lean();
    expect(lead.comments).toBe('Is the Camry still available?');
    expect(lead.notes || []).toHaveLength(0);
  });
});
