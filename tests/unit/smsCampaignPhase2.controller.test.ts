const mockLeadFind = jest.fn();
const mockLeadCountDocuments = jest.fn();
const mockSmsCampaignCreate = jest.fn();
const mockSmsCampaignFindOneAndUpdate = jest.fn();
const mockRecipientInsertMany = jest.fn();
const mockRecipientDeleteMany = jest.fn();

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { find: mockLeadFind, countDocuments: mockLeadCountDocuments },
}));
jest.mock('../../src/models/SmsCampaign.model', () => ({
  __esModule: true,
  default: { create: mockSmsCampaignCreate, findOneAndUpdate: mockSmsCampaignFindOneAndUpdate },
}));
jest.mock('../../src/models/SmsCampaignRecipient.model', () => ({
  __esModule: true,
  default: { insertMany: mockRecipientInsertMany, deleteMany: mockRecipientDeleteMany },
}));

import { createCampaign, rescheduleCampaign } from '../../src/controllers/smsCampaign.controller';

async function invoke(fn: any, req: any) {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const res: any = { json, status };
  const next = jest.fn();
  fn(req, res, next);
  await new Promise((resolve) => setImmediate(resolve));
  return { json, status, next };
}

function leadQuery(rows: any[]) {
  const query: any = {};
  query.select = jest.fn(() => query);
  query.sort = jest.fn(() => query);
  query.limit = jest.fn(() => query);
  query.lean = jest.fn().mockResolvedValue(rows);
  return query;
}

function adminReq(body: Record<string, any>, params: Record<string, any> = {}) {
  return {
    orgId: 'org-1',
    crmUser: { _id: 'user-1', role: 'admin', fullName: 'Admin User' },
    body,
    params,
  };
}

