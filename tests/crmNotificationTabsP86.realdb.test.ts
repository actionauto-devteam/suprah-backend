jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}), dismiss: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import CrmUser from '../src/models/CrmUser.model';
import Notification from '../src/models/Notification.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import crmNotificationRoutes from '../src/routes/crmNotification.route';
import { emitToCrmUser } from '../src/utils/socketEmitter';

const app = express();
app.use(express.json());
app.use('/api/crm/notifications', crmNotificationRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const orgId = new mongoose.Types.ObjectId();
const rep = new mongoose.Types.ObjectId();
const otherRep = new mongoose.Types.ObjectId();
let token = '';

async function notice(userId: mongoose.Types.ObjectId, type: string, isRead: boolean) {
  return Notification.create({
    userId,
    organizationId: String(orgId),
    type,
    category: 'crm',
    title: type === 'crm_message' ? 'New message' : 'New lead',
    message: 'Test notice',
    isRead,
  } as any);
}

async function feed(userId = rep) {
  const rows: any[] = await Notification.find({ userId }).select('type isRead').lean();
  const count = (type: string, isRead: boolean) => rows.filter((row) => row.type === type && row.isRead === isRead).length;
  return {
    messagesUnread: count('crm_message', false),
    messagesRead: count('crm_message', true),
    crmUnread: rows.filter((row) => row.type !== 'crm_message' && !row.isRead).length,
    crmRead: rows.filter((row) => row.type !== 'crm_message' && row.isRead).length,
  };
}

describe('Real-DB: CRM and SupraSpace tabs in the notices drawer (local MongoDB only)', () => {
  beforeAll(async () => {
    await Organization.collection.insertOne({ _id: orgId, name: 'Tab Motors', slug: `tabs-${orgId}`, status: 'active', metadata: {} } as any);
    const crm = (_id: mongoose.Types.ObjectId, fullName: string) => ({
      _id, organizationId: orgId, fullName, username: `tabs-${_id}`, email: `tabs-${_id}@example.com`, role: 'employee', isActive: true, password: 'x',
    });
    await CrmUser.collection.insertMany([crm(rep, 'Rita Rep'), crm(otherRep, 'Omar Other')] as any[]);
    token = generateCrmToken(String(rep));
  });

  beforeEach(async () => {
    await Notification.deleteMany({ organizationId: String(orgId) });
    (emitToCrmUser as jest.Mock).mockClear();
    await notice(rep, 'crm_message', false);
    await notice(rep, 'crm_message', false);
    await notice(rep, 'crm_message', true);
    await notice(rep, 'new_lead', false);
    await notice(rep, 'crm_task_assigned', false);
    await notice(rep, 'new_lead', true);
    await notice(otherRep, 'crm_message', false);
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });

  it('Read all on the SupraSpace tab only marks SupraSpace messages', async () => {
    const res = await request(app).patch('/api/crm/notifications/read-all?type=crm_message').set(auth());
    expect(res.status).toBe(200);
    expect(await feed()).toEqual({ messagesUnread: 0, messagesRead: 3, crmUnread: 2, crmRead: 1 });
    expect((await feed(otherRep)).messagesUnread).toBe(1);
    expect(emitToCrmUser).toHaveBeenCalledWith(String(rep), 'crm:notification:readAll', { types: ['crm_message'] });
  });

  it('Read all on the CRM tab leaves SupraSpace messages unread', async () => {
    const res = await request(app).patch('/api/crm/notifications/read-all?excludeType=crm_message').set(auth());
    expect(res.status).toBe(200);
    expect(await feed()).toEqual({ messagesUnread: 2, messagesRead: 1, crmUnread: 0, crmRead: 3 });
    expect(emitToCrmUser).toHaveBeenCalledWith(String(rep), 'crm:notification:readAll', { excludeTypes: ['crm_message'] });
  });

  it('Clear read only clears the read notices of the open tab', async () => {
    const space = await request(app).delete('/api/crm/notifications/read/all?type=crm_message').set(auth());
    expect(space.status).toBe(200);
    expect(space.body.data.deletedCount).toBe(1);
    expect(await feed()).toEqual({ messagesUnread: 2, messagesRead: 0, crmUnread: 2, crmRead: 1 });
    expect(emitToCrmUser).toHaveBeenCalledWith(String(rep), 'crm:notification:deleteAllRead', { deletedCount: 1, types: ['crm_message'] });

    const crmTab = await request(app).delete('/api/crm/notifications/read/all?excludeType=crm_message').set(auth());
    expect(crmTab.body.data.deletedCount).toBe(1);
    expect(await feed()).toEqual({ messagesUnread: 2, messagesRead: 0, crmUnread: 2, crmRead: 0 });
  });

  it('without a tab, Read all and Clear read still work on everything like before', async () => {
    expect((await request(app).patch('/api/crm/notifications/read-all').set(auth())).status).toBe(200);
    expect(await feed()).toEqual({ messagesUnread: 0, messagesRead: 3, crmUnread: 0, crmRead: 3 });
    expect(emitToCrmUser).toHaveBeenCalledWith(String(rep), 'crm:notification:readAll', {});
    const cleared = await request(app).delete('/api/crm/notifications/read/all').set(auth());
    expect(cleared.body.data.deletedCount).toBe(6);
    expect(await Notification.countDocuments({ userId: rep })).toBe(0);
    expect((await feed(otherRep)).messagesUnread).toBe(1);
  });
});
