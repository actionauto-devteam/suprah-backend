const mockEmailFind = jest.fn();
const mockEmailAggregate = jest.fn();
const mockEmailFindOne = jest.fn();
const mockTextFind = jest.fn();
const mockTextAggregate = jest.fn();
const mockTextFindOne = jest.fn();
const mockOrgFindById = jest.fn();
const mockOrgUpdateOne = jest.fn();
const mockAutomationOn = jest.fn();

jest.mock('../../src/models/PriceDropEmailLog.model', () => ({
  __esModule: true,
  default: { find: mockEmailFind, aggregate: mockEmailAggregate, findOne: mockEmailFindOne },
}));
jest.mock('../../src/models/PriceDropTextLog.model', () => ({
  __esModule: true,
  default: { find: mockTextFind, aggregate: mockTextAggregate, findOne: mockTextFindOne },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: mockOrgFindById, updateOne: mockOrgUpdateOne },
}));
jest.mock('../../src/services/priceDropText.service', () => ({
  ...jest.requireActual('../../src/services/priceDropText.service'),
  isPriceDropAutomationOn: mockAutomationOn,
}));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import {
  getPriceDropLog,
  getPriceDropSettings,
  listPriceDropLogs,
  updatePriceDropSettings,
} from '../../src/controllers/priceDropEmail.controller';

async function invoke(fn: any, req: any) {
  const json = jest.fn();
  const res: any = { json, status: jest.fn(() => res) };
  const next = jest.fn();
  fn(req, res, next);
  await new Promise((resolve) => setImmediate(resolve));
  return { json, next, body: json.mock.calls[0]?.[0] };
}

function rows(list: any[]) {
  const query: any = {};
  query.sort = jest.fn(() => query);
  query.limit = jest.fn(() => query);
  query.lean = jest.fn().mockResolvedValue(list);
  return query;
}

function orgMetadata(metadata: Record<string, unknown>) {
  mockOrgFindById.mockReturnValue({ select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue({ _id: 'org-1', metadata }) })) });
}

const admin = { _id: 'user-1', role: 'admin', fullName: 'Ada Admin' };
const employee = { _id: 'user-2', role: 'employee', fullName: 'Eli Employee' };

describe('price drop alert settings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    orgMetadata({});
    mockAutomationOn.mockResolvedValue(false);
    mockOrgUpdateOne.mockResolvedValue({ modifiedCount: 1 });
  });

  it('shows texts as off by default and lets an admin change it', async () => {
    const { body, next } = await invoke(getPriceDropSettings, { orgId: 'org-1', crmUser: admin });
    expect(next).not.toHaveBeenCalled();
    expect(body.data).toEqual({ textsEnabled: false, canEdit: true, updatedAt: null, updatedByName: null, automationOn: false });
  });

  it('shows who turned texts on and whether an automation is pausing them, without letting a non-admin change it', async () => {
    const updatedAt = new Date('2026-12-03T17:00:00.000Z');
    orgMetadata({ priceDropTexts: { enabled: true, updatedAt, updatedBy: { id: 'user-1', name: 'Ada Admin' } } });
    mockAutomationOn.mockResolvedValue(true);

    const { body } = await invoke(getPriceDropSettings, { orgId: 'org-1', crmUser: employee });

    expect(body.data).toEqual({ textsEnabled: true, canEdit: false, updatedAt, updatedByName: 'Ada Admin', automationOn: true });
    expect(mockAutomationOn).toHaveBeenCalledWith('org-1');
  });

  it('refuses a non-admin who tries to turn texts on', async () => {
    const { next } = await invoke(updatePriceDropSettings, { orgId: 'org-1', crmUser: employee, body: { textsEnabled: true } });
    expect(next.mock.calls[0][0].statusCode).toBe(403);
    expect(mockOrgUpdateOne).not.toHaveBeenCalled();
  });

  it.each([['yes'], [1], [null], [undefined]])('refuses %p as the switch value', async (value) => {
    const { next } = await invoke(updatePriceDropSettings, { orgId: 'org-1', crmUser: admin, body: { textsEnabled: value } });
    expect(next.mock.calls[0][0].statusCode).toBe(400);
    expect(mockOrgUpdateOne).not.toHaveBeenCalled();
  });

  it('saves who turned texts on and when', async () => {
    const { next } = await invoke(updatePriceDropSettings, { orgId: 'org-1', crmUser: admin, body: { textsEnabled: true } });

    expect(next).not.toHaveBeenCalled();
    expect(mockOrgUpdateOne).toHaveBeenCalledWith(
      { _id: 'org-1' },
      { $set: { 'metadata.priceDropTexts': { enabled: true, updatedAt: expect.any(Date), updatedBy: { id: 'user-1', name: 'Ada Admin' } } } },
    );
  });

  it('does not rewrite the setting when it is already the same', async () => {
    orgMetadata({ priceDropTexts: { enabled: true } });
    const { body } = await invoke(updatePriceDropSettings, { orgId: 'org-1', crmUser: admin, body: { textsEnabled: true } });
    expect(mockOrgUpdateOne).not.toHaveBeenCalled();
    expect(body.data.textsEnabled).toBe(true);
  });
});