describe('smsCampaign.controller — Phase 2 (scheduling + audience limit)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLeadFind.mockReturnValue(leadQuery([]));
    mockRecipientDeleteMany.mockResolvedValue({ deletedCount: 0 });
    mockLeadCountDocuments.mockResolvedValue(0);
    mockSmsCampaignCreate.mockResolvedValue({ _id: 'campaign-1' });
    mockRecipientInsertMany.mockResolvedValue([]);
  });

  describe('createCampaign — daily batches of 500', () => {
    it('refuses more than 5,000 leads with a plain message and saves nothing', async () => {
      mockLeadCountDocuments.mockResolvedValue(5001);
      const req = adminReq({ name: 'Big blast', message: 'Hi! Reply STOP to opt out.', statuses: [] });

      const { next } = await invoke(createCampaign, req);

      expect(next).toHaveBeenCalled();
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(400);
      expect(err.message).toContain('5,001');
      expect(err.message).toContain('5,000');
      expect(mockLeadFind).not.toHaveBeenCalled();
      expect(mockRecipientInsertMany).not.toHaveBeenCalled();
      expect(mockSmsCampaignCreate).not.toHaveBeenCalled();
    });

    it('splits 1,201 leads into 3 daily batches, oldest leads first, saving recipients before the campaign', async () => {
      mockLeadCountDocuments.mockResolvedValue(1201);
      const rows = Array.from({ length: 1201 }, (_, i) => ({ _id: `lead-${i}`, firstName: 'Pat', phone: `+1801555${String(i).padStart(4, '0')}` }));
      const query = leadQuery(rows);
      mockLeadFind.mockReturnValue(query);
      const req = adminReq({ name: 'Still interested', message: 'Are you still interested in a vehicle? Reply STOP to opt out.', statuses: ['New'] });

      const { status, next } = await invoke(createCampaign, req);

      expect(next).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith(201);
      expect(query.sort).toHaveBeenCalledWith({ createdAt: 1, _id: 1 });
      expect(query.limit).toHaveBeenCalledWith(5000);
      const docs = mockRecipientInsertMany.mock.calls[0][0];
      expect(docs).toHaveLength(1201);
      expect([docs[0], docs[499], docs[500], docs[999], docs[1000], docs[1200]].map((doc: any) => doc.batchNumber)).toEqual([1, 1, 2, 2, 3, 3]);
      const created = mockSmsCampaignCreate.mock.calls[0][0];
      expect(created).toMatchObject({ totalRecipients: 1201, batchCount: 3, currentBatch: 1, audienceStatuses: ['New'] });
      expect(String(created._id)).toBe(String(docs[0].campaignId));
      expect(mockRecipientInsertMany.mock.invocationCallOrder[0]).toBeLessThan(mockSmsCampaignCreate.mock.invocationCallOrder[0]);
    });

    it('texts a repeated number once and leaves out blank numbers', async () => {
      mockLeadCountDocuments.mockResolvedValue(4);
      mockLeadFind.mockReturnValue(leadQuery([
        { _id: 'lead-1', firstName: 'Ana', phone: '(801) 555-0123' },
        { _id: 'lead-2', firstName: 'Ana', phone: '+1 801 555 0123' },
        { _id: 'lead-3', firstName: 'Bo', phone: '   ' },
        { _id: 'lead-4', firstName: 'Cy', phone: '801-555-0199' },
      ]));
      const req = adminReq({ name: 'Small blast', message: 'Hi! Reply STOP to opt out.', statuses: [] });

      const { next } = await invoke(createCampaign, req);

      expect(next).not.toHaveBeenCalled();
      const docs = mockRecipientInsertMany.mock.calls[0][0];
      expect(docs.map((doc: any) => doc.leadId)).toEqual(['lead-1', 'lead-4']);
      expect(mockSmsCampaignCreate.mock.calls[0][0]).toMatchObject({ totalRecipients: 2, batchCount: 1 });
    });

    it('refuses when every matching lead has a blank number', async () => {
      mockLeadCountDocuments.mockResolvedValue(1);
      mockLeadFind.mockReturnValue(leadQuery([{ _id: 'lead-1', firstName: 'Bo', phone: ' ' }]));
      const req = adminReq({ name: 'Small blast', message: 'Hi! Reply STOP to opt out.', statuses: [] });

      const { next } = await invoke(createCampaign, req);

      expect(next.mock.calls[0][0].statusCode).toBe(400);
      expect(mockRecipientInsertMany).not.toHaveBeenCalled();
      expect(mockSmsCampaignCreate).not.toHaveBeenCalled();
    });

    it('removes the saved recipients again when the campaign itself cannot be saved', async () => {
      mockLeadCountDocuments.mockResolvedValue(1);
      mockLeadFind.mockReturnValue(leadQuery([{ _id: 'lead-1', firstName: 'Jamie', phone: '+13035550123' }]));
      mockSmsCampaignCreate.mockRejectedValue(new Error('write failed'));
      const req = adminReq({ name: 'Small blast', message: 'Hi! Reply STOP to opt out.', statuses: [] });

      const { next } = await invoke(createCampaign, req);

      expect(next.mock.calls[0][0].message).toBe('write failed');
      const campaignId = mockRecipientInsertMany.mock.calls[0][0][0].campaignId;
      expect(mockRecipientDeleteMany).toHaveBeenCalledWith({ campaignId });
    });

    it('sends a campaign of 500 or fewer as a single batch', async () => {
      mockLeadCountDocuments.mockResolvedValue(42);
      mockLeadFind.mockReturnValue(leadQuery([{ _id: 'lead-1', firstName: 'Jamie', phone: '+13035550123' }]));
      const req = adminReq({ name: 'Small blast', message: 'Hi! Reply STOP to opt out.', statuses: [] });

      const { json, next } = await invoke(createCampaign, req);

      expect(next).not.toHaveBeenCalled();
      expect(mockSmsCampaignCreate.mock.calls[0][0]).toMatchObject({ batchCount: 1, currentBatch: 1 });
      expect(mockRecipientInsertMany.mock.calls[0][0][0].batchNumber).toBe(1);
      expect(json).toHaveBeenCalled();
    });
  });

  describe('rescheduleCampaign', () => {
    it('reschedules a queued campaign to a new future time', async () => {
      mockSmsCampaignFindOneAndUpdate.mockResolvedValue({ _id: 'campaign-1', status: 'scheduled' });
      const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const req = adminReq({ scheduledAt: future }, { id: 'campaign-1' });

      const { json, next } = await invoke(rescheduleCampaign, req);

      expect(next).not.toHaveBeenCalled();
      expect(mockSmsCampaignFindOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'campaign-1', organizationId: 'org-1', status: { $in: ['queued', 'scheduled'] } },
        { $set: { status: 'scheduled', scheduledAt: expect.any(Date) } },
        { new: true },
      );
      expect(json).toHaveBeenCalled();
    });

    it('rejects rescheduling a campaign that has already started sending (atomic filter excludes it, returns 404)', async () => {
      mockSmsCampaignFindOneAndUpdate.mockResolvedValue(null);
      const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const req = adminReq({ scheduledAt: future }, { id: 'campaign-1' });

      const { next } = await invoke(rescheduleCampaign, req);

      expect(next).toHaveBeenCalled();
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(404);
      expect(err.message).toContain('already started sending');
    });

    it('rejects a scheduledAt less than 30 seconds in the future', async () => {
      const soon = new Date(Date.now() + 5000).toISOString();
      const req = adminReq({ scheduledAt: soon }, { id: 'campaign-1' });

      const { next } = await invoke(rescheduleCampaign, req);

      expect(next).toHaveBeenCalled();
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(400);
      expect(mockSmsCampaignFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects a missing scheduledAt', async () => {
      const req = adminReq({}, { id: 'campaign-1' });

      const { next } = await invoke(rescheduleCampaign, req);

      expect(next).toHaveBeenCalled();
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(400);
    });

    it('rejects a non-admin user', async () => {
      const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const req = {
        orgId: 'org-1',
        crmUser: { _id: 'user-1', role: 'employee' },
        body: { scheduledAt: future },
        params: { id: 'campaign-1' },
      };

      const { next } = await invoke(rescheduleCampaign, req);

      expect(next).toHaveBeenCalled();
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(403);
      expect(mockSmsCampaignFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });
});
