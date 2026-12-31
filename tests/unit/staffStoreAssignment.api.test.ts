const mockSignIn = { crmUser: null as any, orgId: '' };

jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    req.crmUser = mockSignIn.crmUser;
    req.orgId = mockSignIn.orgId;
    next();
  },
}));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import CrmLocation from '../../src/models/CrmLocation.model';
import CrmUser from '../../src/models/CrmUser.model';
import User from '../../src/models/User.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import crmRoute from '../../src/routes/crm.route';
import crmLocationRoute from '../../src/routes/crmLocation.routes';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/crm', crmRoute);
  server.use('/api/crm/locations', crmLocationRoute);
  server.use(errorHandler);
  return server;
}

describe('staff store assignment and location address', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let agent: any;
  let linked: any;
  let orem: any;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.SKIP_RATE_LIMIT = 'true';
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await CrmUser.create({
      organizationId: orgId,
      fullName: 'Admin User',
      username: `admin-${orgId}`,
      email: `admin-${orgId}@example.com`,
      password: 'password12',
      role: 'admin',
    });
    agent = await CrmUser.create({
      organizationId: orgId,
      fullName: 'Alex Agent',
      username: `alex-${orgId}`,
      email: `alex-${orgId}@example.com`,
      password: 'password12',
      role: 'employee',
    });
    linked = await User.create({
      name: 'Alex Agent',
      email: agent.email,
      organizationId: orgId,
      role: 'employee',
    });
    orem = await CrmLocation.create({
      organizationId: String(orgId),
      code: 'orem',
      name: 'Orem',
      aliases: ['Orem'],
      aliasKeys: ['orem'],
      createdBy: { userId: String(admin._id), name: 'Admin User', role: 'admin' },
      updatedBy: { userId: String(admin._id), name: 'Admin User', role: 'admin' },
    });
  });

  afterAll(async () => {
    await CrmUser.deleteMany({ organizationId: orgId });
    await User.deleteMany({ organizationId: orgId });
    await CrmLocation.deleteMany({ organizationId: String(orgId) });
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  beforeEach(() => {
    mockSignIn.crmUser = admin;
    mockSignIn.orgId = String(orgId);
  });

  it('lets an admin store a location address and reports counts only', async () => {
    const before = await request(app()).get('/api/crm/locations/assignment-counts');
    expect(before.status).toBe(200);
    expect(before.body.data.agents.withoutAssignedStore).toBe(2);
    expect(before.body.data.locations.withoutAddress).toBe(1);
    expect(JSON.stringify(before.body.data)).not.toContain('Alex');
    expect(JSON.stringify(before.body.data)).not.toContain('University');

    const updated = await request(app())
      .patch(`/api/crm/locations/${orem._id}/address`)
      .send({
        expectedRevision: 1,
        address: { streetAddress: '500 University Pkwy', city: 'Orem', state: 'UT', zip: '84058', phone: '8015550100' },
      });
    expect(updated.status).toBe(200);
    expect(updated.body.data.address.hasAddress).toBe(true);
    expect(updated.body.data.address.streetAddress).toBe('500 University Pkwy');

    mockSignIn.crmUser = { ...agent.toObject(), role: 'employee' };
    const read = await request(app()).get(`/api/crm/locations/${orem._id}/address`);
    expect(read.status).toBe(200);
    expect(read.body.data.address.city).toBe('Orem');

    const denied = await request(app()).get('/api/crm/locations/assignment-counts');
    expect(denied.status).toBe(403);

    mockSignIn.crmUser = admin;
    const assigned = await request(app())
      .patch(`/api/crm/users/${agent._id}/assigned-location`)
      .send({ locationId: String(orem._id) });
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.assignedLocationId).toBe(String(orem._id));

    const storedUser = await User.findById(linked._id).lean();
    expect(String(storedUser?.assignedLocationId)).toBe(String(orem._id));

    const after = await request(app()).get('/api/crm/locations/assignment-counts');
    expect(after.body.data.agents.withAssignedStore).toBe(1);
    expect(after.body.data.agents.withoutAssignedStore).toBe(1);
    expect(after.body.data.locations.withAddress).toBe(1);
    expect(after.body.data.locations.withoutAddress).toBe(0);
  });

  it('lets a super_admin update a location address', async () => {
    mockSignIn.crmUser = { ...admin.toObject(), role: 'super_admin' };
    const current = await CrmLocation.findById(orem._id).lean();
    const updated = await request(app())
      .patch(`/api/crm/locations/${orem._id}/address`)
      .send({
        expectedRevision: current?.revision,
        address: { streetAddress: '500 University Pkwy', city: 'Orem', state: 'UT', zip: '84058', phone: '8015550100' },
      });
    expect(updated.status).toBe(200);
    expect(updated.body.data.address.streetAddress).toBe('500 University Pkwy');
  });

  it('lets a super_admin assign a staff store', async () => {
    mockSignIn.crmUser = { ...admin.toObject(), role: 'super_admin' };
    const assigned = await request(app())
      .patch(`/api/crm/users/${agent._id}/assigned-location`)
      .send({ locationId: String(orem._id) });
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.assignedLocationId).toBe(String(orem._id));
  });
});