describe('price drop alert list', () => {
  const emailRow = { _id: 'e1', status: 'sent', leadEmail: 'a@example.com', createdAt: new Date('2026-12-03T10:00:00.000Z') };
  const textRow = { _id: 't1', status: 'skipped', leadPhone: '+13035551234', message: 'Hi', createdAt: new Date('2026-12-03T11:00:00.000Z') };

  beforeEach(() => {
    jest.clearAllMocks();
    mockEmailFind.mockReturnValue(rows([emailRow]));
    mockTextFind.mockReturnValue(rows([textRow]));
    mockEmailAggregate.mockResolvedValue([{ _id: 'sent', count: 4 }, { _id: 'failed', count: 1 }]);
    mockTextAggregate.mockResolvedValue([{ _id: 'sent', count: 2 }, { _id: 'skipped', count: 3 }, { _id: 'sending', count: 1 }]);
  });

  it('shows emails and texts together, newest first, with combined counts', async () => {
    const { body } = await invoke(listPriceDropLogs, { orgId: 'org-1', query: {} });

    expect(body.data.data.map((row: any) => [row.id, row.channel])).toEqual([['t1', 'sms'], ['e1', 'email']]);
    expect(body.data.counts).toEqual({ ALL: 11, sent: 6, skipped: 3, failed: 1, sending: 1 });
    expect(mockEmailAggregate.mock.calls[0][0][0].$match).toEqual({ organizationId: 'org-1' });
    expect(mockTextAggregate.mock.calls[0][0][0].$match).toEqual({ organizationId: 'org-1' });
  });

  it('shows only texts when the Texts filter is picked', async () => {
    const { body } = await invoke(listPriceDropLogs, { orgId: 'org-1', query: { channel: 'sms' } });

    expect(mockEmailFind).not.toHaveBeenCalled();
    expect(mockEmailAggregate).not.toHaveBeenCalled();
    expect(body.data.data.map((row: any) => row.id)).toEqual(['t1']);
    expect(body.data.counts).toEqual({ ALL: 6, sent: 2, skipped: 3, failed: 0, sending: 1 });
  });

  it('shows only emails when the Emails filter is picked', async () => {
    const { body } = await invoke(listPriceDropLogs, { orgId: 'org-1', query: { channel: 'email' } });

    expect(mockTextFind).not.toHaveBeenCalled();
    expect(body.data.data.map((row: any) => row.channel)).toEqual(['email']);
    expect(body.data.counts).toEqual({ ALL: 5, sent: 4, skipped: 0, failed: 1 });
  });

  it('filters both lists by status and ignores an unknown status', async () => {
    await invoke(listPriceDropLogs, { orgId: 'org-1', query: { status: 'skipped' } });
    expect(mockEmailFind).toHaveBeenCalledWith({ organizationId: 'org-1', status: 'skipped' });
    expect(mockTextFind).toHaveBeenCalledWith({ organizationId: 'org-1', status: 'skipped' });

    jest.clearAllMocks();
    mockEmailFind.mockReturnValue(rows([]));
    mockTextFind.mockReturnValue(rows([]));
    mockEmailAggregate.mockResolvedValue([]);
    mockTextAggregate.mockResolvedValue([]);
    await invoke(listPriceDropLogs, { orgId: 'org-1', query: { status: 'everything' } });
    expect(mockEmailFind).toHaveBeenCalledWith({ organizationId: 'org-1' });
  });

  it('opens a single text entry by id', async () => {
    mockEmailFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    mockTextFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(textRow) });

    const { body } = await invoke(getPriceDropLog, { orgId: 'org-1', params: { id: 't1' }, query: {} });

    expect(body.data).toMatchObject({ id: 't1', channel: 'sms' });
    expect(mockTextFindOne).toHaveBeenCalledWith({ _id: 't1', organizationId: 'org-1' });
  });

  it('answers 404 when the entry is in neither list', async () => {
    mockEmailFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    mockTextFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });

    const { next } = await invoke(getPriceDropLog, { orgId: 'org-1', params: { id: 'nope' }, query: {} });

    expect(next.mock.calls[0][0].statusCode).toBe(404);
  });
});
